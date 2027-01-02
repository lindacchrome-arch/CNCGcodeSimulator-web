// The workpiece and playback. Port of src/core/simulation.cpp.
//
// For the mill, a height map: one top-surface height per grid cell. For bar
// stock, nx slices along the spindle with 3 rows: outer radius, inner radius,
// and the pitch of the thread cut in that slice (0 for none).
import { hasTip, isInsideTool, isThreadTool } from './directives.js';
import { HOME, toolAxis } from './interpreter.js';
import { voxelMethods } from './voxels.js';

const FRAMES = 24, RAPID_LIMIT = 0.05;
export const INSERT_LENGTH = 12, MIN_BORE = 7;
export const stickout = tool => Math.max(25, 4 * tool.diameter);
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
const f = Math.fround, EPS = f(1e-5);

export function latheReach(tool) {
  if (tool.type === 'GROOVE') return tool.width;
  if (isThreadTool(tool.type)) return 4;
  if (tool.type === 'DRILL') return 1e9;
  return INSERT_LENGTH;
}
// TURN and BORE have a round nose touching the programmed X and Z, then a
// trailing edge that falls away at 5 degrees. A drill's value is its radius.
export function latheProfile(tool, dz) {
  if (tool.type === 'GROOVE') return 0;
  if (isThreadTool(tool.type)) return Math.abs(dz) / Math.tan(tool.angle / 2 * Math.PI / 180);
  if (tool.type === 'DRILL') return Math.min(tool.diameter / 2, dz * Math.tan(tool.angle / 2 * Math.PI / 180));
  const r = tool.nose;
  if (dz < r) return r - Math.sqrt(Math.max(0, r * r - (dz - r) * (dz - r)));
  return (dz - r) * Math.tan(5 * Math.PI / 180);
}

export class StockMap {
  constructor(stock, maxCells = 500) {
    this.stock = stock;
    if (stock.five) {
      this.makeGrid();
      return;
    }
    if (stock.bar) {
      const span = stock.length + stock.face;
      this.nx = clamp(Math.ceil(span / 0.05 - 1e-9), 2, maxCells * 3);
      this.ny = 3;
      this.dx = span / this.nx;
      this.dy = 1;
      this.bottom = 0;
    } else {
      const cell = Math.max(Math.max(stock.w, stock.l) / maxCells, 0.05);
      this.nx = Math.max(2, Math.ceil(stock.w / cell - 1e-9));
      this.ny = Math.max(2, Math.ceil(stock.l / cell - 1e-9));
      this.dx = stock.w / this.nx;
      this.dy = stock.l / this.ny;
      this.bottom = f(-stock.t);
    }
    this.heights = new Float32Array(this.nx * this.ny);
    this.reset();
  }
  reset() {
    if (this.stock.five) return this.fillRaw();
    const n = this.nx;
    if (!this.stock.bar) return this.heights.fill(0);
    this.heights.fill(this.stock.diameter / 2, 0, n);
    this.heights.fill(this.stock.bore / 2, n, 2 * n);
    this.heights.fill(0, 2 * n);
  }
  /** NaN outside the stock. */
  heightAt(x, y) {
    const i = Math.floor((x - this.stock.x) / this.dx), j = Math.floor((y - this.stock.y) / this.dy);
    return i < 0 || j < 0 || i >= this.nx || j >= this.ny ? NaN : this.heights[j * this.nx + i];
  }

