// The page: files, editor, setup forms, operations and playback. Follows
// src/app/app.cpp in the desktop app.
import { parseProgram } from '../engine/interpreter.js';
import { Simulation } from '../engine/simulation.js';
import { fmt, newStock, newTool, defaultAngle, hasTip, isThreadTool, stockEdit, toolEdit } from '../engine/directives.js';
import { OPERATIONS, defaults, millCut, latheCut, buildOperation, buildProgram, OperationError } from '../engine/operations.js';
import { MachineView } from '../view/machine-view.js';
import { StockMap, EJECT_SECONDS } from '../engine/simulation.js';
import { Editor } from './editor.js';
import { BrowserStore, FolderStore, parentOf, nameOf, join, within, isGcodeName, validName } from './store.js';

const $ = id => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter(c => c !== null && c !== undefined));
  return node;
};
const SPEEDS = [0.05, 0.1, 0.25, 0.5, 1, 5, 20, 60, 200];
const TOOL_NAMES = { FLAT: 'Flat end', BALL: 'Ball nose', VBIT: 'V-bit', DRILL: 'Drill', TURN: 'Turning', BORE: 'Boring', GROOVE: 'Grooving', THREAD: 'Threading', THREADBORE: 'Thread (inside)' };
const MILL_TYPES = ['FLAT', 'BALL', 'VBIT', 'DRILL'], LATHE_TYPES = ['TURN', 'BORE', 'GROOVE', 'THREAD', 'THREADBORE', 'DRILL'];
const EXAMPLES = ['first-cuts.nc', 'bearing-plate.nc', 'ripple-surface.nc', 'compressor-blade.nc', 'lathe-stepped-shaft.nc', 'lathe-bushing.nc', 'lathe-threaded-stud.nc'];

const settings = (() => {
  try { return JSON.parse(localStorage.getItem('cnc-sim-settings')) ?? {}; } catch { return {}; }
})();
const options = { path: settings.path ?? true, machine: settings.machine ?? true, tableMoves: true, cutaway: settings.cutaway ?? false, shop: settings.shop ?? 0, spin: 0, playing: false, dt: 0 };

let store = new BrowserStore();
let docs = [], active = null, selected = '', selectedFolder = false;
const expanded = new Set(['Examples']);
let simDoc = null, program = null, sim = null, problems = [], checking = false;
let playing = false, speed = SPEEDS.includes(settings.speed) ? settings.speed : 20;
let view = null, needsDraw = true, parseTimer = 0, job = 0, worker = null, markedLine = -1;

// ---- messages and questions ----------------------------------------------------

let toastTimer = 0;
function notify(text, bad = false) {
  const toast = $('toast');
  toast.textContent = text;
  toast.className = bad ? 'bad' : '';
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, bad ? 6000 : 3000);
}
const attempt = async action => {
  try { await action(); } catch (error) { notify(error.message, true); }
};

function openDialog(title, ...content) {
  const dialog = $('dialog');
  dialog.replaceChildren(el('h2', { textContent: title }), ...content);
  if (!dialog.open) dialog.showModal();
  return dialog;
}
const closeDialog = () => $('dialog').close();

/** Resolves to the chosen label, or null on Cancel or Escape. */
function ask(title, detail, labels) {
  return new Promise(resolve => {
    const buttons = el('div', { className: 'row' });
    let chosen = null;
    for (const label of [...labels, 'Cancel'])
      buttons.append(el('button', { textContent: label, onclick: () => { chosen = label === 'Cancel' ? null : label; closeDialog(); } }));
    const dialog = openDialog(title, el('p', { textContent: detail }), buttons);
    dialog.addEventListener('close', () => resolve(chosen), { once: true });
  });
}

// A dialog asking for a name. `accept` returns an error to show, or nothing.
function prompt(title, button, value, accept, askMachine) {
  const input = el('input', { className: 'wide', value });
  const error = el('p', { className: 'error' });
  const lathe = active?.lathe ?? false;
  const mill = el('input', { type: 'radio', name: 'machineKind', checked: !lathe }), turn = el('input', { type: 'radio', name: 'machineKind', checked: lathe });
  const form = el('form', {}, input,
    askMachine ? el('div', { className: 'row' }, el('label', {}, mill, ' Mill program'), el('label', {}, turn, ' Lathe program')) : null,
    error,
    el('div', { className: 'row' }, el('button', { className: 'primary', textContent: button }), el('button', { type: 'button', textContent: 'Cancel', onclick: closeDialog })));
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const name = input.value.trim();
    let why;
    try { why = validName(name) || await accept(name, turn.checked); } catch (failure) { why = failure.message; }
    if (why) error.textContent = why;
    else closeDialog();
  });
  openDialog(title, form);
  input.select();
}

// ---- files -------------------------------------------------------------------

