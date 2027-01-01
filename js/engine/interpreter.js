// The G-code interpreter. Port of src/core/gcode.cpp; lathe cycles are in
// lathe-cycles.js and G41/G42 in compensation.js, as in the desktop app.
import { fmt, readNumber, parseDirective, newTool, newStock, sameShape, isLatheTool, isMillTool } from './directives.js';
import { compensate } from './compensation.js';
import { latheCycles } from './lathe-cycles.js';

export const RAPID_FEED = 6000; // mm/min, assumed rapid rate for time estimates
export const HOME = { x: 0, y: 0, z: 75 }; // machine zero, expressed in work coordinates

const TOOL_CHANGE_SECONDS = 3, DEFAULT_FEED = 100, ARC_TOLERANCE = 0.01, PECK_CLEARANCE = 0.25;
const ROTARY_RATE = 60, ROTARY_FEED = 30; // degrees a second: rapid table moves, and at most while cutting
const MAX_PROBLEMS = 500, TAU = 2 * Math.PI, INCH = 25.4;
const AXES = ['x', 'y', 'z'], LETTERS = ['X', 'Y', 'Z'];

// G numbers are kept as tenths, so G90.1 is 901.
const isCycle = g => [730, 810, 820, 830, 850, 890].includes(g);
const isMotion = g => [0, 10, 20, 30, 800].includes(g) || isCycle(g);
const isIgnored = g => g === 400 || g === 430 || g === 434 || g === 490 || (g >= 540 && g <= 590) || g === 610 || g === 640 || g === 940;
const UNSUPPORTED = { 840: 'G84 tapping', 930: 'G93 inverse time feed', 950: 'G95 feed per revolution' };
const planeOf = g => g === 180 ? { a: 'z', b: 'x', c: 'y', i: 'K', j: 'I' }
  : g === 190 ? { a: 'y', b: 'z', c: 'x', i: 'J', j: 'K' }
    : { a: 'x', b: 'y', c: 'z', i: 'I', j: 'J' };
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
const lround = v => Math.sign(v) * Math.round(Math.abs(v));
const zero = () => ({ x: 0, y: 0, z: 0 });

export function tokenize(raw) {
  const out = { words: [], comments: [], error: '' };
  let code = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '(') {
      const end = raw.indexOf(')', i);
      if (end < 0) { out.error = 'Comment is missing its closing )'; break; }
      out.comments.push(raw.slice(i + 1, end));
      i = end;
    } else if (c === ';') {
      out.comments.push(raw.slice(i + 1));
      break;
    } else if (!/\s/.test(c)) code += c.toUpperCase();
  }
  if (code.startsWith('/')) code = code.slice(1); // block delete: run the line anyway
  if (code === '%') return out;
  for (let i = 0; i < code.length;) {
    const v = /[A-Z]/.test(code[i]) ? readNumber(code, i + 1) : null;
    if (!v) {
      const rest = code.slice(i, i + 12);
      out.error = /[#[\]=]/.test(rest) ? `Macro variables and expressions are not supported: "${rest}"` : `Cannot read "${rest}"`;
      break;
    }
    out.words.push({ letter: code[i], value: v.value });
    i = v.end;
  }
  return out;
}

class Interpreter {
  constructor() {
    this.prog = { lathe: false, segments: [], problems: [], tools: new Map(), stock: newStock(), duration: 0 };
    this.lines = [];
    this.next = 0;
    this.lathe = false;
    this.home = { ...HOME };
    this.radiusPerX = 0.5; // lathe X words are diameters unless G8
    this.maxRpm = 3000;
    this.surfaceSpeed = false; // G96
    this.perRev = false;
    this.setup = { depth: 0, retract: 0.5, reliefX: 0, reliefZ: 0, passes: 1, minDepth: 0.05, finish: 0.05, springs: 1, z: 0, x: 0, taper: 0 };
    this.lead = 0; this.phase = 0;
    this.capturing = false;
    this.comps = []; this.compOn = false;
    this.offsets = [zero(), zero(), zero(), zero(), zero(), zero()]; // G54 to G59
    this.local = zero(); this.shift = zero(); // G52 and G92
    this.wcs = 0;
    this.calls = [];
    this.seen = new Set();
    this.stockSet = false;
    this.line = 0;
    this.time = 0;
    this.pos = { ...HOME };
    this.five = false; // the A and C axes are in use
    this.atA = 0; this.atC = 0; // where they are, in degrees
    this.toA = 0; this.toC = 0; // where the next move takes them
    this.motion = 0;
    this.plane = 170;
    this.unit = 1;
    this.absolute = true;
    this.arcAbsolute = false;
    this.feed = 0;
    this.spindle = 0;
    this.spindleOn = false;
    this.spindleReverse = false;
    this.tool = 0;
    this.nextTool = 0;
    this.retractInitial = true;
    this.cycle = null;
  }

