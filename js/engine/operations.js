// "Add operation": forms that write G-code. Port of src/core/operations.cpp.
import { fmt, formatStock, formatTool, isThreadTool } from './directives.js';

export class OperationError extends Error {}
const fail = message => { throw new OperationError(message); };

const field = (key, label, value, min = -Infinity, max = Infinity, extra = {}) => ({ key, label, value, min, max, kind: 'number', options: [], fromStock: null, ...extra });
const sized = (key, label, value, fromStock, min = -Infinity) => field(key, label, value, min, Infinity, { fromStock });
const whole = (key, label, value, max) => field(key, label, value, 1, max, { kind: 'integer' });
const choice = (key, label, options) => field(key, label, 0, 0, options.length - 1, { kind: 'choice', options });

const kDepth = field('depth', 'Depth', 3, 0.01);
const kStepdown = field('stepdown', 'Depth per pass', 1.5, 0.01);
const kStepover = field('stepover', 'Stepover (% of tool)', 45, 5, 70);
const kPeck = field('peck', 'Peck depth (0 = none)', 3, 0);

function passes(p) {
  const count = Math.ceil(p.depth / p.stepdown - 1e-9);
  if (count > 2000) fail('Depth per pass is too small for this depth.');
  const n = Math.max(1, count);
  return Array.from({ length: n }, (_, k) => -p.depth * (k + 1) / n);
}
const stepSize = (p, c) => c.tool.diameter * p.stepover / 100;
function stepCount(distance, step) {
  const n = Math.ceil(distance / step - 1e-9);
  if (n > 5000) fail('This needs too many passes. Use a larger tool or stepover.');
  return n;
}

function face(p, c) {
  const r = c.tool.diameter / 2, { x, y, w, l } = p;
  const rows = Math.max(1, stepCount(l, stepSize(p, c)));
  const xa = x - r - 2, xb = x + w + r + 2;
  const out = [];
  for (const z of passes(p)) {
    out.push(`G0 X${fmt(xa)} Y${fmt(y)}`, `G1 Z${fmt(z)} F${fmt(c.plunge)}`);
    for (let k = 0; k <= rows; k++) {
      if (k) out.push('G1 Y' + fmt(y + l * k / rows));
      out.push(`G1 X${fmt(k % 2 ? xa : xb)} F${fmt(c.feed)}`);
    }
    out.push('G0 Z' + fmt(c.safe));
  }
  return out;
}

// End mills cut badly straight down, so pockets go in on a slope of about 3 degrees.
const RAMP_SLOPE = 0.05;
function helix(o, cx, cy, q, from, to, c) {
  const turns = Math.max(1, stepCount(from - to, 2 * Math.PI * q * RAMP_SLOPE));
  const xy = `X${fmt(cx + q)} Y${fmt(cy)}`, centre = ` I${fmt(-q)} J0`;
  o.push(`G1 ${xy} F${fmt(c.plunge)}`, 'G1 Z' + fmt(from));
  for (let k = 1; k <= turns; k++) o.push(`G3 ${xy} Z${fmt(from + (to - from) * k / turns)}${centre}`);
  o.push(`G3 ${xy}${centre} F${fmt(c.feed)}`);
}