  /** Remove everything the tool sweeps along a straight move. Returns mm3 removed. */
  cut(a, b, tool, lead = 0, phase = 0) {
    if (this.stock.bar) return this.turn(a, b, tool, lead, phase);
    if (Math.min(a.z, b.z) >= 0) return 0;
    // Split long diagonals so each piece only visits cells near the tool.
    const shorter = Math.min(Math.abs(b.x - a.x), Math.abs(b.y - a.y));
    const pieces = clamp(Math.trunc(Math.min(1e6, Math.ceil(shorter / (2 * tool.diameter)))), 1, 10000);
    const at = k => {
      const t = k / pieces;
      return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t };
    };
    let removed = 0;
    for (let k = 0; k < pieces; k++) removed += this.cutPiece(at(k), at(k + 1), tool);
    return removed * this.dx * this.dy;
  }

  cutPiece(a, b, tool) {
    const { stock, dx, dy, nx, ny, heights, bottom } = this;
    const r = tool.diameter / 2, r2 = r * r;
    const cell = (v, n) => Math.trunc(clamp(v, -1, n));
    const i0 = Math.max(0, cell(Math.ceil((Math.min(a.x, b.x) - r - stock.x) / dx - 0.5), nx));
    const i1 = Math.min(nx - 1, cell(Math.floor((Math.max(a.x, b.x) + r - stock.x) / dx - 0.5), nx));
    const j0 = Math.max(0, cell(Math.ceil((Math.min(a.y, b.y) - r - stock.y) / dy - 0.5), ny));
    const j1 = Math.min(ny - 1, cell(Math.floor((Math.max(a.y, b.y) + r - stock.y) / dy - 0.5), ny));
    const ux = b.x - a.x, uy = b.y - a.y, uz = b.z - a.z;
    const len2 = ux * ux + uy * uy;
    const zMin = Math.min(a.z, b.z);
    const flat = tool.type === 'FLAT', ball = tool.type === 'BALL';
    const slope = hasTip(tool.type) ? 1 / Math.tan(tool.angle / 2 * Math.PI / 180) : 0;
    // Height of the tool surface above its tip, from the squared distance to its axis.
    const profile = d2 => ball ? r - Math.sqrt(Math.max(0, r2 - d2)) : Math.sqrt(d2) * slope;

    let removed = 0;
    for (let j = j0; j <= j1; j++) {
      const py = stock.y + (j + 0.5) * dy - a.y;
      const row = j * nx;
      for (let i = i0; i <= i1; i++) {
        const old = heights[row + i];
        if (old <= zMin || old <= bottom) continue;
        const px = stock.x + (i + 0.5) * dx - a.x;
        let z;
        if (len2 < 1e-12) {
          const d2 = px * px + py * py;
          if (d2 > r2) continue;
          z = zMin + (flat ? 0 : profile(d2));
        } else {
          const tc = (px * ux + py * uy) / len2;
          const off2 = Math.max(0, px * px + py * py - tc * tc * len2);
          if (off2 > r2) continue;
          const half = Math.sqrt((r2 - off2) / len2);
          let lo = Math.max(0, tc - half), hi = Math.min(1, tc + half);
          if (lo > hi) continue;
          if (flat) z = a.z + uz * (uz >= 0 ? lo : hi);
          else {
            const at = t => a.z + uz * t + profile(off2 + (t - tc) * (t - tc) * len2);
            if (Math.abs(uz) < 1e-9) z = at(clamp(tc, lo, hi));
            else {
              // The swept surface is convex along the move, so narrow in on its lowest point.
              for (let k = 0; k < 18; k++) {
                const p = lo + (hi - lo) / 3, q = hi - (hi - lo) / 3;
                if (at(p) < at(q)) hi = q;
                else lo = p;
              }
              z = at((lo + hi) / 2);
            }
          }
        }
        const h = Math.max(f(z), bottom);
        if (h < f(old - EPS)) {
          heights[row + i] = h;
          removed += old - h;
        }
      }
    }
    return removed;
  }

  turn(a, b, tool, lead, phase) {
    if (isThreadTool(tool.type)) return this.thread(a, b, tool, lead, phase);
    const { stock, nx, dx, heights } = this;
    const inside = isInsideTool(tool.type), drill = tool.type === 'DRILL';
    if (drill && Math.max(Math.abs(a.x), Math.abs(b.x)) > 0.05) return 0; // only drills on the centre line
    const reach = latheReach(tool), uz = b.z - a.z, ux = b.x - a.x, z0 = -stock.length;
    const cell = v => Math.trunc(clamp(v, -1, nx));
    const i0 = Math.max(0, cell(Math.ceil((Math.min(a.z, b.z) - z0) / dx - 0.5)));
    const i1 = Math.min(nx - 1, cell(Math.floor((Math.max(a.z, b.z) + reach - z0) / dx - 0.5)));
    let removed = 0;
    for (let i = i0; i <= i1; i++) {
      const z = z0 + (i + 0.5) * dx;
      // The part of the move during which the tool covers this slice.
      let lo = 0, hi = 1;
      if (Math.abs(uz) < 1e-12) {
        if (z - a.z < 0 || z - a.z > reach) continue;
      } else {
        const t0 = (z - reach - a.z) / uz, t1 = (z - a.z) / uz;
        lo = Math.max(lo, Math.min(t0, t1));
        hi = Math.min(hi, Math.max(t0, t1));
        if (lo > hi) continue;
      }
      // Radius of the tool surface at this slice: lowest for outside tools, highest inside.
      const at = t => {
        const edge = latheProfile(tool, clamp(z - a.z - uz * t, 0, reach));
        if (drill) return -edge;
        return inside ? -(a.x + ux * t - edge) : a.x + ux * t + edge;
      };
      for (let k = 0; k < 24; k++) { // convex along the move
        const p = lo + (hi - lo) / 3, q = hi - (hi - lo) / 3;
        if (at(p) < at(q)) hi = q;
        else lo = p;
      }
      const found = at((lo + hi) / 2);
      const surface = f(inside ? -found : Math.max(found, 0));
      const outer = heights[i], inner = heights[nx + i];
      const before = Math.max(0, outer * outer - inner * inner);
      if (inside) {
        if (surface <= f(inner + EPS)) continue;
        heights[nx + i] = Math.min(surface, f(stock.diameter / 2));
      } else {
        if (surface >= f(outer - EPS)) continue;
        heights[i] = surface;
      }
      const after = Math.max(0, heights[i] * heights[i] - heights[nx + i] * heights[nx + i]);
      removed += Math.PI * (before - after) * dx;
      heights[2 * nx + i] = 0; // turned away any thread here
    }
    return removed;
  }

  // A V-shaped tool. On a threading pass the spindle and feed are locked
  // together, so the groove comes round again every pitch.
  thread(a, b, tool, lead, phase) {
    const { stock, nx, dx, heights } = this;
    const inside = tool.type === 'THREADBORE';
    const slope = 1 / Math.tan(tool.angle / 2 * Math.PI / 180);
    const lo = Math.min(a.z, b.z), hi = Math.max(a.z, b.z), uz = b.z - a.z, z0 = -stock.length;
    const wide = lead > 0 ? lead : 6;
    const i0 = clamp(Math.floor((lo - wide - z0) / dx), 0, nx - 1);
    const i1 = clamp(Math.ceil((hi + wide - z0) / dx), 0, nx - 1);
    let removed = 0;
    for (let i = i0; i <= i1; i++) {
      const z = z0 + (i + 0.5) * dx;
      let p = clamp(z, lo, hi); // where the tip is nearest this slice
      if (lead > 0) {
        const turns = (z - phase) / lead;
        p = phase + Math.sign(turns) * Math.round(Math.abs(turns)) * lead;
        if (p < lo - 1e-6 || p > hi + 1e-6) continue;
      }
      const x = Math.abs(uz) > 1e-12 ? a.x + (b.x - a.x) * clamp((p - a.z) / uz, 0, 1) : Math.min(a.x, b.x);
      if (Math.abs(z - p) > Math.max(1.8, 0.45 * lead)) continue; // past the edge of the small insert
      const rise = Math.abs(z - p) * slope;
      const outer = heights[i], inner = heights[nx + i];
      const before = Math.max(0, outer * outer - inner * inner);
      if (inside) {
        const surface = f(x - rise);
        if (surface <= f(inner + EPS)) continue;
        heights[nx + i] = Math.min(surface, f(stock.diameter / 2));
      } else {
        const surface = f(Math.max(x + rise, 0));
        if (surface >= f(outer - EPS)) continue;
        heights[i] = surface;
      }
      if (lead > 0) heights[2 * nx + i] = lead;
      const after = Math.max(0, heights[i] * heights[i] - heights[nx + i] * heights[nx + i]);
      removed += Math.PI * (before - after) * dx;
    }
    return removed;
  }

  /** Whether the holder or shank above the cutting part touches what is left. */
  holderRubs(a, b, tool) {
    const { stock, nx, ny, dx, dy, heights } = this;
    const travel = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
    if (stock.bar) {
      if (tool.type !== 'TURN' && tool.type !== 'GROOVE') return false;
      const reach = tool.type === 'TURN' ? 15 : 26;
      const back = tool.type === 'TURN' ? INSERT_LENGTH : tool.width;
      const steps = clamp(Math.trunc(travel / 2) + 1, 1, 200);
      for (let k = 0; k <= steps; k++) {
        const x = a.x + (b.x - a.x) * k / steps, z = a.z + (b.z - a.z) * k / steps;
        if (x + reach >= stock.diameter / 2) continue;
        const i0 = Math.max(0, Math.trunc((z + stock.length) / dx)), i1 = Math.min(nx - 1, Math.trunc((z + back + stock.length) / dx));
        for (let i = i0; i <= i1; i++) if (heights[i] > x + reach + 0.1) return true;
      }
      return false;
    }
    const out = stickout(tool);
    if (Math.min(a.z, b.z) + out >= 0) return false; // the holder stays above the stock
    const inner = tool.diameter / 2, outer = Math.max(inner + 6, 16);
    const steps = clamp(Math.trunc(travel / (outer / 2)) + 1, 1, 500);
    for (let k = 0; k <= steps; k++) {
      const px = a.x + (b.x - a.x) * k / steps, py = a.y + (b.y - a.y) * k / steps, limit = a.z + (b.z - a.z) * k / steps + out;
      if (limit >= 0) continue;
      const i0 = Math.max(0, Math.trunc((px - outer - stock.x) / dx)), i1 = Math.min(nx - 1, Math.trunc((px + outer - stock.x) / dx));
      const j0 = Math.max(0, Math.trunc((py - outer - stock.y) / dy)), j1 = Math.min(ny - 1, Math.trunc((py + outer - stock.y) / dy));
      for (let j = j0; j <= j1; j++)
        for (let i = i0; i <= i1; i++) {
          const d = Math.hypot(stock.x + (i + 0.5) * dx - px, stock.y + (j + 0.5) * dy - py);
          if (d > inner + Math.max(dx, dy) && d <= outer && heights[j * nx + i] > limit + 0.05) return true;
        }
    }
    return false;
  }
}

