// A box on the map -> a (depth, y, x) volume of model values for cube-gl.
//
// The box is a square-ish patch of the Earth's surface, laid out in
// kilometres east and north of its centre (an azimuthal equidistant grid).
// That works the same at the equator, across the antimeridian and over the
// pole, where a latitude/longitude box would not. Each grid point takes the
// value of the nearest LLC90 cell centre, with no blending, so a model cell
// shows up in the cube as a block of identical samples. Down the depth axis
// each sample is the cell's value at that level.

const R = 6371.0088                      // mean Earth radius, km
const rad = Math.PI / 180

/** Azimuthal equidistant projection about (lat0, lon0): lat/lon -> km. */
export function aeqdForward(lat0, lon0, lat, lon) {
  const p0 = lat0 * rad, p = lat * rad, dl = (lon - lon0) * rad
  const cosc = Math.sin(p0) * Math.sin(p) + Math.cos(p0) * Math.cos(p) * Math.cos(dl)
  const c = Math.acos(Math.max(-1, Math.min(1, cosc)))
  const k = c < 1e-12 ? 1 : c / Math.sin(c)
  return [R * k * Math.cos(p) * Math.sin(dl),
          R * k * (Math.cos(p0) * Math.sin(p) - Math.sin(p0) * Math.cos(p) * Math.cos(dl))]
}

/** Inverse: km east/north of (lat0, lon0) -> [lat, lon]. */
export function aeqdInverse(lat0, lon0, x, y) {
  const rho = Math.hypot(x, y)
  if (rho < 1e-9) return [lat0, lon0]
  const c = rho / R, p0 = lat0 * rad
  const lat = Math.asin(Math.cos(c) * Math.sin(p0) + (y * Math.sin(c) * Math.cos(p0)) / rho)
  const lon = lon0 * rad + Math.atan2(x * Math.sin(c), rho * Math.cos(p0) * Math.cos(c) - y * Math.sin(p0) * Math.sin(c))
  return [lat / rad, ((lon / rad + 540) % 360) - 180]
}

/** Two dragged corners -> a box: its centre and half-widths in km. */
export function boxFromCorners(a, b) {
  // centre = normalised mean of the corners' unit vectors, so it is right
  // across the antimeridian and near the pole too
  const v = [a, b].map(([lon, lat]) => [Math.cos(lat * rad) * Math.cos(lon * rad),
                                        Math.cos(lat * rad) * Math.sin(lon * rad), Math.sin(lat * rad)])
  const m = [0, 1, 2].map((i) => v[0][i] + v[1][i])
  const lat0 = Math.atan2(m[2], Math.hypot(m[0], m[1])) / rad
  const lon0 = Math.atan2(m[1], m[0]) / rad
  const [xa, ya] = aeqdForward(lat0, lon0, a[1], a[0])
  const [xb, yb] = aeqdForward(lat0, lon0, b[1], b[0])
  return { lat0, lon0, halfX: Math.max(Math.abs(xa), Math.abs(xb)), halfY: Math.max(Math.abs(ya), Math.abs(yb)) }
}

/** Nearest cell centre, via 1-degree bins of cell centres. */
export class CellFinder {
  constructor(lat, lon) {
    this.lat = lat; this.lon = lon
    this.xyz = new Float32Array(lat.length * 3)
    this.bins = new Map()
    for (let c = 0; c < lat.length; c++) {
      const p = lat[c] * rad, l = lon[c] * rad
      this.xyz.set([Math.cos(p) * Math.cos(l), Math.cos(p) * Math.sin(l), Math.sin(p)], 3 * c)
      const key = this._key(Math.floor(lat[c]), Math.floor(lon[c]))
      if (!this.bins.has(key)) this.bins.set(key, [])
      this.bins.get(key).push(c)
    }
  }

  _key(row, col) { return (row + 90) * 360 + (((col % 360) + 360) % 360) }

