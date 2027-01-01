// The 5-axis stock: the distance to the part's surface at every point of a grid,
// negative inside the material. A tool at any angle carves it, and the surface is
// drawn wherever the value crosses zero. Port of src/core/voxels.cpp.
import { hasTip } from './directives.js';

export const CHUNK = 16; // grid cells along each side of a drawn block
const GRID_POINTS = 1.2e6; // about how many the stock is divided into
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
const f = Math.fround;
const length = (x, y, z) => Math.sqrt(x * x + y * y + z * z);

/** Methods mixed into StockMap; `stickout` comes from the caller. */
export const voxelMethods = stickout => ({
  // Distance to the uncut stock, negative inside.
  rawDistance(x, y, z) {
    const k = this.stock, vertical = Math.max(z, -k.t - z);
    if (k.round) return Math.max(Math.sqrt(x * x + y * y) - k.diameter / 2, vertical);
    return Math.max(k.x - x, x - k.x - k.w, k.y - y, y - k.y - k.l, vertical);
  },

  makeGrid() {
    const k = this.stock;
    const v = this.voxel = Math.max(0.25, Math.cbrt(k.w * k.l * k.t / GRID_POINTS));
    this.origin = { x: k.x - 2 * v, y: k.y - 2 * v, z: -k.t - 2 * v };
    this.nx = Math.ceil(k.w / v) + 5;
    this.ny = Math.ceil(k.l / v) + 5;
    this.nz = Math.ceil(k.t / v) + 5;
    this.dx = this.dy = v;
    this.bottom = 0;
    this.heights = new Float32Array(this.nx * this.ny * this.nz);
    this.stamps = new Uint32Array(this.chunks(0) * this.chunks(1) * this.chunks(2));
    this.stamp = 0;
    this.reset();
  },

  fillRaw() {
    const { nx, ny, nz, voxel, origin } = this, limit = 2 * voxel;
    let n = 0;
    for (let k = 0; k < nz; k++)
      for (let j = 0; j < ny; j++)
        for (let i = 0; i < nx; i++) this.heights[n++] = clamp(this.rawDistance(origin.x + i * voxel, origin.y + j * voxel, origin.z + k * voxel), -limit, limit);
    this.touchAll();
  },

  chunks(axis) {
    const n = axis === 0 ? this.nx : axis === 1 ? this.ny : this.nz;
    return Math.trunc((n - 1 + CHUNK - 1) / CHUNK);
  },
  touchAll() { this.stamps.fill(++this.stamp); },

  // Takes the cutting part of the tool, held with its tip at `tip` and its axis
  // along `u`, out of the grid. Returns the number of grid points removed.
  stampTool(tip, u, tool) {
    const { nx, ny, nz, voxel, origin, heights, stamps, stamp } = this;
    const r = tool.diameter / 2, span0 = stickout(tool);
    const ball = tool.type === 'BALL';
    const slope = hasTip(tool.type) ? Math.tan(tool.angle / 2 * Math.PI / 180) : 0;
    // The centre line of the cylinder, and how far from it a grid point can be affected.
    const from = ball ? r : 0, reach = r + 2 * voxel;
    const ax = tip.x + u.x * from, ay = tip.y + u.y * from, az = tip.z + u.z * from;
    const span = span0 - from, limitValue = 2 * voxel;
    const first = (p, q, start, count) => clamp(Math.floor((Math.min(p, q) - reach - start) / voxel), 0, count);
    const last = (p, q, start, count) => clamp(Math.ceil((Math.max(p, q) + reach - start) / voxel), -1, count - 1);
    const k0 = first(az, az + u.z * span, origin.z, nz), k1 = last(az, az + u.z * span, origin.z, nz);
    const j0 = first(ay, ay + u.y * span, origin.y, ny), j1 = last(ay, ay + u.y * span, origin.y, ny);
    const i0 = first(ax, ax + u.x * span, origin.x, nx), i1 = last(ax, ax + u.x * span, origin.x, nx);
    const cx1 = this.chunks(0), cy1 = this.chunks(1);
    let removed = 0;
    for (let k = k0; k <= k1; k++)
      for (let j = j0; j <= j1; j++) {
        const wy = origin.y + j * voxel - ay, wz = origin.z + k * voxel - az;
        // Only the stretch of this row that passes near the tool.
        const along = wy * u.y + wz * u.z, q2 = 1 - u.x * u.x, q1 = -u.x * along, q0 = wy * wy + wz * wz - along * along - reach * reach;
        let lo = i0, hi = i1;
        if (q2 > 1e-9) {
          const disc = q1 * q1 - q2 * q0;
          if (disc < 0) continue;
          const mid = ax - q1 / q2, half = Math.sqrt(disc) / q2;
          lo = Math.max(lo, Math.ceil((mid - half - origin.x) / voxel));
          hi = Math.min(hi, Math.floor((mid + half - origin.x) / voxel));
        } else if (q0 > 0) continue;
        const row = (k * ny + j) * nx;
        for (let i = lo; i <= hi; i++) {
          const old = heights[row + i];
          if (old >= limitValue) continue; // already well clear
          const wx = origin.x + i * voxel - ax;
          const t = wx * u.x + wy * u.y + wz * u.z;
          let inside; // how far inside the tool this point is
          if (ball) {
            const c = clamp(t, 0, span);
            const ex = wx - u.x * c, ey = wy - u.y * c, ez = wz - u.z * c;
            const far2 = ex * ex + ey * ey + ez * ez, keep = r - old;
            if (keep <= 0 || far2 >= keep * keep) continue; // no deeper than it already is
            inside = r - Math.sqrt(far2);
          } else {
            const radial = Math.sqrt(Math.max(0, wx * wx + wy * wy + wz * wz - t * t));
            const limit = slope > 0 ? Math.min(r, Math.max(t, 0) * slope) : r;
            inside = Math.min(limit - radial, t, span - t);
          }
          const value = f(Math.min(inside, limitValue));
          if (value <= old) continue;
          if (old < 0 && value >= 0) removed++;
          heights[row + i] = value;
          // Every chunk that draws with this point has changed.
          const zb = Math.trunc(Math.min(k + 1, nz - 2) / CHUNK), yb = Math.trunc(Math.min(j + 1, ny - 2) / CHUNK), xb = Math.trunc(Math.min(i + 1, nx - 2) / CHUNK);
          for (let cz = Math.trunc(Math.max(k - 2, 0) / CHUNK); cz <= zb; cz++)
            for (let cy = Math.trunc(Math.max(j - 2, 0) / CHUNK); cy <= yb; cy++)
              for (let cx = Math.trunc(Math.max(i - 2, 0) / CHUNK); cx <= xb; cx++) stamps[(cz * cy1 + cy) * cx1 + cx] = stamp;
        }
      }
    return removed * voxel * voxel * voxel;
  },

  /** Remove what the tool sweeps between two positions and directions. Returns mm3. */
  carve(a, b, ua, ub, tool) {
    // Step so that neither the tip nor the far end of the tool skips a grid point.
    const travel = Math.max(length(b.x - a.x, b.y - a.y, b.z - a.z), length(ub.x - ua.x, ub.y - ua.y, ub.z - ua.z) * stickout(tool));
    const steps = Math.max(1, Math.ceil(travel / (this.voxel * 1.2)));
    this.stamp++;
    let removed = 0;
    for (let s = 0; s <= steps; s++) {
      const q = s / steps;
      const u = { x: ua.x + (ub.x - ua.x) * q, y: ua.y + (ub.y - ua.y) * q, z: ua.z + (ub.z - ua.z) * q };
      const n = Math.max(length(u.x, u.y, u.z), 1e-9);
      u.x /= n; u.y /= n; u.z /= n;
      removed += this.stampTool({ x: a.x + (b.x - a.x) * q, y: a.y + (b.y - a.y) * q, z: a.z + (b.z - a.z) * q }, u, tool);
    }
    return removed;
  },

  solidAt(x, y, z) {
    const { nx, ny, nz, voxel, origin } = this;
    const round = v => Math.sign(v) * Math.round(Math.abs(v));
    const i = round((x - origin.x) / voxel), j = round((y - origin.y) / voxel), k = round((z - origin.z) / voxel);
    if (i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz) return false;
    return this.heights[(k * ny + j) * nx + i] < -0.5 * voxel;
  },

  // The holder starts where the tool stops sticking out. Look for material inside it.
  holderRubsTilted(tip, u, tool) {
    const outer = Math.max(tool.diameter / 2 + 6, 16), base = stickout(tool);
    const side = Math.abs(u.z) < 0.9 ? { x: -u.y, y: u.x, z: 0 } : { x: 1, y: 0, z: -u.x / Math.max(Math.abs(u.z), 0.9) * (u.z > 0 ? 1 : -1) };
    const n0 = length(side.x, side.y, side.z);
    const s = { x: side.x / n0, y: side.y / n0, z: side.z / n0 };
    const t = { x: u.y * s.z - u.z * s.y, y: u.z * s.x - u.x * s.z, z: u.x * s.y - u.y * s.x };
    for (let h = base + 0.5; h <= base + 30; h += 3)
      for (let radius = outer; radius >= 2; radius -= 4)
        for (let n = 0; n < 16; n++) {
          const angle = n * Math.PI / 8, c = Math.cos(angle) * radius, d = Math.sin(angle) * radius;
          if (this.solidAt(tip.x + u.x * h + s.x * c + t.x * d, tip.y + u.y * h + s.y * c + t.y * d, tip.z + u.z * h + s.z * c + t.z * d)) return true;
        }
    return false;
  },

  // Surface nets: one vertex in every grid cell the surface passes through, and a
  // quad across every grid edge that crosses it. Returns { raw, cut }, each with
  // vertices (x y z and the outward direction) and an index.
  meshChunk(cx, cy, cz) {
    const { nx, ny, nz, voxel, origin, heights } = this;
    const out = [{ vertices: [], index: [] }, { vertices: [], index: [] }];
    const lo = [cx * CHUNK, cy * CHUNK, cz * CHUNK];
    const hi = [Math.min(lo[0] + CHUNK, nx - 1), Math.min(lo[1] + CHUNK, ny - 1), Math.min(lo[2] + CHUNK, nz - 1)];
    const value = (i, j, k) => heights[(clamp(k, 0, nz - 1) * ny + clamp(j, 0, ny - 1)) * nx + clamp(i, 0, nx - 1)];
    const SPAN = CHUNK + 2;
    const made = [new Int32Array(SPAN * SPAN * SPAN).fill(-1), new Int32Array(SPAN * SPAN * SPAN).fill(-1)];
    const v = new Array(8);
    const mix = (a, b, q) => a + (b - a) * q;
    const vertex = (i, j, k, cut) => {
      const key = ((k - lo[2] + 1) * SPAN + j - lo[1] + 1) * SPAN + i - lo[0] + 1;
      if (made[cut][key] >= 0) return made[cut][key];
      for (let n = 0; n < 8; n++) v[n] = value(i + (n & 1), j + ((n >> 1) & 1), k + ((n >> 2) & 1));
      const sum = [0, 0, 0];
      let count = 0;
      for (let n = 0; n < 8; n++)
        for (let axis = 0; axis < 3; axis++) {
          const m = n | (1 << axis);
          if (m === n || (v[n] < 0) === (v[m] < 0)) continue;
          const q = v[n] / (v[n] - v[m]);
          for (let d = 0; d < 3; d++) sum[d] += ((n >> d) & 1) + (d === axis ? q : 0);
          count++;
        }
      const fx = count ? sum[0] / count : 0.5, fy = count ? sum[1] / count : 0.5, fz = count ? sum[2] / count : 0.5;
      // The outward direction: how the values change across the cell.
      const gx = mix(mix(v[1] - v[0], v[3] - v[2], fy), mix(v[5] - v[4], v[7] - v[6], fy), fz);
      const gy = mix(mix(v[2] - v[0], v[3] - v[1], fx), mix(v[6] - v[4], v[7] - v[5], fx), fz);
      const gz = mix(mix(v[4] - v[0], v[5] - v[1], fx), mix(v[6] - v[2], v[7] - v[3], fx), fy);
      const n = Math.max(length(gx, gy, gz), 1e-9), mesh = out[cut];
      const slot = made[cut][key] = mesh.vertices.length / 6;
      mesh.vertices.push(origin.x + (i + fx) * voxel, origin.y + (j + fy) * voxel, origin.z + (k + fz) * voxel, gx / n, gy / n, gz / n);
      return slot;
    };
    const orders = [[0, 1, 2, 0, 2, 3], [0, 2, 1, 0, 3, 2]];
    const corner = [0, 0, 0, 0];
    for (let k = lo[2]; k < hi[2]; k++)
      for (let j = lo[1]; j < hi[1]; j++)
        for (let i = lo[0]; i < hi[0]; i++) {
          const at = [i, j, k];
          const here = value(i, j, k);
          for (let axis = 0; axis < 3; axis++) {
            const there = value(i + (axis === 0), j + (axis === 1), k + (axis === 2));
            if ((here < 0) === (there < 0)) continue;
            const b = (axis + 1) % 3, c = (axis + 2) % 3;
            if (at[b] === 0 || at[c] === 0) continue;
            // Where the edge crosses, is that inside the uncut stock?
            const q = here / (here - there);
            const p = [origin.x + i * voxel, origin.y + j * voxel, origin.z + k * voxel];
            p[axis] += q * voxel;
            const cut = this.rawDistance(p[0], p[1], p[2]) < -0.35 * voxel ? 1 : 0;
            for (let n = 0; n < 4; n++) {
              const w = [i, j, k];
              w[b] -= n === 0 || n === 3 ? 1 : 0;
              w[c] -= n === 0 || n === 1 ? 1 : 0;
              corner[n] = vertex(w[0], w[1], w[2], cut);
            }
            for (const n of orders[here < 0 ? 0 : 1]) out[cut].index.push(corner[n]);
          }
        }
    return { raw: out[0], cut: out[1] };
  },
});