Object.assign(StockMap.prototype, voxelMethods(stickout));

function beyondTravel(p, k) {
  if (k.bar) return Math.abs(p.x) > 150 || p.z > 300;
  const around = 200, up = 150; // a small bench mill
  return p.x < k.x - around || p.x > k.x + k.w + around || p.y < k.y - around || p.y > k.y + k.l + around || p.z > up;
}
const overStock = (s, k) => Math.max(s.from.x, s.to.x) > k.x && Math.min(s.from.x, s.to.x) < k.x + k.w &&
  Math.max(s.from.y, s.to.y) > k.y && Math.min(s.from.y, s.to.y) < k.y + k.l;

/** A full run of the program: what it found, plus snapshots for quick rewinding. */
export function analyze(program, maxCells = 500) {
  const out = { frames: [], problems: [], removed: 0 };
  const map = new StockMap(program.stock, maxCells);
  const crashed = new Set();
  let table = false, rubbed = false, travelled = false, noHole = false;
  const gap = program.duration / (program.stock.five ? FRAMES / 2 : FRAMES); // 3D snapshots are big
  let next = gap;
  const segs = program.segments;
  const problem = (s, severity, message) => out.problems.push({ line: s.line, severity, message });
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    if (s.type === 'cut' || s.type === 'rapid') {
      if (!travelled && beyondTravel(s.to, program.stock)) {
        travelled = true;
        problem(s, 'warning', 'Move goes beyond the travel of a small machine');
      }
      const tool = program.tools.get(s.tool);
      if (tool && !noHole && tool.type === 'BORE' && s.to.z < 0 && s.to.z > -program.stock.length) {
        const slice = Math.trunc(clamp((s.to.z + program.stock.length) / map.dx, 0, map.nx - 1));
        const hole = map.heights[map.nx + slice];
        if (hole * 2 < MIN_BORE - 0.01 && s.to.x > hole + 0.05) {
          noHole = true;
          problem(s, 'error', 'Crash: the boring bar needs a hole of at least 7 mm; drill one first');
        }
      }
      if (tool && program.stock.five) {
        const ub = toolAxis(s.a1, s.c1);
        const v = map.carve(s.from, s.to, toolAxis(s.a0, s.c0), ub, tool);
        out.removed += v;
        // A single grid point is the limit of what can be told apart.
        if (s.type === 'rapid' && v > 4 * map.voxel * map.voxel * map.voxel && !crashed.has(s.line)) {
          crashed.add(s.line);
          problem(s, 'error', 'Crash: rapid move (G0) runs through the stock');
        }
        if (!rubbed && map.holderRubsTilted(s.to, ub, tool)) {
          rubbed = true;
          problem(s, 'error', 'Crash: the tool holder rubs the workpiece');
        }
      } else if (tool) {
        const v = map.cut(s.from, s.to, tool, s.lead, s.phase);
        out.removed += v;
        if (s.type === 'rapid' && v > RAPID_LIMIT && !crashed.has(s.line)) {
          crashed.add(s.line);
          problem(s, 'error', 'Crash: rapid move (G0) runs through the stock');
        }
        if (!rubbed && map.holderRubs(s.from, s.to, tool)) {
          rubbed = true;
          problem(s, 'error', 'Crash: the tool holder rubs the workpiece');
        }
      }
      if (program.lathe) {
        const chuck = -program.stock.length;
        if (!table && Math.min(s.from.z, s.to.z) < chuck && Math.min(s.from.x, s.to.x) < program.stock.diameter / 2 + 5) {
          table = true;
          problem(s, 'error', 'Crash: the tool reaches the chuck');
        }
        if (tool?.type === 'DRILL' && Math.max(Math.abs(s.from.x), Math.abs(s.to.x)) > 0.05 && Math.min(s.from.z, s.to.z) < program.stock.face &&
          Math.min(Math.abs(s.from.x), Math.abs(s.to.x)) < program.stock.diameter / 2 && !crashed.has(s.line)) {
          crashed.add(s.line);
          problem(s, 'error', 'Crash: a drill can only cut on the centre line (X0)');
        }
      } else if (!table && Math.min(s.from.z, s.to.z) < -program.stock.t - 1 && overStock(s, program.stock)) {
        table = true;
        problem(s, 'warning', 'Tool goes more than 1 mm below the stock, into the table');
      }
    }
    if (gap > 0 && s.t1 >= next && i + 1 < segs.length) {
      out.frames.push({ time: s.t1, index: i + 1, heights: map.heights.slice() });
      next = (Math.floor(s.t1 / gap) + 1) * gap;
    }
  }
  out.finished = map.heights;
  return out;
}