async function renderTree() {
  const tree = $('tree');
  const rows = [];
  const walk = async (folder, depth) => {
    let entries = [];
    try { entries = await store.list(folder); } catch { /* deleted or unreadable */ }
    if (!entries.length) rows.push(el('div', { className: 'empty', textContent: 'Empty', style: `padding-left:${depth * 14 + 20}px` }));
    for (const entry of entries) {
      const path = join(folder, entry.name);
      const row = el('button', { style: `padding-left:${depth * 14 + 4}px` },
        el('span', { className: 'twist', textContent: entry.folder ? (expanded.has(path) ? '▾' : '▸') : '' }), entry.name);
      row.classList.toggle('selected', path === selected || (!selected && active?.path === path));
      row.classList.toggle('gcode', !entry.folder && isGcodeName(entry.name));
      row.addEventListener('click', () => {
        selected = path;
        selectedFolder = entry.folder;
        if (entry.folder) {
          if (!expanded.delete(path)) expanded.add(path);
          renderTree();
        } else openFile(path);
      });
      row.addEventListener('contextmenu', e => {
        e.preventDefault();
        selected = path;
        selectedFolder = entry.folder;
        renderTree();
        const items = [];
        if (entry.folder) items.push(['New file...', newFile], ['New folder...', newFolder]);
        if (store.canChange) items.push(['Rename...', () => rename(path)], ['Delete', () => remove(path, entry.folder)]);
        if (!entry.folder) items.push(['Download', () => download()]);
        contextMenu(e.clientX, e.clientY, items);
      });
      rows.push(row);
      if (entry.folder && expanded.has(path)) await walk(path, depth + 1);
    }
  };
  await walk('', 0);
  tree.replaceChildren(...rows);
  $('project').textContent = store.label;
  $('project').title = store.canChange ? 'Stored in this browser' : 'A folder on this computer';
}

const targetFolder = () => selectedFolder ? selected : parentOf(selected);

function newFile() {
  const folder = targetFolder();
  prompt('New file' + (folder ? ' in ' + folder : ''), 'Create', 'program.nc', async (name, lathe) => {
    const path = join(folder, name);
    const mill = '%\n(STOCK X0 Y0 W100 L80 T20)\n(TOOL T1 FLAT D6)\nG21 G90 G17\nT1 M6\nS8000 M3\n\nM5\nG28\nM30\n%\n';
    const turning = '%\n(STOCK BAR D40 L80 F1)\n(TOOL T1 TURN R0.4)\nG21 G18 G90 G95\nT0101\nG50 S3000\nG96 S150 M3\n\nM5\nG28\nM30\n%\n';
    await store.createFile(path, !isGcodeName(name) ? '' : lathe ? turning : mill);
    if (folder) expanded.add(folder);
    await openFile(path);
  }, true);
}

function newFolder() {
  const folder = targetFolder();
  prompt('New folder' + (folder ? ' in ' + folder : ''), 'Create', '', async name => {
    await store.createFolder(join(folder, name));
    if (folder) expanded.add(folder);
    renderTree();
  });
}

function rename(path) {
  prompt('Rename ' + nameOf(path), 'Rename', nameOf(path), async name => {
    const to = join(parentOf(path), name);
    if (to === path) return;
    await store.rename(path, to);
    for (const d of docs)
      if (within(d.path, path)) d.path = to + d.path.slice(path.length);
    if (within(selected, path)) selected = to + selected.slice(path.length);
    renderTabs();
    renderTree();
    renderSimName();
  });
}

async function remove(path, folder) {
  const detail = (folder ? 'The folder and everything in it' : 'The file') + ' will be deleted from this browser. This cannot be undone.';
  if (await ask(`Delete ${nameOf(path)}?`, detail, ['Delete']) !== 'Delete') return;
  await attempt(async () => {
    await store.remove(path);
    for (const d of docs.filter(d => within(d.path, path))) forget(d);
    selected = '';
    selectedFolder = false;
    renderTree();
  });
}

async function openFile(path) {
  const open = docs.find(d => d.path === path);
  if (open) return select(open);
  await attempt(async () => {
    const raw = await store.read(path);
    const text = raw.replace(/^\uFEFF/, '').replace(/\r/g, '');
    const doc = { path, crlf: raw.includes('\r\n'), saved: text, changed: true, lathe: false };
    doc.editor = new Editor({
      text, gcode: isGcodeName(path),
      onChange: () => {
        doc.changed = true;
        renderTabs();
        clearTimeout(parseTimer);
        parseTimer = setTimeout(updateSimulation, 300);
      },
      onPick: line => { if (doc === active) jumpToLine(line); },
    });
    docs.push(doc);
    $('editors').append(doc.editor.element);
    select(doc);
  });
}

const dirty = d => d.editor.text !== d.saved;

function select(doc) {
  active = doc;
  for (const d of docs) d.editor.element.hidden = d !== doc;
  $('empty').hidden = !!doc;
  markedLine = -1;
  renderTabs();
  renderTree();
  doc?.editor.draw();
  updateSimulation();
  renderSetup();
}

async function save(doc) {
  if (!doc) return;
  await attempt(async () => {
    const text = doc.editor.text;
    await store.write(doc.path, doc.crlf ? text.replace(/\n/g, '\r\n') : text);
    doc.saved = text;
    renderTabs();
    renderTree();
  });
}
const saveAll = async () => { for (const d of docs) if (dirty(d)) await save(d); };

function forget(doc) {
  const at = docs.indexOf(doc);
  if (at < 0) return;
  docs.splice(at, 1);
  doc.editor.element.remove();
  if (simDoc === doc) {
    simDoc = sim = program = null;
    problems = [];
    job++;
    playing = false;
    if (view) view.sim = null;
    finishedStock = null;
    partStale = true;
    needsDraw = true;
    renderSimName();
    renderProblems();
  }
  if (active === doc) {
    active = null;
    select(docs[Math.min(at, docs.length - 1)] ?? null);
  } else renderTabs();
}

async function close(doc) {
  if (!doc) return;
  if (dirty(doc)) {
    const choice = await ask(`Save changes to ${nameOf(doc.path)}?`, "Your changes will be lost if you don't save them.", ['Save', "Don't save"]);
    if (!choice) return;
    if (choice === 'Save') {
      await save(doc);
      if (dirty(doc)) return;
    }
  }
  forget(doc);
}