  /** Index of the cell whose centre is nearest (lat, lon). Cells are at most
   *  about 1.1 degrees across, so the neighbouring bins always hold it. */
  nearest(lat, lon) {
    const p = lat * rad, l = lon * rad
    const q = [Math.cos(p) * Math.cos(l), Math.cos(p) * Math.sin(l), Math.sin(p)]
    const row0 = Math.floor(lat), col0 = Math.floor(lon)
    let best = -1, bd = Infinity
    for (let row = Math.max(-90, row0 - 2); row <= Math.min(89, row0 + 2); row++) {
      const cosr = Math.max(Math.cos((Math.abs(row) + 1) * rad), 0.004)
      const w = Math.min(180, Math.ceil(2.5 / cosr))
      for (let col = col0 - w; col <= col0 + w; col++) {
        const list = this.bins.get(this._key(row, col))
        if (!list) continue
        for (const c of list) {
          const dx = this.xyz[3 * c] - q[0], dy = this.xyz[3 * c + 1] - q[1], dz = this.xyz[3 * c + 2] - q[2]
          const d = dx * dx + dy * dy + dz * dz
          if (d < bd) { bd = d; best = c }
        }
      }
    }
    return best
  }
}

/** The box's sample grid: row 0 is the northern edge (cube-gl's convention).
 *  Spacing is `targetKm`, coarsened so neither side passes `maxSide`. */
export function sampleGrid(box, finder, { maxSide = 256, targetKm = 12 } = {}) {
  const step = Math.max(targetKm, (2 * Math.max(box.halfX, box.halfY)) / maxSide)
  const nx = Math.max(2, Math.round((2 * box.halfX) / step))
  const ny = Math.max(2, Math.round((2 * box.halfY) / step))
  const cells = new Int32Array(nx * ny)
  for (let r = 0; r < ny; r++) {
    const y = box.halfY - (r + 0.5) * (2 * box.halfY / ny)
    for (let c = 0; c < nx; c++) {
      const x = -box.halfX + (c + 0.5) * (2 * box.halfX / nx)
      const [lat, lon] = aeqdInverse(box.lat0, box.lon0, x, y)
      cells[r * nx + c] = finder.nearest(lat, lon)
    }
  }
  return { nx, ny, cells, stepKm: (2 * box.halfX) / nx }
}

/**
 * Every depth level of every cell the grid touches -> the volume.
 *   columnsFor(cellList) resolves to Map(cell -> Float32Array(50)), NaN where dry
 *   axis 'levels': one slice per model level (nz = 50)
 *   axis 'metres': `metreSlices` equal-thickness slices down to the deepest
 *     wet level in the box; each takes the level whose bounds contain it
 * z runs upward in cube-gl, so slice 0 is the deepest and nz-1 the surface.
 */
export async function buildVolume(grid, columnsFor, zBounds, { axis = 'levels', metreSlices = 120 } = {}) {
  const { nx, ny, cells } = grid
  const unique = [...new Set(cells)].filter((c) => c >= 0)
  const cols = await columnsFor(unique)
  const nk = zBounds.length
  let deepest = 0
  for (const col of cols.values()) for (let k = nk - 1; k > deepest; k--) if (col[k] === col[k]) { deepest = k; break }

  let nz, levelOfSlice, depthOfZ
  if (axis === 'metres') {
    const bottom = -zBounds[deepest][1]                     // metres, positive down
    nz = metreSlices
    const dz = bottom / nz
    levelOfSlice = new Int32Array(nz)
    for (let s = 0; s < nz; s++) {
      const depth = (s + 0.5) * dz
      let k = 0
      while (k < nk - 1 && -zBounds[k][1] < depth) k++
      levelOfSlice[s] = k
    }
    depthOfZ = (f) => (1 - f) * bottom
  } else {
    nz = deepest + 1
    levelOfSlice = Int32Array.from({ length: nz }, (_, s) => s)
    depthOfZ = (f) => {
      const s = Math.min(nz - 1, Math.max(0, Math.round((1 - f) * (nz - 1))))
      return -(zBounds[s][0] + zBounds[s][1]) / 2
    }
  }

  const data = new Float32Array(nz * ny * nx).fill(NaN)
  for (let s = 0; s < nz; s++) {
    const z = nz - 1 - s, k = levelOfSlice[s]
    const plane = z * ny * nx
    for (let i = 0; i < nx * ny; i++) {
      const col = cols.get(cells[i])
      if (col) data[plane + i] = col[k]
    }
  }
  return { data, nx, ny, nz, deepestLevel: deepest, depthOfZ, cellsUsed: unique.length }
}