function positionAt(s, time) {
  const span = s.t1 - s.t0;
  const t = span > 0 ? clamp((time - s.t0) / span, 0, 1) : 1;
  return { x: s.from.x + (s.to.x - s.from.x) * t, y: s.from.y + (s.to.y - s.from.y) * t, z: s.from.z + (s.to.z - s.from.z) * t };
}

export function anglesAt(s, time) {
  const span = s.t1 - s.t0;
  const t = span > 0 ? clamp((time - s.t0) / span, 0, 1) : 1;
  return { a: s.a0 + (s.a1 - s.a0) * t, c: s.c0 + (s.c1 - s.c0) * t };
}

/**
 * The finished piece of lathe bar: slices [from, to). Slices [0, held) stay in
 * the chuck; held is 0 unless the program parted the piece off.
 */
export function finishedPart(m) {
  // A wall thinner than this snaps off.
  const solid = i => f(m.heights[i] - m.heights[m.nx + i]) > f(0.2);
  let first = 0, end = m.nx;
  while (end > 0 && !solid(end - 1)) end--;
  while (first < end && !solid(first)) first++;
  for (let i = first; i < end; i++) {
    if (solid(i)) continue;
    let next = i;
    while (!solid(next)) next++;
    return { held: i, from: next, to: end };
  }
  return { held: 0, from: 0, to: end };
}