function rectPocket(p, c) {
  const r = c.tool.diameter / 2, { cx, cy } = p;
  const hx = p.w / 2 - r, hy = p.l / 2 - r;
  if (hx < 0 || hy < 0) fail(`The pocket is narrower than the ${fmt(c.tool.diameter)} mm tool.`);
  const inner = Math.min(hx, hy);
  const loops = stepCount(inner, stepSize(p, c));
  const out = [];
  const sx = hx - inner, sy = hy - inner; // half the middle line, where the tool goes in
  const run = 2 * Math.hypot(sx, sy), circle = Math.min(0.8 * r, inner);
  let above = 0;
  for (const z of passes(p)) {
    const start = `X${fmt(cx - sx)} Y${fmt(cy - sy)}`, end = `X${fmt(cx + sx)} Y${fmt(cy + sy)}`;
    out.push('G0 ' + start, 'G0 Z' + fmt(above + 1));
    if (run > Math.max(2, r)) { // zig-zag down the middle line
      const legs = 2 * Math.max(1, stepCount(above - z, 2 * run * RAMP_SLOPE));
      out.push(`G1 Z${fmt(above)} F${fmt(c.plunge)}`);
      for (let k = 1; k <= legs; k++) out.push(`G1 ${k % 2 ? end : start} Z${fmt(above + (z - above) * k / legs)}`);
      out.push(`G1 ${end} F${fmt(c.feed)}`);
    } else if (circle > 0.2) helix(out, cx, cy, circle, above, z, c);
    else out.push(`G1 Z${fmt(z)} F${fmt(c.plunge)}`);
    above = z;
    for (let k = 0; k <= loops; k++) {
      const inset = loops ? inner * (1 - k / loops) : 0;
      const ax = hx - inset, ay = hy - inset;
      out.push(`G1 X${fmt(cx - ax)} Y${fmt(cy - ay)} F${fmt(c.feed)}`);
      if (ax > 1e-6) out.push('G1 X' + fmt(cx + ax));
      if (ay > 1e-6) out.push('G1 Y' + fmt(cy + ay));
      if (ax > 1e-6) out.push('G1 X' + fmt(cx - ax));
      if (ay > 1e-6) out.push('G1 Y' + fmt(cy - ay));
    }
    out.push('G0 Z' + fmt(c.safe));
  }
  return out;
}

function roundPocket(p, c) {
  const { cx, cy } = p, R = p.d / 2 - c.tool.diameter / 2;
  if (R < 0) fail(`The pocket is smaller than the ${fmt(c.tool.diameter)} mm tool.`);
  const loops = stepCount(R, stepSize(p, c));
  const out = [];
  const circle = Math.min(0.8 * c.tool.diameter / 2, R);
  let above = 0;
  for (const z of passes(p)) {
    out.push(`G0 X${fmt(cx)} Y${fmt(cy)}`, 'G0 Z' + fmt(above + 1));
    if (circle > 0.2) {
      helix(out, cx, cy, circle, above, z, c);
      out.push(`G1 X${fmt(cx)} Y${fmt(cy)}`);
    } else out.push(`G1 Z${fmt(z)} F${fmt(c.plunge)}`);
    above = z;
    for (let k = 1; k <= loops; k++) {
      const q = R * k / loops;
      out.push(`G1 X${fmt(cx + q)} F${fmt(c.feed)}`, `G3 X${fmt(cx + q)} Y${fmt(cy)} I${fmt(-q)} J0`);
    }
    out.push('G0 Z' + fmt(c.safe));
  }
  return out;
}

function outline(p, c) {
  const side = p.side; // 0 outside, 1 inside, 2 on the line
  const o = side === 0 ? c.tool.diameter / 2 : side === 1 ? -c.tool.diameter / 2 : 0;
  const hx = p.w / 2 + o, hy = p.l / 2 + o;
  if (hx <= 0 || hy <= 0) fail('The rectangle is too small for this tool.');
  const l = 'X' + fmt(p.cx - hx), r = 'X' + fmt(p.cx + hx), b = 'Y' + fmt(p.cy - hy), t = 'Y' + fmt(p.cy + hy);
  // Climb milling: clockwise around the outside, counter-clockwise inside.
  const path = side === 0 ? [t, r, b, l] : [r, t, l, b];
  // Tabs: short lifts half way along a side, which leave the part attached.
  const tabs = 2 * p.tabs, top = -p.depth + p.tabheight, half = (p.tabwidth + c.tool.diameter) / 2;
  const out = [`G0 ${l} ${b}`, 'G0 Z1'];
  for (const z of passes(p)) {
    out.push(`G1 Z${fmt(z)} F${fmt(c.plunge)}`);
    let x = p.cx - hx, y = p.cy - hy;
    out.push('F' + fmt(c.feed));
    for (let k = 0; k < 4; k++) {
      const alongX = path[k][0] === 'X';
      const to = Number(path[k].slice(1)), from = alongX ? x : y, mid = (from + to) / 2, way = to > from ? 1 : -1;
      // Left and right sides first, then front and back.
      if (z < top - 1e-9 && (tabs === 4 || (tabs === 2 && !alongX)) && Math.abs(to - from) > 2 * half + 1) {
        const axis = path[k][0];
        out.push('G1 ' + axis + fmt(mid - way * half), 'G0 Z' + fmt(top), 'G0 ' + axis + fmt(mid + way * half),
          `G1 Z${fmt(z)} F${fmt(c.plunge)}`, `G1 ${path[k]} F${fmt(c.feed)}`);
      } else out.push('G1 ' + path[k]);
      if (alongX) x = to; else y = to;
    }
  }
  return out;
}

