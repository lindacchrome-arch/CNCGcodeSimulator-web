// Stock and tool definitions live in G-code comments, so one file holds the
// whole setup and real controllers ignore them. All values are millimetres.
// Port of src/core/directives.cpp in the desktop app.

export const TOOL_TYPES = ['FLAT', 'BALL', 'VBIT', 'DRILL', 'TURN', 'BORE', 'GROOVE', 'THREAD', 'THREADBORE'];
export const isLatheTool = t => TOOL_TYPES.indexOf(t) >= 3;
export const isMillTool = t => TOOL_TYPES.indexOf(t) <= 3;
export const isThreadTool = t => t === 'THREAD' || t === 'THREADBORE';
/** Cuts from inside a hole outwards. */
export const isInsideTool = t => t === 'BORE' || t === 'THREADBORE' || t === 'DRILL';
export const hasTip = t => t === 'VBIT' || t === 'DRILL' || isThreadTool(t);
export const defaultAngle = t => t === 'VBIT' ? 90 : t === 'DRILL' ? 118 : isThreadTool(t) ? 60 : 0;

export const newTool = (number = 1, type = 'FLAT', extra = {}) =>
  ({ number, type, diameter: 6, angle: 0, nose: 0.4, width: 3, assumed: false, ...extra });
export const sameShape = (a, b) =>
  a.type === b.type && a.diameter === b.diameter && a.angle === b.angle && a.nose === b.nose && a.width === b.width;
export const newStock = (extra = {}) =>
  ({ x: 0, y: 0, w: 100, l: 80, t: 20, guessed: false, five: false, round: false, bar: false, diameter: 40, length: 80, bore: 0, face: 0, ...extra });

/** Number without trailing zeros, at most three decimals (matches C's %.3f). */
export function fmt(value) {
  let s = value.toFixed(3);
  // C rounds an exact half to even; toFixed rounds it up.
  if (Number.isInteger(value * 16) && Math.abs(value * 1000 % 1) === 0.5) {
    const down = Math.trunc(value * 1000);
    s = ((down % 2 === 0 ? down : down + Math.sign(value)) / 1000).toFixed(3);
  }
  s = s.replace(/0+$/, '').replace(/\.$/, '');
  return s === '-0' ? '0' : s;
}

/** Reads [+-]digits[.digits] at `pos`. Returns { value, end } or null. */
const NUMBER = /[+-]?(\d+(\.\d*)?|\.\d+)/y;
export function readNumber(text, pos = 0) {
  NUMBER.lastIndex = pos;
  const m = NUMBER.exec(text);
  return m ? { value: Number(m[0]), end: NUMBER.lastIndex } : null;
}

function words(text) {
  const out = {};
  for (let i = 0; i < text.length;) {
    const letter = text[i++];
    if (!/[A-Za-z]/.test(letter)) continue;
    let p = i;
    while (p < text.length && (text[p] === ' ' || text[p] === '=')) p++;
    const v = readNumber(text, p);
    if (v) { out[letter] = v.value; i = v.end; }
  }
  return out;
}

function nextWord(state) {
  state.text = state.text.trim();
  const m = /[ \t]/.exec(state.text);
  const end = m ? m.index : state.text.length;
  const word = state.text.slice(0, end);
  state.text = state.text.slice(end);
  return word;
}