export const EJECT_SECONDS = 2.5; // long enough for any bar to land

/** Where the part is this long after the program ends, in mm: the jaws open, it slides out and drops. */
export function ejection(seconds, parted, fall) {
  const ease = (from, to, t) => {
    const k = clamp((t - from) / (to - from), 0, 1);
    return k * k * (3 - 2 * k);
  };
  const opening = parted ? 0 : 0.4, sliding = parted ? 0.4 : 0.8;
  const falling = Math.max(seconds - opening - sliding, 0);
  return {
    open: parted ? 0 : 4 * ease(0, opening, seconds),
    out: (parted ? 3 : 16) * ease(opening, opening + sliding, seconds),
    drop: Math.min(300 * falling * falling, Math.max(fall, 0)),
  };
}

export class Simulation {
  constructor(program, maxCells = 500) {
    this.program = program;
    this.map = new StockMap(program.stock, maxCells);
    this.frames = [];
    this.now = 0;
    this.index = 0;
    this.changed = true;
  }
  get time() { return this.now; }
  get duration() { return this.program.duration; }
  takeChanged() { const c = this.changed; this.changed = false; return c; }
  seek(time) {
    const t = clamp(time, 0, this.program.duration);
    let frame = null;
    for (const fr of this.frames) if (fr.time <= t) frame = fr;
    if (t < this.now || (frame && frame.time > this.now)) {
      if (frame) {
        this.map.heights.set(frame.heights);
        if (this.program.stock.five) this.map.touchAll();
      } else this.map.reset();
      this.now = frame ? frame.time : 0;
      this.index = frame ? frame.index : 0;
      this.changed = true;
    }
    const segs = this.program.segments;
    for (; this.index < segs.length; this.index++) {
      const s = segs[this.index];
      const tool = this.program.tools.get(s.tool);
      if (tool && (s.type === 'cut' || s.type === 'rapid') && this.program.stock.five) {
        const from = Math.max(this.now, s.t0), to = Math.min(t, s.t1), p = anglesAt(s, from), q = anglesAt(s, to);
        if (this.map.carve(positionAt(s, from), positionAt(s, to), toolAxis(p.a, p.c), toolAxis(q.a, q.c), tool) > 0) this.changed = true;
      } else if (tool && (s.type === 'cut' || s.type === 'rapid'))
        if (this.map.cut(positionAt(s, Math.max(this.now, s.t0)), positionAt(s, Math.min(t, s.t1)), tool, s.lead, s.phase) > 0) this.changed = true;
      if (t < s.t1) break;
    }
    this.now = t;
  }
  state() {
    const segs = this.program.segments;
    if (!segs.length) return { pos: { ...HOME }, line: 0, toolNumber: 0, tool: null, feed: 0, spindle: 0, done: false, reverse: false, a: 0, c: 0 };
    const s = segs[Math.min(this.index, segs.length - 1)];
    return {
      pos: positionAt(s, this.now), line: s.line, toolNumber: s.tool, tool: this.program.tools.get(s.tool) ?? null,
      feed: s.feed, spindle: s.spindle, done: this.now >= this.program.duration, reverse: s.reverse, ...anglesAt(s, this.now),
    };
  }
  timeOfLine(line) {
    const s = this.program.segments.find(x => x.line >= line);
    return s ? s.t0 : this.program.duration;
  }
  /** When this line has just run, for showing the machine at a line picked in the editor.
   *  A line that moves nothing shows the nearest line above it that does. */
  timeAfterLine(line) {
    const segs = this.program.segments;
    let moving = 0; // not simply the segment before: subprograms and cycles run out of line order
    for (const s of segs) if (s.line <= line && s.line > moving) moving = s.line;
    if (!moving) return 0;
    let i = segs.findIndex(s => s.line === moving);
    while (i + 1 < segs.length && segs[i + 1].line === moving) i++;
    // A hair before the end, so the state still reads as this line and not the next.
    return Math.max(segs[i].t0, segs[i].t1 - 1e-7);
  }
  endOfCurrentLine() {
    const segs = this.program.segments;
    if (this.index >= segs.length) return this.program.duration;
    let i = this.index;
    while (i + 1 < segs.length && segs[i + 1].line === segs[i].line) i++;
    return segs[i].t1;
  }
}
