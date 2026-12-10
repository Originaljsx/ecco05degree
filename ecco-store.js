// PO.DAAC's virtual Icechunk stores for the ECCO 0.5 degree daily collections.
//
// Each store lists, for every Zarr chunk, a byte range inside an original
// ECCO NetCDF in the protected archive. The page opens a store with
// icechunk-js and reads chunks through it; only the transport differs from a
// store that holds its own chunks. The archive won't answer a browser (no
// CORS), so every read goes through a small Lambda behind CloudFront that
// forwards the user's Earthdata token (proxy/handler.py): the store's own
// objects through its `store` routes, the virtual chunks through its `file`
// routes, one byte range per request (the range is in the path, so
// CloudFront caches each one).
//
// A "dataset" here is one PO.DAAC collection: its variables, and the chunk
// shape the click time series needs. Choosing a variable in another dataset
// opens that dataset's store.
import { IcechunkStore, NotFoundError } from 'https://esm.sh/icechunk-js@0.7.1?deps=zarrita@0.7.5'

// chunk = the shape of one stored chunk (levels, lat, lon); depth = whether
// the arrays have a depth axis (time, k, lat, lon) or are maps (time, lat, lon)
export const DATASETS = {
  TEMP_SALINITY: { collection: 'ECCO_L4_TEMP_SALINITY_05DEG_DAILY_V4R4', depth: true, chunk: [25, 180, 360], vars: ['THETA', 'SALT'] },
  OCEAN_VEL: { collection: 'ECCO_L4_OCEAN_VEL_05DEG_DAILY_V4R4', depth: true, chunk: [25, 180, 360], vars: ['EVEL', 'NVEL', 'WVEL'] },
  SSH: { collection: 'ECCO_L4_SSH_05DEG_DAILY_V4R4B', depth: false, chunk: [1, 360, 720], vars: ['SSH', 'SSHIBC', 'SSHNOIBC'] },
  OBP: { collection: 'ECCO_L4_OBP_05DEG_DAILY_V4R4B', depth: false, chunk: [1, 360, 720], vars: ['OBP', 'OBPGMAP'] },
}

const CDN = 'https://d2kjtmclt0j806.cloudfront.net/ecco/ic'
const PROTECTED = 'https://archive.podaac.earthdata.nasa.gov/podaac-ops-cumulus-protected/'
const TOKEN_KEY = 'ecco-edl-token'
const looksLikeEDL = (t) => /^[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}$/.test(t)

let proxy = CDN, token = sessionStorage.getItem(TOKEN_KEY) || ''
export const setProxy = ({ local = false, url = null } = {}) => { proxy = local ? `${location.origin}/ecco/ic` : (url ?? CDN) }
export const hasToken = () => !!token

// ---------- transport ----------
async function get(path, signal) {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(`${proxy}/${path}`, { headers: { 'X-EDL-Token': token }, signal })
    if (r.ok) return new Uint8Array(await r.arrayBuffer())
    // 5xx / 429: Lambda cold start, throttling, an archive hiccup. Retry.
    if ((r.status >= 500 || r.status === 429) && attempt < 4) {
      await new Promise((ok) => setTimeout(ok, 500 * (attempt + 1) + Math.random() * 300))
      continue
    }
    let msg = ''
    try { msg = (await r.json()).error || '' } catch {}
    throw Object.assign(new Error(msg || `HTTP ${r.status}`), { status: r.status })
  }
}
const rangeOf = (init) => {
  const m = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get('range') ?? '')
  if (!m) throw new Error('virtual chunk read without a byte range')
  return [+m[1], +m[2] + 1]
}
// the pieces of a store icechunk-js needs: where its own objects are, and
// where a virtual chunk's bytes come from
const storageFor = (coll) => ({
  async getObject(path, range, opts) {
    try {
      return await get(range ? `${coll}/r/${range.start}-${range.end}/store/${path}` : `${coll}/store/${path}`, opts?.signal)
    } catch (e) {
      if (e.status === 404) throw new NotFoundError(path)
      throw e
    }
  },
  async exists(path, opts) {
    try { await this.getObject(path, { start: 0, end: 1 }, opts); return true }
    catch (e) { if (e instanceof NotFoundError) return false; throw e }
  },
  async *listPrefix() {},
})
const fetchClientFor = (coll) => ({
  async fetch(url, init) {
    const prefix = `${PROTECTED}${coll}/`
    if (!url.startsWith(prefix)) throw new Error(`virtual chunk outside ${coll}: ${url}`)
    const [a, b] = rangeOf(init)
    const bytes = await get(`${coll}/r/${a}-${b}/file/${url.slice(prefix.length)}`)
    return new Response(bytes, { status: 206, headers: { 'Content-Range': `bytes ${a}-${b - 1}/*` } })
  },
})

// ---------- stores ----------
const stores = new Map()      // dataset -> Promise<IcechunkStore>
export function open(ds) {
  if (!stores.has(ds)) {
    const coll = DATASETS[ds].collection
    // merged reads stay under the proxy's 4 MB per request
    const p = IcechunkStore.open(storageFor(coll), { fetchClient: fetchClientFor(coll), coalesce: { maxBytes: 4 << 20 } })
    p.catch(() => stores.delete(ds))
    stores.set(ds, p)
  }
  return stores.get(ds)
}
// one chunk as stored (still compressed): c = the chunk's coordinates after the day
export async function chunkBytes(ds, v, d, c) {
  const store = await open(ds)
  const b = await store.get(`/${v}/c/${d}/${c.join('/')}`)
  if (!b) throw Object.assign(new Error(`no chunk ${v}/${d}/${c.join('/')}`), { status: 404 })
  return b
}