  report(severity, message, once) {
    if (once) {
      if (this.seen.has(once)) return;
      this.seen.add(once);
    }
    if (this.prog.problems.length < MAX_PROBLEMS) this.prog.problems.push({ line: this.line, severity, message });
  }
  error(message, once) { this.report('error', message, once); }
  warn(message, once) { this.report('warning', message, once); }

  push(type, to, seconds, rate) {
    if (this.prog.segments.length > 400000) return;
    this.prog.segments.push({
      type, line: this.line, from: this.pos, to: { ...to }, t0: this.time, t1: this.time + seconds, tool: this.tool, feed: rate,
      spindle: this.spindleOn ? this.rpm((this.pos.x + to.x) / 2) : 0, reverse: this.spindleReverse, lead: this.lead, phase: this.phase,
      a0: this.atA, c0: this.atC, a1: this.toA, c1: this.toC,
    });
    this.atA = this.toA; this.atC = this.toC;
    this.time += seconds;
    this.pos = { ...to };
  }
  // A target is [x, y, z] with nulls for the axes not given.
  resolve(t) { return { x: t[0] ?? this.pos.x, y: t[1] ?? this.pos.y, z: t[2] ?? this.pos.z }; }
  distance(p) { return Math.hypot(p.x - this.pos.x, p.y - this.pos.y, p.z - this.pos.z); }
  rapid(to) {
    const d = this.distance(to), turn = this.turning();
    if (d > 1e-9 || turn > 1e-9) this.push('rapid', to, Math.max(d / RAPID_FEED * 60, turn / ROTARY_RATE), RAPID_FEED);
  }
  turning() { return Math.max(Math.abs(this.toA - this.atA), Math.abs(this.toC - this.atC)); }
  rapidZ(z) { this.rapid({ x: this.pos.x, y: this.pos.y, z }); }
  cutZ(z) { this.cut({ x: this.pos.x, y: this.pos.y, z }); }
  rpm(radius) {
    if (!this.surfaceSpeed) return this.spindle;
    const v = this.spindle * (this.unit === 1 ? 1000 : 304.8); // m/min or ft/min, in mm
    return Math.min(this.maxRpm, v / (TAU * Math.max(radius, 0.01)));
  }
  dwell(seconds) { if (seconds > 0) this.push('dwell', this.pos, seconds, 0); }

  cut(to) {
    const d = this.distance(to);
    if (d < 1e-9 && this.turning() < 1e-9) return;
    if (this.lathe && this.surfaceSpeed && Math.abs(to.x - this.pos.x) > 1.0001 && this.lead <= 0) {
      // The spindle speeds up toward the centre, so time the move in pieces.
      const from = this.pos, n = Math.min(500, Math.ceil(Math.abs(to.x - from.x)));
      for (let k = 1; k <= n; k++) {
        const f = k / n;
        this.cut({ x: from.x + (to.x - from.x) * f, y: 0, z: from.z + (to.z - from.z) * f });
      }
      return;
    }
    if (!this.tool) {
      if (this.nextTool) this.warn(`T${this.nextTool} is selected but there is no M6 to load it`, 'no-m6');
      this.tool = this.nextTool || 1;
    }
    if (!(this.feed > 0) && this.lead <= 0) this.error('Cutting move without a feed rate (F)', 'no-feed');
    if (!this.spindleOn) this.error('Cutting move with the spindle stopped (add S and M3)', 'spindle-' + this.tool);
    else if (!(this.spindle > 0)) this.warn('Spindle is on but no speed (S) is set', 'no-speed');
    let rate = this.feed > 0 ? this.feed : DEFAULT_FEED;
    if (this.lead > 0) {
      const turns = this.rpm((this.pos.x + to.x) / 2);
      rate = turns > 0 ? this.lead * turns : DEFAULT_FEED;
    } else if (this.perRev) {
      const turns = this.rpm((this.pos.x + to.x) / 2);
      rate = this.feed > 0 && turns > 0 ? this.feed * turns : DEFAULT_FEED; // mm/min
    }
    this.push('cut', to, Math.max(d / rate * 60, this.turning() / ROTARY_FEED), rate);
  }

