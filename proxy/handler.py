"""Lambda behind CloudFront /ecco/ic/*: a read-only relay to PO.DAAC's virtual
Icechunk stores for the ECCO 0.5 degree daily collections and the NetCDF files
they point into. The page opens each store with icechunk-js and decodes the
chunks itself; this function only carries the bytes, because the archive
won't answer a browser (it answers the CORS preflight with 405, and its
redirects carry no CORS headers, not even for the public store).

    GET /ecco/ic/<collection>/store/<path>                        one object of the store, whole
    GET /ecco/ic/<collection>/r/<start>-<end>/store/<path>        bytes [start, end) of it
    GET /ecco/ic/<collection>/r/<start>-<end>/file/<name>.nc      bytes [start, end) of a granule
    GET /ecco/ic/<collection>/column/<nk>x<cj>x<ci>/<jj>/<ii>/<ref>,<ref>,...
        <ref> = <name>.nc@<offset>+<length>: one chunk of a granule, holding
        a (nk, cj, ci) block of float32, numcodecs shuffle then zlib. Answers
        with the nk values of cell (jj, ii) from each chunk, little-endian
        float32, NaN on the fill value, refs in order. A click time series
        moves 100 bytes a day to the browser instead of a 2 MB chunk.

The byte range is in the path, not a Range header, so CloudFront caches each
range as its own object. A range is at most MAX_RANGE bytes: a Lambda response
is capped at 6 MB, and base64 adds a third.

Auth: the viewer's own Earthdata token, sent as X-EDL-Token. Nothing secret
is stored here. The CloudFront edge function only checks the token's shape;
the archive is the real check. Only the four ECCO collections below can be
read, and in each only the store's own prefix and its .nc files.

Two ways to read, picked by where this runs:
  * In AWS (us-west-2, the data's region): trade the token at the archive's
    /s3credentials endpoint for temporary S3 credentials and GetObject. The
    store's own files are read this way too: over https, the archive's
    in-region redirect to the public bucket came back "lacked the necessary
    privileges", and the redirect to a presigned URL fails about one request
    in eight with AccessDenied.
  * Anywhere else (tools/dev_server.py on a laptop): follow the archive's
    redirect to a signed URL and read from that.
If the credentials path fails for a reason other than a bad token, the
redirect path is tried as a fallback.
"""
import base64
import json
import math
import os
import re
import struct
import threading
import time
import urllib.error
import urllib.request
import zlib
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from urllib.parse import parse_qs, urlparse

ARCHIVE = "https://archive.podaac.earthdata.nasa.gov/podaac-ops-cumulus-"
COLLECTIONS = ("ECCO_L4_TEMP_SALINITY_05DEG_DAILY_V4R4", "ECCO_L4_OCEAN_VEL_05DEG_DAILY_V4R4",
               "ECCO_L4_OBP_05DEG_DAILY_V4R4B", "ECCO_L4_SSH_05DEG_DAILY_V4R4B")
MAX_RANGE = 4 << 20
MAX_REFS = 32
FILL = 1e30                         # _FillValue is 9.97e36: land, or below the sea floor

_COLL = "(" + "|".join(COLLECTIONS) + ")"
ROUTE_RE = re.compile(rf"^/ecco/ic/{_COLL}/(?:r/(\d+)-(\d+)/)?(store|file)/(.+)$")
COLUMN_RE = re.compile(rf"^/ecco/ic/{_COLL}/column/(\d{{1,3}})x(\d{{1,4}})x(\d{{1,4}})/(\d{{1,4}})/(\d{{1,4}})/(.+)$")
# icechunk object names: repo, snapshots/<id>, manifests/<id>, chunks/<id>, refs/..., config.yaml
STORE_PATH_RE = re.compile(r"^(?:[A-Za-z0-9_.-]+/)*[A-Za-z0-9_.-]+$")
FILE_RE = re.compile(r"^[A-Za-z0-9_.-]+\.nc$")
REF_RE = re.compile(r"^([A-Za-z0-9_.-]+\.nc)@(\d{1,12})\+(\d{1,9})$")
IN_AWS = bool(os.environ.get("AWS_LAMBDA_FUNCTION_NAME"))

_lock = threading.Lock()


class TokenRejected(Exception):
    pass


class NotFound(Exception):
    pass