function drillHoles(holes, p, c) {
  const peck = p.peck;
  const out = [];
  for (const [x, y] of holes) {
    const at = `X${fmt(x)} Y${fmt(y)}`;
    out.push(out.length ? at : `G99 ${peck > 0 ? 'G83 Q' + fmt(peck) : 'G81'} ${at} Z${fmt(-p.depth)} R2 F${fmt(c.plunge)}`);
  }
  out.push('G80');
  return out;
}
function holeGrid(p, c) {
  const holes = [];
  for (let j = 0; j < p.ny; j++)
    for (let i = 0; i < p.nx; i++) holes.push([p.x + (j % 2 ? p.nx - 1 - i : i) * p.sx, p.y + j * p.sy]);
  return drillHoles(holes, p, c);
}
function holeCircle(p, c) {
  const holes = [];
  for (let k = 0; k < p.n; k++) {
    const a = (p.start + 360 * k / p.n) * Math.PI / 180;
    holes.push([p.cx + p.d / 2 * Math.cos(a), p.cy + p.d / 2 * Math.sin(a)]);
  }
  return drillHoles(holes, p, c);
}

// ---- lathe ------------------------------------------------------------------

const clear = p => 'X' + fmt(p.bar + 2); // just clear of the bar
// Evenly spaced values after `from`, ending at `to`, no more than `step` apart.
function between(from, to, step) {
  const n = Math.max(1, stepCount(Math.abs(to - from), step));
  return Array.from({ length: n }, (_, k) => from + (to - from) * (k + 1) / n);
}

