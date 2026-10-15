"""Lambda behind CloudFront /ecco/ic/*: PO.DAAC's ECCO 0.5 degree virtual
Icechunk store, read with the viewer's own Earthdata token.

    GET /ecco/ic/store/<key>
        One key of the Zarr store, as stored: zarr.json metadata, or a
        THETA/SALT chunk (THETA/c/<day>/<k half>/<lat half>/<lon half>),
        still compressed. The browser decodes it.
    GET /ecco/ic/column/<THETA|SALT>/<k half>/<j>/<i>/<day,day,...>
        One cell's 25 levels (that half of the water column) for up to 32
        days, as little-endian float32, (days, 25), NaN where dry. The chunks
        are read and decoded here, next to the data, so a click time series
        moves 100 bytes a day to the browser instead of a 2 MB chunk.

The store is PO.DAAC's virtual dataset: Icechunk manifests listing, for every
chunk, a byte range inside an original ECCO NetCDF file in the protected
archive. Icechunk resolves the key and reads that range. Nothing is copied.

Auth: the caller's Earthdata token, sent as X-EDL-Token. Nothing secret is
stored here. The CloudFront edge function only checks the token's shape;
the archive is the real check.

Two ways to read, picked by where this runs:
  * In AWS (us-west-2, the data's region): trade the token at the archive's
    /s3credentials endpoint for temporary S3 credentials and open the store's
    .s3 twin, whose virtual chunks point at s3://podaac-ops-cumulus-protected/.
    Icechunk then reads with GetObject. (Following the archive's redirect
    in-region hands out presigned S3 URLs, and about one in eight of those
    came back AccessDenied in swot-vds-viewer's testing.)
  * Anywhere else (tools/dev_server.py): open the .https store and let
    Icechunk send the token to the archive, which redirects to a signed URL.
If the S3 path fails for a reason other than a bad token, the request is
retried on the https path.
"""
import asyncio
import base64
import json
import os
import re
import threading
import time
import urllib.error
import urllib.request
import zlib
from datetime import datetime

import icechunk
import numpy as np
from zarr.core.buffer import default_buffer_prototype

COLLECTION = "ECCO_L4_TEMP_SALINITY_05DEG_DAILY_V4R4"
REPO = ("https://archive.podaac.earthdata.nasa.gov/podaac-ops-cumulus-public/"
        f"virtual_collections/{COLLECTION}/{COLLECTION}.icechunk_v2.")
PREFIX = {"https": "https://archive.podaac.earthdata.nasa.gov/podaac-ops-cumulus-protected/",
          "s3": "s3://podaac-ops-cumulus-protected/"}
S3CREDS = "https://archive.podaac.earthdata.nasa.gov/s3credentials"
IN_AWS = bool(os.environ.get("AWS_LAMBDA_FUNCTION_NAME"))

# chunk layout of THETA and SALT: (time, k, lat, lon) = (1, 25, 180, 360)
CK, CJ, CI = 25, 180, 360
FILL = 1e30                 # _FillValue is 9.97e36: land, or below the sea floor
MAX_DAYS = 32

STORE_RE = re.compile(r"^(?:(?:THETA|SALT|Z|Z_bnds|latitude|longitude|time)/)?zarr\.json$"
                      r"|^(?:THETA|SALT)/c/\d{1,4}/[01]/[01]/[01]$")
COLUMN_RE = re.compile(r"^(THETA|SALT)/([01])/(\d{1,3})/(\d{1,3})/(\d{1,4}(?:,\d{1,4}){0,31})$")
NDAYS, NJ, NI = 9497, 360, 720

_local = threading.local()        # one event loop per thread (tools/dev_server.py is threaded)
_proto = default_buffer_prototype()
_lock = threading.Lock()
_storage = {}                     # https mode: (storage, config), token-independent
_stores = {}                      # (token, mode) -> (store, expiry)


class TokenRejected(Exception):
    pass


def _s3_credentials(token):
    req = urllib.request.Request(S3CREDS, headers={"Authorization": f"Bearer {token}"})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            raise TokenRejected() from e
        raise   # a bad token gets a 500 here; the https fallback then reports it as 401


def _open(token, mode):
    now = time.time()
    prefix = PREFIX[mode]
    if mode == "s3":
        # In region, the store's own files are read from S3 as well, with the
        # same temporary credentials: over https, the archive's in-region
        # redirect to the public bucket came back "lacked the necessary
        # privileges", and the bucket allows no anonymous reads.
        c = _s3_credentials(token)
        expires = datetime.fromisoformat(c["expiration"])
        keys = dict(access_key_id=c["accessKeyId"], secret_access_key=c["secretAccessKey"],
                    session_token=c["sessionToken"], expires_after=expires)
        storage = icechunk.s3_storage(bucket="podaac-ops-cumulus-public", region="us-west-2",
                                      prefix=f"virtual_collections/{COLLECTION}/{COLLECTION}.icechunk_v2.s3",
                                      **keys)
        config = icechunk.Repository.fetch_config(storage)
        config.set_virtual_chunk_container(
            icechunk.VirtualChunkContainer(prefix, icechunk.s3_store(region="us-west-2")))
        creds = icechunk.containers_credentials({prefix: icechunk.s3_static_credentials(**keys)})
        expiry = min(expires.timestamp(), now + 3600) - 300
    else:
        # the store's files are public: fetch them anonymously, once per container
        with _lock:
            cached = _storage.get(mode)
        if cached is None:
            storage = icechunk.http_storage(REPO + mode)
            cached = (storage, icechunk.Repository.fetch_config(storage))
            with _lock:
                _storage[mode] = cached
        storage, config = cached
        config.set_virtual_chunk_container(icechunk.VirtualChunkContainer(
            prefix, icechunk.http_store(headers={"Authorization": f"Bearer {token}"})))
        creds = {prefix: icechunk.credentials.HttpAccess}
        expiry = now + 12 * 3600
    repo = icechunk.Repository.open(storage, config=config, authorize_virtual_chunk_access=creds)
    return repo.readonly_session("main").store, expiry


