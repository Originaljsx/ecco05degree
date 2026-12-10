// A deck.gl 9.4 layer that draws every cell of a model grid as its own
// footprint: one quad per cell, its four vertices at the cell's corner
// coordinates, filled with the cell's value. Nothing is interpolated between
// cells. That is what a finite-volume value is: an average over that area.
//
// The values live in a float texture, one texel per cell, laid out as the
// model array (tile, j, i) -> texel (i, tile * 90 + j). All four vertices of a
// cell carry the texture coordinate of that one texel, and sampling is
// NEAREST, so the whole quad gets exactly that cell's value. A new day or
// depth only replaces the texture; the geometry never changes.
import { Layer, project32 } from 'https://esm.sh/@deck.gl/core@9.4.0?deps=@deck.gl/core@9.4.0,@luma.gl/core@9.4.2,@luma.gl/engine@9.4.2,@luma.gl/shadertools@9.4.2,@luma.gl/webgl@9.4.2,@luma.gl/gpgpu@9.4.2'
import { Model } from 'https://esm.sh/@luma.gl/engine@9.4.2?deps=@luma.gl/core@9.4.2,@luma.gl/shadertools@9.4.2,@luma.gl/gpgpu@9.4.2'

const NODATA = -1e30        // land / fill: float textures don't carry NaN reliably

const cellsBlock = `\
layout(std140) uniform cellsUniforms {
  vec2 clim;
  float lonShift;
  float gridLines;
} cells;
`
const cellsUniforms = {
  name: 'cells',
  vs: cellsBlock,
  fs: cellsBlock,
  uniformTypes: { clim: 'vec2<f32>', lonShift: 'f32', gridLines: 'f32' },
}

// project_position_to_clipspace is deck.gl's projection; it handles Web
// Mercator and the globe, so the shader doesn't need to know which.
const vs = `#version 300 es
#define SHADER_NAME cell-vertex-shader
in vec2 positions;
in vec2 texCoords;
in vec2 corners;
out vec2 vUV;
out vec2 vCorner;
void main(void) {
  vec3 p = vec3(positions.x + cells.lonShift, positions.y, 0.0);
  gl_Position = project_position_to_clipspace(p, vec3(0.0), vec3(0.0));
  vUV = texCoords;
  vCorner = corners;
}
`
// vCorner runs 0..1 across each cell, so distance to the cell's edge is
// min(u, 1-u, v, 1-v); fwidth turns that into screen pixels for a line that
// stays about one pixel wide at any zoom.
const fs = `#version 300 es
#define SHADER_NAME cell-fragment-shader
precision highp float;
uniform sampler2D dataTexture;
uniform sampler2D cmapTexture;
in vec2 vUV;
in vec2 vCorner;
out vec4 fragColor;
void main(void) {
  float v = texture(dataTexture, vUV).r;
  if (v < -1.0e29) discard;
  float t = clamp((v - cells.clim.x) / (cells.clim.y - cells.clim.x), 0.0, 1.0);
  vec3 c = texture(cmapTexture, vec2(t, 0.5)).rgb;
  if (cells.gridLines > 0.5) {
    vec2 d = min(vCorner, 1.0 - vCorner) / fwidth(vCorner);
    float edge = 1.0 - clamp(min(d.x, d.y) - 0.5, 0.0, 1.0);
    c = mix(c, vec3(0.08), 0.6 * edge);
  }
  fragColor = vec4(c, layer.opacity);
}
`

export class CellLayer extends Layer {
  static layerName = 'CellLayer'
  // Cells are wound counter-clockwise in lon/lat (buildCellMesh makes sure),
  // so they face the camera in Mercator and on the near side of the globe,
  // and back-face culling hides the far side of the globe. Depth testing is
  // off: the cells lie exactly on MapLibre's globe surface and would lose the
  // depth comparison to it in patches.
  static defaultProps = {
    mesh: null, values: null, texWidth: 90, texHeight: 1170,
    clim: [0, 1], cmap: ['#000000', '#ffffff'], lonShift: 0, gridLines: false,
    parameters: { cullMode: 'back', depthCompare: 'always' },
  }

  getShaders() {
    return super.getShaders({ vs, fs, modules: [project32, cellsUniforms] })
  }

  initializeState() { this.setState({ model: null, buffers: [], dataTexture: null, cmapTexture: null }) }

  // deck.gl only sends the camera to models listed here.
  getModels() { return this.state.model ? [this.state.model] : [] }