function renderTabs() {
  $('tabs').replaceChildren(...docs.map(d => {
    const x = el('span', { className: 'close', textContent: dirty(d) ? '●' : '×', title: 'Close' });
    const tab = el('button', { className: 'tab' + (d === active ? ' active' : ''), title: d.path }, nameOf(d.path), x);
    tab.addEventListener('click', e => { if (e.target === x) close(d); else select(d); });
    return tab;
  }));
  document.title = (active ? (dirty(active) ? '* ' : '') + nameOf(active.path) + ' - ' : '') + 'CNC G-code Simulator';
}

function download() {
  const doc = docs.find(d => d.path === selected) ?? active;
  if (!doc) return notify('Open a file first, then download it.');
  const link = el('a', { href: URL.createObjectURL(new Blob([doc.editor.text], { type: 'text/plain' })), download: nameOf(doc.path) });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

async function importFiles(files) {
  await attempt(async () => {
    const folder = targetFolder();
    let last = null;
    for (const file of files) {
      if (file.size > 4e6) throw new Error(`${file.name} is too large.`);
      const dot = file.name.lastIndexOf('.');
      let path = join(folder, file.name);
      for (let n = 2; await store.exists(path); n++)
        path = join(folder, dot > 0 ? `${file.name.slice(0, dot)}-${n}${file.name.slice(dot)}` : `${file.name}-${n}`);
      await store.createFile(path, await file.text());
      last = path;
    }
    if (last) await openFile(last);
  });
}

async function openFolder() {
  if (docs.some(dirty)) {
    const choice = await ask('Save changes first?', "Your changes will be lost if you don't save them.", ['Save', "Don't save"]);
    if (!choice) return;
    if (choice === 'Save') await saveAll();
  }
  let handle;
  try { handle = await window.showDirectoryPicker({ mode: 'readwrite' }); } catch { return; } // cancelled
  for (const d of [...docs]) forget(d);
  store = new FolderStore(handle);
  selected = '';
  selectedFolder = false;
  expanded.clear();
  renderTree();
}

// ---- simulation ------------------------------------------------------------

function updateSimulation() {
  const d = active;
  if (!d || !d.editor.gcode || (d === simDoc && !d.changed)) return;
  const was = d === simDoc && sim ? sim.time : 0;
  playing = false;
  d.changed = false;
  simDoc = d;
  program = parseProgram(d.editor.text);
  sim = new Simulation(program);
  view?.setSimulation(sim);
  finishedStock = null;
  partStale = true;
  d.lathe = d.editor.lathe = program.lathe;
  problems = [...program.problems];
  checking = true;
  analyseInBackground();
  sim.seek(was);
  markedLine = -1;
  needsDraw = true;
  renderSimName();
  renderProblems();
  renderSetup();
}

function analyseInBackground() {
  worker?.terminate(); // stop the previous run
  worker = new Worker(new URL('./analyze-worker.js', import.meta.url), { type: 'module' });
  const id = ++job;
  worker.onmessage = ({ data }) => {
    if (data.id !== job || !sim) return;
    sim.frames = data.result.frames;
    finishedStock = data.result.finished;
    partStale = true;
    const order = { error: 0, warning: 1, info: 2 };
    problems = problems.concat(data.result.problems).sort((a, b) => a.line - b.line || order[a.severity] - order[b.severity]);
    checking = false;
    markedLine = -1;
    needsDraw = true;
    renderProblems();
  };
  worker.onerror = () => { checking = false; renderProblems(); };
  worker.postMessage({ id, program });
}

function renderSimName() {
  $('simName').textContent = simDoc ? nameOf(simDoc.path) : 'No program';
  const lathe = !!program?.lathe;
  $('cutawayLabel').hidden = !lathe;
  $('tableLabel').hidden = lathe;
  $('tableLabel').title = program?.stock.five ? 'On: the table tilts (A) and turns (C), like a real trunnion mill. Off: the part stays still and the spindle tilts round it.'
    : 'On: the table slides under the spindle, like a real mill. Off: the part stays still.';
  for (const id of ['start', 'play', 'step', 'end', 'scrub']) $(id).disabled = !sim;
}

function refreshMarkers() {
  if (!active || !sim || active !== simDoc) return;
  const running = sim.time > 0 && sim.time < sim.duration ? sim.state().line : 0;
  if (running === markedLine) return;
  markedLine = running;
  const marks = new Map();
  for (const p of problems) // sorted by line, most important first
    if (p.severity !== 'info' && !marks.has(p.line)) marks.set(p.line, { kind: p.severity, message: p.message });
  if (running) marks.set(running, { kind: 'running', message: 'Being machined' });
  active.editor.setMarks(marks);
  if (playing && running) active.editor.follow(running);
}

function seek(t) {
  playing = false;
  sim?.seek(t);
  needsDraw = true;
}
function togglePlay() {
  if (!sim || !sim.duration) return;
  if (!playing && sim.time >= sim.duration) sim.seek(0);
  playing = !playing;
  needsDraw = true;
}
const step = () => sim && seek(sim.endOfCurrentLine() + 1e-6);
const runToCursor = () => sim && active === simDoc && seek(sim.timeOfLine(active.editor.cursorLine()));

// Shows the machine as a line picked in the editor leaves it.
function jumpToLine(line) {
  if (!active?.editor.gcode) return;
  if (active.changed) { // don't wait for the pause after typing
    clearTimeout(parseTimer);
    updateSimulation();
  }
  if (!sim || active !== simDoc) return;
  seek(sim.timeAfterLine(line));
  if (partShown) showPane(false);
}

const clock = seconds => {
  const s = Math.round(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

// The read-out is rebuilt only when its text changes.
let shownReadout = '', shownCrash = '';
function renderStatus(state) {
  const lathe = !!program?.lathe;
  const pos = state?.pos ?? { x: 0, y: 0, z: 75 };
  const axis = v => v.toFixed(3).padStart(8);
  const items = lathe ? [['X dia', axis(pos.x * 2), 'axis']] : [['X', axis(pos.x), 'axis'], ['Y', axis(pos.y), 'axis']];
  const tool = !state?.tool ? '-' : `T${state.toolNumber} ${lathe ? TOOL_NAMES[state.tool.type] : fmt(state.tool.diameter)}`;
  items.push(['Z', axis(pos.z), 'axis']);
  if (program?.stock.five) {
    const turned = (((state?.c ?? 0) % 360) + 360) % 360; // shown as one turn
    items.push(['A', String(Math.round((state?.a ?? 0) * 10) / 10), 'axis'], ['C', String(Math.round(turned * 10) / 10), 'axis']);
  }
  items.push(['Feed', String(Math.round(state?.feed ?? 0))], ['Spindle', String(Math.round(state?.spindle ?? 0))], ['Tool', tool]);
  const text = JSON.stringify(items);
  if (text !== shownReadout) {
    shownReadout = text;
    $('readout').replaceChildren(...items.map(([label, value, cls]) => el('span', {}, label, el('b', { textContent: value, className: cls ?? '' }))));
  }
  const duration = sim?.duration ?? 0;
  $('scrub').value = duration > 0 ? sim.time / duration : 0;
  $('clock').textContent = `${clock(sim?.time ?? 0)} / ${clock(duration)}`;
  $('play').textContent = playing ? 'Pause' : 'Play';
  $('slow').checked = speed < 1;
  $('speed').value = speed;

  const crash = sim && sim.time > 0 && problems.find(p => p.severity === 'error' && p.message.startsWith('Crash') && sim.timeOfLine(p.line) < sim.time);
  const message = crash ? `Line ${crash.line}: ${crash.message}` : '';
  if (message !== shownCrash) {
    shownCrash = message;
    $('crash').textContent = message;
    $('crash').hidden = !message;
  }
}

// The part as the whole program leaves it, by itself.
let partView = null, partShown = false, partStale = true, finishedStock = null;
function showPane(part) {
  partShown = part;
  $('partPane').hidden = !part;
  $('machinePane').hidden = part;
  $('partTab').classList.toggle('active', part);
  $('machineTab').classList.toggle('active', !part);
  if (part && !partView) {
    try {
      partView = new MachineView($('partCanvas'));
      controls($('partCanvas'), () => partView);
    } catch (e) {
      console.error(e);
    }
  }
  needsDraw = true;
}

function drawPartView() {
  const ready = !!(program && finishedStock);
  if (ready && partStale) {
    const map = new StockMap(program.stock, 500);
    map.heights.set(finishedStock);
    partView?.showPart(map);
    partStale = false;
  }
  $('partNote').textContent = !program ? 'Open a G-code program to see its part.' : ready ? 'Drag to turn it over, right-drag to slide, scroll to zoom.' : 'Working out the finished part...';
  $('partCutawayLabel').hidden = !program?.lathe;
  $('partCanvas').style.visibility = ready ? 'visible' : 'hidden';
  if (ready) partView?.render({ cutaway: $('partCutaway').checked, spin: 0, playing: false, dt: 0, finished: -1 });
}

let endedFor = -1; // lathe: seconds since the program ran to its end, or -1
let last = performance.now(), drawnSize = '';
function frame(now) {
  requestAnimationFrame(frame);
  const dt = Math.min(0.05, (now - last) / 1000);
  last = now;
  if (playing && sim) {
    sim.seek(sim.time + dt * speed);
    // Shown turns per second follow the real speed, but are capped so the eye can follow.
    const s = sim.state();
    const turns = Math.min(s.spindle / 60 * speed, 1.5);
    options.spin = (options.spin + (s.reverse ? -1 : 1) * turns * 2 * Math.PI * dt) % (2 * Math.PI);
    if (sim.time >= sim.duration) playing = false;
    needsDraw = true;
  }
  // At the end of a lathe program the finished part comes off the chuck.
  const ended = sim && program.lathe && sim.duration > 0 && sim.time >= sim.duration;
  const before = endedFor;
  endedFor = !ended ? -1 : endedFor < 0 ? 0 : Math.min(endedFor + dt, EJECT_SECONDS);
  if (endedFor !== before) needsDraw = true;
  options.finished = endedFor;
  refreshMarkers();
  const canvas = $(partShown ? 'partCanvas' : 'canvas');
  const size = canvas.clientWidth + 'x' + canvas.clientHeight + 'x' + window.devicePixelRatio;
  if (size !== drawnSize || view?.chipsFlying) needsDraw = true;
  if (!needsDraw || document.hidden) return;
  needsDraw = false;
  drawnSize = size;
  options.playing = playing;
  options.dt = dt;
  if (partShown) return drawPartView();
  const state = view ? view.render(options) : sim?.state();
  renderStatus(state);
}

// ---- problems and setup ------------------------------------------------------

function renderProblems() {
  $('problemsTab').textContent = `Problems (${problems.length})`;
  const list = $('problems');
  if (!simDoc || !active?.editor.gcode) return list.replaceChildren(el('p', { className: 'muted', textContent: 'Open a G-code file to check it.' }));
  if (!problems.length) return list.replaceChildren(el('p', { className: 'muted', textContent: checking ? 'Checking...' : 'No problems found.' }));
  const word = { error: 'Error', warning: 'Warning', info: 'Note' };
  list.replaceChildren(...problems.map(p => el('button', { className: 'problem ' + p.severity, onclick: () => simDoc === active && active.editor.goTo(p.line) },
    el('b', { textContent: word[p.severity] }), el('span', { className: 'muted', textContent: 'line ' + p.line }), el('span', { textContent: p.message }))));
}

function toolSelect(tool, types, changed) {
  const select = el('select', {}, ...types.map(t => el('option', { value: t, textContent: TOOL_NAMES[t], selected: t === tool.type })));
  select.addEventListener('change', () => {
    tool.type = select.value;
    tool.angle = defaultAngle(tool.type);
    changed();
  });
  return select;
}

function renderSetup() {
  const box = $('setup');
  if (box.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return;
  if (!active?.editor.gcode || active !== simDoc || !program) return box.replaceChildren(el('p', { className: 'muted', textContent: 'Open a G-code file to set its stock and tools.' }));
  const doc = active, lathe = program.lathe;
  const number = (label, target, key, done) => {
    const input = el('input', { value: +target[key].toPrecision(6), inputMode: 'decimal' });
    input.addEventListener('change', () => {
      const v = Number(input.value);
      if (input.value.trim() === '' || !Number.isFinite(v)) return notify(label + ' needs a number.', true);
      target[key] = v;
      done();
    });
    input.addEventListener('keydown', e => e.key === 'Enter' && input.blur());
    return el('label', {}, label, input);
  };
  const apply = edit => {
    doc.editor.replaceLine(edit);
    clearTimeout(parseTimer);
    updateSimulation();
  };

  const stock = { ...program.stock };
  const stockDone = () => {
    const s = stock;
    const valid = lathe ? s.diameter > 0 && s.length > 0 && s.bore >= 0 && s.bore < s.diameter && s.face >= 0 : s.round ? s.diameter > 0 && s.t > 0 : s.w > 0 && s.l > 0 && s.t > 0;
    if (!valid) return notify(lathe ? 'Diameter and length must be above 0, and the bore smaller than the diameter.' : 'Width, length and thickness must be greater than 0.', true);
    apply(stockEdit(doc.editor.text, s));
  };
  const fields = lathe ? [['Diameter', 'diameter'], ['Length', 'length'], ['Bore', 'bore'], ['Face allowance', 'face']]
    : program.stock.round ? [['Diameter', 'diameter'], ['Height', 't']]
    : [['X', 'x'], ['Y', 'y'], ['Width', 'w'], ['Length', 'l'], ['Thickness', 't']];
  const heading = el('h3', {}, 'Stock (mm)', program.stock.guessed ? el('small', { textContent: 'guessed from the toolpath; edit to save it in the file' }) : null);

  const rows = [heading, el('div', { className: 'row' }, ...fields.map(([label, key]) => number(label, stock, key, stockDone))), el('h3', { textContent: 'Tools' })];
  const tools = [...program.tools.values()].sort((a, b) => a.number - b.number);
  if (!tools.length) rows.push(el('p', { className: 'muted', textContent: 'This program cuts nothing yet.' }));
  for (const original of tools) {
    const t = { ...original };
    const done = () => {
      if (t.diameter > 0 && t.width > 0 && t.nose >= 0 && t.nose <= 5 && (!hasTip(t.type) || (t.angle > 0 && t.angle < 180))) apply(toolEdit(doc.editor.text, t));
      else notify('Sizes must be above 0, a nose radius 0 to 5, and a tip angle between 0 and 180.', true);
    };
    const row = el('div', { className: 'row tool' }, el('span', { textContent: 'T' + t.number }), toolSelect(t, lathe ? LATHE_TYPES : MILL_TYPES, done));
    if (t.type === 'TURN' || t.type === 'BORE') row.append(number('Nose radius', t, 'nose', done));
    else if (t.type === 'GROOVE') row.append(number('Width', t, 'width', done));
    else if (!isThreadTool(t.type)) row.append(number('Diameter', t, 'diameter', done));
    if (hasTip(t.type)) row.append(number('Tip angle', t, 'angle', done));
    if (t.assumed) row.append(el('span', { className: 'assumed', textContent: 'size assumed' }));
    rows.push(row);
  }
  box.replaceChildren(...rows);
}

// ---- add operation -------------------------------------------------------------

const cuts = { mill: millCut(), lathe: latheCut() };
cuts.mill.tool = newTool(1, 'FLAT');
cuts.lathe.tool = newTool(1, 'TURN');
const formValues = OPERATIONS.map(defaults);
let opIndex = 0, opLathe = false, opStock = newStock();

function fillFromStock() {
  const same = program && !program.stock.guessed && !program.stock.five && program.stock.bar === opLathe;
  opStock = same ? program.stock : newStock({ bar: opLathe });
  OPERATIONS.forEach((op, i) => {
    for (const f of op.fields) if (f.fromStock) formValues[i][f.key] = opStock[f.fromStock];
  });
}

function showOperation() {
  if (active?.editor.gcode && program && active === simDoc) opLathe = program.lathe;
  fillFromStock();
  renderOperation('');
}

function renderOperation(error) {
  if (OPERATIONS[opIndex].lathe !== opLathe) opIndex = OPERATIONS.findIndex(o => o.lathe === opLathe);
  const op = OPERATIONS[opIndex], values = formValues[opIndex], cut = opLathe ? cuts.lathe : cuts.mill, tool = cut.tool;
  if (!op.tools.includes(tool.type)) {
    tool.type = op.tools[0];
    tool.angle = defaultAngle(tool.type);
  }
  if (hasTip(tool.type) && !tool.angle) tool.angle = defaultAngle(tool.type);
  const number = (label, target, key) => {
    const input = el('input', { value: Number.isFinite(target[key]) ? target[key] : '', inputMode: 'decimal' });
    input.addEventListener('input', () => { target[key] = input.value.trim() === '' ? NaN : Number(input.value); });
    return el('label', {}, label, input);
  };
  const machine = (lathe, label) => {
    const radio = el('input', { type: 'radio', name: 'opMachine', checked: opLathe === lathe });
    radio.addEventListener('change', () => { opLathe = lathe; fillFromStock(); renderOperation(''); });
    return el('label', {}, radio, ' ' + label);
  };
  const kind = el('select', { className: 'wide' }, ...OPERATIONS.map((o, i) => o.lathe === opLathe ? el('option', { value: i, textContent: o.name, selected: i === opIndex }) : null));
  kind.addEventListener('change', () => { opIndex = Number(kind.value); renderOperation(''); });

  const fields = el('div', { className: 'grid' }, ...op.fields.map(f => {
    if (f.kind !== 'choice') return number(f.label, values, f.key);
    const select = el('select', {}, ...f.options.map((o, i) => el('option', { value: i, textContent: o, selected: i === values[f.key] })));
    select.addEventListener('change', () => { values[f.key] = Number(select.value); });
    return el('label', {}, f.label, select);
  }));

  const toolFields = el('div', { className: 'grid' },
    number('Tool number', tool, 'number'),
    el('label', {}, 'Tool type', toolSelect(tool, op.tools, () => renderOperation(''))),
    tool.type === 'TURN' || tool.type === 'BORE' ? number('Nose radius', tool, 'nose')
      : tool.type === 'GROOVE' ? number('Tool width', tool, 'width')
        : isThreadTool(tool.type) ? number('Thread angle', tool, 'angle') : number('Diameter', tool, 'diameter'),
    hasTip(tool.type) && !isThreadTool(tool.type) ? number('Tip angle', tool, 'angle') : null,
    number('Spindle speed (rpm)', cut, 'speed'),
    number(opLathe ? 'Feed (mm per turn)' : 'Feed (mm/min)', cut, 'feed'),
    opLathe ? null : number('Plunge (mm/min)', cut, 'plunge'),
    number(opLathe ? 'Z clearance' : 'Safe height', cut, 'safe'));

  // A mill operation must not go into a lathe program, or the other way round.
  const canInsert = active?.editor.gcode && active.lathe === opLathe;
  const run = async action => {
    try {
      tool.number = Math.min(99, Math.max(1, Math.trunc(tool.number) || 1));
      if (hasTip(tool.type) && !(tool.angle > 0 && tool.angle < 180)) throw new OperationError('The tip angle must be between 0 and 180.');
      const lines = buildOperation(op, values, cut);
      if (action === 'new') {
        const folder = targetFolder();
        let path;
        for (let n = 1; ; n++) {
          path = join(folder, `operation-${n}.nc`);
          if (!await store.exists(path)) break;
        }
        await store.createFile(path, buildProgram(opStock, [lines]));
        closeDialog();
        await openFile(path);
        notify('Created ' + path);
      } else {
        closeDialog();
        active.editor.insert(lines, action === 'cursor');
      }
    } catch (failure) {
      renderOperation(failure.message);
    }
  };
  const button = (textContent, action, primary) => el('button', { textContent, className: primary ? 'primary' : '', onclick: () => run(action) });
  openDialog('Add a machining operation',
    el('div', { className: 'row' }, machine(false, 'Mill'), machine(true, 'Lathe')),
    kind, el('p', { className: 'muted', textContent: op.help }), fields, el('hr'), toolFields,
    el('p', { className: 'error', textContent: error }),
    el('div', { className: 'row' },
      ...(canInsert ? [button('Add to end of program', 'end', true), button('Insert at cursor', 'cursor'), button('New file', 'new')] : [button('Create new file', 'new', true)]),
      el('button', { textContent: 'Cancel', onclick: closeDialog })));
}

// ---- find and replace ------------------------------------------------------

function showFind() {
  if (!active) return;
  $('find').hidden = false;
  const area = active.editor.area;
  const picked = area.value.slice(area.selectionStart, area.selectionEnd);
  if (picked && !picked.includes('\n')) $('findText').value = picked;
  $('findText').select();
}
function findNext() {
  const term = $('findText').value.toLowerCase();
  if (!term || !active) return;
  const area = active.editor.area, text = area.value.toLowerCase();
  let at = text.indexOf(term, area.selectionEnd);
  if (at < 0) at = text.indexOf(term);
  if (at < 0) return notify('Not found.');
  area.focus({ preventScroll: true });
  area.setSelectionRange(at, at + term.length);
  active.editor.follow(active.editor.cursorLine());
}
function replaceOne() {
  if (!active) return;
  const area = active.editor.area, term = $('findText').value.toLowerCase();
  if (term && area.value.slice(area.selectionStart, area.selectionEnd).toLowerCase() === term)
    active.editor.replaceRange(area.selectionStart, area.selectionEnd, $('replaceText').value);
  findNext();
}
function replaceAll() {
  const term = $('findText').value;
  if (!term || !active) return;
  const pattern = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  const text = active.editor.text, to = $('replaceText').value;
  const count = (text.match(pattern) ?? []).length;
  if (count) active.editor.replaceRange(0, text.length, text.replace(pattern, () => to));
  notify(count ? `Replaced ${count}.` : 'Not found.');
}

// ---- menus, shortcuts and layout ------------------------------------------

const edit = command => { active?.editor.area.focus(); document.execCommand(command); };
const look = preset => { (partShown ? partView : view)?.look(preset); needsDraw = true; };
const MENUS = [
  ['File', [['New file...', newFile], ['New folder...', newFolder], ['Open folder...', openFolder, '', () => !!window.showDirectoryPicker],
    ['Import...', () => $('importInput').click()], ['Download', download], null,
    ['Save', () => save(active), 'Ctrl+S'], ['Save all', saveAll, 'Ctrl+Shift+S'], ['Close file', () => close(active)]]],
  ['Edit', [['Undo', () => edit('undo'), 'Ctrl+Z'], ['Redo', () => edit('redo'), 'Ctrl+Y'], null, ['Find and replace', showFind, 'Ctrl+F']]],
  ['Program', [['Add operation...', showOperation, 'Ctrl+Shift+A']]],
  ['Simulate', [['Play / Pause', togglePlay, 'F5'], ['Next line', step, 'F10'], ['Run to cursor', runToCursor, 'Ctrl+F10'],
    ['Back to start', () => seek(0), 'Shift+F5'], ['Jump to end', () => sim && seek(sim.duration), 'Shift+F10']]],
  ['View', [['Isometric', () => look('iso')], ['Top', () => look('top')], ['Front', () => look('front')], null,
    ...['Plain', 'Industrial plant', 'Machine shop', 'Production hall'].map((name, i) =>
      [name + ' background', () => { options.shop = i; needsDraw = true; saveSettings(); }, () => options.shop === i ? '✓' : ''])]],
  ['Help', [['About', () => openDialog('CNC G-code Simulator',
    el('p', { textContent: 'Write G-code and watch it machined on a mill or lathe. It is a practice and checking tool: always dry-run a program on the real machine before cutting.' }),
    el('p', { textContent: 'Files you create are kept in this browser only. Use Download to keep a copy.' }),
    el('button', { textContent: 'Close', onclick: closeDialog }))]]],
];

const closeMenus = () => document.querySelectorAll('.menu ul, body > .menu').forEach(m => m.remove());
function menuList(items) {
  return el('ul', {}, ...items.map(item => {
    if (!item) return el('li', { className: 'rule' });
    const [label, action, keys = '', shown] = item;
    if (shown && !shown()) return null;
    return el('li', {}, el('button', { onclick: () => { closeMenus(); action(); } }, label, el('span', { textContent: typeof keys === 'function' ? keys() : keys })));
  }));
}
function contextMenu(x, y, items) {
  closeMenus();
  if (!items.length) return;
  const menu = el('div', { className: 'menu', style: `position:fixed;left:${x}px;top:${y}px;z-index:25` }, menuList(items));
  document.body.append(menu);
}

function setUpMenus() {
  $('menubar').replaceChildren(...MENUS.map(([name, items]) => {
    const menu = el('div', { className: 'menu' });
    const open = () => { closeMenus(); menu.append(menuList(items)); };
    menu.append(el('button', {
      textContent: name,
      onclick: () => menu.querySelector('ul') ? closeMenus() : open(),
      onmouseenter: () => { if (document.querySelector('#menubar ul') && !menu.querySelector('ul')) open(); },
    }));
    return menu;
  }));
  addEventListener('pointerdown', e => { if (!e.target.closest('.menu')) closeMenus(); });
}

function shortcuts(e) {
  if ($('dialog').open) return;
  const ctrl = e.ctrlKey || e.metaKey, key = e.key.toLowerCase();
  let action = null;
  if (ctrl && key === 's') action = e.shiftKey ? saveAll : () => save(active);
  else if (ctrl && key === 'o') action = window.showDirectoryPicker ? openFolder : () => $('importInput').click();
  else if (ctrl && key === 'f') action = showFind;
  else if (ctrl && e.shiftKey && key === 'a') action = showOperation;
  else if (e.key === 'F5') action = e.shiftKey ? () => seek(0) : togglePlay;
  else if (e.key === 'F10') action = e.shiftKey ? () => sim && seek(sim.duration) : ctrl ? runToCursor : step;
  else if (e.key === 'Escape') { closeMenus(); $('find').hidden = true; }
  if (!action) return;
  e.preventDefault();
  action();
}

// Drag the bars between the panels.
function setUpSplitters() {
  const main = $('main');
  const sizes = settings.sizes ?? {};
  const apply = () => {
    if (sizes.files) main.style.setProperty('--files', sizes.files + 'px');
    if (sizes.sim) main.style.setProperty('--sim', sizes.sim + 'px');
    if (sizes.panel) main.style.setProperty('--panel-height', sizes.panel + 'px');
    needsDraw = true;
  };
  const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), Math.max(lo, hi));
  for (const bar of document.querySelectorAll('.split')) {
    bar.addEventListener('pointerdown', down => {
      bar.setPointerCapture(down.pointerId);
      const which = bar.dataset.split;
      const move = e => {
        if (which === 'files') sizes.files = clamp(e.clientX, 150, innerWidth * 0.3);
        else if (which === 'sim') sizes.sim = clamp(innerWidth - e.clientX, 340, innerWidth - 500);
        else {
          const box = $('code').getBoundingClientRect();
          sizes.panel = clamp(box.bottom - e.clientY, 60, box.height - 160);
        }
        apply();
      };
      bar.addEventListener('pointermove', move);
      bar.addEventListener('lostpointercapture', () => {
        bar.removeEventListener('pointermove', move);
        settings.sizes = sizes;
        saveSettings();
      }, { once: true });
    });
  }
  apply();
}

// Drag to turn, right or middle drag (or two fingers) to slide, wheel to zoom.
function controls(canvas, which) {
  const pointers = new Map();
  canvas.addEventListener('pointerdown', e => {
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, pan: e.button !== 0 });
  });
  const up = e => pointers.delete(e.pointerId);
  canvas.addEventListener('pointerup', up);
  canvas.addEventListener('pointercancel', up);
  canvas.addEventListener('pointermove', e => {
    const p = pointers.get(e.pointerId);
    if (!p || !which()) return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    if (pointers.size === 2) {
      const other = [...pointers.entries()].find(([id]) => id !== e.pointerId)[1];
      const before = Math.hypot(p.x - other.x, p.y - other.y), after = Math.hypot(e.clientX - other.x, e.clientY - other.y);
      if (before > 0 && after > 0) which().zoom(Math.log(after / before) / -Math.log(0.88));
      which().pan(dx / 2, dy / 2, canvas.clientHeight);
    } else if (p.pan) which().pan(dx, dy, canvas.clientHeight);
    else which().orbit(dx, dy);
    p.x = e.clientX;
    p.y = e.clientY;
    needsDraw = true;
  });
  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    which()?.zoom(-Math.sign(e.deltaY) * Math.min(Math.abs(e.deltaY) / 100, 3));
    needsDraw = true;
  }, { passive: false });
  canvas.addEventListener('contextmenu', e => e.preventDefault());
}

