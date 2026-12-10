// Polar stereographic views (Arctic, Antarctic). MapLibre has no polar
// projection, so, as in swot-viewer and the SASSIE viewer, they are a separate
// deck.gl canvas with an OrthographicView: the same CellLayer, its vertices
// re-projected from lon/lat to stereographic metres. No basemap: land cells
// are empty, so the continents show as the background, with a graticule on top.
const R = 6371000, rad = Math.PI / 180
export const LIMIT = 30          // the views show everything poleward of this latitude

export function stereo(lon, lat, south) {
  const rho = 2 * R * Math.tan(Math.PI / 4 - (south ? -lat : lat) * rad / 2)
  return [rho * Math.sin(lon * rad), (south ? 1 : -1) * rho * Math.cos(lon * rad)]
}
export function stereoInverse(x, y, south) {
  const lat = 90 - 2 * Math.atan(Math.hypot(x, y) / (2 * R)) / rad
  return [Math.atan2(x, south ? y : -y) / rad, south ? -lat : lat]
}
// like buildCellMesh (cell-layer.js): four vertices per cell, in metres
export function buildPolarMesh(lonC, latC, texel, south) {
  const keep = []
  for (let c = 0; c < lonC.length / 4; c++) {
    let ok = true
    for (let q = 0; q < 4; q++) if ((south ? -latC[4 * c + q] : latC[4 * c + q]) < LIMIT) ok = false
    if (ok) keep.push(c)
  }
  const m = keep.length
  const positions = new Float32Array(m * 8), texCoords = new Float32Array(m * 8)
  const corners = new Float32Array(m * 8), indices = new Uint32Array(m * 6)
  const UNIT = [0, 0, 1, 0, 1, 1, 0, 1]
  keep.forEach((c, s) => {
    const uv = texel(c)
    for (let q = 0; q < 4; q++) {
      positions.set(stereo(lonC[4 * c + q], latC[4 * c + q], south), 8 * s + 2 * q)
      texCoords.set(uv, 8 * s + 2 * q)
      corners[8 * s + 2 * q] = UNIT[2 * q]; corners[8 * s + 2 * q + 1] = UNIT[2 * q + 1]
    }
    const b = 4 * s
    indices.set([b, b + 1, b + 2, b, b + 2, b + 3], 6 * s)
  })
  return { positions, texCoords, corners, indices, cells: m }
}
// parallels every 10 degrees from LIMIT, meridians every 30
export function graticule(south) {
  const g = [], sg = south ? -1 : 1
  for (let la = LIMIT; la < 90; la += 10) g.push(Array.from({ length: 181 }, (_, k) => stereo(2 * k - 180, sg * la, south)))
  for (let lo = -180; lo < 180; lo += 30) g.push([stereo(lo, sg * LIMIT, south), stereo(lo, sg * 90, south)])
  return g
}