  updateState({ props, oldProps }) {
    const device = this.context.device
    if (props.mesh !== oldProps.mesh && props.mesh) {
      this._releaseModel()
      const m = props.mesh
      const buffers = [
        device.createBuffer({ usage: 0x0020, data: m.positions }),   // Buffer.VERTEX
        device.createBuffer({ usage: 0x0020, data: m.texCoords }),
        device.createBuffer({ usage: 0x0020, data: m.corners }),
        device.createBuffer({ usage: 0x0010, data: m.indices }),     // Buffer.INDEX
      ]
      const model = new Model(device, {
        ...this.getShaders(),
        id: `${this.props.id}-cells`,
        attributes: { positions: buffers[0], texCoords: buffers[1], corners: buffers[2] },
        bufferLayout: [
          { name: 'positions', format: 'float32x2' },
          { name: 'texCoords', format: 'float32x2' },
          { name: 'corners', format: 'float32x2' },
        ],
        indexBuffer: buffers[3],
        topology: 'triangle-list',
        vertexCount: m.indices.length,
      })
      this.setState({ model, buffers })
    }
    if (props.values !== oldProps.values && props.values) {
      this.state.dataTexture?.destroy()
      const tex = new Float32Array(props.values.length)
      for (let k = 0; k < tex.length; k++) {
        const v = props.values[k]
        tex[k] = Number.isFinite(v) ? v : NODATA
      }
      this.setState({ dataTexture: device.createTexture({
        data: tex, width: props.texWidth, height: props.texHeight, format: 'r32float',
        sampler: { minFilter: 'nearest', magFilter: 'nearest',
                   addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' },
      }) })
    }
    if (!this.state.cmapTexture || props.cmap !== oldProps.cmap) {
      this.state.cmapTexture?.destroy()
      const rgba = new Uint8Array(props.cmap.length * 4)
      props.cmap.forEach((h, i) => {
        rgba.set([1, 3, 5].map((k) => parseInt(h.slice(k, k + 2), 16)), i * 4)
        rgba[i * 4 + 3] = 255
      })
      this.setState({ cmapTexture: device.createTexture({
        data: rgba, width: props.cmap.length, height: 1, format: 'rgba8unorm',
        sampler: { minFilter: 'linear', magFilter: 'linear',
                   addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' },
      }) })
    }
  }

  draw() {
    const { model, dataTexture, cmapTexture } = this.state
    if (!model || !dataTexture) return
    const { clim, lonShift, gridLines } = this.props
    model.shaderInputs.setProps({ cells: { clim, lonShift, gridLines: gridLines ? 1 : 0, dataTexture, cmapTexture } })
    model.draw(this.context.renderPass)
  }

  _releaseModel() {
    this.state.model?.destroy()
    this.state.buffers.forEach((b) => b.destroy())
  }

  finalizeState(context) {
    this._releaseModel()
    this.state.dataTexture?.destroy()
    this.state.cmapTexture?.destroy()
    super.finalizeState(context)
  }
}

// Cell corners -> mesh. Four vertices per cell (cells don't share vertices,
// so each keeps its own value and its own outline), two triangles each.
//   lonC, latC: corner coordinates, 4 per cell, in the order the grid file
//               gives them (around the cell)
//   texel(c):   [u, v] texture coordinate of cell c's value
//   forMercator: also leave out the two cells around the North Pole, which
//               have no sensible flat shape in Mercator and sit above its
//               ~85 degree limit anyway. On the globe they stay, corners as
//               given.
// Every other cell's longitudes are unwrapped relative to its first corner,
// so a cell across the antimeridian is one small quad (corners may pass
// +-180). Without that, a cell from 179.5 to -179.5 looks 359 degrees wide:
// its winding comes out backwards, culling drops it, and the globe shows a
// seam along the date line.
export function buildCellMesh(lonC, latC, texel, { forMercator }) {
  const n = lonC.length / 4
  const keep = []
  const polar = new Uint8Array(n)
  const lon = new Float32Array(lonC)
  for (let c = 0; c < n; c++) {
    let lo = Infinity, hi = -Infinity
    for (let q = 1; q < 4; q++) {
      const k = 4 * c + q
      const u = lon[k] - 360 * Math.round((lon[k] - lon[4 * c]) / 360)
      lo = Math.min(lo, u, lon[4 * c]); hi = Math.max(hi, u, lon[4 * c])
    }
    if (hi - lo > 90) {                     // around the pole
      if (forMercator) continue
      polar[c] = 1
    } else {
      for (let q = 1; q < 4; q++) {
        const k = 4 * c + q
        lon[k] -= 360 * Math.round((lon[k] - lon[4 * c]) / 360)
      }
    }
    keep.push(c)
  }
  const m = keep.length
  const positions = new Float32Array(m * 8)
  const texCoords = new Float32Array(m * 8)
  const corners = new Float32Array(m * 8)
  const indices = new Uint32Array(m * 6)
  const UNIT = [0, 0, 1, 0, 1, 1, 0, 1]    // the cell's own 0..1 frame, for grid lines
  keep.forEach((c, s) => {
    const [u, v] = texel(c)
    // counter-clockwise in lon/lat (shoelace, longitude scaled by cos lat)
    const kx = Math.cos(latC[4 * c] * Math.PI / 180)
    let area = 0
    for (let q = 0; q < 4; q++) {
      const a = 4 * c + q, b = 4 * c + ((q + 1) % 4)
      area += lon[a] * kx * latC[b] - lon[b] * kx * latC[a]
    }
    const flip = !polar[c] && area < 0       // the grid file's order already faces out at the pole
    for (let q = 0; q < 4; q++) {
      const src = 4 * c + (flip ? 3 - q : q)
      positions[8 * s + 2 * q] = lon[src]
      positions[8 * s + 2 * q + 1] = latC[src]
      texCoords[8 * s + 2 * q] = u
      texCoords[8 * s + 2 * q + 1] = v
      corners[8 * s + 2 * q] = UNIT[2 * q]
      corners[8 * s + 2 * q + 1] = UNIT[2 * q + 1]
    }
    const b = 4 * s
    indices.set([b, b + 1, b + 2, b, b + 2, b + 3], 6 * s)
  })
  return { positions, texCoords, corners, indices, cells: m }
}