function saveSettings() {
  Object.assign(settings, { path: options.path, machine: options.machine, cutaway: options.cutaway, shop: options.shop, speed });
  try { localStorage.setItem('cnc-sim-settings', JSON.stringify(settings)); } catch { /* not important */ }
}

async function start() {
  setUpMenus();
  setUpSplitters();
  controls($('canvas'), () => view);
  try {
    view = new MachineView($('canvas'));
  } catch (error) {
    notify(error.message, true);
  }

  $('newFile').onclick = newFile;
  $('newFolder').onclick = newFolder;
  $('openFolder').onclick = openFolder;
  $('openFolder').hidden = !window.showDirectoryPicker;
  $('import').onclick = () => $('importInput').click();
  $('download').onclick = download;
  $('importInput').onchange = e => { importFiles([...e.target.files]); e.target.value = ''; };
  $('addOperation').onclick = showOperation;
  $('findNext').onclick = findNext;
  $('replaceOne').onclick = replaceOne;
  $('replaceAll').onclick = replaceAll;
  $('findClose').onclick = () => { $('find').hidden = true; };
  $('findText').onkeydown = e => e.key === 'Enter' && findNext();
  $('start').onclick = () => seek(0);
  $('play').onclick = togglePlay;
  $('step').onclick = step;
  $('end').onclick = () => sim && seek(sim.duration);
  $('scrub').oninput = e => sim && seek(e.target.value * sim.duration);
  $('speed').replaceChildren(...SPEEDS.map(v => el('option', { value: v, textContent: fmt(v) + 'x' })));
  $('speed').onchange = e => { speed = Number(e.target.value); needsDraw = true; saveSettings(); };
  $('slow').onchange = e => { speed = e.target.checked ? 0.1 : 20; needsDraw = true; saveSettings(); };
  for (const id of ['path', 'machine', 'cutaway', 'tableMoves']) {
    $(id).checked = options[id];
    $(id).onchange = e => { options[id] = e.target.checked; needsDraw = true; saveSettings(); };
  }
  $('machineTab').onclick = () => showPane(false);
  $('partTab').onclick = () => showPane(true);
  $('partCutaway').onchange = () => { needsDraw = true; };
  for (const button of document.querySelectorAll('[data-look]')) button.onclick = () => look(button.dataset.look);
  for (const [tab, box] of [['problemsTab', 'problems'], ['setupTab', 'setup']])
    $(tab).onclick = () => {
      for (const [t, b] of [['problemsTab', 'problems'], ['setupTab', 'setup']]) {
        $(t).classList.toggle('active', t === tab);
        $(b).hidden = b !== box;
      }
    };
  addEventListener('keydown', shortcuts);
  addEventListener('resize', () => { needsDraw = true; });
  addEventListener('beforeunload', e => { if (docs.some(dirty)) e.preventDefault(); });
  document.addEventListener('visibilitychange', () => { needsDraw = true; });

  // First visit: put the example programs in the browser's storage.
  const fetchExample = async name => {
    const response = await fetch(new URL(`../../examples/${name}`, import.meta.url));
    if (response.ok) await store.write('Examples/' + name, await response.text());
  };
  const firstVisit = store.empty;
  if (firstVisit) {
    await attempt(async () => {
      await store.createFolder('Examples');
      for (const name of EXAMPLES) await fetchExample(name);
    });
  } else if (!settings.bladeAdded && await store.exists('Examples') && !await store.exists('Examples/compressor-blade.nc')) {
    // Someone who came before the 5-axis mill gets its example, once.
    await attempt(() => fetchExample('compressor-blade.nc'));
  }
  settings.bladeAdded = true;
  saveSettings();
  renderSimName();
  renderProblems();
  renderSetup();
  await renderTree();
  if (await store.exists('Examples/bearing-plate.nc')) await openFile('Examples/bearing-plate.nc');
  requestAnimationFrame(frame);
}

start();
