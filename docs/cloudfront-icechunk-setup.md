# Serving Icechunk to a browser with CloudFront

How Jacob Spier's `swot-viewer` and `ecco05degree-viewer` viewers get Icechunk data
into a web page, written for Ian Fenty and for whichever AI agent (Claude Code
or similar) he hands it to. Everything here was read back from the working
AWS setup on 2026-12-09; account ids, bucket names and distribution ids are
replaced by `<PLACEHOLDERS>`. No credentials are in this file.

There are **two patterns**, and which one you need depends on who can read the
data:

| | Pattern A: your own store in S3 | Pattern B: someone else's store, behind a login |
|---|---|---|
| Example | `swot-viewer`: AVISO SWOT L3 written into an Icechunk repo in S3 | `ecco05degree-viewer`: PO.DAAC's *virtual* Icechunk stores for ECCO (and SWOT L2) |
| Data lives | in your bucket, as Icechunk chunks | in PO.DAAC's archive; the store only holds byte-range references |
| Who may read | anyone (public, read-only) | anyone with an Earthdata Login token |
| In front of it | CloudFront with an S3 origin | CloudFront with Lambda origins |
| Browser opens the store with | icechunk-js, straight from CloudFront | icechunk-js, through the Lambda |

If you want to publish an ECCO Icechunk store of your own, you want Pattern A.
If you want to look at PO.DAAC's existing virtual stores in a browser, Pattern B
is already built (and public): <https://github.com/Originaljsx/ecco05degree-viewer>,
live at <https://originaljsx.github.io/ecco05degree-viewer/>.

---

## For the agent reading this

You can follow this without any other context. Before touching AWS, ask the
human for: the bucket name and region, the prefix of the Icechunk repo in it,
which AWS account/profile to use, and whether the data may be public. Do the
steps in order, run each check, and report the result of each. Prefer
short-lived credentials, and don't write secrets into files that get
committed. Two things are easy to get wrong and are marked **(gotcha)** below:
a missing object must be a 404 not a 403, and the small `repo` file must not
be cached for a year.

---

## Pattern A: your own Icechunk store in S3, public over HTTPS

### What a browser needs

- HTTPS `GET`/`HEAD` with **byte-range requests** (the `Range` header).
- **CORS**: any origin, and the response headers `Content-Range`,
  `Content-Length`, `Accept-Ranges`, `ETag` exposed to the page.
- A missing object must answer **404, not 403**. Icechunk looks for files that
  may not exist; a 403 is treated as an error. This is why CloudFront is also
  given `s3:ListBucket` (without it S3 answers 403 for a missing key).

### Settings

| part | setting |
|---|---|
| bucket | private: all four "block public access" settings on, **no bucket CORS** (CloudFront adds the CORS headers) |
| origin access | Origin Access Control, type S3, SigV4, "always sign" |
| bucket policy | `s3:GetObject` and `s3:ListBucket` for `cloudfront.amazonaws.com`, limited to this one distribution |
| distribution | one S3 origin (the regional endpoint `<BUCKET>.s3.<REGION>.amazonaws.com`), HTTP/2 + HTTP/3, IPv6 on, price class 100, the default `*.cloudfront.net` certificate, no WAF, no functions |
| every behavior | redirect HTTP to HTTPS; methods `GET`, `HEAD`, `OPTIONS` (all cached); compression on; origin request policy **Managed-CORS-S3Origin** (`88a5eaf4-2fd4-4709-b370-b4c650ea3fcf`) |
| default behavior | cache policy **Managed-CachingOptimized** (`658327ea-f89d-4fab-a63d-7e88639e58f6`); response headers policy `<CORS_POLICY_ID>` (below) |
| `zarr/*.icechunk/chunks/*`, `.../manifests/*`, `.../snapshots/*` | cache policy `<IMMUTABLE_CACHE_POLICY_ID>` (min = default = max TTL one year); response headers policy `<CORS_IMMUTABLE_POLICY_ID>` (the same CORS plus `Cache-Control: public, max-age=31536000, immutable`) |

**Why two kinds of behavior.** Icechunk never rewrites a file under `chunks/`,
`manifests/` or `snapshots/`, so those can be cached for a year, in CloudFront
and in browsers. The small `repo` file (branches and tags) changes with every
commit, so it stays on the default behavior (one day). The path patterns
assume the repo sits under `zarr/` in the bucket; change the three
`PathPattern` values if yours doesn't.

### The policy files

`origin-access-control.json`:

