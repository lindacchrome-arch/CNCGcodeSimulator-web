// A small G-code editor: a textarea for typing, with a coloured copy of the
// visible lines drawn behind it, line numbers, problem marks and hover help.
import { fmt, readNumber } from '../engine/directives.js';

const MILL_CODES = [
  ['G0', 'Rapid move. Fast, not for cutting.'], ['G1', 'Straight cutting move at feed rate F.'],
  ['G2', 'Clockwise arc. Give the end point and a centre (I, J) or radius (R).'],
  ['G3', 'Counter-clockwise arc. Give the end point and a centre (I, J) or radius (R).'],
  ['G4', 'Dwell. Waits P seconds.'], ['G10', 'Set a work offset (L2 or L20).'],
  ['G17', 'Arcs in the XY plane.'], ['G18', 'Arcs in the XZ plane.'], ['G19', 'Arcs in the YZ plane.'],
  ['G20', 'Units are inches.'], ['G21', 'Units are millimetres.'], ['G28', 'Rapid to machine home, through any point given.'],
  ['G40', 'Cutter compensation off.'], ['G41', 'Cutter compensation, tool to the left of the path. D is the tool.'],
  ['G42', 'Cutter compensation, tool to the right of the path. D is the tool.'],
  ['G43', 'Tool length offset on. The simulator assumes every tool is measured correctly.'], ['G43.4', '5-axis tool centre point control: X Y Z are the tool tip on the part.'], ['G49', 'Tool length offset off.'],
  ['G52', 'Temporary shift of the current work offset.'], ['G53', 'Use machine coordinates for this line only.'],
  ['G54', 'Work offset 1. G55 to G59 are 2 to 6.'], ['G73', 'Chip-breaking drill cycle. Z depth, R retract height, Q peck.'],
  ['G80', 'Cancel the drilling cycle.'], ['G81', 'Drill cycle. Z depth, R retract height.'],
  ['G82', 'Drill cycle with a dwell of P seconds at the bottom.'], ['G83', 'Peck drill cycle. Z depth, R retract height, Q peck.'],
  ['G85', 'Boring cycle. Feeds in and feeds out.'], ['G90', 'Positions are absolute.'], ['G91', 'Positions are relative to the current point.'],
  ['G92', 'Say where the tool is now, shifting the work offset.'], ['G94', 'Feed rate is distance per minute.'],
  ['G98', 'Drill cycles retract to the starting height.'], ['G99', 'Drill cycles retract to R.'],
  ['M0', 'Program stop.'], ['M1', 'Optional stop.'], ['M2', 'End of program.'], ['M3', 'Spindle on, clockwise, at speed S.'],
  ['M4', 'Spindle on, counter-clockwise, at speed S.'], ['M5', 'Spindle off.'], ['M6', 'Change to tool T.'], ['M7', 'Mist coolant on.'],
  ['M8', 'Flood coolant on.'], ['M9', 'Coolant off.'], ['M30', 'End of program and rewind.'], ['M98', 'Call subprogram P, L times.'],
  ['M99', 'Return from a subprogram.'],
];
const LATHE_OWN = [
  ['G28', 'Rapid to machine home. U0 W0 goes straight there.'], ['G32', 'One threading pass. F is the pitch.'],
  ['G41', 'Tool nose compensation, tool to the left of the path.'], ['G42', 'Tool nose compensation, tool to the right of the path.'],
  ['G50', 'With S: the highest spindle speed for G96. With X and Z: where the tool is now.'],
  ['G70', 'Finishing pass over the profile from block P to block Q.'], ['G71', 'Roughing cycle, cutting along Z.'],
  ['G72', 'Roughing cycle, facing.'], ['G73', 'Pattern repeating cycle.'], ['G74', 'Peck along Z: end grooves and deep holes.'],
  ['G75', 'Peck along X: grooves.'], ['G76', 'Threading cycle.'], ['G90', 'With X and Z: turning cycle. Alone: positions are absolute.'],
  ['G92', 'With X or Z: threading cycle.'], ['G94', 'With X and Z: facing cycle. Alone: feed per minute.'],
  ['G95', 'Feed rate is distance per revolution.'], ['G96', 'Constant surface speed. S is metres per minute.'],
  ['G97', 'Constant spindle speed. S is revolutions per minute.'], ['G98', 'Feed rate is distance per minute.'],
  ['G99', 'Feed rate is distance per revolution.'], ['M6', 'Not needed on the lathe: the T word changes the tool.'],
];
const SHARED = ['G0', 'G1', 'G2', 'G3', 'G4', 'G10', 'G20', 'G21', 'G40', 'G52', 'G53', 'G54', 'G90', 'G91'];
export function codesFor(lathe) {
  if (!lathe) return MILL_CODES;
  const own = new Set(LATHE_OWN.map(c => c[0]));
  return [...LATHE_OWN, ...MILL_CODES.filter(([n]) => !own.has(n) && (n[0] === 'M' || SHARED.includes(n)))];
}