  arc(target, p, clockwise) {
    const pl = planeOf(this.plane);
    const start = this.pos, end = this.resolve(target);
    const sa = start[pl.a], sb = start[pl.b], ea = end[pl.a], eb = end[pl.b];
    const chord = Math.hypot(ea - sa, eb - sb);
    let ca, cb;
    if ('R' in p) {
      const r = p.R * this.unit;
      if (chord < 1e-6) return this.error('An arc with R cannot be a full circle; use I and J');
      const h2 = r * r - chord * chord / 4;
      if (h2 < -0.01 * Math.abs(r)) return this.error(`Arc radius R${fmt(p.R)} is too small to reach the end point`);
      const h = Math.sqrt(Math.max(0, h2)) * (clockwise ? 1 : -1) * (r > 0 ? 1 : -1);
      ca = (sa + ea) / 2 + (eb - sb) / chord * h;
      cb = (sb + eb) / 2 - (ea - sa) / chord * h;
    } else {
      const i = p[pl.i], j = p[pl.j];
      if (i === undefined && j === undefined) return this.error(`Arc needs a centre (${pl.i}, ${pl.j}) or a radius (R)`);
      if (this.arcAbsolute) {
        if (i === undefined || j === undefined) return this.error(`Absolute arc centres (G90.1) need both ${pl.i} and ${pl.j}`);
        ca = i * this.unit;
        cb = j * this.unit;
      } else {
        ca = sa + (i ?? 0) * this.unit;
        cb = sb + (j ?? 0) * this.unit;
      }
    }
    const r0 = Math.hypot(sa - ca, sb - cb), r1 = Math.hypot(ea - ca, eb - cb);
    if (r0 < 1e-6) return this.error('Arc radius is zero');
    if (Math.abs(r0 - r1) > Math.max(0.05, r0 * 0.001)) return this.error(`Arc end point is ${fmt(Math.abs(r0 - r1))} mm off the circle`);

    const a0 = Math.atan2(sb - cb, sa - ca), a1 = Math.atan2(eb - cb, ea - ca);
    let sweep = TAU;
    if (chord >= 1e-6) {
      sweep = (clockwise ? a0 - a1 : a1 - a0) % TAU;
      if (sweep < 0) sweep += TAU;
    }
    const step = 2 * Math.acos(Math.max(0.9, 1 - ARC_TOLERANCE / Math.max(r0, ARC_TOLERANCE)));
    const n = Math.max(1, Math.ceil(sweep / step));
    for (let k = 1; k < n; k++) {
      const f = k / n;
      const angle = a0 + (clockwise ? -sweep : sweep) * f;
      const r = r0 + (r1 - r0) * f;
      const q = zero();
      q[pl.a] = ca + r * Math.cos(angle);
      q[pl.b] = cb + r * Math.sin(angle);
      q[pl.c] = start[pl.c] + (end[pl.c] - start[pl.c]) * f;
      this.cut(q);
    }
    this.cut(end);
  }

  drill(code, p) {
    const name = 'G' + code / 10, U = this.unit;
    if (this.plane !== 170) return this.error('Drilling cycles are only supported in the XY plane (G17)');
    if (Math.abs(this.atA) > 1e-9) return this.error('Drilling cycles are only simulated with the table level (A0)');
    if (!this.cycle) this.cycle = { initial: this.pos.z };
    const c = this.cycle;
    if ('R' in p) c.r = (this.absolute ? 0 : this.pos.z) + p.R * U;
    if ('Z' in p) c.z = (this.absolute ? 0 : c.r ?? this.pos.z) + p.Z * U;
    if ('Q' in p) c.q = p.Q * U;
    if ('P' in p) c.p = p.P;
    if (c.z === undefined || c.r === undefined) return this.error(name + ' needs a depth (Z) and a retract height (R)');
    const bottom = c.z, retract = c.r;
    if (bottom > retract) return this.error(name + ' depth Z is above the retract height R');
    const pecking = code === 730 || code === 830;
    if (pecking && !((c.q ?? 0) > 0)) return this.error(name + ' needs a peck depth (Q) greater than 0');
    if (pecking && (retract - bottom) / c.q > 10000) return this.error('Peck depth Q is too small for this hole');
    const repeats = Math.trunc(clamp(p.L ?? 1, 1, 1000));
    for (let k = 0; k < repeats; k++) {
      const x = 'X' in p ? (this.absolute ? 0 : this.pos.x) + p.X * U : this.pos.x;
      const y = 'Y' in p ? (this.absolute ? 0 : this.pos.y) + p.Y * U : this.pos.y;
      if (this.pos.z < retract) this.rapidZ(retract);
      this.rapid({ x, y, z: this.pos.z });
      this.rapidZ(retract);
      if (pecking) {
        for (let depth = retract; depth > bottom + 1e-9;) {
          depth = Math.max(bottom, depth - c.q);
          this.cutZ(depth);
          if (depth <= bottom + 1e-9) break;
          if (code === 830) this.rapidZ(retract);
          this.rapidZ(Math.min(retract, depth + PECK_CLEARANCE));
        }
      } else this.cutZ(bottom);
      if (code === 820 || code === 890) this.dwell(c.p ?? 0);
      if (code === 850 || code === 890) this.cutZ(retract);
      this.rapidZ(this.retractInitial ? Math.max(c.initial, retract) : retract);
    }
  }

