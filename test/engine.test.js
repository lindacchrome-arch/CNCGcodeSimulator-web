// The browser engine must give the same results as the desktop app's C++ engine.
// reference.json is written by the desktop app: tests --reference <out> <folders>.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseProgram } from '../js/engine/interpreter.js';
import { analyze, Simulation, StockMap, finishedPart, ejection, EJECT_SECONDS } from '../js/engine/simulation.js';
import { formatStock, formatTool, newStock, newTool, defaultAngle, TOOL_TYPES } from '../js/engine/directives.js';
import { OPERATIONS, buildOperation, buildProgram, millCut, latheCut } from '../js/engine/operations.js';

const reference = JSON.parse(readFileSync(new URL('./reference.json', import.meta.url)));
const TYPES = ['rapid', 'cut', 'dwell', 'toolchange'];
const SEVERITY = ['error', 'warning', 'info'];

function close(actual, expected, what, relative = 1e-6, absolute = 1e-5) {
  const allowed = Math.max(absolute, Math.abs(expected) * relative);
  assert.ok(Math.abs(actual - expected) <= allowed, `${what}: ${actual} instead of ${expected}`);
}
const listed = problems => problems.map(p => [p.line, SEVERITY.indexOf(p.severity), p.message]);

for (const { name, source, expect } of reference.programs) {
  test(name, () => {
    const program = parseProgram(source);
    assert.equal(program.lathe, expect.lathe);
    assert.deepEqual(listed(program.problems), expect.problems, 'problems');
    if (expect.angles) {
      const angles = [0, 0];
      program.segments.forEach((s, i) => { angles[0] += s.a1 * (i % 7 + 1); angles[1] += s.c1 * (i % 7 + 1); });
      angles.forEach((v, k) => close(v, expect.angles[k], 'table angles'));
    }
    assert.equal(program.segments.length, expect.segments, 'segments');
    close(program.duration, expect.duration, 'duration');
    const sums = new Array(8).fill(0);
    program.segments.forEach((s, i) => {
      [s.to.x, s.to.y, s.to.z, s.feed, s.spindle, s.line, TYPES.indexOf(s.type) + 10 * s.tool, s.t1]
        .forEach((v, k) => { sums[k] += v * (i % 7 + 1); });
    });
    sums.forEach((v, k) => close(v, expect.sums[k], 'toolpath sum ' + k));
    assert.equal(formatStock(program.stock), expect.stock);
    assert.deepEqual([...program.tools.keys()].sort((a, b) => a - b).map(n => formatTool(program.tools.get(n))), expect.tools);

    const analysis = analyze(program);
    assert.deepEqual(listed(analysis.problems), expect.found, 'crash checks');
    close(analysis.removed, expect.removed, 'removed volume', 1e-4, 0.01);
    assert.equal(analysis.frames.length, expect.frames, 'frames');
    const sim = new Simulation(program);
    sim.seek(program.duration);
    const heights = sim.map.heights;
    for (const [line, time] of expect.jumps) close(sim.timeAfterLine(line), time, 'click on line ' + line);
    assert.equal(heights.length, expect.cells);
    assert.deepEqual(analysis.finished, heights, 'the background run ends with the same stock');
    if (program.lathe) {
      const part = finishedPart(sim.map);
      assert.deepEqual([part.held, part.from, part.to], expect.part, 'finished part');
    }
    let total = 0, weighted = 0;
    heights.forEach((h, i) => { total += h; weighted += h * (i % 97); });
    close(total, expect.heightSum, 'finished shape', 1e-5, 0.01);
    close(weighted, expect.heightWeighted, 'finished shape (weighted)', 1e-5, 0.5);
  });
}

test('operation forms write the same G-code', () => {
  for (const { name, tool, values, result } of reference.operations) {
    const op = OPERATIONS.find(o => o.name === name);
    assert.ok(op, name);
    const cut = op.lathe ? latheCut() : millCut();
    cut.tool = newTool(1, TOOL_TYPES[tool], { angle: defaultAngle(TOOL_TYPES[tool]) });
    let text;
    try {
      text = buildProgram(newStock(), [buildOperation(op, values, cut)]);
    } catch (error) {
      text = 'error: ' + error.message;
    }
    assert.equal(text, result, name);
  }
});

test('playing in small steps ends with the same part as jumping to the end', () => {
  const program = parseProgram(reference.programs.find(p => p.name === 'bearing-plate.nc').source);
  const stepped = new Simulation(program, 200), jumped = new Simulation(program, 200);
  stepped.frames = analyze(program, 200).frames;
  for (let t = 0; t <= program.duration; t += program.duration / 137) stepped.seek(t);
  stepped.seek(program.duration / 3); // rewinding restores a snapshot
  stepped.seek(program.duration);
  jumped.seek(program.duration);
  let different = 0;
  stepped.map.heights.forEach((h, i) => { if (Math.abs(h - jumped.map.heights[i]) > 0.05) different++; });
  assert.ok(different < 20, different + ' cells differ');
});

test('a parted piece drops at once; a held one waits for the jaws', () => {
  assert.equal(ejection(0, false, 50).open, 0);
  assert.equal(ejection(0.4, false, 50).open, 4);
  assert.equal(ejection(0.4, false, 50).drop, 0);
  assert.ok(ejection(0.6, true, 50).drop > 0);
  assert.equal(ejection(EJECT_SECONDS, false, 120).drop, 120);
});