```json
{
  "Name": "icechunk-oac",
  "Description": "CloudFront read access to the icechunk bucket",
  "SigningProtocol": "sigv4",
  "SigningBehavior": "always",
  "OriginAccessControlOriginType": "s3"
}
```

`response-headers-cors.json`:

```json
{
  "Comment": "CORS for browser zarr reads (Range + exposed headers)",
  "Name": "icechunk-cors",
  "CorsConfig": {
    "AccessControlAllowOrigins": { "Quantity": 1, "Items": ["*"] },
    "AccessControlAllowHeaders": { "Quantity": 1, "Items": ["*"] },
    "AccessControlAllowMethods": { "Quantity": 2, "Items": ["GET", "HEAD"] },
    "AccessControlAllowCredentials": false,
    "AccessControlExposeHeaders": {
      "Quantity": 4,
      "Items": ["Content-Range", "Content-Length", "Accept-Ranges", "ETag"]
    },
    "OriginOverride": true
  }
}
```

`response-headers-cors-immutable.json` is the same, with a different `Name`
and this added next to `CorsConfig`:

```json
  "CustomHeadersConfig": {
    "Quantity": 1,
    "Items": [{ "Header": "Cache-Control", "Value": "public, max-age=31536000, immutable", "Override": true }]
  }
```

`cache-policy-immutable-1y.json`:

```json
{
  "Comment": "Icechunk immutable objects: cache 1 year",
  "Name": "icechunk-immutable-1y",
  "DefaultTTL": 31536000, "MaxTTL": 31536000, "MinTTL": 31536000,
  "ParametersInCacheKeyAndForwardedToOrigin": {
    "EnableAcceptEncodingGzip": true,
    "EnableAcceptEncodingBrotli": true,
    "HeadersConfig": { "HeaderBehavior": "none" },
    "CookiesConfig": { "CookieBehavior": "none" },
    "QueryStringsConfig": { "QueryStringBehavior": "none" }
  }
}
```