  // Work offsets. Every position is measured from the stock's zero, which is
  // where G54 starts out. Returns true if the line only set an offset.
  setOffsets(g, p) {
    let set = false;
    for (const v of g) {
      if (v >= 540 && v <= 590 && v % 10 === 0) this.wcs = (v - 540) / 10;
      else if (v === 921) { this.shift = zero(); set = true; }
    }
    const table = g.includes(100), localShift = g.includes(520);
    const preset = this.lathe ? g.includes(500) && ('X' in p || 'Z' in p) : g.includes(920); // "the tool is now at"
    if (!table && !localShift && !preset) return set;

    const size = axis => axis === 0 && this.lathe ? this.radiusPerX * this.unit : this.unit;
    const mode = Math.trunc(p.L ?? 0);
    let which = Math.trunc(p.P ?? 0) - 1;
    if (which < 0) which = this.wcs;
    if (table && ((mode !== 2 && mode !== 20) || which > 5)) {
      this.error('Only G10 L2 and G10 L20 with P0 to P6 are simulated', 'g10');
      return true;
    }
    for (let i = 0; i < 3; i++) {
      const word = p[LETTERS[i]], a = AXES[i];
      if (word === undefined) continue;
      const value = word * size(i);
      if (table) this.offsets[which][a] = mode === 2 ? value : this.pos[a] - value - this.local[a] - this.shift[a];
      else if (localShift) this.local[a] = value;
      else this.shift[a] = this.pos[a] - this.offsets[this.wcs][a] - this.local[a] - value;
    }
    if ('S' in p && preset && this.lathe) this.maxRpm = Math.max(p.S, 0);
    return true;
  }

  // Turns programmed coordinates into distances from the stock's zero.
  applyOffsets(p) {
    const o = this.offsets[this.wcs];
    const total = { x: o.x + this.local.x + this.shift.x, y: o.y + this.local.y + this.shift.y, z: o.z + this.local.z + this.shift.z };
    const add = (word, mm) => { if (word in p) p[word] += mm; };
    if (this.absolute) {
      add('X', total.x / (this.lathe ? this.radiusPerX * this.unit : this.unit));
      add('Y', total.y / this.unit);
      add('Z', total.z / this.unit);
      if (!this.lathe && isCycle(this.motion)) add('R', total.z / this.unit);
    }
    if (!this.lathe && this.arcAbsolute && (this.motion === 20 || this.motion === 30)) {
      add('I', total.x / this.unit);
      add('J', total.y / this.unit);
      add('K', total.z / this.unit);
    }
  }

  // G41 and G42. The radius comes from tool D on the mill (or the tool in the
  // spindle), and from the nose radius of the turning tool on the lathe.
  startComp(g, p) {
    this.endComp();
    const number = !this.lathe && 'D' in p ? Math.trunc(p.D) : this.tool || this.nextTool;
    const found = this.prog.tools.get(number);
    const range = { first: this.prog.segments.length, last: 0, side: g === 420 ? 1 : -1, radius: 0, line: this.line, inside: false };
    if (found) {
      range.radius = this.lathe ? found.nose : found.diameter / 2;
      range.inside = found.type === 'BORE';
    }
    if (!found || (this.lathe && found.type !== 'TURN' && found.type !== 'BORE'))
      return this.error(`G4${g === 420 ? 2 : 1}${this.lathe ? ' needs a TURN or BORE tool' : ' needs a tool with a known size (D)'}, described above this line`);
    this.comps.push(range);
    this.compOn = true;
  }
  endComp() {
    if (this.compOn) this.comps[this.comps.length - 1].last = this.prog.segments.length;
    this.compOn = false;
  }

  comment(text) {
    const d = parseDirective(text);
    if (!d) return;
    if (d.error) this.error(d.error);
    else if (d.stock) {
      if (d.stock.bar !== this.lathe) return this.error('This program has both mill and lathe stock; the mill stock is ignored');
      if (this.stockSet) this.warn('Stock is defined more than once; the last one is used');
      this.prog.stock = d.stock;
      this.stockSet = true;
    } else if (d.tool) {
      if (this.lathe ? !isLatheTool(d.tool.type) : !isMillTool(d.tool.type))
        return this.error(d.tool.type + (this.lathe ? ' is a mill tool and cannot be used on the lathe' : ' is a lathe tool and cannot be used on the mill'));
      const old = this.prog.tools.get(d.tool.number);
      if (old && !sameShape(old, d.tool)) this.warn(`T${d.tool.number} is defined twice with different sizes; the last one is used`);
      this.prog.tools.set(d.tool.number, d.tool);
    }
  }