// ---------- time series ----------
// A chunk's place in the archive: which file, and which bytes of it. icechunk-js
// has no call for that, so the chunk is read with a fetchClient that only
// notes the request it is asked to make and answers with nothing.
const refs = new Map()        // "ds/v/d/c" -> Promise<{ name, offset, length }>
export function chunkRef(ds, v, d, c) {
  const key = `${ds}/${v}/${d}/${c.join('/')}`
  if (!refs.has(key)) {
    const coll = DATASETS[ds].collection, prefix = `${PROTECTED}${coll}/`
    const p = (async () => {
      const store = await open(ds)
      let seen = null
      const note = { async fetch(url, init) { const [a, b] = rangeOf(init); seen = { url, a, b }; return new Response(new Uint8Array(0), { status: 206 }) } }
      try { await store.session.getChunk(`/${v}`, [d, ...c], { fetchClient: note }) } catch (e) { if (!seen) throw e }
      if (!seen?.url.startsWith(prefix)) throw new Error(`no virtual chunk for ${key}`)
      return { name: seen.url.slice(prefix.length), offset: seen.a, length: seen.b - seen.a }
    })()
    p.catch(() => refs.delete(key))
    refs.set(key, p)
  }
  return refs.get(key)
}
// the nk values of cell (j, i) (global indices in the chunk's last two dims)
// from the chunk (kh, its lat and lon chunk) of each day: Float32Array
// (days, nk), NaN on the fill value. A map variable has nk = 1. The chunks are read and decoded in the
// Lambda, next to the data, so a series moves 100 bytes a day.
export async function column(ds, v, kh, j, i, days) {
  const { collection, depth, chunk: [nk, cj, ci] } = DATASETS[ds]
  const jh = Math.floor(j / cj), ih = Math.floor(i / ci)
  const c = depth ? [kh, jh, ih] : [jh, ih]
  const rs = await Promise.all(days.map((d) => chunkRef(ds, v, d, c)))
  const list = rs.map((r) => `${r.name}@${r.offset}+${r.length}`).join(',')
  const buf = await get(`${collection}/column/${nk}x${cj}x${ci}/${j % cj}/${i % ci}/${list}`)
  return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4)
}

// ---------- sign in: the user's Earthdata Login token, nothing else ----------
// Only a real read from the archive proves a token works there: probe() reads
// one chunk (the caller picks the cheapest one the map needs anyway) and
// returns { ok } or { ok: false, status, msg }.
export const probeWith = async (fn) => {
  try { await fn(); return { ok: true } } catch (e) { return { ok: false, status: e.status ?? 0, msg: e.message } }
}
export async function ensureAuth(probe) {
  if (token && (await probe()).ok) return
  const overlay = document.createElement('div')
  overlay.style.cssText = 'position:fixed;inset:0;z-index:9999;background:#0b0e14;display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif'
  overlay.innerHTML = `<form id="tkform" style="background:#151a24;padding:28px 32px;border-radius:10px;display:flex;flex-direction:column;gap:12px;min-width:280px;max-width:380px">
    <div style="color:#dfe6f2;font-size:15px;font-weight:600">Earthdata Login token</div>
    <div style="color:#8b96a8;font-size:12px;line-height:1.5">The data is read live from PO.DAAC's archive with your token.
      Get one at urs.earthdata.nasa.gov &rarr; Generate Token, or in Python:
      <code>earthaccess.get_edl_token()["access_token"]</code>.
      It stays in this tab (sessionStorage) and goes only to the proxy.</div>
    <input id="tkinput" type="password" placeholder="eyJ0eXAiOiJKV1QiLCJvcmlnaW4..." autofocus style="padding:8px 10px;border-radius:6px;border:1px solid #2a3242;background:#0b0e14;color:#dfe6f2;font-size:14px"/>
    <button type="submit" style="padding:8px;border-radius:6px;border:0;background:#3b82f6;color:#fff;font-size:14px;cursor:pointer">Continue</button>
    <div id="tkerr" style="color:#f87171;font-size:12px;min-height:14px"></div></form>`
  document.body.appendChild(overlay)
  await new Promise((resolve) => {
    overlay.querySelector('#tkform').addEventListener('submit', async (e) => {
      e.preventDefault()
      // tolerate the usual paste shapes: quotes, a "Bearer " prefix, line breaks
      token = overlay.querySelector('#tkinput').value.trim()
        .replace(/^["']|["']$/g, '').replace(/^Bearer\s+/i, '').replace(/\s+/g, '')
      const btn = overlay.querySelector('button'), err = overlay.querySelector('#tkerr')
      if (!looksLikeEDL(token)) { err.textContent = 'that doesn’t look like an Earthdata token (three dot-separated parts)'; return }
      btn.disabled = true; btn.textContent = 'Checking…'; err.style.color = '#8b96a8'
      err.textContent = 'opening the store and reading a test chunk from the archive…'
      stores.clear(); refs.clear()
      const res = await probe()
      btn.disabled = false; btn.textContent = 'Continue'; err.style.color = '#f87171'
      if (res.ok) { sessionStorage.setItem(TOKEN_KEY, token); overlay.remove(); resolve() }
      else {
        token = ''
        err.textContent = res.status === 401 ? 'Earthdata rejected this token (expired, or not a production URS token)'
          : res.status === 403 ? 'the proxy refused the token’s format'
          : res.status === 0 ? `could not read the store: ${res.msg}`.slice(0, 220)
          : `proxy error ${res.status}: ${res.msg}`.slice(0, 220)
      }
    })
  })
}