# ---------- in-region: temporary S3 credentials ----------
# Cached per (token, archive host) until five minutes before they expire,
# so a warm container exchanges a token once an hour, not once per read.
_s3 = {}


def _s3_client(token, host):
    now = time.time()
    with _lock:
        hit = _s3.get((token, host))
        if hit and hit[1] > now:
            return hit[0]
    req = urllib.request.Request(f"https://{host}/s3credentials",
                                 headers={"Authorization": f"Bearer {token}"})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            c = json.load(r)
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            raise TokenRejected() from e
        raise   # a bad token gets a 500 here; the redirect fallback then reports it as 401
    import boto3  # in the Lambda runtime; not needed for the redirect path
    client = boto3.client("s3", region_name="us-west-2",
                          aws_access_key_id=c["accessKeyId"],
                          aws_secret_access_key=c["secretAccessKey"],
                          aws_session_token=c["sessionToken"])
    exp = datetime.fromisoformat(c["expiration"]).timestamp()
    with _lock:
        if len(_s3) > 500:
            _s3.clear()
        _s3[(token, host)] = (client, min(exp, now + 3600) - 300)
    return client


def _read_s3(token, url, rng):
    u = urlparse(url)
    bucket, key = u.path.lstrip("/").split("/", 1)
    kw = {"Range": f"bytes={rng[0]}-{rng[1] - 1}"} if rng else {}
    try:
        obj = _s3_client(token, u.netloc).get_object(Bucket=bucket, Key=key, **kw)
    except Exception as e:
        if getattr(e, "response", {}).get("Error", {}).get("Code") in ("NoSuchKey", "404"):
            raise NotFound() from e
        raise
    return obj["Body"].read()


# ---------- out of region: the archive's redirect ----------
# The archive answers each file with a 303 to a signed URL. Keep it per
# (token, file) so every read of a granule reuses one redirect, and a token
# is never let in on a URL that a different token unlocked.
_signed = {}


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


_opener = urllib.request.build_opener(_NoRedirect)


def _signed_url(token, url):
    now = time.time()
    with _lock:
        hit = _signed.get((token, url))
        if hit and hit[1] > now:
            return hit[0]
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}"})
    try:
        _opener.open(req, timeout=20)
        raise RuntimeError("archive did not redirect")
    except urllib.error.HTTPError as e:
        if e.code == 401:
            raise TokenRejected() from e
        if e.code == 404:
            raise NotFound() from e
        if e.code not in (301, 302, 303, 307):
            raise
        loc = e.headers["Location"]
    exp = float(parse_qs(urlparse(loc).query).get("Expires", [now + 600])[0])
    with _lock:
        if len(_signed) > 5000:
            _signed.clear()
        _signed[(token, url)] = (loc, min(exp, now + 3000) - 60)
    return loc


def _read_redirect(token, url, rng):
    signed = _signed_url(token, url)
    # the signed URL carries its own auth; S3 rejects an extra Authorization header
    headers = {"Range": f"bytes={rng[0]}-{rng[1] - 1}"} if rng else {}
    try:
        with urllib.request.urlopen(urllib.request.Request(signed, headers=headers), timeout=20) as r:
            return r.read()
    except urllib.error.HTTPError as e:
        with _lock:
            _signed.pop((token, url), None)
        if e.code == 401:   # a bad token is redirected to the login page, which says 401
            raise TokenRejected() from e
        if e.code == 404:
            raise NotFound() from e
        why = " ".join(re.findall(r"<(?:Code|Message)>([^<]+)</", e.read().decode("utf-8", "replace")))
        e.msg = f"{e.msg} from {urlparse(signed).netloc}" + (f": {why}" if why else "")
        raise


def _read(token, url, rng):
    """Bytes of url (a byte range of it), trying the in-region path first."""
    readers = [_read_s3, _read_redirect] if IN_AWS else [_read_redirect]
    errors = []
    for read in readers:
        for attempt in range(2):
            try:
                return read(token, url, rng)
            except (TokenRejected, NotFound):
                raise
            except Exception as e:  # throttling, timeouts, resets, the AccessDenied above
                errors.append(f"{read.__name__}: {type(e).__name__}: {str(e)[:300]}")
                time.sleep(0.3 * (attempt + 1))
    raise RuntimeError(" | ".join(errors))