/** 2nd-98th percentile (or any pair) of the finite values, sampled. */
export function percentiles(data, lo, hi) {
  const stride = Math.max(1, Math.floor(data.length / 400000))
  const sample = []
  for (let i = 0; i < data.length; i += stride) if (Number.isFinite(data[i])) sample.push(data[i])
  if (!sample.length) return null
  sample.sort((a, b) => a - b)
  const at = (p) => sample[Math.min(sample.length - 1, Math.floor(p * (sample.length - 1)))]
  return [at(lo), at(hi)]
}

/** The box edge as a thin ribbon of quads, for CellLayer: 4 edges x n quads,
 *  each corner placed in km and mapped back to lat/lon. Drawn this way
 *  because line layers project through Web Mercator and break near the pole;
 *  CellLayer draws any lat/lon quad correctly, on the globe and over the pole. */
export function boxRibbon({ lat0, lon0, halfX, halfY }, widthKm, n = 24) {
  const w = widthKm / 2
  const quads = []
  const strip = (x0, y0, x1, y1, ox, oy) => {
    for (let s = 0; s < n; s++) {
      const a = s / n, b = (s + 1) / n
      const p = [x0 + (x1 - x0) * a, y0 + (y1 - y0) * a], q = [x0 + (x1 - x0) * b, y0 + (y1 - y0) * b]
      quads.push([[p[0] - ox, p[1] - oy], [q[0] - ox, q[1] - oy], [q[0] + ox, q[1] + oy], [p[0] + ox, p[1] + oy]])
    }
  }
  strip(-halfX - w, halfY, halfX + w, halfY, 0, w)       // north edge
  strip(-halfX - w, -halfY, halfX + w, -halfY, 0, w)     // south edge
  strip(-halfX, -halfY, -halfX, halfY, w, 0)             // west edge
  strip(halfX, -halfY, halfX, halfY, w, 0)               // east edge
  const lonC = new Float32Array(quads.length * 4), latC = new Float32Array(quads.length * 4)
  quads.forEach((corners, i) => corners.forEach(([x, y], q) => {
    const [lat, lon] = aeqdInverse(lat0, lon0, x, y)
    lonC[4 * i + q] = lon
    latC[4 * i + q] = lat
  }))
  return { lonC, latC }
}

/** Outline of one cell (its 4 corners) as 4 thin quads, for CellLayer: each
 *  edge offset by widthKm/2 either side, in km about the cell centre. */
export function cellOutline(lonC4, latC4, lat0, lon0, widthKm) {
  const w = widthKm / 2
  const xy = [0, 1, 2, 3].map((q) => aeqdForward(lat0, lon0, latC4[q], lonC4[q]))
  const lonC = new Float32Array(16), latC = new Float32Array(16)
  for (let e = 0; e < 4; e++) {
    const p = xy[e], q = xy[(e + 1) % 4]
    const len = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1
    const dx = (q[0] - p[0]) / len * w, dy = (q[1] - p[1]) / len * w     // along the edge
    const nx = -dy, ny = dx                                                  // across it
    const quad = [[p[0] - dx - nx, p[1] - dy - ny], [q[0] + dx - nx, q[1] + dy - ny],
                  [q[0] + dx + nx, q[1] + dy + ny], [p[0] - dx + nx, p[1] - dy + ny]]
    quad.forEach(([x, y], k) => {
      const [lat, lon] = aeqdInverse(lat0, lon0, x, y)
      lonC[4 * e + k] = lon
      latC[4 * e + k] = lat
    })
  }
  return { lonC, latC }
}