`bucket-policy.json` (if the bucket already has a policy, add the two
statements to it instead of replacing it):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowCloudFrontOACGet",
      "Effect": "Allow",
      "Principal": { "Service": "cloudfront.amazonaws.com" },
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::<BUCKET>/*",
      "Condition": { "StringEquals": { "AWS:SourceArn": "arn:aws:cloudfront::<ACCOUNT_ID>:distribution/<DISTRIBUTION_ID>" } }
    },
    {
      "Sid": "AllowCloudFrontOACList",
      "Effect": "Allow",
      "Principal": { "Service": "cloudfront.amazonaws.com" },
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::<BUCKET>",
      "Condition": { "StringEquals": { "AWS:SourceArn": "arn:aws:cloudfront::<ACCOUNT_ID>:distribution/<DISTRIBUTION_ID>" } }
    }
  ]
}
```

`distribution.json`. The three immutable behaviors are identical apart from
`PathPattern`, so one is written out; repeat it for `manifests/*` and
`snapshots/*`:

```json
{
  "CallerReference": "<ANY_UNIQUE_STRING>",
  "Comment": "Icechunk store for a browser viewer",
  "Enabled": true,
  "PriceClass": "PriceClass_100",
  "HttpVersion": "http2and3",
  "IsIPV6Enabled": true,
  "Aliases": { "Quantity": 0 },
  "Origins": {
    "Quantity": 1,
    "Items": [{
      "Id": "s3-store",
      "DomainName": "<BUCKET>.s3.<REGION>.amazonaws.com",
      "S3OriginConfig": { "OriginAccessIdentity": "" },
      "OriginAccessControlId": "<OAC_ID>"
    }]
  },
  "DefaultCacheBehavior": {
    "TargetOriginId": "s3-store",
    "ViewerProtocolPolicy": "redirect-to-https",
    "AllowedMethods": {
      "Quantity": 3, "Items": ["HEAD", "GET", "OPTIONS"],
      "CachedMethods": { "Quantity": 3, "Items": ["HEAD", "GET", "OPTIONS"] }
    },
    "Compress": true,
    "CachePolicyId": "658327ea-f89d-4fab-a63d-7e88639e58f6",
    "OriginRequestPolicyId": "88a5eaf4-2fd4-4709-b370-b4c650ea3fcf",
    "ResponseHeadersPolicyId": "<CORS_POLICY_ID>"
  },
  "CacheBehaviors": {
    "Quantity": 3,
    "Items": [{
      "PathPattern": "zarr/*.icechunk/chunks/*",
      "TargetOriginId": "s3-store",
      "ViewerProtocolPolicy": "redirect-to-https",
      "AllowedMethods": {
        "Quantity": 3, "Items": ["HEAD", "GET", "OPTIONS"],
        "CachedMethods": { "Quantity": 3, "Items": ["HEAD", "GET", "OPTIONS"] }
      },
      "Compress": true,
      "CachePolicyId": "<IMMUTABLE_CACHE_POLICY_ID>",
      "OriginRequestPolicyId": "88a5eaf4-2fd4-4709-b370-b4c650ea3fcf",
      "ResponseHeadersPolicyId": "<CORS_IMMUTABLE_POLICY_ID>"
    }]
  },
  "ViewerCertificate": { "CloudFrontDefaultCertificate": true },
  "Restrictions": { "GeoRestriction": { "RestrictionType": "none", "Quantity": 0 } },
  "Logging": { "Enabled": false, "IncludeCookies": false, "Bucket": "", "Prefix": "" }
}
```

(The `Items` above shows one behavior; the real file has all three.) The
working setup also writes standard access logs to a separate private bucket
(prefix `swot-l3/`); that is optional.

### Creating it

Each command prints an `Id`; put it where its placeholder appears in the
next file.

```bash
# 1. Origin Access Control -> <OAC_ID>
aws cloudfront create-origin-access-control \
    --origin-access-control-config file://origin-access-control.json --query OriginAccessControl.Id

# 2. the two response headers policies and the cache policy
aws cloudfront create-response-headers-policy \
    --response-headers-policy-config file://response-headers-cors.json --query ResponseHeadersPolicy.Id            # <CORS_POLICY_ID>
aws cloudfront create-response-headers-policy \
    --response-headers-policy-config file://response-headers-cors-immutable.json --query ResponseHeadersPolicy.Id  # <CORS_IMMUTABLE_POLICY_ID>
aws cloudfront create-cache-policy \
    --cache-policy-config file://cache-policy-immutable-1y.json --query CachePolicy.Id                             # <IMMUTABLE_CACHE_POLICY_ID>

# 3. the distribution (fill the placeholders in distribution.json first)
aws cloudfront create-distribution --distribution-config file://distribution.json \
    --query 'Distribution.[Id,DomainName]'                                                                         # <DISTRIBUTION_ID>, the public host

# 4. let that distribution read the bucket (fill bucket-policy.json first)
aws s3api put-bucket-policy --bucket <BUCKET> --policy file://bucket-policy.json
```

> Honesty note: these files are exports of the working setup with names
> replaced. The create commands were **not** re-run from these exact files, so
> treat them as the recipe and check every result. `aws cloudfront
> get-distribution-config --id <ID>` on the original gives the authoritative
> version.

### Checking it

```bash
U=https://<public host>/zarr/<NAME>.icechunk

# CORS and ranges on the repo file: expect 206, access-control-allow-origin: *,
# and content-range listed in access-control-expose-headers
curl -s -o /dev/null -D - -H 'Origin: https://example.org' -H 'Range: bytes=0-99' $U/repo \
  | grep -i -E '^HTTP|access-control|content-range'

# a missing object must be 404, not 403   (gotcha)
curl -s -o /dev/null -w '%{http_code}\n' $U/does-not-exist

# Python can open it with no AWS credentials at all
python -c "import icechunk; r = icechunk.Repository.open(icechunk.http_storage('$U')); print(r.list_branches())"
```

### After every write to the store

**Invalidate the `repo` file**, or readers keep the old list of branches and
tags for up to a day **(gotcha)**:

```bash
aws cloudfront create-invalidation --distribution-id <DISTRIBUTION_ID> --paths '/zarr/<NAME>.icechunk/repo'
```

(Snapshots, manifests and chunks are new files on every commit, so they need
nothing.)

### Writing the store

`swot-viewer`'s store is written by a pipeline that streams AVISO NetCDF
passes straight into an Icechunk repo in S3 (`icechunk.s3_storage(bucket=...,
prefix=..., region=..., from_env=True)`), commits every few passes so a rerun
resumes, and tags each finished cycle. Choices that made browser reads fast:

- **One shard per pass**, with small inner chunks (512 lines) and the
  array indexed `[pass, cycle, line, pixel]`. A viewer reads exactly the
  inner chunks on screen; icechunk-js merges neighbouring byte ranges into one
  request.
- **Map levels in the same repo** (`ov2` ... `ov128`, block means of the native
  arrays), so zoomed-out views read small arrays instead of the full data.
- The **native values and attributes are kept exactly** (same packed integers,
  `scale_factor`, `_FillValue`), and the viewer unpacks them.
- A **pass index** (small arrays, one chunk each) so the page can list what
  exists without listing S3 (Icechunk object names are hashes; never list the
  bucket).
- A JSON **catalog** and a short reading guide published next to the store
  for agents.

The result for SWOT: about 1.6 TB for ten cycles (the full science phase is
about 8.7 TB), served at
`https://d1ef9node0gwi2.cloudfront.net/zarr/SWOT_L3_LR_SSH_Unsmoothed_v3.icechunk`
(public, read-only).

### Reading it

Python (no credentials):

```python
import icechunk, zarr
URL = "https://<public host>/zarr/<NAME>.icechunk"
repo = icechunk.Repository.open(icechunk.http_storage(URL))
root = zarr.open_group(repo.readonly_session(branch="main").store, mode="r")
```

Browser, as `swot-viewer` does it (it uses icechunk-js 0.6.0; the PO.DAAC
spec-v2 stores were read with icechunk-js 0.7.1, so use a current release for
those):

```js
import * as zarr from 'https://esm.sh/zarrita@0.7.5'
import { IcechunkStore } from 'https://esm.sh/icechunk-js@0.6.0'

// merge neighbouring byte ranges of one file into one request
const store = await IcechunkStore.open(URL, { withRangeCoalescing: zarr.withRangeCoalescing })
const root = zarr.root(store)
const a = await zarr.open.v3(root.resolve('ssha_unfiltered'), { kind: 'array' })
const block = await zarr.get(a, [pass, cycle, zarr.slice(0, 512), null])
```

Rendering is deck.gl on MapLibre. **(gotcha)** If you load deck.gl from a CDN
such as esm.sh, pin every dependency in the URL
(`?deps=@deck.gl/core@9.4.0,@luma.gl/core@9.4.2,...`). With only
`@deck.gl/mapbox@9.4.0` pinned, the CDN resolved its `@deck.gl/core@~9.4.0`
dependency to 9.4.2 while the app loaded 9.4.0, and deck.gl refuses to start
with `multiple versions detected`: the page loaded nothing at all. This broke
both the SWOT and the ECCO viewer on the same day with no change on Jacob's
side (the other viewers that load deck.gl the same way are exposed to it too).

---

## Pattern B: a virtual Icechunk store whose data needs a login

PO.DAAC publishes virtual Icechunk stores for many collections, for example

```
https://archive.podaac.earthdata.nasa.gov/podaac-ops-cumulus-public/virtual_collections/
  ECCO_L4_TEMP_SALINITY_05DEG_DAILY_V4R4/ECCO_L4_TEMP_SALINITY_05DEG_DAILY_V4R4.icechunk_v2.https
  ECCO_L4_OCEAN_VEL_05DEG_DAILY_V4R4/...        ECCO_L4_SSH_05DEG_DAILY_V4R4B/...
  ECCO_L4_OBP_05DEG_DAILY_V4R4B/...             SWOT_L2_LR_SSH_EXPERT_D/...
```

(`.https` and `.s3` twins; the files of the store itself are public, but every
chunk is a reference to a byte range in a NetCDF file in the **protected**
archive, which needs an Earthdata Login token.) Tutorial:
<https://podaac.github.io/tutorials/quarto_text/UsingVirtualDatasets.html>.

### Why a browser can't just open it

1. Sending a token needs an `Authorization` header, so the browser sends a CORS
   preflight first, and the archive answers it with **405**.
2. The archive's redirects to signed URLs carry **no CORS headers**, not even
   for the public store files.

So a small relay is needed. It holds **no secrets**: it forwards the user's own
token, and the archive does the real check.

### Architecture

```
browser (icechunk-js) --X-EDL-Token--> CloudFront /ecco/ic/<collection>/...
                                          | viewer-request function: is the token JWT-shaped? (answers OPTIONS at the edge)
                                          v
                                       Lambda function URL (AWS_IAM, reached only through CloudFront OAC)
                                          | read the byte range with the user's token
                                          v
                                       PO.DAAC archive (S3, us-west-2)
```

- **Lambda** (`proxy/handler.py` in the repo, Python 3.12, standard library +
  the `boto3` that ships with Lambda, 4.9 KB, 1769 MB, 28 s). Routes:

  | route | returns |
  |---|---|
  | `/ecco/ic/<collection>/store/<path>` | one object of the store (`repo`, `snapshots/..`, `manifests/..`) |
  | `/ecco/ic/<collection>/r/<a>-<b>/store/<path>` | bytes `[a, b)` of it |
  | `/ecco/ic/<collection>/r/<a>-<b>/file/<name>.nc` | bytes `[a, b)` of a granule |
  | `/ecco/ic/<collection>/column/<nk>x<cj>x<ci>/<jj>/<ii>/<ref>,...` | one cell's values out of each listed chunk (for time series) |

- **The byte range is in the URL path, not a `Range` header**, so CloudFront
  caches every range as its own object (a `Range`-header design either skips
  the cache or makes the origin fetch whole 70 MB files). A range is at most
  4 MB: a Lambda response is capped at 6 MB and base64 adds a third.
- **icechunk-js is given two hooks** instead of URLs: a `storage` object whose
  `getObject(path, range)` calls the `store` routes, and a `fetchClient` that
  turns each virtual-chunk read (a ranged request to the archive URL) into a
  `file` route call. See `ecco-store.js`. Reads are merged up to 4 MB
  (`coalesce: { maxBytes: 4 << 20 }`).
- **In AWS** the Lambda trades the token at the archive's `/s3credentials`
  endpoint for temporary S3 credentials (cached about an hour) and reads with
  `GetObject`, the store's own files too. **(gotcha)** Following the archive's
  redirect from inside us-west-2 hands out presigned URLs that failed about
  one request in eight with `AccessDenied`, and for the store's own files with
  "lacked the necessary privileges". Outside AWS (the local dev server) it
  follows the redirect.
- **Time series.** A click time series needs one 2 MB chunk per day, of which
  it uses 25 floats. icechunk-js has no call that returns a chunk's file and
  byte range, so the page reads the chunk once with a `fetchClient` that only
  *notes* the request it is asked to make (and answers with nothing), then sends
  `<name>.nc@<offset>+<length>` references to the `column` route. The Lambda
  inflates, un-shuffles the 4-byte floats and returns only the cell's values
  (100 bytes a day), 32 days per request.

### CloudFront settings of the proxy

One distribution, one Lambda origin per route prefix (`/ecco/ic/*`, `/swot/*`,
`/ostia/*`, ...). For each:

| part | setting |
|---|---|
| origin | the Lambda function URL (`https://<ID>.lambda-url.<REGION>.on.aws`), custom origin, with an **Origin Access Control of type `lambda`** (SigV4, always sign) |
| Lambda function URL | auth type `AWS_IAM` (so only CloudFront can call it) |
| Lambda resource policy | allow `cloudfront.amazonaws.com` to `lambda:InvokeFunctionUrl` and `lambda:InvokeFunction` with `AWS:SourceArn` = this distribution |
| behavior | HTTPS only; methods `GET`, `HEAD`, `OPTIONS`; cache policy keyed on the token header (below); origin request policy **Managed-AllViewerExceptHostHeader** (`b689b0a8-53d0-40ab-baf2-68738e2966ac`); response headers policy with CORS for the page's origin (below); a viewer-request function (below) |

Cache policy (keyed on the token, so a cached 200 always belongs to a token
the origin accepted; `DefaultTTL` 1 day, `MaxTTL` 7 days):

```json
{
  "Name": "token-keyed", "MinTTL": 0, "DefaultTTL": 86400, "MaxTTL": 604800,
  "ParametersInCacheKeyAndForwardedToOrigin": {
    "EnableAcceptEncodingGzip": true, "EnableAcceptEncodingBrotli": true,
    "HeadersConfig": { "HeaderBehavior": "whitelist", "Headers": { "Quantity": 1, "Items": ["X-EDL-Token"] } },
    "CookiesConfig": { "CookieBehavior": "none" },
    "QueryStringsConfig": { "QueryStringBehavior": "none" }
  }
}
```

Response headers policy (CORS for the viewer's origin, **not** `*`, because
the request carries a custom header; `Range` and `X-EDL-Token` must be
allowed):

```json
{
  "Name": "viewer-cors",
  "CorsConfig": {
    "AccessControlAllowOrigins": { "Quantity": 2, "Items": ["https://<you>.github.io", "http://localhost:8000"] },
    "AccessControlAllowHeaders": { "Quantity": 3, "Items": ["Content-Type", "Range", "X-EDL-Token"] },
    "AccessControlAllowMethods": { "Quantity": 3, "Items": ["GET", "HEAD", "OPTIONS"] },
    "AccessControlAllowCredentials": true,
    "AccessControlExposeHeaders": { "Quantity": 2, "Items": ["ETag", "Content-Range"] },
    "OriginOverride": true
  }
}
```

Viewer-request function (cheap gate at the edge; the archive is the real
check):

```js
function handler(event) {
  var request = event.request;
  if (request.method === 'OPTIONS') {
    // answer the CORS preflight here; the Lambda origin would reject it.
    // the response headers policy adds the CORS headers on the way out.
    return { statusCode: 204, statusDescription: 'No Content', headers: {} };
  }
  var e = request.headers['x-edl-token'];
  // an Earthdata JWT (a.b.c) or a legacy EDL-... token
  if (e && (/^[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}$/.test(e.value) ||
            /^EDL-[A-Za-z0-9+/=_-]{20,}$/.test(e.value))) {
    return request;
  }
  return { statusCode: 403, statusDescription: 'Forbidden',
           headers: { 'content-type': { value: 'application/json' } },
           body: '{"error":"missing or invalid X-EDL-Token"}' };
}
```

Order of behaviors matters: put the more specific prefix first
(`/ecco/ic/*` before `/ecco/*`).

### Updating the Lambda

```bash
cd proxy && python -m zipfile -c ../proxy.zip handler.py
aws lambda update-function-code --function-name <FUNCTION> --zip-file fileb://../proxy.zip
```

Use a token to test: <https://urs.earthdata.nasa.gov> -> Generate Token (a
production token, not UAT), or `earthaccess.get_edl_token()["access_token"]`.

---

## Making the data usable by agents (natural-language queries)

Two different things get called "ask in natural language". They need
different setup.

### Background reading

Tom Nicholas (Earthmover), **"AI-ready scientific data archives"**:
<https://www.earthmover.io/blog/ai-ready-scientific-data-archives>. Its
argument: users, human or AI, want datasets and queries, not files, so organize
the archive around datasets and chunks. Its steps, in order:

0. Put the data in scalable, addressable object storage.
1. **Index chunks, not files**: record each file's URL, byte offset and length,
   and serve queries at chunk level. Existing Zarr/Icechunk data is already
   indexed; other files can be scanned once into a dataset-level index
   ("virtual ingestion", zero-copy).
2. **Keep the dataset-level metadata with the data**: the chunk index lives in
   object storage next to the data, in an Icechunk repo (versioned,
   transactional).
3. **Catalog repos, not files**: one entry per dataset (name, description,
   tags, size, shape, last update, commit).
4. **Add agentic interfaces**: expose the catalog through an MCP server and
   agent skills.

PO.DAAC's virtual stores are steps 1 and 2 already: a chunk index (file, byte
offset, length) stored as an Icechunk repo next to, but not inside, the
NetCDFs. Jacob's SWOT store is the same idea with the data written into the
repo. Neither has steps 3 and 4 (a catalog entry and an agent interface)
beyond what is described next.

### What Jacob's SWOT store publishes for agents (a reference)

The post does not prescribe file names. This is Jacob's own convention, a small
file pair published next to the store, and it is what an agent reads first:

- `SWOT_L3_LR_SSH_Unsmoothed_v3.catalog.json`: the cycles held (pass counts,
  time ranges, tags), every array with shape, units and scale, and the current
  snapshot.
- `SWOT_L3_LR_SSH_Unsmoothed_v3.md`: a reading guide, written for people and
  agents. It says what the data look like (swaths, not a grid; which pixels are
  always empty), how to open the store, which arrays exist, and the traps (a
  place has no fixed index, so use the `footprint` array; never list the S3
  objects, their names are hashes).

Both are published by a small script after every pipeline run (uploaded as
plain files beside `<name>.icechunk`, `Cache-Control: max-age=300` so they
refresh within five minutes with no invalidation). Open them:

- Store: <https://d1ef9node0gwi2.cloudfront.net/zarr/SWOT_L3_LR_SSH_Unsmoothed_v3.icechunk>
- Catalog: <https://d1ef9node0gwi2.cloudfront.net/zarr/SWOT_L3_LR_SSH_Unsmoothed_v3.catalog.json>
- Guide: <https://d1ef9node0gwi2.cloudfront.net/zarr/SWOT_L3_LR_SSH_Unsmoothed_v3.md>
- Viewer reading that store: <https://originaljsx.github.io/swot-viewer/>

To do the same for an ECCO store of your own: write a catalog (JSON from the
repo's own metadata: arrays, shapes, units, chunks, time range, commit id), a
guide in plain Markdown (what each variable is, the time axis, the grid, the
fill value, what is cheap and what is expensive to read), and upload both next
to the repo with the cache header above.

### 1. A question box inside the viewer

swot-viewer has a "Go to" button: the visitor types "Charleston Bump, cycle
49" and a language model turns it into viewer settings (place, zoom, cycle,
variable, view). It runs in the browser: the visitor's own key (Anthropic, or
any OpenAI-compatible endpoint including a local Ollama) is kept in their
browser, nothing runs on a server, and the page checks every returned value
against what it can actually show before using it. The page gives the model a
small context (cycles available, variables, views, current map position) and
asks for settings back, not for data. The code is `ask.js` plus the "go to"
section of swot-viewer's `index.html`. (It is in the SWOT viewers; the ECCO
viewer does not have it yet, and it would need ECCO's variables, dates and
depth levels as its context.)

### 2. An agent that queries the data itself

Here the agent writes and runs Python (icechunk, zarr, xarray) against the
store and answers "mean temperature at 100 m in the Gulf Stream in July 2015".
What it needs:

- The **catalog and guide** above, so it knows what exists before reading.
- For PO.DAAC's virtual stores, **an Earthdata token** (the data are behind
  the login; the store files are public) and the virtual-chunk container set up
  with it. This is the tutorial's recipe, in Python:

  ```python
  import icechunk, zarr
  C = "ECCO_L4_TEMP_SALINITY_05DEG_DAILY_V4R4"
  B = f"https://archive.podaac.earthdata.nasa.gov/podaac-ops-cumulus-public/virtual_collections/{C}/{C}.icechunk_v2.https"
  P = "https://archive.podaac.earthdata.nasa.gov/podaac-ops-cumulus-protected/"
  cfg = icechunk.Repository.open(icechunk.http_storage(B)).config
  cfg.set_virtual_chunk_container(icechunk.VirtualChunkContainer(
      P, icechunk.http_store(headers={"Authorization": f"Bearer {TOKEN}"})))
  repo = icechunk.Repository.open(icechunk.http_storage(B), config=cfg,
      authorize_virtual_chunk_access={P: icechunk.credentials.HttpAccess})
  root = zarr.open_group(repo.readonly_session("main").store, mode="r")
  theta = root["THETA"]          # (9497 days, 50 levels, 360, 720), chunks (1, 25, 180, 360)
  ```

- **Cost warnings in the guide.** A chunk holds 25 depth levels and a quarter
  of the globe (0.7 to 2.2 MB compressed), so one level of one day costs four
  chunks and a time series costs one chunk per day. An agent that does not know
  this will happily read a whole record.
- Optionally, per the post's step 4, an **MCP server or agent skill** over the
  catalog, so an assistant can ask "what datasets exist" and "open this one"
  without a human pasting URLs. Neither of Jacob's stores has one yet.

A prompt for Ian's Claude:

> Read the guide and catalog at <the two URLs above> first, then answer my
> question by opening the store with icechunk and zarr. Before reading data,
> tell me which arrays and how many chunks you will read, and stop if it is
> more than about 200 MB. Use my Earthdata token from the environment variable
> `EDL_TOKEN`; never print it or write it to a file.

## How the visualization is made

All three viewers (swot-viewer, swot-vds-viewer, this one) draw in the
browser, straight from the stored arrays, with no tile server, no regridding
and no pre-rendered images.

- **Map and 3D engine.** MapLibre draws the basemap. deck.gl draws the data
  inside MapLibre's own WebGL context (`MapboxOverlay` with
  `interleaved: true`), so the data shares MapLibre's camera and projection,
  globe included, and sits in its layer stack rather than on a canvas above
  it.
- **A custom deck.gl layer for each kind of grid.** deck.gl has no layer for
  these grids, so each viewer defines one, around a single idea: keep **where**
  a value is and **what** it is apart, and let the GPU join them.
  - **Values** go to the GPU as a float texture (`r32float`) in the data's own
    index space, sampled with `NEAREST`, so one screen pixel shows exactly one
    data cell: nothing is blended or resampled. Missing data is a sentinel
    value the fragment shader discards (float textures do not carry NaN
    reliably), so the basemap shows through. Colormap, color range and opacity
    are uniforms, so changing them costs no re-read and no rebuild.
  - **Geometry** is a triangle mesh. For ECCO's regular 0.5 degree grid every
    cell outline follows from its index, so the page computes the quads and
    even the cell under a click is arithmetic (`cell-layer.js`). For SWOT
    swaths, whose rows bend with the orbit, the mesh vertices are the
    granule's own latitude and longitude every few lines, each vertex carrying
    its texture coordinate; the rasterizer interpolates between them, so every
    SWOT pixel is still shown at its own place (`swath-layer.js`).
  - The vertex shader uses deck.gl's own projection, so the same code draws
    Mercator and the globe; a swath that crosses the antimeridian is drawn a
    second time shifted by 360 degrees.
- **Reading.** The page opens the Icechunk store with icechunk-js and zarrita,
  fetches only the chunks in view, undoes the codecs in the browser
  (`DecompressionStream` for zlib, a small byte-unshuffle, then the CF scale
  factor and fill value), and replaces just the texture when the day, depth or
  variable changes. The next day is prefetched in the background.
- **Many swaths in one layer** (swot-viewer's cycle and day views): meshes are
  built in Web Workers, and many passes are packed into texture atlases with
  their meshes, so a whole cycle is a few draw calls instead of one layer per
  pass. Zoomed out, it reads the store's coarser **map levels** (block means
  written into the same repo); a virtual store has none, so swot-vds-viewer
  averages in the browser and is slower.
- **3D**: the same textures lift the mesh by their own values (height shown in
  swot-viewer's 3D option); ECCO's depth cube samples a box into a volume and
  renders it with a small WebGL volume renderer (cube-gl).
- **Click and time series.** A click reads the one value (or the nearest pixel
  on a swath) from the chunk already in memory. ECCO's time series needs one
  chunk per day, so a small Lambda decodes them next to the data and returns
  only the cell's values (see "Time series" above).

Where to read the code (swot-viewer's repositories are private for now, so
ask Jacob for access): `cell-layer.js` and `index.html` in this repo (regular
grid, volume), `swath-layer.js` and `swath-mesh.js` in swot-viewer (swaths).

## Lessons, in one place

1. **404 vs 403.** Give CloudFront `s3:ListBucket` or Icechunk breaks on
   objects that legitimately don't exist.
2. **Cache by immutability.** `chunks/`, `manifests/`, `snapshots/` for a year;
   `repo` for a day, and invalidate it after each write.
3. **No bucket CORS.** Let CloudFront add the CORS headers; one place to fix
   them. For the token-gated proxy use explicit origins, not `*`.
4. **Pin CDN dependencies** in the page, all of them (the deck.gl failure
   above).
5. **Ranges in the path** when a Lambda is in the middle (cacheable, and small).
6. **Lambda responses are capped at 6 MB**; base64 costs a third.
7. **In-region reads of PO.DAAC use `/s3credentials`**, not the redirect.
8. **zarrita 0.7.5 can't open fixed-length UTF-32 arrays** (PO.DAAC's SWOT
   `filename`). Read those chunks raw (zstd) instead.
9. **Chunks are the unit of cost.** ECCO's chunks hold 25 depth levels and a
   quarter of the globe, so one depth level reads 25 times more than it shows;
   a virtual store keeps the NetCDF layout. If you write your own store, choose
   the chunking for the reads you expect (see "Writing the store").

## A prompt you can give your Claude

> Read `docs/cloudfront-icechunk-setup.md` in
> <https://github.com/Originaljsx/ecco05degree-viewer>. I have an Icechunk store of
> <describe the data> at `s3://<bucket>/<prefix>.icechunk` in us-west-2 and I
> want it readable in a browser, read-only and public. Follow Pattern A: ask me
> for the account/profile, create the CloudFront distribution and policies,
> run every check in the document and show me the output, and tell me anything
> that didn't match. Don't make the bucket public, and don't write credentials
> into any file.

## Links

- This repo (ECCO 0.5 degree viewer, Pattern B, public): <https://github.com/Originaljsx/ecco05degree-viewer>
- Live viewer: <https://originaljsx.github.io/ecco05degree-viewer/> (Earthdata token needed)
- swot-viewer (Pattern A, rendering of a full Icechunk store): <https://originaljsx.github.io/swot-viewer/> (the repositories are private for now; Jacob can share them)
- Jacob's SWOT Icechunk store with its catalog and agent guide: <https://d1ef9node0gwi2.cloudfront.net/zarr/SWOT_L3_LR_SSH_Unsmoothed_v3.md>
- Tom Nicholas, "AI-ready scientific data archives": <https://www.earthmover.io/blog/ai-ready-scientific-data-archives>
- icechunk-js: <https://www.npmjs.com/package/icechunk-js>
- PO.DAAC virtual dataset tutorial: <https://podaac.github.io/tutorials/quarto_text/UsingVirtualDatasets.html>