function latheFace(p, c) {
  const o = [];
  const past = -2 * c.tool.nose; // take the nose past the centre
  for (const z of between(p.face, 0, p.cut))
    o.push(`G0 ${clear(p)} Z${fmt(z)}`, `G1 X${fmt(past)} F${fmt(c.feed)}`, 'G0 Z' + fmt(z + 1), 'G0 ' + clear(p));
  return o;
}
function turnDown(p, c) {
  const { bar, d, length } = p;
  if (d >= bar) fail('The finished diameter must be smaller than the bar.');
  const o = [`G0 ${clear(p)} Z${fmt(c.safe)}`];
  for (const x of between(bar, d, 2 * p.cut)) o.push('G0 X' + fmt(x), `G1 Z${fmt(-length)} F${fmt(c.feed)}`, 'G1 ' + clear(p), 'G0 Z' + fmt(c.safe));
  return o;
}
function taper(p, c) {
  const { bar, d1, d2, length } = p;
  if (d1 > bar || d2 > bar) fail('A taper diameter is larger than the bar.');
  const extra = bar - Math.min(d1, d2);
  if (extra <= 0) fail('There is nothing to cut: both ends are the bar diameter.');
  const slope = (d2 - d1) / -length; // diameter change per mm of Z
  const o = [`G0 ${clear(p)} Z${fmt(c.safe)}`];
  for (const offset of between(extra, 0, 2 * p.cut))
    o.push('G0 X' + fmt(Math.max(0, d1 + offset + slope * c.safe)), `G1 X${fmt(d1 + offset)} Z0 F${fmt(c.feed)}`,
      `G1 X${fmt(d2 + offset)} Z${fmt(-length)}`, 'G1 ' + clear(p), 'G0 Z' + fmt(c.safe));
  return o;
}
function roundEnd(p, c) {
  const { d, radius } = p;
  if (d > p.bar) fail('The diameter is larger than the bar.');
  if (2 * radius > d) fail('The radius cannot be more than half the diameter.');
  const o = [`G0 ${clear(p)} Z${fmt(c.safe)}`];
  // Larger and larger corners, ending with the one asked for.
  for (const r of between(0, radius, p.cut * 2))
    o.push('G0 X' + fmt(d - 2 * r), 'G1 Z0 F' + fmt(c.feed), `G3 X${fmt(d)} Z${fmt(-r)} R${fmt(r)}`, 'G1 ' + clear(p), 'G0 Z' + fmt(c.safe));
  return o;
}
function groove(p, c) {
  const front = p.z, width = p.width, tool = c.tool.width;
  if (p.d >= p.bar) fail('The bottom diameter must be smaller than the bar.');
  if (width < tool) fail(`The groove is narrower than the ${fmt(tool)} mm tool.`);
  const places = [front - tool];
  if (width > tool) places.push(...between(front - tool, front - width, tool * 0.8));
  const o = [];
  for (const z of places) o.push(`G0 ${clear(p)} Z${fmt(z)}`, `G1 X${fmt(p.d)} F${fmt(c.feed)}`, 'G0 ' + clear(p));
  return o;
}
function thread(p, c) {
  const { bar, d, length, pitch } = p;
  if (d > bar) fail('The thread diameter is larger than the bar.');
  const height = 0.613 * pitch, away = Math.max(c.safe, 2 * pitch);
  if (d - 2 * height <= 0) fail('The pitch is too coarse for this diameter.');
  const o = [`G0 ${clear(p)} Z${fmt(away)}`];
  // Turn the end down to the thread's outside diameter first.
  if (d < bar)
    for (const x of between(bar, d, 2))
      o.push('G0 X' + fmt(x), `G1 Z${fmt(-length - 2 * pitch)} F0.15`, 'G1 ' + clear(p), 'G0 Z' + fmt(away));
  o.push('(Thread: G76 takes microns for P and Q)', 'G0 X' + fmt(bar + 4), 'G76 P010060 Q50 R0.05',
    `G76 X${fmt(d - 2 * height)} Z${fmt(-length)} P${fmt(Math.round(height * 1000))} Q${fmt(Math.round(height * 350))} F${fmt(pitch)}`, 'G0 ' + clear(p));
  return o;
}
function latheDrill(p, c) {
  const { depth, peck } = p;
  const o = ['G0 X0 Z' + fmt(c.safe)];
  if (peck > 0 && depth / peck > 2000) fail('The peck depth is too small for this hole.');
  let done = 0;
  do {
    const next = peck > 0 ? Math.min(depth, done + peck) : depth;
    if (done > 0) o.push('G0 Z' + fmt(-done + 0.25));
    o.push(`G1 Z${fmt(-next)} F${fmt(c.feed)}`, 'G0 Z' + fmt(c.safe));
    done = next;
  } while (done < depth - 1e-9);
  return o;
}
function bore(p, c) {
  const { hole, d } = p;
  if (d <= hole) fail('The finished bore must be larger than the hole already there.');
  if (d >= p.bar) fail('The bore must be smaller than the bar.');
  const o = [`G0 X${fmt(hole)} Z${fmt(c.safe)}`];
  let previous = hole;
  for (const x of between(hole, d, 2 * p.cut)) {
    o.push('G0 X' + fmt(x), `G1 Z${fmt(-p.depth)} F${fmt(c.feed)}`, 'G1 X' + fmt(previous), 'G0 Z' + fmt(c.safe));
    previous = x;
  }
  return o;
}
const partOff = (p, c) => [`G0 ${clear(p)} Z${fmt(-p.length - c.tool.width)}`, 'G1 X-0.5 F' + fmt(c.feed), 'G0 ' + clear(p)];