def _store(token, mode):
    now = time.time()
    with _lock:
        hit = _stores.get((token, mode))
        if hit and hit[1] > now:
            return hit[0]
    store, expiry = _open(token, mode)
    with _lock:
        if len(_stores) > 40:
            _stores.clear()
        _stores[(token, mode)] = (store, expiry)
    return store


def _get_many(token, mode, keys):
    store = _store(token, mode)

    async def run():
        return await asyncio.gather(*(store.get(k, prototype=_proto) for k in keys))
    if not hasattr(_local, "loop"):
        _local.loop = asyncio.new_event_loop()
    bufs = _local.loop.run_until_complete(run())
    return [None if b is None else bytes(b.to_bytes()) for b in bufs]


def _read(token, keys):
    """Raw stored bytes of each key, and which path read them, trying the
    in-region path first."""
    modes = ["s3", "https"] if IN_AWS else ["https"]
    errors = []
    for mode in modes:
        for attempt in range(2):
            try:
                return _get_many(token, mode, keys), mode
            except TokenRejected:
                raise
            except Exception as e:      # throttling, timeouts, an archive hiccup
                msg = str(e)
                if "401" in msg or "lacked valid authentication" in msg:
                    with _lock:
                        _stores.pop((token, mode), None)
                    raise TokenRejected() from e
                errors.append(f"{mode}: {type(e).__name__}: {msg[:300]}")
                with _lock:                     # reopen from scratch next time
                    _stores.pop((token, mode), None)
                    _storage.pop(mode, None)
                time.sleep(0.3 * (attempt + 1))
    raise RuntimeError(" | ".join(errors))


def _column(raw, j, i):
    """25 levels of cell (j, i) from one compressed chunk: inflate, then pick
    each float's 4 bytes out of the 4 shuffled byte planes."""
    planes = np.frombuffer(zlib.decompress(raw), np.uint8).reshape(4, -1)
    e = (np.arange(CK) * CJ + j) * CI + i
    col = np.ascontiguousarray(planes[:, e].T).view("<f4").ravel()
    return np.where(col > FILL, np.nan, col).astype("<f4")


def _bytes(body, mode):
    return {"statusCode": 200, "isBase64Encoded": True,
            "headers": {"Content-Type": "application/octet-stream", "X-Read-Path": mode,
                        "Cache-Control": "public, max-age=604800, immutable"},
            "body": base64.b64encode(body).decode("ascii")}


def _json(status, msg):
    return {"statusCode": status,
            "headers": {"Content-Type": "application/json", "Cache-Control": "no-store"},
            "body": json.dumps({"error": msg})}


def handler(event, context):
    path = event.get("rawPath", "")
    m = re.match(r"^/ecco/ic/(store|column)/(.+)$", path)
    if not m:
        return _json(400, "use /ecco/ic/store/<key> or /ecco/ic/column/<var>/<k half>/<j>/<i>/<days>")
    kind, rest = m.groups()
    token = (event.get("headers") or {}).get("x-edl-token", "")
    if not token:
        return _json(401, "send your Earthdata Login token as X-EDL-Token")
    try:
        if kind == "store":
            if not STORE_RE.match(rest):
                return _json(404, f"not served: {rest}")
            day = re.match(r"^\w+/c/(\d+)/", rest)
            if day and int(day.group(1)) >= NDAYS:
                return _json(404, f"no day {day.group(1)}")
            (body,), mode = _read(token, [rest])
            if body is None:
                return {"statusCode": 404, "headers": {"Cache-Control": "no-store"}, "body": ""}
            return _bytes(body, mode)
        cm = COLUMN_RE.match(rest)
        if not cm:
            return _json(404, f"use column/<THETA|SALT>/<0|1>/<j>/<i>/<day,day,...> (up to {MAX_DAYS} days)")
        var, kh, j, i, days = cm.group(1), int(cm.group(2)), int(cm.group(3)), int(cm.group(4)), \
            [int(d) for d in cm.group(5).split(",")]
        if j >= NJ or i >= NI or max(days) >= NDAYS:
            return _json(404, "cell or day out of range")
        keys = [f"{var}/c/{d}/{kh}/{j // CJ}/{i // CI}" for d in days]
        raws, mode = _read(token, keys)
        out = np.full((len(days), CK), np.nan, "<f4")
        for n, raw in enumerate(raws):
            if raw is not None:
                out[n] = _column(raw, j % CJ, i % CI)
        return _bytes(out.tobytes(), mode)
    except TokenRejected:
        return _json(401, "Earthdata rejected this token (expired, or not a production URS token)")
    except Exception as e:
        return _json(502, f"{type(e).__name__}: {str(e)[:900]}")