/** Null when the comment is an ordinary note. */
export function parseDirective(comment) {
  const rest = { text: comment.trim().toUpperCase() };
  const kind = nextWord(rest);
  const d = { stock: null, tool: null, lathe: false, error: '' };
  if (kind === 'MACHINE' && rest.text.trim() === 'LATHE') { d.lathe = true; return d; }
  if (kind === 'STOCK') {
    let after = { text: rest.text };
    if (nextWord(after) === 'BAR') {
      const w = words(after.text);
      const D = w.D ?? 0, L = w.L ?? 0, B = w.B ?? 0, F = w.F ?? 0;
      if (!(D > 0 && L > 0)) d.error = 'STOCK BAR needs a diameter D and a length L, both greater than 0';
      else if (B < 0 || B >= D || F < 0) d.error = 'STOCK BAR: the bore B must be smaller than D, and F cannot be negative';
      else d.stock = newStock({ bar: true, diameter: D, length: L, bore: B, face: F });
      return d;
    }
    if (nextWord(after = { text: rest.text }) === 'ROUND') {
      const w = words(after.text), D = w.D ?? 0, H = w.H ?? 0;
      if (!(D > 0 && H > 0)) d.error = 'STOCK ROUND needs a diameter D and a height H, both greater than 0';
      else d.stock = newStock({ five: true, round: true, x: -D / 2, y: -D / 2, w: D, l: D, t: H, diameter: D });
      return d;
    }
    const w = words(rest.text);
    if (!('W' in w) && !('L' in w) && !('T' in w)) return null;
    if (!(w.W > 0 && w.L > 0 && w.T > 0)) { d.error = 'STOCK needs W, L and T, all greater than 0'; return d; }
    d.stock = newStock({ x: w.X ?? 0, y: w.Y ?? 0, w: w.W, l: w.L, t: w.T });
    return d;
  }
  if (kind === 'TOOL') {
    let id = nextWord(rest);
    if (id.startsWith('T')) id = id.slice(1);
    if (!/^\d+$/.test(id)) return null;
    const type = nextWord(rest);
    if (!TOOL_TYPES.includes(type)) return null;
    const w = words(rest.text);
    const t = newTool(Number(id), type);
    const name = 'TOOL T' + t.number;
    if (type === 'TURN' || type === 'BORE') {
      if ('R' in w) t.nose = w.R;
      if (!(t.nose >= 0 && t.nose <= 5)) d.error = name + ' needs a nose radius R between 0 and 5';
    } else if (type === 'GROOVE') {
      if ('W' in w) t.width = w.W;
      if (!(t.width > 0)) d.error = name + ' needs a width W greater than 0';
    } else if (isThreadTool(type)) {
      t.angle = 'A' in w ? w.A : defaultAngle(type);
      if (!(t.angle >= 20 && t.angle <= 120)) d.error = name + ' needs a thread angle A between 20 and 120';
    } else {
      t.diameter = w.D ?? 0;
      if (!(t.diameter > 0)) d.error = name + ' needs a diameter D greater than 0';
      else if (hasTip(type)) {
        t.angle = 'A' in w ? w.A : defaultAngle(type);
        if (!(t.angle > 0 && t.angle < 180)) d.error = name + ' needs a tip angle A between 0 and 180';
      }
    }
    if (!d.error) d.tool = t;
    return d;
  }
  return null;
}

export function formatStock(s) {
  if (s.bar) {
    let out = '(STOCK BAR D' + fmt(s.diameter) + ' L' + fmt(s.length);
    if (s.bore > 0) out += ' B' + fmt(s.bore);
    if (s.face > 0) out += ' F' + fmt(s.face);
    return out + ')';
  }
  if (s.round) return `(STOCK ROUND D${fmt(s.diameter)} H${fmt(s.t)})`;
  return `(STOCK X${fmt(s.x)} Y${fmt(s.y)} W${fmt(s.w)} L${fmt(s.l)} T${fmt(s.t)})`;
}

export function formatTool(t) {
  const s = `(TOOL T${t.number} ${t.type}`;
  if (t.type === 'TURN' || t.type === 'BORE') return s + ' R' + fmt(t.nose) + ')';
  if (t.type === 'GROOVE') return s + ' W' + fmt(t.width) + ')';
  const angle = fmt(t.angle > 0 ? t.angle : defaultAngle(t.type));
  if (isThreadTool(t.type)) return s + ' A' + angle + ')';
  return s + ' D' + fmt(t.diameter) + (hasTip(t.type) ? ' A' + angle : '') + ')';
}

// Where to store a directive: replace `line` (0-based) or insert before it.
function findLine(source, text, match) {
  const edit = { line: 0, replace: false, text };
  const lines = source.split('\n');
  for (let line = 0; line < lines.length; line++) {
    const s = lines[line].trim();
    let d = null;
    if (s.length > 2 && s[0] === '(' && s.indexOf(')') === s.length - 1) d = parseDirective(s.slice(1, -1));
    if (d) {
      if (match(d)) return { line, replace: true, text };
      if (d.stock || d.tool) edit.line = line + 1;
    } else if (edit.line === line) {
      if (s === '%' || /^[Oo]\d/.test(s)) edit.line = line + 1;
    }
  }
  return edit;
}
export const stockEdit = (source, s) => findLine(source, formatStock(s), d => d.stock !== null);
export const toolEdit = (source, t) => findLine(source, formatTool(t), d => d.tool !== null && d.tool.number === t.number);
/** The source with a directive stored in it. */
export function applyEdit(source, edit) {
  const lines = source.split('\n');
  lines.splice(edit.line, edit.replace ? 1 : 0, edit.text);
  return lines.join('\n');
}