const op = (name, help, tools, fields, build, lathe = false) => ({ name, help, tools, fields, build, lathe });
const bar = sized('bar', 'Bar diameter', 40, 'diameter', 0.1);
const perPass = field('cut', 'Depth per pass', 1.5, 0.01);

export const OPERATIONS = [
  op('Face the top', 'Skims the whole top surface flat.', ['FLAT'],
    [sized('x', 'Left X', 0, 'x'), sized('y', 'Front Y', 0, 'y'), sized('w', 'Width (X)', 100, 'w', 0.1), sized('l', 'Length (Y)', 80, 'l', 0.1),
      field('depth', 'Depth', 0.5, 0.01), field('stepdown', 'Depth per pass', 0.5, 0.01), kStepover], face),
  op('Rectangular pocket', 'Clears a pocket from the middle out. Corners keep the tool radius.', ['FLAT', 'BALL'],
    [field('cx', 'Centre X', 50), field('cy', 'Centre Y', 40), field('w', 'Width (X)', 40, 0.1), field('l', 'Length (Y)', 30, 0.1), kDepth, kStepdown, kStepover], rectPocket),
  op('Round pocket', 'Clears a round pocket with growing circles.', ['FLAT', 'BALL'],
    [field('cx', 'Centre X', 50), field('cy', 'Centre Y', 40), field('d', 'Diameter', 30, 0.1), kDepth, kStepdown, kStepover], roundPocket),
  op('Rectangle outline', 'Cuts around a rectangle. If you cut right through, add holding tabs so the part stays attached.', ['FLAT', 'BALL', 'VBIT'],
    [field('cx', 'Centre X', 50), field('cy', 'Centre Y', 40), field('w', 'Width (X)', 80, 0.1), field('l', 'Length (Y)', 60, 0.1),
      choice('side', 'Tool side', ['Outside', 'Inside', 'On the line']), kDepth, kStepdown,
      choice('tabs', 'Holding tabs', ['None', '2', '4']), field('tabheight', 'Tab height', 1.5, 0.1), field('tabwidth', 'Tab width', 5, 0.5)], outline),
  op('Grid of holes', 'Drills rows and columns. Set a peck depth to clear chips in deep holes.', ['DRILL', 'FLAT'],
    [field('x', 'First hole X', 10), field('y', 'First hole Y', 10), whole('nx', 'Columns', 2, 100), whole('ny', 'Rows', 2, 100),
      field('sx', 'Column spacing', 80), field('sy', 'Row spacing', 60), field('depth', 'Depth', 10, 0.01), kPeck], holeGrid),
  op('Circle of holes', 'Drills holes evenly spaced around a circle.', ['DRILL', 'FLAT'],
    [field('cx', 'Centre X', 50), field('cy', 'Centre Y', 40), field('d', 'Circle diameter', 50, 0.1), whole('n', 'Number of holes', 6, 360),
      field('start', 'First hole angle', 0), field('depth', 'Depth', 10, 0.01), kPeck], holeCircle),

  op('Face the end', 'Cleans up the front face down to Z0.', ['TURN'],
    [bar, sized('face', 'Material in front of Z0', 1, 'face', 0), field('cut', 'Depth per pass', 1, 0.01)], latheFace, true),
  op('Turn down', 'Reduces the diameter over a length from the front.', ['TURN'],
    [bar, field('d', 'Finished diameter', 30, 0), field('length', 'Length from the face', 30, 0.1), perPass], turnDown, true),
  op('Taper', 'Cuts a cone from one diameter at the face to another.', ['TURN'],
    [bar, field('d1', 'Diameter at Z0', 20, 0), field('d2', 'Diameter at the far end', 30, 0), field('length', 'Length', 30, 0.1), perPass], taper, true),
  op('Round the end', 'Puts a radius on the corner of the front face.', ['TURN'],
    [bar, sized('d', 'Diameter', 40, 'diameter', 0.1), field('radius', 'Corner radius', 6, 0.1), field('cut', 'Depth per pass', 1, 0.01)], roundEnd, true),
  op('Groove', 'Cuts a groove around the bar.', ['GROOVE'],
    [bar, field('z', 'Z of the front wall', -15), field('width', 'Groove width', 4, 0.1), field('d', 'Bottom diameter', 30, 0)], groove, true),
  op('Thread', 'Turns the end of the bar to size and cuts a 60 degree thread on it.', ['THREAD'],
    [bar, field('d', 'Thread diameter', 24, 0.1), field('length', 'Thread length', 20, 0.1), field('pitch', 'Pitch', 2, 0.25, 8)], thread, true),
  op('Drill the centre', 'Drills along the centre line. Set a peck depth to clear chips.', ['DRILL'],
    [field('depth', 'Depth', 25, 0.01), field('peck', 'Peck depth (0 = none)', 5, 0)], latheDrill, true),
  op('Bore', 'Opens up a hole. Drill one first, at least as wide as the boring bar needs.', ['BORE'],
    [bar, field('hole', 'Hole already there', 10, 0.1), field('d', 'Finished diameter', 18, 0.1), field('depth', 'Depth', 20, 0.01), field('cut', 'Depth per pass', 1, 0.01)], bore, true),
  op('Part off', 'Cuts the finished piece off. Stop the lathe and catch the part on a real machine.', ['GROOVE'],
    [bar, field('length', 'Length of the part', 40, 0.1)], partOff, true),
];