  block(words) { // true at end of program
    const g = [], m = [], p = {};
    for (const w of words) {
      if (w.letter === 'G') g.push(lround(clamp(w.value, -1, 9999) * 10));
      else if (w.letter === 'M') m.push(lround(clamp(w.value, -1, 9999)));
      else if (w.letter in p) {
        this.error(w.letter + ' appears twice on this line. This line was skipped.');
        return false;
      } else p[w.letter] = w.value;
    }
    if (this.lathe) return this.latheBlock(g, m, p);
    if (g.filter(isMotion).length > 1) {
      this.error('Two motion commands on one line. This line was skipped.');
      return false;
    }
    for (const axis of ['B', 'U', 'V', 'W'])
      if (axis in p) this.warn(`The ${axis} axis is not simulated`, 'axis-' + axis);

    // Modal settings take effect before motion on the same line.
    let machineCoords = false, goHome = false, isDwell = false;
    for (const v of g) {
      const name = 'G' + fmt(v / 10);
      if (v === 170 || v === 180 || v === 190) this.plane = v;
      else if (v === 200) this.unit = INCH;
      else if (v === 210) this.unit = 1;
      else if (v === 900) this.absolute = true;
      else if (v === 910) this.absolute = false;
      else if (v === 901) this.arcAbsolute = true;
      else if (v === 911) this.arcAbsolute = false;
      else if (v === 980) this.retractInitial = true;
      else if (v === 990) this.retractInitial = false;
      else if (v === 40) isDwell = true;
      else if ((v === 410 || v === 420) && this.five) this.error('G41 and G42 are not simulated on the 5-axis mill', 'five-comp');
      else if (v === 410 || v === 420) this.startComp(v, p);
      else if (v === 400) this.endComp();
      else if (v === 434) continue; // tool centre point control: how 5-axis moves are read anyway
      else if (v === 280 || v === 300) goHome = true;
      else if (v === 530) machineCoords = true;
      else if (isMotion(v)) {
        this.motion = v;
        if (!isCycle(v)) this.cycle = null;
      } else if (v === 100 || v === 520 || v === 920 || v === 921) continue; // offsets, below
      else if (UNSUPPORTED[v]) this.error(UNSUPPORTED[v] + ' is not simulated; the real cut will differ', name);
      else if (!isIgnored(v)) this.warn(name + ' is not recognised and was ignored', name);
    }

    if ('F' in p) {
      if (p.F > 0) this.feed = p.F * this.unit;
      else this.error('Feed rate (F) must be greater than 0');
    }
    if ('S' in p) this.spindle = p.S;
    if ('T' in p) this.nextTool = Math.trunc(clamp(p.T, 0, 9999));

    const stop = this.mCodes(m, p);
    if (this.setOffsets(g, p)) return stop;
    if (!machineCoords && !isDwell) this.applyOffsets(p);

    const target = [null, null, null];
    for (let i = 0; i < 3; i++)
      if (LETTERS[i] in p) target[i] = p[LETTERS[i]] * this.unit + (machineCoords ? HOME[AXES[i]] : this.absolute ? 0 : this.pos[AXES[i]]);
    const any = target.some(v => v !== null);

    // A and C turn with the move on this line.
    const relative = !(this.absolute || machineCoords);
    this.toA = 'A' in p ? p.A + (relative ? this.atA : 0) : this.atA;
    this.toC = 'C' in p ? p.C + (relative ? this.atC : 0) : this.atC;
    if (this.toA < -120 || this.toA > 120) {
      this.error(`A${fmt(this.toA)} is beyond the table's tilt of 120 degrees`);
      this.toA = this.atA;
    }
    const rotates = this.turning() > 1e-9;
    if (rotates && (this.motion === 20 || this.motion === 30) && any) {
      this.error('A and C cannot turn during an arc (G2, G3)');
      this.toA = this.atA; this.toC = this.atC;
    }

    if (isDwell) this.dwell(p.P ?? p.X ?? 0);
    else if (goHome) {
      if (any) {
        this.rapid(this.resolve(target));
        this.rapid(this.resolve(target.map((v, i) => v === null ? null : HOME[AXES[i]])));
      } else this.rapid(HOME);
    } else if (isCycle(this.motion)) {
      if (any) this.drill(this.motion, p);
    } else if (this.motion === 20 || this.motion === 30) {
      const pl = planeOf(this.plane);
      if (machineCoords) this.error('G53 only works with G0 and G1');
      else if (any || pl.i in p || pl.j in p) this.arc(target, p, this.motion === 20);
    } else if (any || (rotates && (this.motion === 0 || this.motion === 10))) {
      if (this.motion === 0) this.rapid(this.resolve(target));
      else if (this.motion === 10) this.cut(this.resolve(target));
      else this.error('Axis movement after G80 without a motion command (G0, G1, ...)');
    }
    this.atA = this.toA; this.atC = this.toC; // also when the line only turned the table in place
    return stop;
  }