# ---------- time series: one cell out of each chunk ----------
def _cell(raw, nk, cj, ci, jj, ii):
    """The nk values of cell (jj, ii) of a (nk, cj, ci) float32 block: inflate,
    then pick each float's 4 bytes out of the 4 shuffled byte planes."""
    data = zlib.decompress(raw)
    n = nk * cj * ci
    if len(data) != 4 * n:
        raise ValueError(f"chunk holds {len(data)} bytes, expected {4 * n}")
    out = []
    for k in range(nk):
        e = (k * cj + jj) * ci + ii
        x = struct.unpack("<f", bytes((data[e], data[n + e], data[2 * n + e], data[3 * n + e])))[0]
        out.append(float("nan") if not math.isfinite(x) or x > FILL else x)
    return struct.pack(f"<{nk}f", *out)


# ---------- handler ----------
def _json(status, msg):
    return {"statusCode": status,
            "headers": {"Content-Type": "application/json", "Cache-Control": "no-store"},
            "body": json.dumps({"error": msg})}


def _bytes(body, cache):
    return {"statusCode": 200, "isBase64Encoded": True,
            "headers": {"Content-Type": "application/octet-stream", "Cache-Control": cache},
            "body": base64.b64encode(body).decode("ascii")}


IMMUTABLE = "public, max-age=604800, immutable"


def _column(token, m):
    coll, nk, cj, ci, jj, ii, refs = m.groups()
    nk, cj, ci, jj, ii = int(nk), int(cj), int(ci), int(jj), int(ii)
    if not (1 <= nk <= 100 and 1 <= cj <= 1024 and 1 <= ci <= 1024 and jj < cj and ii < ci):
        return _json(400, "bad chunk shape or cell")
    parsed = []
    for r in refs.split(","):
        rm = REF_RE.match(r)
        if not rm:
            return _json(400, f"bad ref: {r[:80]}")
        name, off, length = rm.group(1), int(rm.group(2)), int(rm.group(3))
        if length > MAX_RANGE or length < 1:
            return _json(413, f"ref over {MAX_RANGE} bytes")
        parsed.append((f"{ARCHIVE}protected/{coll}/{name}", off, length))
    if len(parsed) > MAX_REFS:
        return _json(400, f"more than {MAX_REFS} refs")

    def one(p):
        url, off, length = p
        return _cell(_read(token, url, (off, off + length)), nk, cj, ci, jj, ii)
    with ThreadPoolExecutor(max_workers=8) as ex:
        return _bytes(b"".join(ex.map(one, parsed)), IMMUTABLE)


def handler(event, context):
    path = event.get("rawPath", "")
    token = (event.get("headers") or {}).get("x-edl-token", "")
    cm = COLUMN_RE.match(path)
    m = None if cm else ROUTE_RE.match(path)
    if not (cm or m):
        return _json(400, "use /ecco/ic/<collection>/store/<path>, .../r/<start>-<end>/store/<path>, "
                          ".../r/<start>-<end>/file/<name>.nc or .../column/<nk>x<cj>x<ci>/<jj>/<ii>/<refs>")
    if not token:
        return _json(401, "send your Earthdata Login token as X-EDL-Token")
    try:
        if cm:
            return _column(token, cm)
        coll, start, end, kind, rest = m.groups()
        rng = (int(start), int(end)) if start else None
        if rng and not 0 <= rng[0] < rng[1]:
            return _json(400, "empty byte range")
        if rng and rng[1] - rng[0] > MAX_RANGE:
            return _json(413, f"byte range over {MAX_RANGE} bytes")
        if kind == "store":
            if not STORE_PATH_RE.match(rest) or ".." in rest:
                return _json(404, "not a store object")
            url = f"{ARCHIVE}public/virtual_collections/{coll}/{coll}.icechunk_v2.https/{rest}"
        else:
            if not FILE_RE.match(rest):
                return _json(404, "not an ECCO granule")
            if not rng:
                return _json(400, "granules are read by byte range only")
            url = f"{ARCHIVE}protected/{coll}/{rest}"
        # the repo file is rewritten when PO.DAAC commits; everything else is immutable once written
        mutable = kind == "store" and "/" not in rest
        return _bytes(_read(token, url, rng), "public, max-age=300" if mutable else IMMUTABLE)
    except TokenRejected:
        return _json(401, "Earthdata rejected this token (expired, or not a production URS token)")
    except NotFound:
        return _json(404, "no such object")
    except Exception as e:
        return _json(502, f"{type(e).__name__}: {str(e)[:900]}")