export const defaults = o => Object.fromEntries(o.fields.map(f => [f.key, f.value]));
export const millCut = () => ({ tool: null, speed: 8000, feed: 800, plunge: 200, safe: 10 });
// On the lathe: feed is mm per revolution, plunge is unused, safe is the Z clearance.
export const latheCut = () => ({ tool: null, speed: 800, feed: 0.15, plunge: 0, safe: 2 });

/** One machining step: tool change, spindle on, cutting, retract, spindle off. */
export function buildOperation(operation, values, cut) {
  for (const f of operation.fields) {
    const v = values[f.key];
    const label = `"${f.label}"`;
    if (!Number.isFinite(v)) fail(label + ' needs a number.');
    if (f.kind !== 'number' && v !== Math.floor(v)) fail(label + ' needs a whole number.');
    if (v < f.min) fail(`${label} must be at least ${fmt(f.min)}.`);
    if (v > f.max) fail(`${label} must be at most ${fmt(f.max)}.`);
  }
  const t = cut.tool;
  if (!operation.tools.includes(t.type)) fail(`"${operation.name}" needs one of these tools: ${operation.tools.join(', ')}.`);
  const positive = (label, v) => { if (!(v > 0) || !Number.isFinite(v)) fail(`"${label}" must be greater than 0.`); };
  if (t.type === 'GROOVE') positive('Tool width', t.width);
  else if (isThreadTool(t.type)) { /* the form of a thread tool is fixed */ }
  else if (t.type === 'TURN' || t.type === 'BORE') {
    if (!(t.nose >= 0 && t.nose <= 5)) fail('"Nose radius" must be between 0 and 5.');
  } else positive('Tool diameter', t.diameter);
  positive('Spindle speed', cut.speed);
  positive('Feed rate', cut.feed);
  if (!operation.lathe) positive('Plunge feed', cut.plunge);
  positive('Safe height', cut.safe);

  const two = (t.number < 10 ? '0' : '') + t.number;
  const out = [`(${operation.name.toUpperCase()})`, formatTool(t), operation.lathe ? 'G18 G21 G90 G95' : 'G17 G21 G90 G94',
    operation.lathe ? 'T' + two + two : `T${t.number} M6`, `S${fmt(cut.speed)} M3`];
  if (!operation.lathe) out.push('G0 Z' + fmt(cut.safe));
  out.push(...operation.build(values, cut));
  const retract = 'G0 Z' + fmt(cut.safe);
  if (!operation.lathe && out[out.length - 1] !== retract) out.push(retract);
  out.push('M5');
  return out;
}

export function buildProgram(stock, steps) {
  let s = `%\n${formatStock(stock)}\n`;
  for (const step of steps) s += '\n' + step.map(line => line + '\n').join('');
  return s + '\nG28\nM30\n%\n';
}