  // M98 P(number) L(times) runs the block of lines starting at O(number) up to its M99.
  callSub(p) {
    const number = Math.trunc(p.P ?? -1);
    const times = Math.trunc(clamp(p.L ?? 1, 0, 10000));
    if (number < 0) return this.error('M98 needs the subprogram number as P');
    if (this.calls.length >= 10) return this.error('Subprograms are nested too deeply (does one call itself?)', 'sub-depth');
    for (let i = 0; i < this.lines.length; i++) {
      const t = tokenize(this.lines[i]);
      if (!t.words.length || t.words[0].letter !== 'O' || Math.trunc(t.words[0].value) !== number) continue;
      if (times === 0) return;
      this.calls.push({ back: this.next, start: i, times });
      this.next = i;
      return;
    }
    this.error('M98 cannot find a subprogram starting with O' + number);
  }
  returnSub() { // true ends the program
    if (!this.calls.length) return true; // M99 in the main program would loop for ever
    const c = this.calls[this.calls.length - 1];
    if (--c.times > 0) this.next = c.start;
    else {
      this.next = c.back;
      this.calls.pop();
    }
    return false;
  }

  mCodes(m, p) {
    let stop = false;
    for (const v of m) {
      const name = 'M' + v;
      if (v === 3 || v === 4) {
        this.spindleOn = true;
        this.spindleReverse = v === 4;
      } else if (v === 5) this.spindleOn = false;
      else if (v === 6) {
        if (this.lathe) continue; // the T word already changed the tool
        if (!this.nextTool) this.error('M6 without a tool number (T)');
        else {
          this.endComp();
          if (this.spindleOn) this.warn('Tool change while the spindle is running; add M5 first');
          this.tool = this.nextTool;
          this.push('toolchange', this.pos, TOOL_CHANGE_SECONDS, 0);
        }
      } else if (v === 2 || v === 30) stop = true;
      else if (v === 98) this.callSub(p);
      else if (v === 99) stop = this.returnSub() || stop;
      else if (![0, 1, 7, 8, 9].includes(v)) this.warn(name + ' is not recognised and was ignored', name);
    }
    return stop;
  }