const escape = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const CLASSES = { G: 'code', M: 'code', X: 'x', Y: 'y', Z: 'z', T: 'tfs', F: 'tfs', S: 'tfs' };
function highlight(line) {
  return line.replace(/(\([^)]*\)?|;.*)|([A-Za-z])(\s*[+-]?(?:\d+\.?\d*|\.\d+))|[^(;A-Za-z]+|[A-Za-z]/g, (m, comment, letter, number) => {
    if (comment) return `<span class="comment">${escape(m)}</span>`;
    if (letter) return `<span class="${CLASSES[letter.toUpperCase()] ?? 'word'}">${escape(m)}</span>`;
    return escape(m);
  });
}

const endsProgram = line => {
  const s = line.split(/[(;]/)[0].replace(/ /g, '').toUpperCase();
  return s === 'M30' || s === 'M2' || s === 'G28' || s === '%';
};

export class Editor {
  constructor({ text, gcode, onChange, onPick }) {
    this.gcode = gcode;
    this.lathe = false;
    this.marks = new Map(); // line -> { kind, message }
    this.element = document.createElement('div');
    this.element.className = 'editor';
    this.element.innerHTML = '<div class="gutter"><div></div></div><div class="code"><pre aria-hidden="true"></pre><textarea spellcheck="false" wrap="off" autocomplete="off" autocapitalize="off" aria-label="Program text"></textarea></div>';
    this.gutter = this.element.querySelector('.gutter > div');
    this.back = this.element.querySelector('pre');
    this.area = this.element.querySelector('textarea');
    this.area.value = text;
    this.area.addEventListener('input', () => { this.draw(); onChange(); });
    this.area.addEventListener('scroll', () => this.draw());
    // A click in the text, but not a drag that selects some of it.
    this.area.addEventListener('click', () => {
      if (this.area.selectionStart === this.area.selectionEnd) onPick?.(this.cursorLine());
    });
    this.area.addEventListener('mousemove', e => this.hover(e));
    this.area.addEventListener('mouseleave', () => this.tip(null));
    this.area.addEventListener('keydown', e => {
      if (gcode && e.ctrlKey && e.code === 'Space') { e.preventDefault(); this.complete(); }
      else if (e.key === 'Escape') this.closeComplete();
    });
    this.area.addEventListener('blur', () => setTimeout(() => this.closeComplete(), 150));
    new ResizeObserver(() => this.draw()).observe(this.element);
  }
  get text() { return this.area.value; }
  set text(value) { this.area.value = value; this.draw(); }
  get lines() { return this.area.value.split('\n'); }
  get lineHeight() { return parseFloat(getComputedStyle(this.area).lineHeight) || 20; }

  draw() {
    const lines = this.lines, h = this.lineHeight, top = this.area.scrollTop;
    const first = Math.max(0, Math.floor(top / h) - 2), last = Math.min(lines.length, first + Math.ceil(this.area.clientHeight / h) + 5);
    let code = '', numbers = '';
    for (let i = first; i < last; i++) {
      const mark = this.marks.get(i + 1);
      const cls = mark ? ' ' + mark.kind : '';
      code += `<div class="line${cls}">${this.gcode ? highlight(lines[i]) : escape(lines[i])} </div>`;
      numbers += `<div class="number${cls}"${mark?.message ? ` title="${escape(mark.message).replace(/"/g, '&quot;')}"` : ''}>${i + 1}</div>`;
    }
    this.back.innerHTML = code;
    this.gutter.innerHTML = numbers;
    const shift = first * h - top;
    this.back.style.transform = `translate(${-this.area.scrollLeft}px, ${shift}px)`;
    this.gutter.style.transform = `translateY(${shift}px)`;
    this.element.style.setProperty('--digits', String(lines.length).length);
  }
  setMarks(marks) { this.marks = marks; this.draw(); }

  offsetOfLine(line) { // 0-based line
    const lines = this.lines;
    let at = 0;
    for (let i = 0; i < Math.min(line, lines.length); i++) at += lines[i].length + 1;
    return Math.min(at, this.area.value.length);
  }
  cursorLine() { return this.area.value.slice(0, this.area.selectionStart).split('\n').length; }
  goTo(line) {
    const at = this.offsetOfLine(Math.max(line, 1) - 1);
    this.area.focus({ preventScroll: true });
    this.area.setSelectionRange(at, at);
    this.area.scrollTop = Math.max(0, (line - 1) * this.lineHeight - this.area.clientHeight / 2);
    this.draw();
  }
  /** Keep a running line in sight. */
  follow(line) {
    const h = this.lineHeight, y = (line - 1) * h;
    if (y < this.area.scrollTop + h || y > this.area.scrollTop + this.area.clientHeight - 2 * h) {
      this.area.scrollTop = Math.max(0, y - this.area.clientHeight / 2);
      this.draw();
    }
  }
  // Goes through the browser's own editing, so that Undo works.
  replaceRange(from, to, text) {
    const back = document.activeElement;
    this.area.focus({ preventScroll: true });
    this.area.setSelectionRange(from, to);
    if (!document.execCommand('insertText', false, text)) {
      this.area.setRangeText(text, from, to, 'end');
      this.area.dispatchEvent(new Event('input'));
    }
    if (back && back !== this.area) back.focus?.({ preventScroll: true });
  }
  replaceLine(edit) {
    const lines = this.lines;
    if (edit.replace) {
      const from = this.offsetOfLine(edit.line);
      this.replaceRange(from, from + lines[edit.line].length, edit.text);
    } else if (edit.line < lines.length) {
      const from = this.offsetOfLine(edit.line);
      this.replaceRange(from, from, edit.text + '\n');
    } else this.replaceRange(this.area.value.length, this.area.value.length, '\n' + edit.text);
  }
  /** Add an operation: before the end-of-program lines, or at the cursor. */
  insert(added, atCursor) {
    const block = added.map(l => l + '\n').join('');
    const lines = this.lines;
    let line = this.cursorLine() - 1;
    if (!atCursor) {
      line = lines.length;
      while (line > 0 && (!lines[line - 1].trim() || endsProgram(lines[line - 1]))) line--;
    }
    if (line >= lines.length) this.replaceRange(this.area.value.length, this.area.value.length, '\n' + block);
    else if (atCursor && lines[line].trim()) {
      const end = this.offsetOfLine(line) + lines[line].length;
      this.replaceRange(end, end, '\n' + block);
    } else {
      const at = this.offsetOfLine(line);
      this.replaceRange(at, at, (atCursor ? '' : '\n') + block);
    }
  }

  // The G or M word under the mouse.
  hover(e) {
    if (!this.gcode) return;
    if (!this.charWidth) {
      const context = document.createElement('canvas').getContext('2d');
      const style = getComputedStyle(this.area);
      context.font = `${style.fontSize} ${style.fontFamily}`;
      this.charWidth = context.measureText('0000000000').width / 10;
    }
    const box = this.area.getBoundingClientRect(), pad = 8;
    const row = Math.floor((e.clientY - box.top + this.area.scrollTop) / this.lineHeight);
    const column = Math.floor((e.clientX - box.left - pad + this.area.scrollLeft) / this.charWidth);
    const line = this.lines[row];
    if (line === undefined || column < 0 || column >= line.length) return this.tip(null);
    let i = column;
    while (i > 0 && /[\d.]/.test(line[i])) i--;
    const letter = line[i].toUpperCase();
    const v = letter === 'G' || letter === 'M' ? readNumber(line, i + 1) : null;
    const found = v && codesFor(this.lathe).find(([name]) => name === letter + fmt(v.value));
    this.tip(found ? `${found[0]}  ${found[1]}` : null, e.clientX, e.clientY);
  }
  tip(text, x, y) {
    const tip = document.getElementById('tip');
    tip.hidden = !text;
    if (!text) return;
    tip.textContent = text;
    tip.style.left = Math.min(x + 14, innerWidth - tip.offsetWidth - 8) + 'px';
    tip.style.top = y + 18 + 'px';
  }

  // Ctrl+Space: the codes that start with what has been typed.
  complete() {
    this.closeComplete();
    const end = this.area.selectionStart;
    const term = (/[GM]\d*$/i.exec(this.area.value.slice(0, end)) ?? [''])[0];
    const matches = codesFor(this.lathe).filter(([name]) => name.startsWith(term.toUpperCase()));
    if (!matches.length) return;
    const list = document.createElement('div');
    list.className = 'complete';
    for (const [name, help] of matches) {
      const item = document.createElement('button');
      item.textContent = `${name}  ${help}`;
      item.addEventListener('click', () => {
        this.closeComplete();
        this.replaceRange(end - term.length, end, name);
        this.area.focus();
      });
      list.append(item);
    }
    this.element.append(list);
    this.completion = list;
  }
  closeComplete() { this.completion?.remove(); this.completion = null; }
}
