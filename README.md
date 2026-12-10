# ECCO 0.5° Viewer (ecco05degree-viewer)

![ECCO V4r4 sea surface temperature, 2015-08-15, read through PO.DAAC's virtual Icechunk store](docs/figures/globe_theta.png)

[![AI-assisted: written by a human with help from AI tools](https://img.shields.io/static/v1?label=&message=AI-assisted&color=gold)](https://nasa-ammos.github.io/slim/?search=Badges)
[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue)](LICENSE)

A browser viewer for ECCO Version 4 Release 4 daily fields on the 0.5°
latitude/longitude grid, for any of the 9,497 days from 1992 to 2017. The
values are read live through **PO.DAAC's virtual Icechunk stores**, which
point into the original NetCDF files on PO.DAAC's archive. Nothing is
regridded or copied. Choosing a variable in the menu opens the store of the
collection it belongs to:

| Menu group | PO.DAAC collection | Variables | Depth |
|---|---|---|---|
| Temperature and salinity | `ECCO_L4_TEMP_SALINITY_05DEG_DAILY_V4R4` | `THETA`, `SALT` | 50 levels |
| Ocean velocity | `ECCO_L4_OCEAN_VEL_05DEG_DAILY_V4R4` | `EVEL`, `NVEL`, `WVEL`, and a horizontal speed made in the page | 50 levels |
| Sea surface height | `ECCO_L4_SSH_05DEG_DAILY_V4R4B` | `SSH`, `SSHNOIBC`, `SSHIBC` | a map a day |
| Ocean bottom pressure | `ECCO_L4_OBP_05DEG_DAILY_V4R4B` | `OBP`, `OBPGMAP` | a map a day |

**Live:** https://originaljsx.github.io/ecco05degree-viewer/ (needs an Earthdata
Login token)

The page opens each PO.DAAC store itself with icechunk-js; the proxy only
carries bytes. (This repository was `ecco-icechunk-viewer` until 2026-12-09, then `ecco05degree` for a few minutes.)

It is the same viewer as
[ecco-llc90-viewer](https://github.com/Originaljsx/ecco-llc90-viewer)
(timeline, depth, click time series, 3D depth cube), with the data path
swapped. That viewer and
[swot-vds-viewer](https://github.com/Originaljsx/swot-vds-viewer) read
through a JSON table of byte ranges: PO.DAAC's kerchunk virtual dataset for
SWOT, and one built by hand for ECCO's native grid. Here that table is
PO.DAAC's Icechunk store, opened in the browser with icechunk-js.

## Using it

1. Get an Earthdata Login token: urs.earthdata.nasa.gov → Generate Token, or
   `earthaccess.get_edl_token()["access_token"]` in Python. It has to be a
   production (not UAT) token.
2. Open the page and paste it in. It is kept in `sessionStorage` (gone when
   the tab closes) and sent only to the proxy described below.
3. Pick the variable and depth, and the day from the timeline at the bottom
   or the day slider. The left and right arrow keys step one day, up and down
   one depth level.
4. Click a cell for its value and its **time series** at the current depth.
5. Under **3D depth cube**, draw a box (or use **Box at centre**) to open
   every level under it as a 3D volume.

The view is kept in the URL (`?var=THETA&date=2015-08-15&k=0&lon=-30&lat=50&zoom=1.6`),
so any view can be shared as a link.

## The store

```
https://archive.podaac.earthdata.nasa.gov/podaac-ops-cumulus-public/virtual_collections/
  ECCO_L4_TEMP_SALINITY_05DEG_DAILY_V4R4/ECCO_L4_TEMP_SALINITY_05DEG_DAILY_V4R4.icechunk_v2.https
  ECCO_L4_TEMP_SALINITY_05DEG_DAILY_V4R4/ECCO_L4_TEMP_SALINITY_05DEG_DAILY_V4R4.icechunk_v2.s3
```

An Icechunk (spec v2) repository, one branch, `main`. Its files (`repo`,
snapshots, manifests) are public; the data are not. Every chunk of `THETA`
and `SALT` is a *virtual* chunk: a manifest entry giving a file, offset and
length in the protected archive, which needs an Earthdata login to read. The
two copies differ only in how those files are named: `https://archive.podaac…`
URLs in one, `s3://podaac-ops-cumulus-protected/…` in the other.

| Array | Shape | Chunks | Codecs |
|---|---|---|---|
| `THETA`, `SALT` | (9497, 50, 360, 720) float32 | (1, 25, 180, 360) | bytes, `numcodecs.shuffle`, `numcodecs.zlib` (level 5) |
| `time` | (9497,) int32 | (1,) | inline in the manifest |
| `latitude`, `longitude`, `Z`, `Z_bnds` | small | one chunk | virtual |

So each variable is 8 chunks a day: two halves of the water column (levels
1-25 and 26-50) × two of latitude × two of longitude. A chunk is 6.5 MB
decoded and 0.7-2.2 MB compressed (land compresses away; the north-east
quarter, mostly Eurasia, is the smallest). The codecs are the original HDF5
filters, so the bytes Icechunk returns are exactly the bytes in the NetCDF
file.

Rows run south to north (latitude -89.75 + 0.5 j) and columns west to east
from the antimeridian (longitude -179.75 + 0.5 i). `_FillValue` (9.97e36)
marks land and cells below the sea floor.

**Time.** `time` is hours since 1992-01-01T12:00 and steps 24 h, except in
three files: the first day says 18:00 and the last two 06:00 and 18:00. They
are still one day each, so the page addresses days by index (day 0 is
1992-01-01, day 9496 is 2017-12-31) rather than by that value. `time_bnds`
is 9,497 one-value virtual chunks, so reading it means 9,497 archive
requests; the page doesn't.

## How the data reaches the browser

The page opens the store itself with
[icechunk-js](https://www.npmjs.com/package/icechunk-js) (`ecco-store.js`),
the way swot-viewer opens its own store: it reads the repo file, the snapshot
and the array's manifest (about 1.1 MB), looks each chunk up, and fetches the
byte range it names. The codecs are undone in the page (inflate, then
un-shuffle the 4-byte floats).

The browser can't read the archive itself: sending an Earthdata token needs
an `Authorization` header, the browser asks permission with a CORS preflight
first, and the archive answers that with 405 (and its redirects carry no CORS
headers, not even for the public store files). So every read goes through a
small Lambda behind CloudFront, which only carries bytes:

```
browser (icechunk-js) ──X-EDL-Token──▶ CloudFront /ecco/ic/<collection>/...
                                          │  edge function: is the token JWT-shaped?
                                          ▼
                                       Lambda (proxy/handler.py: standard library + boto3)
                                          │  read the byte range with your token
                                          ▼
                                       PO.DAAC archive (S3, us-west-2)
```

| Route | Returns |
|---|---|
| `/ecco/ic/<collection>/store/<path>` | one object of the store (`repo`, `snapshots/..`, `manifests/..`) |
| `/ecco/ic/<collection>/r/<a>-<b>/store/<path>` | bytes `[a, b)` of it |
| `/ecco/ic/<collection>/r/<a>-<b>/file/<name>.nc` | bytes `[a, b)` of a granule of that collection |
| `/ecco/ic/<collection>/column/<nk>x<cj>x<ci>/<jj>/<ii>/<ref>,...` | one cell's values from each listed chunk (below) |

The byte range is in the path, not a `Range` header, so CloudFront caches
each range as its own object. A range is at most 4 MB (a Lambda response is
capped at 6 MB, and base64 adds a third); the page tells icechunk-js to merge
reads no larger than that. The proxy stores no secrets and can read only the
four ECCO collections' own prefixes; a bad token gets a 401 from the archive.

**Inside AWS** it trades your token at the archive's `/s3credentials`
endpoint for temporary S3 credentials and reads with `GetObject`, the store's
own files too. Over https from inside us-west-2, the archive redirects to
presigned S3 URLs: for the store's own files that came back "lacked the
necessary privileges", and for data files about one in eight came back
AccessDenied in swot-vds-viewer's testing. **Anywhere else**
(`tools/dev_server.py`) it follows the archive's redirect.

### The column route

A click time series needs one chunk per day, 1-2 MB each, of which it uses
25 floats. icechunk-js has no call for "where is this chunk", so the page
reads each chunk once with a fetch client that only notes the request it is
asked to make (file and byte range) and answers with nothing. It sends those
refs, `<name>.nc@<offset>+<length>`, up to 32 a request; the Lambda reads and
decodes the chunks next to the data (inflate, un-shuffle, pick the cell: the
standard library only) and returns the cell's 25 levels per day:
little-endian float32, NaN where dry. The page asks for 16 days at a time, 6
requests in parallel, and keeps all 25 levels so a depth change in the same
half of the water column redraws without reading.

## Timings

Measured from a laptop in the US through CloudFront, cache cold, with the
earlier design (the Lambda opened the store with the Python `icechunk`
library and returned whole chunks). The page now opens the store itself, which
adds a one-time ~1 MB manifest read per variable and removes the Lambda's
store opening; the numbers below haven't been re-measured:

| | |
|---|---|
| One chunk, read by the Lambda in us-west-2 | 0.07-0.4 s |
| One depth level of a new day (4 chunks, 5-7 MB) through CloudFront | 1.1 s (3.7 s on cold Lambdas) |
| ±15-day series (31 days, 2 requests) | 0.9 s |
| 1992-2017 monthly series (312 days, 20 requests) | 3.0 s |
| Depth cube, 1,800 × 1,400 km box (4 chunks new, 4 already read by the map) | 0.9 s |
| Lambda cold start (imports, token exchange, opening the store) | about 3.5 s |
| The next day at the same depth (fetched in the background) | instant |

Moving to another depth in the same half of the water column reuses chunks
already decoded (the page keeps the last 12 decoded and 24 compressed), and
the page fetches the next day at the same depth in the background.

## Kerchunk vs Icechunk

[ecco-kerchunk-viewer](https://github.com/Originaljsx/ecco-kerchunk-viewer)
and [ecco-icechunk-viewer](https://github.com/Originaljsx/ecco-icechunk-viewer)
are the same page on the same data (`ECCO_L4_TEMP_SALINITY_05DEG_DAILY_V4R4`),
with the same proxy routes and the same Lambda settings (Python 3.12, 1769 MB,
us-west-2, S3 reads in region). They differ only in how the proxy finds a
chunk's bytes:

| | Kerchunk | Icechunk |
|---|---|---|
| PO.DAAC artifact | `…_virtual_https.json`, 37 MB, 161,478 refs | `….icechunk_v2.https` / `.s3` repository |
| Lookup in the proxy | list index in a 1 MB table cut from the JSON (`tools/make_refs.py`) | `icechunk` opens the repo, reads manifests, resolves the key |
| Proxy package | `handler.py` + table, 1 MB, standard library + boto3 | `handler.py` + icechunk, zarr, numpy, 35 MB |
| Bytes read | identical: the same offset and length in the same NetCDF file (checked: `THETA` day 8627, 2,191,575 bytes either way) | |
| Updates | rebuild the table when PO.DAAC republishes the JSON | none: the proxy opens the current snapshot |

Measured 2026-10-15 through CloudFront from a laptop in the US, cache cold
(days neither path had served), requests alternating between the two:

| | Kerchunk | Icechunk |
|---|---|---|
| One chunk (1-2 MB), median of 20 | 0.70 s | 0.83 s |
| One depth level of a day (4 chunks in parallel), median of 12 | 0.78 s | 0.79 s |
| Column, 16 days, median of 10 | 0.74 s | 1.00 s |
| Monthly record series (312 days, 20 requests), Lambdas warm, median of 4 | 2.2 s | 2.3 s |
| Inside the Lambda, one chunk (billed duration), median of 10 | 0.07 s | 0.20 s |
| Cold start (init + first chunk), median of 3 | 1.7 s | 3.0 s |
| of which init (imports, loading the table) | 0.3 s | 1.5 s |

What this says:

- **The data path is the same.** Both read the same byte ranges from the same
  S3 objects, so what a viewer waits for (the archive read and the trip to
  the browser) is the same. A day's map takes about 0.8 s either way.
- **Kerchunk's lookup is cheaper per request.** A list index costs nothing;
  a read through Icechunk takes about 0.13 s longer inside the Lambda (not
  profiled further: the time is spent somewhere in icechunk's key lookup and
  its own S3 read). Through CloudFront that is 0.1-0.25 s per request,
  smaller than the network time to a browser.
- **Icechunk costs more at cold start**: importing icechunk/zarr/numpy and
  opening the repository add about 1.3 s to a new container's first request.
- **Icechunk needs no preprocessing.** The kerchunk proxy works because the
  37 MB JSON was cut down offline to a 1 MB table and shipped with the
  function; loading the full JSON would cost every cold start a 37 MB
  download and parse. The Icechunk proxy reads only the manifests it needs,
  and picks up PO.DAAC's updates on its own.

## How deck.gl draws the cells

As in ecco-llc90-viewer: MapLibre draws the basemap, and deck.gl draws the
cells inside MapLibre's WebGL context (`MapboxOverlay`, `interleaved: true`),
on the globe or in Mercator. `cell-layer.js` draws every one of the 259,200
cells as its own quad, at the cell's bounds, filled with the cell's value
from a 720 × 360 `r32float` texture sampled with `NEAREST`. A new day or
depth replaces only the texture. On this grid every outline follows from
its index, so the page computes the geometry instead of downloading it,
and the cell under a click is arithmetic. **grid lines** outlines every
0.5° cell.

The 0.5° product is ECCO's own resampling of the LLC90 model grid ("mapped to
the regular lat-lon grid from the original ECCO lat-lon-cap 90 (llc90) native
model grid"). The cells here are smaller than the model's in most places, so
neighbouring cells often repeat or blend one model value. For the model's own
cells, see ecco-llc90-viewer.

## The polar views

The **Polar** button (`?proj=arctic`; `?proj=antarctic` by link only) shows
everything poleward of 30° in polar stereographic projection. MapLibre has no
polar projection, so these are a separate deck.gl canvas with an
`OrthographicView`, as in swot-viewer and the SASSIE viewer: the same
`CellLayer`, its corners re-projected to stereographic metres (`polar.js`).
There is no basemap, only a graticule; land is the background. Click, time
series and the depth cube work as on the map.

## The 3D depth cube

The cube from ecco-llc90-viewer (cube-gl, from
[tanager-hyperspectral-viewer](https://github.com/Originaljsx/tanager-hyperspectral-viewer)),
unchanged: the box is sampled every 12 km on an azimuthal-equidistant grid,
each sample takes the value of the cell it falls in, and the volume is
rendered with composite, max-intensity, slice and depth-cut modes. Every level
of a cell lives in two chunks (levels 1-25 and 26-50), so a box reads 2
chunks per quarter of the globe it touches: 2 to 8 chunks.

## Checks

- **Values.** The page's readout for THETA at 30.75°N, 28.25°W, 5 m,
  2015-08-15 (25.574 °C) and SALT at 20.25°S, 174.75°W, 351 m, 2005-02-10
  (35.181 psu) equal zarr-python's read of the same store (25.574196,
  35.180847).
- **Column endpoint.** For 4 days at 30.25°N, 40.25°W, all 25 levels equal
  zarr-python's `THETA[8400:8404, 0:25, 240, 279]` exactly.
- Requests for keys outside `THETA`/`SALT` chunks and metadata, or for day
  9497 and later, get a 404 without touching the archive.

## Running it locally

```bash
python -m http.server 8000
```

Then open http://localhost:8000. This uses the deployed proxy, whose CORS
policy allows `http://localhost:8000`.

To run the proxy code locally too:

```bash
python tools/dev_server.py 8765
```

Then open http://localhost:8765/?proxy=local. It serves the repo and calls
`proxy/handler.py` in-process for `/ecco/ic/...`, following the archive's
redirect with your token. Standard library only.

## Deploying the proxy

A Lambda (Python 3.12, handler `handler.handler`) whose zip holds only
`proxy/handler.py`: it uses the standard library plus the `boto3` that ships
with the Lambda runtime.

```bash
cd proxy && python -m zipfile -c ../proxy.zip handler.py
aws lambda update-function-code --function-name <function> --zip-file fileb://../proxy.zip
```

It sits behind a CloudFront `/ecco/ic/*` behavior, listed before
ecco-llc90-viewer's `/ecco/*` on the same distribution: Lambda function URL
with `AWS_IAM` auth reached through an origin access control, a cache policy
keyed on `X-EDL-Token`, CORS for `https://originaljsx.github.io` and
`http://localhost:8000`, and a viewer-request function that turns away
`/ecco/*` requests without a JWT-shaped token.

## Limitations

- **Adding another collection.** `ecco-store.js` has a `DATASETS` table (one
  PO.DAAC collection per entry: chunk shape, whether it has a depth axis) and
  every variable in `index.html` names its dataset. A new collection needs an
  entry there, its variables in `VARS` (colour range, units, precision), and
  its name in the proxy's `COLLECTIONS` (`proxy/handler.py`).
- **The depth cube is on for every variable that has depth** (temperature,
  salinity, the three velocities and the horizontal speed); the two map-only
  datasets (sea surface height, bottom pressure) have no levels to stack. The
  speed is made in the page from `EVEL` and `NVEL`, in the map and in the
  cube. `WVEL` is on the top face of each grid cell, and ECCO's `Z` lists the
  cell centres.
- **One level at a time.** Each chunk holds 25 levels and a quarter of the
  globe, so a single depth level reads 25 times more data than it shows. The
  layout is ECCO's; the virtual store keeps it.
- **Lambda cold starts.** Much shorter than before (no icechunk or numpy to
  import), but the first request on a new container still exchanges the token.

## Related

- [ecco-llc90-viewer](https://github.com/Originaljsx/ecco-llc90-viewer): the
  same viewer on ECCO's native LLC90 grid, through a hand-built byte-range
  index.
- [swot-vds-viewer](https://github.com/Originaljsx/swot-vds-viewer): SWOT
  swaths through PO.DAAC's kerchunk virtual dataset.
- [ostia-viewer-secure](https://github.com/Originaljsx/ostia-viewer-secure):
  OSTIA SST from a virtual Icechunk store, with zarrita in the browser.
- [Icechunk virtual datasets](https://icechunk.io/en/stable/virtual/)

## License

[Apache 2.0](LICENSE)