  // Turning. X words are diameters (radius after G8); U and W are increments of X
  // and Z. Inside, a position's x is always the radius.
  latheBlock(g, m, p) {
    if (g.filter(isMotion).length > 1) {
      this.error('Two motion commands on one line. This line was skipped.');
      return false;
    }
    for (const axis of ['Y', 'A', 'B', 'C', 'V'])
      if (axis in p) this.warn(`The ${axis} axis is not simulated on the lathe`, 'axis-' + axis);

    let isDwell = false, goHome = false, machineCoords = false, speedLimit = false;
    let once = 0; // a cycle that applies to this block only
    const plainMotion = g.some(v => v === 0 || v === 10 || v === 20 || v === 30);
    const anyAxis = 'X' in p || 'U' in p || 'Z' in p || 'W' in p;
    const bothAxes = ('X' in p || 'U' in p) && ('Z' in p || 'W' in p);
    for (const v of g) {
      const name = 'G' + fmt(v / 10);
      if (v === 200) this.unit = INCH;
      else if (v === 210) this.unit = 1;
      else if (v === 70) this.radiusPerX = 0.5;
      else if (v === 80) this.radiusPerX = 1;
      else if ((v === 900 || v === 940) && bothAxes && !plainMotion) { this.motion = v; this.setup.taper = 0; } // turning and facing cycles
      else if (v === 920 && anyAxis) this.motion = v; // threading cycle
      else if (v === 900) this.absolute = true;
      else if (v === 910) this.absolute = false;
      else if (v === 940 || v === 980) this.perRev = false;
      else if (v === 950 || v === 990) this.perRev = true;
      else if (v === 960) this.surfaceSpeed = true;
      else if (v === 970) this.surfaceSpeed = false;
      else if ((v === 500 || v === 920) && !('X' in p) && !('Z' in p)) speedLimit = true;
      else if (v === 100 || v === 500 || v === 520 || v === 921 || (v >= 540 && v <= 590)) continue; // offsets, below
      else if (v === 40) isDwell = true;
      else if (v === 280 || v === 300) goHome = true;
      else if (v === 530) machineCoords = true;
      else if (v === 0 || v === 10 || v === 20 || v === 30) this.motion = v;
      else if (v === 320 || v === 330) this.motion = 320;
      else if (v >= 700 && v <= 760) once = v;
      else if (v === 810 || v === 820 || v === 830) once = 810;
      else if (v === 800) this.motion = 0;
      else if (isCycle(v)) this.error(name + ' is not supported on the lathe', name);
      else if (v === 410 || v === 420) this.startComp(v, p);
      else if (v === 400) this.endComp();
      else if (v !== 180) this.warn(name + ' is not recognised and was ignored', name);
    }

    if (speedLimit) { // G50 S or G92 S: top spindle speed for G96
      if ('S' in p) { this.maxRpm = Math.max(p.S, 0); delete p.S; } // not the spindle speed
      else this.error('G50/G92 without a speed (S) or a position does nothing', 'g50');
    }
    const threading = this.motion === 320 || this.motion === 920 || once === 760;
    if ('F' in p) {
      if (p.F > 0) this.feed = p.F * this.unit;
      else this.error('Feed rate (F) must be greater than 0');
    }
    if ('S' in p) this.spindle = p.S;
    if ('T' in p) {
      const code = Math.trunc(clamp(p.T, 0, 9999));
      const number = code >= 100 ? Math.trunc(code / 100) : code; // T0101 is tool 1, offset 1
      if (number && number !== this.tool) {
        this.nextTool = this.tool = number;
        this.push('toolchange', this.pos, TOOL_CHANGE_SECONDS, 0);
      }
    }
    const stop = this.mCodes(m, p);
    if (speedLimit || this.setOffsets(g, p)) return stop;
    if (!machineCoords && !isDwell) this.applyOffsets(p);

    const to = { ...this.pos }, xScale = this.radiusPerX * this.unit;
    if ('X' in p) to.x = p.X * xScale + (machineCoords ? this.home.x : this.absolute ? 0 : this.pos.x);
    if ('U' in p && !once) to.x = this.pos.x + p.U * xScale;
    if ('Z' in p) to.z = p.Z * this.unit + (machineCoords ? this.home.z : this.absolute ? 0 : this.pos.z);
    if ('W' in p && !once) to.z = this.pos.z + p.W * this.unit;
    const hasX = 'X' in p || 'U' in p, hasZ = 'Z' in p || 'W' in p;
    if (threading && (hasX || hasZ) && !this.spindleOn) this.error('Threading with the spindle stopped (add S and M3)', 'thread-spindle');

    if (once === 760) this.multiThread(p);
    else if (once >= 700 && once <= 730) this.contourCycle(once, p);
    else if (once === 740 || once === 750) this.peckCycle(once === 740, p);
    else if (once === 810) this.latheDrill(p);
    else if (isDwell) this.dwell(p.P ?? p.X ?? p.U ?? 0);
    else if (goHome) {
      if (hasX || hasZ) {
        this.rapid(to);
        this.rapid({ x: hasX ? this.home.x : this.pos.x, y: 0, z: hasZ ? this.home.z : this.pos.z });
      } else this.rapid(this.home);
    } else if (this.motion === 900 || this.motion === 940) {
      if (hasX || hasZ) this.turningCycle(to, p, this.motion === 940);
    } else if (this.motion === 920) {
      if (hasX || hasZ) this.threadingCycle(to, p);
    } else if (this.motion === 320) {
      if (!(this.feed > 0)) this.error('G32 needs the pitch as F', 'g32-f');
      else if (hasX || hasZ) this.threadPass(this.pos.x, to.x, to.z, this.feed);
    } else if (this.motion === 20 || this.motion === 30) {
      if ('I' in p || 'K' in p || hasX || hasZ) {
        // Arcs are drawn with Z across and radius up, so G3 rounds the end of a bar.
        const keep = this.plane, keepAbsolute = this.arcAbsolute;
        this.plane = 180;
        this.arcAbsolute = false;
        this.arc([to.x, null, to.z], p, this.motion === 20);
        this.plane = keep;
        this.arcAbsolute = keepAbsolute;
      }
    } else if (hasX || hasZ) {
      if (this.motion === 10) this.cut(to);
      else this.rapid(to);
    }
    return stop;
  }

  finish(ended, lineCount) {
    const prog = this.prog;
    if (!ended && prog.segments.length) {
      this.line = lineCount;
      this.report('info', 'Program has no M30 or M2 at the end');
    }
    const left = this.compOn;
    this.endComp();
    if (left) {
      this.line = lineCount;
      this.warn('Compensation (G41/G42) was never cancelled with G40');
    }
    for (const s of prog.segments) {
      if (s.type !== 'cut' || prog.tools.has(s.tool)) continue;
      this.line = s.line;
      this.warn(`T${s.tool} has no size. Using ${this.lathe ? 'a turning tool' : 'a 6 mm flat end mill'}; set it in the Setup tab.`);
      prog.tools.set(s.tool, newTool(s.tool, this.lathe ? 'TURN' : 'FLAT', { assumed: true }));
    }
    if (!this.stockSet) {
      prog.stock = guessStock(prog);
      this.line = 1;
      if (prog.segments.length) this.report('info', 'No stock size set, so it was guessed from the toolpath. Set it in the Setup tab.');
    }
    if (this.five) prog.stock.five = true; // after any guess
    prog.problems.sort((a, b) => a.line - b.line);
    prog.duration = this.time;
    compensate(prog, this.comps);
  }

  runLine(index) {
    this.line = index + 1;
    const t = tokenize(this.lines[index]);
    if (!this.capturing) for (const c of t.comments) this.comment(c);
    if (t.error) this.error(t.error + '. This line was skipped.', 'token-' + this.line);
    else if (t.words.length && this.block(t.words)) this.next = this.lines.length;
  }

  run(text) {
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    this.lines = text.split('\n');
    if (this.lines.length > 1 && this.lines[this.lines.length - 1] === '') this.lines.pop();
    // The machine has to be known before the first move.
    let bar = null;
    for (const l of this.lines) {
      const tokens = tokenize(l);
      for (const w of tokens.words) this.five ||= w.letter === 'A' || w.letter === 'C' || (w.letter === 'G' && lround(w.value * 10) === 434);
      for (const c of tokens.comments) {
        const d = parseDirective(c);
        if (!d) continue;
        this.five ||= !!d.stock?.five;
        if (d.stock?.bar) bar = d.stock;
        this.lathe ||= d.lathe || !!d.stock?.bar;
      }
    }
    this.five &&= !this.lathe;
    if (this.lathe) {
      this.prog.lathe = true;
      this.home = { x: (bar ? bar.diameter : 40) / 2 + 25, y: 0, z: (bar ? bar.face : 0) + 50 };
      this.pos = { ...this.home };
      this.motion = 0;
      this.plane = 180;
    }
    let ended = false, last = 0;
    for (let at = 0, ran = 0; at < this.lines.length; at = this.next) {
      if (++ran > 200000) {
        this.error('The program runs more than 200000 lines; is it looping?');
        break;
      }
      this.next = at + 1;
      this.runLine(at);
      last = at;
      for (const w of tokenize(this.lines[at]).words)
        if (w.letter === 'M' && (w.value === 2 || w.value === 30)) ended = true;
    }
    this.finish(ended, last + 1);
    return this.prog;
  }
}
Object.assign(Interpreter.prototype, latheCycles);

function guessStock(prog) {
  if (prog.lathe) {
    let radius = 0, low = 0;
    for (const s of prog.segments) {
      if (s.type !== 'cut') continue;
      radius = Math.max(radius, s.from.x, s.to.x);
      low = Math.min(low, s.to.z);
    }
    const bar = newStock({ bar: true, guessed: true });
    if (radius > 0) bar.diameter = Math.ceil(radius * 2);
    if (low < 0) bar.length = Math.ceil(-low + 10);
    return bar;
  }
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, z = 0;
  for (const s of prog.segments) {
    if (s.type !== 'cut') continue;
    const r = prog.tools.get(s.tool).diameter / 2;
    x0 = Math.min(x0, s.from.x - r, s.to.x - r);
    y0 = Math.min(y0, s.from.y - r, s.to.y - r);
    x1 = Math.max(x1, s.from.x + r, s.to.x + r);
    y1 = Math.max(y1, s.from.y + r, s.to.y + r);
    z = Math.min(z, s.to.z);
  }
  const k = newStock({ guessed: true });
  if (x0 === Infinity) return k;
  k.x = Math.floor(x0 - 5);
  k.y = Math.floor(y0 - 5);
  k.w = Math.ceil(x1 - k.x + 5);
  k.l = Math.ceil(y1 - k.y + 5);
  k.t = Math.ceil(-z + 5);
  return k;
}

/** Which way the tool points, seen from the part, at these table angles. */
export function toolAxis(a, c) {
  const ra = a * Math.PI / 180, rc = c * Math.PI / 180;
  return { x: Math.sin(ra) * Math.sin(rc), y: Math.sin(ra) * Math.cos(rc), z: Math.cos(ra) };
}

/** Interpret a G-code program. Never fails: mistakes end up in `problems`. */
export const parseProgram = text => new Interpreter().run(text);
