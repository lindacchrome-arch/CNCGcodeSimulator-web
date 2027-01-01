// Draws the mill or lathe, stock, tool and toolpath. Port of src/app/machine_view.cpp.
import * as S from './shaders.js';
import { compile, Builder, upload, release, sub, cross, normalise, place, spun, viewRows, multiply } from './gl.js';
import { newTool, sameShape, isThreadTool } from '../engine/directives.js';
import { latheProfile, latheReach, INSERT_LENGTH, finishedPart, ejection } from '../engine/simulation.js';

const PI = Math.PI, SHADOW_SIZE = 2048;
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

// Finishes: which surface texture the shader draws.
const PLAIN = 0, PAINT = 1, BRUSHED = 2, TURNED = 3, ROUGH = 4, HATCHED = 5, FLOOR = 6, CUTTER = 7, TURNED_Z = 8;
// How a surface looks: colour, how metallic, how rough, and which texture.
const mat = (rgb, metal, rough, finish) => ({ rgb: [(rgb >> 16 & 255) / 255, (rgb >> 8 & 255) / 255, (rgb & 255) / 255], metal, rough, finish });

const GREEN = 0x35615b, LIGHT = 0xc3c8c6, DARK = 0x2c3236;
const paint = mat(GREEN, 0.05, 0.42, PAINT), enamel = mat(LIGHT, 0.05, 0.38, PAINT), dark = mat(DARK, 0.3, 0.45, PAINT);
const chrome = mat(0xd6dadd, 1, 0.16, TURNED), latheChrome = mat(0xd6dadd, 1, 0.18, TURNED);
const blackSteel = mat(0x3a3d40, 0.85, 0.34, PLAIN);
const millTable = mat(0x7f868a, 0.9, 0.45, BRUSHED), millGround = mat(0xc2c8cc, 1, 0.2, BRUSHED), plate = mat(0xa9a49a, 0.85, 0.46, BRUSHED);
const bellows = mat(0x1b1e20, 0, 0.62, PLAIN), cutter = mat(0xe6c47e, 1, 0.3, CUTTER);
const green = mat(0x3ecf7a, 0, 0.2, PLAIN), amber = mat(0xe0a23a, 0, 0.2, PLAIN);
const latheGround = mat(0x70777b, 1, 0.5, BRUSHED), chuckSteel = mat(0x9da4a8, 1, 0.3, TURNED), jaw = mat(0x777e83, 0.95, 0.34, BRUSHED);
const hole = mat(0x0b0c0d, 0, 0.9, PLAIN);
const rawMetal = mat(0x74787c, 0.9, 0.5, ROUGH), cutMetal = mat(0xd3dade, 1, 0.22, TURNED), sectionMetal = mat(0xa87c52, 0.15, 0.65, HATCHED);
const insertGold = mat(0xd2a84a, 1, 0.28, PLAIN), drillSteel = mat(0x8f969a, 1, 0.32, BRUSHED);
const brightChip = mat(0xdfe4e7, 1, 0.2, PLAIN), strawChip = mat(0xc9a45c, 1, 0.28, PLAIN);
const floorPaint = mat(0x44484b, 0, 0.8, FLOOR);
const marker = mat(0xe0a23a, 0, 0.3, PLAIN);

// Column-major 4x4 matrices: product(a, b) applies b first, then a.
function product(a, b) {
  const out = new Array(16).fill(0);
  for (let col = 0; col < 4; col++)
    for (let row = 0; row < 4; row++)
      for (let m = 0; m < 4; m++) out[col * 4 + row] += a[m * 4 + row] * b[col * 4 + m];
  return out;
}
const aboutX = degrees => { const c = Math.cos(degrees * PI / 180), s = Math.sin(degrees * PI / 180); return [1, 0, 0, 0, 0, c, s, 0, 0, -s, c, 0, 0, 0, 0, 1]; };
const aboutZ = degrees => { const c = Math.cos(degrees * PI / 180), s = Math.sin(degrees * PI / 180); return [c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]; };
const moved = (m, p) => [0, 1, 2].map(i => m[i] * p.x + m[4 + i] * p.y + m[8 + i] * p.z + m[12 + i]);

// 5-axis sizes, from the stock: the A axis passes through the middle of the part's base.
const pivot = k => ({ x: k.x + k.w / 2, y: k.y + k.l / 2, z: -k.t });
const discRadius = k => Math.max(k.w, k.l) * 0.6 + 10;
const baseTop = k => -Math.max(discRadius(k), 36) - 14;
/** Where the part sits in the world: the table turns it, unless the part is held still. */
function partMatrix(stock, state, options) {
  const p = pivot(stock), centred = place(-p.x, -p.y, -p.z);
  return options.tableMoves ? product(aboutX(state.a), product(aboutZ(state.c), centred)) : centred;
}

export class MachineView {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', { antialias: true, powerPreference: 'high-performance' });
    if (!gl) throw new Error('This browser cannot show 3D graphics (WebGL 2 is not available).');
    this.gl = gl;
    this.yaw = -0.57; this.pitch = 0.55; this.distance = 300;
    this.target = [0, 0, 0];
    this.chips = [];
    this.chipSeed = 1;
    this.init();
    canvas.addEventListener('webglcontextlost', e => e.preventDefault());
    canvas.addEventListener('webglcontextrestored', () => { this.init(); if (this.sim) this.setSimulation(this.sim); });
  }

  init() {
    const gl = this.gl;
    this.solid = compile(gl, S.SOLID_VERTEX, S.SOLID_FRAGMENT);
    this.solidDepth = compile(gl, S.SOLID_VERTEX, S.DEPTH_FRAGMENT);
    this.stockShader = compile(gl, S.STOCK_VERTEX, S.STOCK_FRAGMENT);
    this.stockDepth = compile(gl, S.STOCK_VERTEX, S.STOCK_DEPTH_FRAGMENT);
    this.lineShader = compile(gl, S.SOLID_VERTEX, S.LINE_FRAGMENT);
    this.backShader = compile(gl, S.BACK_VERTEX, S.BACK_FRAGMENT);
    this.panoShader = compile(gl, S.BACK_VERTEX, S.PANO_FRAGMENT);
    this.shopShader = compile(gl, S.BACK_VERTEX, S.SHOP_FRAGMENT);
    this.pano = null;
    this.painted = 0;
    this.emptyVao = gl.createVertexArray();
    this.shapes = new Map();
    this.meshes = {};
    this.chunkMeshes = [];
    this.frame = place(0, 0, 0); // applied to everything drawn
    this.toolKey = null;
    this.barStale = true;
    this.barCutaway = null;
    this.heights = gl.createTexture();

    // The shadow map: how far the lamp can see in every direction it shines.
    this.shadowTexture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.shadowTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, SHADOW_SIZE, SHADOW_SIZE, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE],
      [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE], [gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE], [gl.TEXTURE_COMPARE_FUNC, gl.LEQUAL]])
      gl.texParameteri(gl.TEXTURE_2D, k, v);
    this.shadowFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, this.shadowTexture, 0);
    gl.drawBuffers([gl.NONE]);
    gl.readBuffer(gl.NONE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  get chipsFlying() { return this.chips.length > 0; }
  barMiddle() { return (this.stock.face - this.stock.length) / 2; }

  /** Rebuild for a new program. Keeps the camera when the stock is unchanged. */
  /** Show only the finished part, for looking around. */
  showPart(map) {
    const first = !this.sim && !this.shown, previous = JSON.stringify(this.stock);
    this.stock = map.stock;
    this.shown = map;
    this.releaseChunks();
    if (map.stock.bar) {
      this.barStale = true;
      this.measurePart(map);
    } else if (map.stock.five) {
      this.updateChunks(map);
    } else {
      this.buildStock(map);
    }
    if (first || previous !== JSON.stringify(map.stock)) this.look('iso');
  }

  measurePart(map) {
    this.part = finishedPart(map);
    this.partRadius = 0;
    for (let i = this.part.from; i < this.part.to; i++) this.partRadius = Math.max(this.partRadius, map.heights[i]);
  }

  setSimulation(sim) {
    const previous = this.stock;
    this.sim = sim;
    this.stock = sim.program.stock;
    this.releaseChunks();
    if (this.stock.bar) this.barStale = true;
    else if (!this.stock.five) this.buildStock(sim.map);
    this.buildPath(sim.program);
    this.toolKey = null;
    sim.changed = true;
    const same = previous && ['bar', 'five', 'x', 'y', 'w', 'l', 't', 'diameter', 'length', 'bore', 'face'].every(k => previous[k] === this.stock[k]);
    if (!same) { this.chips = []; this.look('iso'); }
  }

  look(preset) {
    const stock = this.stock;
    if (!stock) return;
    if (this.shown) { // fill the picture with the part
      const length = stock.bar ? (this.part.to - this.part.from) * this.shown.dx : 0;
      const size = stock.bar ? Math.max(length, this.partRadius * 2) : Math.max(stock.w, stock.l, stock.t);
      this.distance = Math.max(size * 2.3, 20);
      this.yaw = preset === 'iso' ? 0.6 : 0;
      this.pitch = preset === 'iso' ? 0.5 : preset === 'top' ? 1.5699 : 0;
      this.target = [0, 0, 0];
      return;
    }
    if (stock.five) {
      const size = Math.max(stock.w, stock.l, stock.t, 60);
      this.distance = size * 6.2;
      this.yaw = preset === 'iso' ? -0.57 : 0;
      this.pitch = preset === 'iso' ? 0.42 : preset === 'top' ? 1.5699 : 0.04;
      this.target = [0, 0, stock.t * 0.8];
      return;
    }
    if (stock.bar) {
      const size = Math.max(stock.length + stock.face, stock.diameter * 1.6, 60);
      this.distance = size * 4.3;
      this.yaw = preset === 'iso' ? 0.55 : 0;
      this.pitch = preset === 'iso' ? 0.36 : preset === 'top' ? 1.5699 : 0;
      this.target = [size * 0.04, 0, stock.diameter * 0.5];
      return;
    }
    const size = Math.max(stock.w, stock.l, 60);
    this.distance = size * 3.8; // leaves room for the part to travel with the table
    this.yaw = preset === 'iso' ? -0.57 : 0;
    this.pitch = preset === 'iso' ? 0.55 : preset === 'top' ? 1.5699 : 0.06;
    this.target = [0, 0, preset === 'iso' ? size * 0.08 : -stock.t / 2];
  }
  orbit(dx, dy) {
    this.yaw -= dx * 0.008;
    this.pitch = clamp(this.pitch + dy * 0.008, this.shown ? -1.5699 : -0.1, 1.5699);
  }
  pan(dx, dy, viewHeight) {
    const k = this.distance * 0.62 / Math.max(viewHeight, 1);
    const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw), cp = Math.cos(this.pitch), sp = Math.sin(this.pitch);
    // Screen right and screen up, expressed in the world.
    this.target[0] += (-dx * cy - dy * sy * sp) * k;
    this.target[1] += (-dx * sy + dy * cy * sp) * k;
    this.target[2] += dy * cp * k;
  }
  zoom(steps) { this.distance = clamp(this.distance * 0.88 ** steps, this.shown ? 8 : 20, 20000); }

  // ---- shapes ------------------------------------------------------------------

  // A box with rounded edges: points on a plain box, pulled in around the corners.
  block(size, round) {
    round = clamp(round, 0, 0.45 * Math.min(...size));
    const key = 'b' + [...size, round].map(v => v.toFixed(2)).join(',');
    let mesh = this.shapes.get(key);
    if (mesh) return mesh;
    const half = size.map(s => s / 2), STEPS = 3; // across each rounded edge
    const cuts = axis => {
      const c = [], h = half[axis], inner = h - round;
      for (let k = 0; k <= STEPS; k++) c.push(-h + round * k / STEPS);
      for (let k = 0; k <= STEPS; k++) c.push(inner + round * k / STEPS);
      return c;
    };
    const v = new Builder();
    for (let axis = 0; axis < 3; axis++)
      for (const side of [-1, 1]) {
        const a = (axis + 1) % 3, b = (axis + 2) % 3;
        const ca = cuts(a), cb = cuts(b), first = v.count, na = ca.length;
        for (const q of cb)
          for (const p of ca) {
            const at = [0, 0, 0];
            at[axis] = side * half[axis];
            at[a] = p;
            at[b] = q;
            const core = at.map((x, i) => clamp(x, -(half[i] - round), half[i] - round));
            const len = Math.hypot(at[0] - core[0], at[1] - core[1], at[2] - core[2]);
            const n = at.map((x, i) => len > 1e-9 ? (x - core[i]) / len : i === axis ? side : 0);
            if (len > 1e-9) for (let i = 0; i < 3; i++) at[i] = core[i] + n[i] * round;
            v.push(at[0], at[1], at[2], n[0], n[1], n[2]);
          }
        for (let j = 0; j + 1 < cb.length; j++)
          for (let i = 0; i + 1 < na; i++) {
            const p = first + j * na + i;
            v.index.push(p, p + 1, p + na, p + 1, p + na + 1, p + na);
          }
      }
    mesh = upload(this.gl, v);
    this.shapes.set(key, mesh);
    return mesh;
  }

  // A turned shape about Z from [radius, height] points. Few sides give flats, as on a nut.
  turned(profile, sides) {
    const key = 't' + sides + profile.map(p => ':' + Math.round(p[0] * 100) + ',' + Math.round(p[1] * 100)).join('');
    let mesh = this.shapes.get(key);
    if (mesh) return mesh;
    const v = new Builder(), faceted = sides <= 12;
    for (let p = 0; p + 1 < profile.length; p++) {
      const dr = profile[p + 1][0] - profile[p][0], dz = profile[p + 1][1] - profile[p][1];
      const len = Math.hypot(dr, dz);
      if (len < 1e-9) continue;
      for (let k = 0; k < sides; k++) {
        const first = v.count;
        for (let e = 0; e < 2; e++) {
          const a = 2 * PI * (k + e) / sides, na = faceted ? 2 * PI * (k + 0.5) / sides : a;
          for (let end = 0; end < 2; end++) {
            const q = profile[p + end];
            v.push(q[0] * Math.cos(a), q[0] * Math.sin(a), q[1], dz / len * Math.cos(na), dz / len * Math.sin(na), -dr / len);
          }
        }
        v.index.push(first, first + 2, first + 1, first + 1, first + 2, first + 3);
      }
    }
    mesh = upload(this.gl, v);
    this.shapes.set(key, mesh);
    return mesh;
  }

  draw(mesh, model, material) {
    if (!mesh?.count) return;
    const gl = this.gl, program = this.depthPass ? this.solidDepth : this.solid;
    gl.useProgram(program);
    gl.uniformMatrix4fv(program.at('model'), false, product(this.frame, model));
    if (!this.depthPass) {
      gl.uniform3fv(program.at('color'), material.rgb);
      gl.uniform3f(program.at('material'), material.metal, material.rough, material.finish);
    }
    gl.bindVertexArray(mesh.vao);
    if (mesh.ebo) gl.drawElements(gl.TRIANGLES, mesh.count, gl.UNSIGNED_INT, 0);
    else gl.drawArrays(gl.TRIANGLES, 0, mesh.count);
  }
  box(centre, size, material, round = 1.5) { this.draw(this.block(size, round), place(...centre), material); }
  /** A turned part standing on `base`, its axis up Z, or along X when `alongX`. */
  turnedPart(base, profile, material, sides = 48, alongX = false) {
    const m = alongX ? [0, 0, -1, 0, 0, 1, 0, 0, 1, 0, 0, 0, ...base, 1] : place(...base); // Z of the shape becomes world X
    const marked = material.finish === TURNED ? { ...material, finish: TURNED_Z } : material; // these have their axis on Z
    this.draw(this.turned(profile, sides), m, marked);
  }
  rod(base, r, length, material, sides = 48, alongX = false) {
    const c = Math.min(r * 0.2, length * 0.2, 1.2);
    this.turnedPart(base, [[0, 0], [r - c, 0], [r, c], [r, length - c], [r - c, length], [0, length]], material, sides, alongX);
  }
  lines(mesh, model, r, g, b, a) {
    if (!mesh?.count) return;
    const gl = this.gl;
    gl.useProgram(this.lineShader);
    gl.uniformMatrix4fv(this.lineShader.at('model'), false, model);
    gl.uniform4f(this.lineShader.at('color'), r, g, b, a);
    gl.bindVertexArray(mesh.vao);
    gl.drawArrays(gl.LINES, 0, mesh.count);
  }

  // ---- chips -------------------------------------------------------------------

  // Curls of metal thrown from the cutting point. They are only for show: they
  // fall, tumble and fade away after a moment.
  moveChips(state, options, cutting) {
    const stock = this.stock, dt = Math.min(options.dt, 0.05);
    const floor = stock.five ? baseTop(stock) : stock.bar ? -Math.max(stock.diameter / 2 + 18, 34) - 60 : -stock.t - 8;
    for (const c of this.chips) {
      c.age += dt;
      // On the mill a chip over the part lands on it rather than falling through.
      let rest = floor;
      if (!stock.bar && !stock.five && c.z > -2) {
        const ox = options.tableMoves ? stock.x - state.pos.x : -stock.w / 2, oy = options.tableMoves ? stock.y - state.pos.y : -stock.l / 2;
        if (c.x > ox && c.x < ox + stock.w && c.y > oy && c.y < oy + stock.l) rest = 0.4;
      }
      if (c.z <= rest && c.vz <= 0) continue; // at rest
      c.vz -= 700 * dt;
      c.x += c.vx * dt;
      c.y += c.vy * dt;
      c.z = Math.max(c.z + c.vz * dt, rest);
      c.angle += c.turn * dt;
    }
    this.chips = this.chips.filter(c => c.age <= c.life);
    if (!cutting || !options.playing) return;

    const random = (lo, hi) => {
      this.chipSeed = (Math.imul(this.chipSeed, 1664525) + 1013904223) >>> 0;
      return lo + (hi - lo) * ((this.chipSeed >>> 8) & 0xffff) / 65535;
    };
    const cx = stock.x + stock.w / 2, cy = stock.y + stock.l / 2, p = state.pos;
    const tip = stock.five ? moved(partMatrix(stock, state, options), p) : stock.bar ? [p.z - this.barMiddle(), 0, p.x] : options.tableMoves ? [0, 0, p.z] : [p.x - cx, p.y - cy, p.z];
    for (let k = 0; k < 5 && this.chips.length < 220; k++) {
      const a = random(0, 2 * PI), out = stock.bar ? 0 : this.toolShape.diameter / 2;
      const c = { x: tip[0] + out * Math.cos(a), y: tip[1] + out * Math.sin(a), z: 0, age: 0 };
      c.z = (stock.bar || stock.five ? tip[2] : Math.max(tip[2], 0)) + random(0.5, 2);
      if (stock.bar) { // off the top of the turning bar, towards the front
        c.vx = random(-40, 70); c.vy = random(-130, -30); c.vz = random(20, 130);
      } else {
        const speed = random(40, 150);
        c.vx = speed * Math.cos(a); c.vy = speed * Math.sin(a); c.vz = random(40, 160);
      }
      const axis = normalise([random(-1, 1), random(-1, 1), random(0.2, 1)]);
      [c.ax, c.ay, c.az] = axis;
      c.angle = random(0, 6.28); c.turn = random(-18, 18); c.life = random(0.6, 2.2);
      c.coarse = random(0, 1) > 0.6;
      this.chips.push(c);
    }
  }

  drawChips() {
    for (const c of this.chips) {
      // A turn of c.angle about the chip's own axis.
      const s = Math.sin(c.angle), k = Math.cos(c.angle), v = 1 - k;
      const m = [c.ax * c.ax * v + k, c.ax * c.ay * v + c.az * s, c.ax * c.az * v - c.ay * s, 0,
        c.ax * c.ay * v - c.az * s, c.ay * c.ay * v + k, c.ay * c.az * v + c.ax * s, 0,
        c.ax * c.az * v + c.ay * s, c.ay * c.az * v - c.ax * s, c.az * c.az * v + k, 0,
        c.x, c.y, c.z, 1];
      this.draw(this.block(c.coarse ? [4.2, 1.8, 0.6] : [2.4, 1.1, 0.4], 0), m, c.coarse ? strawChip : brightChip);
    }
  }

  // ---- stock, path and tools ---------------------------------------------------

  buildStock(map) {
    const gl = this.gl;
    release(gl, this.meshes.stock);
    const { nx, ny, stock } = map;
    this.cellX = map.dx;
    this.cellY = map.dy;
    const v = new Builder();
    // Border cells are stretched to the true edge of the stock.
    const edge = (k, n) => k === 0 ? 0 : k === n - 1 ? 1 : (k + 0.5) / n;
    const vertex = (i, j, top, wall) => v.push(stock.x + edge(i, nx) * stock.w, stock.y + edge(j, ny) * stock.l, wall, i, j, top);
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) vertex(i, j, 1, 0);
    for (let j = 0; j < ny - 1; j++)
      for (let i = 0; i < nx - 1; i++) {
        const a = j * nx + i;
        v.index.push(a, a + 1, a + nx, a + 1, a + nx + 1, a + nx);
      }
    const wall = (n, alongX, other) => {
      for (let k = 0; k < n - 1; k++) {
        const i = alongX ? k : other, j = alongX ? other : k;
        const i2 = alongX ? k + 1 : other, j2 = alongX ? other : k + 1;
        const a = vertex(i, j, 1, 1), b = vertex(i2, j2, 1, 1), c = vertex(i, j, 0, 1), d = vertex(i2, j2, 0, 1);
        v.index.push(a, c, b, b, c, d);
      }
    };
    wall(nx, true, 0);
    wall(nx, true, ny - 1);
    wall(ny, false, 0);
    wall(ny, false, nx - 1);
    this.meshes.stock = upload(gl, v);
    if (this.shown) { // the part view can be turned over
      release(gl, this.meshes.underside);
      const below = new Builder();
      for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) below.push(stock.x + edge(i, nx) * stock.w, stock.y + edge(j, ny) * stock.l, 1, i, j, 0);
      for (let j = 0; j < ny - 1; j++)
        for (let i = 0; i < nx - 1; i++) {
          const a = j * nx + i;
          below.index.push(a, a + 1, a + nx, a + 1, a + nx + 1, a + nx);
        }
      this.meshes.underside = upload(gl, below);
    }

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.heights);
    for (const [k, val] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST],
      [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, val);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, nx, ny, 0, gl.RED, gl.FLOAT, map.heights);
  }

  buildPath(program) {
    release(this.gl, this.meshes.cutPath);
    release(this.gl, this.meshes.rapidPath);
    const cut = new Builder(), rapid = new Builder();
    const mid = program.lathe ? this.barMiddle() : 0;
    const point = (out, p) => program.lathe // radius upwards, just in front of the section face
      ? out.push(p.z - mid, -0.08, p.x)
      : out.push(p.x, p.y, p.z + 0.05);
    for (const s of program.segments) {
      if (s.type !== 'cut' && s.type !== 'rapid') continue;
      const out = s.type === 'cut' ? cut : rapid;
      point(out, s.from);
      point(out, s.to);
    }
    this.meshes.cutPath = upload(this.gl, cut);
    this.meshes.rapidPath = upload(this.gl, rapid);
  }

  // A cutter with helical flutes. The tip is at the origin.
  buildTool(tool) {
    const t = tool ?? newTool();
    if (this.toolKey === t.number && this.toolShape && sameShape(t, this.toolShape)) return;
    this.toolKey = t.number;
    this.toolShape = t;
    release(this.gl, this.meshes.tool);
    const r = t.diameter / 2, flute = Math.max(18, t.diameter * 3);
    const pointed = t.type === 'VBIT' || t.type === 'DRILL';
    const point = pointed ? r / Math.tan(t.angle / 2 * PI / 180) : 0;
    this.toolTop = Math.max(flute, point);

    // Radius of the round envelope at each height.
    let outline = []; // [height, radius]
    if (t.type === 'BALL') for (let k = 0; k <= 12; k++) outline.push([r - r * Math.cos(k * PI / 24), r * Math.sin(k * PI / 24)]);
    else outline = t.type === 'FLAT' ? [[0, r]] : [[0, 0], [point, r]];
    const from = outline[outline.length - 1][0];
    for (let k = 1; k <= 40; k++) outline.push([from + (this.toolTop - from) * k / 40, r]);

    const SIDES = 96, flutes = pointed ? 2 : 4;
    const twist = Math.tan(35 * PI / 180) / Math.max(r, 0.1); // turns with height, as a 35 degree helix
    const at = (i, k) => {
      const a = 2 * PI * k / SIDES, z = outline[i][0];
      let phase = ((a - z * twist) * flutes / (2 * PI)) % 1;
      if (phase < 0) phase += 1;
      // A sharp cutting edge, then a scooped gullet.
      const gullet = 0.34 * Math.max(Math.sin(PI * Math.min(phase / 0.7, 1)), 0) ** 0.8 + 0.05 * phase;
      const radius = outline[i][1] * (1 - gullet);
      return [radius * Math.cos(a), radius * Math.sin(a), z];
    };
    const v = new Builder(), rows = outline.length;
    for (let i = 0; i < rows; i++)
      for (let k = 0; k <= SIDES; k++) {
        const around = sub(at(i, k + 1), at(i, k - 1));
        const up = sub(at(Math.min(i + 1, rows - 1), k), at(i ? i - 1 : 0, k));
        const n = outline[i][1] < 1e-6 ? [0, 0, -1] : normalise(cross(around, up));
        v.push(...at(i, k), ...n);
      }
    const ROW = SIDES + 1;
    for (let i = 0; i + 1 < rows; i++)
      for (let k = 0; k < SIDES; k++) {
        const a = i * ROW + k;
        v.index.push(a, a + 1, a + ROW, a + 1, a + ROW + 1, a + ROW);
      }
    if (outline[0][1] > 0) { // the end face
      const centre = v.push(0, 0, 0, 0, 0, -1);
      for (let k = 0; k <= SIDES; k++) v.push(...at(0, k), 0, 0, -1);
      for (let k = 0; k < SIDES; k++) v.index.push(centre, centre + k + 2, centre + k + 1);
    }
    this.meshes.tool = upload(this.gl, v);
  }

  // ---- lathe shapes ------------------------------------------------------------

  buildBar(map, cutaway, first, last, names) {
    const gl = this.gl, stock = this.stock;
    for (const name of names) {
      release(gl, this.meshes[name]);
      this.meshes[name] = null;
    }
    if (last - first < 2) return;
    const SIDES = 96, n = map.nx;
    const z0 = -stock.length, mid = this.barMiddle(), rawOuter = stock.diameter / 2, rawInner = stock.bore / 2;
    const outer = map.heights.subarray(0, n), inner = map.heights.subarray(n, 2 * n), lead = map.heights.subarray(2 * n);
    // Angles run from +Y. The cutaway removes the quarter between up (90) and front (180).
    const from = cutaway ? PI : 0, sweep = cutaway ? 1.5 * PI : 2 * PI;
    const raw = new Builder(), cut = new Builder(), section = new Builder();

    // The surface swept by one straight piece of the outline. `na` and `nb` are the
    // surface normals at its two ends, along and away from the axis.
    const band = (za, ra, zb, rb, na, nb, isRaw) => {
      if (Math.hypot(zb - za, rb - ra) < 1e-9 || Math.max(ra, rb) < 1e-6) return;
      const v = isRaw ? raw : cut;
      for (let k = 0; k < SIDES; k++) {
        const first = v.count;
        for (let e = 0; e < 2; e++) {
          const a = from + sweep * (k + e) / SIDES, c = Math.cos(a), s = Math.sin(a);
          v.push(za - mid, ra * c, ra * s, na[0], na[1] * c, na[1] * s);
          v.push(zb - mid, rb * c, rb * s, nb[0], nb[1] * c, nb[1] * s);
        }
        v.quad(first);
      }
    };
    const at = i => i <= first ? z0 + first * map.dx : i >= last - 1 ? (last === n ? stock.face : z0 + last * map.dx) : z0 + (i + 0.5) * map.dx;
    const surface = (r, rawRadius, out) => {
      // A threaded surface is a helix: at each angle the profile is shifted along by
      // that share of the pitch. It needs a full grid instead of rings.
      const slices = [first];
      let threaded = false;
      for (let i = first + 1; i < last - 1; i++) {
        const on = lead[i] > 0 || lead[i - 1] > 0 || lead[i + 1] > 0;
        threaded ||= lead[i] > 0;
        if (on || r[i] !== r[i - 1] || r[i] !== r[i + 1]) slices.push(i);
      }
      slices.push(last - 1);
      if (threaded) {
        const rows = slices.length, grid = new Float64Array(rows * (SIDES + 1));
        for (let k = 0; k <= SIDES; k++) {
          const turn = ((from + sweep * k / SIDES) / (2 * PI)) % 1;
          for (let s = 0; s < rows; s++) {
            const i = slices[s];
            const j = lead[i] > 0 ? clamp(i + Math.round(turn * lead[i] / map.dx), first, last - 1) : i;
            grid[s * (SIDES + 1) + k] = lead[j] > 0 ? r[j] : r[i];
          }
        }
        const radius = (s, k) => grid[s * (SIDES + 1) + k];
        const vertex = (v, s, k) => {
          const a = from + sweep * k / SIDES, c = Math.cos(a), sn = Math.sin(a), here = radius(s, k);
          const s0 = s ? s - 1 : 0, s1 = Math.min(s + 1, rows - 1), k0 = Math.max(k - 1, 0), k1 = Math.min(k + 1, SIDES);
          const dz = Math.max(at(slices[s1]) - at(slices[s0]), 1e-9);
          const slope = (radius(s1, k) - radius(s0, k)) / dz;
          const swirl = (radius(s, k1) - radius(s, k0)) / (sweep * (k1 - k0) / SIDES) / Math.max(here, 0.1);
          const nm = normalise([-out * slope, out * (c + swirl * sn), out * (sn - swirl * c)]);
          v.push(at(slices[s]) - mid, here * c, here * sn, nm[0], nm[1], nm[2]);
        };
        for (let s = 0; s + 1 < rows; s++)
          for (let k = 0; k < SIDES; k++) {
            const isRaw = Math.abs(radius(s, k) - rawRadius) < 1e-4 && Math.abs(radius(s + 1, k) - rawRadius) < 1e-4;
            const v = isRaw ? raw : cut, first = v.count;
            vertex(v, s, k);
            vertex(v, s + 1, k);
            vertex(v, s, k + 1);
            vertex(v, s + 1, k + 1);
            v.quad(first);
          }
        return;
      }
      const line = [[at(first), r[first]]];
      for (let i = first + 1; i < last; i++) {
        if (i < last - 1 && r[i] === r[i - 1] && r[i] === r[i + 1]) continue; // same radius: extend the run
        line.push([at(i), r[i]]);
      }
      const normal = []; // of each piece
      for (let i = 0; i + 1 < line.length; i++) {
        const dz = line[i + 1][0] - line[i][0], dr = line[i + 1][1] - line[i][1], len = Math.max(Math.hypot(dz, dr), 1e-12);
        normal.push([-out * dr / len, out * dz / len]);
      }
      // Blend gentle bends so curves look smooth; keep corners sharp.
      const blend = (i, j) => {
        const a = normal[i], b = normal[j];
        if (a[0] * b[0] + a[1] * b[1] < 0.8) return a;
        const x = a[0] + b[0], y = a[1] + b[1], len = Math.hypot(x, y);
        return [x / len, y / len];
      };
      for (let i = 0; i < normal.length; i++) {
        const isRaw = Math.abs(line[i][1] - rawRadius) < 1e-4 && Math.abs(line[i + 1][1] - rawRadius) < 1e-4;
        band(line[i][0], line[i][1], line[i + 1][0], line[i + 1][1], blend(i, i ? i - 1 : i), blend(i, Math.min(i + 1, normal.length - 1)), isRaw);
      }
    };
    surface(outer, rawOuter, 1);
    surface(inner, rawInner, -1);
    // End faces. The front one counts as cut once a facing pass has moved it.
    band(at(first), inner[first], at(first), Math.max(outer[first], inner[first]), [-1, 0], [-1, 0], true);
    band(at(last - 1), Math.max(outer[last - 1], inner[last - 1]), at(last - 1), inner[last - 1], [1, 0], [1, 0], true);

    if (cutaway) // the two flat faces of the removed quarter
      for (const a of [PI / 2, PI]) {
        const c = Math.cos(a), s = Math.sin(a);
        const ny = a < 2 ? -1 : 0, nz = a < 2 ? 0 : 1;
        let start = first;
        for (let i = first + 1; i < last; i++) {
          if (i < last - 1 && outer[i] === outer[i - 1] && outer[i] === outer[i + 1] && inner[i] === inner[i - 1] && inner[i] === inner[i + 1]) continue;
          const first = section.count;
          for (const k of [start, i])
            for (const r of [inner[k], Math.max(outer[k], inner[k])]) section.push(at(k) - mid, r * c, r * s, 0, ny, nz);
          section.quad(first);
          start = i;
        }
      }
    [raw, cut, section].forEach((b, i) => { this.meshes[names[i]] = upload(gl, b); });
  }

  // The cutting part and its shank, with the tip at the origin. Drawn in the X-Z
  // plane: world X is along the spindle, world Z is radius.
  buildLatheTool(t) {
    release(this.gl, this.meshes.latheTool);
    release(this.gl, this.meshes.latheShank);
    let v = new Builder();
    // A flat convex shape given as [along, radius] points in order, made `thick` thick.
    const slab = (p, thick) => {
      const half = thick / 2;
      let area = 0;
      for (let i = 0; i < p.length; i++) area += p[i][0] * p[(i + 1) % p.length][1] - p[(i + 1) % p.length][0] * p[i][1];
      const turn = area < 0 ? -1 : 1; // so edge normals point outwards either way round
      for (const side of [-1, 1]) {
        const first = v.count;
        for (const q of p) v.push(q[0], side * half, q[1], 0, side, 0);
        for (let i = 1; i + 1 < p.length; i++) v.index.push(first, first + i, first + i + 1);
      }
      for (let i = 0; i < p.length; i++) {
        const j = (i + 1) % p.length;
        const dx = p[j][0] - p[i][0], dz = p[j][1] - p[i][1];
        const len = Math.max(Math.hypot(dx, dz), 1e-6), nx = turn * dz / len, nz = -turn * dx / len;
        const first = v.count;
        for (const [k, y] of [[i, -half], [j, -half], [i, half], [j, half]]) v.push(p[k][0], y, p[k][1], nx, 0, nz);
        v.quad(first);
      }
    };
    const finish = name => {
      this.meshes[name] = upload(this.gl, v);
      v = new Builder();
    };

    if (t.type === 'DRILL') {
      // The drill itself is a turned point and body lying along X.
      const r = t.diameter / 2, tip = latheReach(t) > 0 ? r / Math.tan(t.angle / 2 * PI / 180) : 0;
      const SIDES = 48, profile = [[0, 0], [r, tip], [r, tip + 45], [0, tip + 45]];
      for (let p = 0; p + 1 < profile.length; p++) {
        const dr = profile[p + 1][0] - profile[p][0], dz = profile[p + 1][1] - profile[p][1], len = Math.hypot(dr, dz);
        if (len < 1e-9) continue;
        for (let k = 0; k < SIDES; k++) {
          const first = v.count;
          for (let e = 0; e < 2; e++) {
            const a = 2 * PI * (k + e) / SIDES;
            for (let end = 0; end < 2; end++) {
              const q = profile[p + end];
              v.push(q[1], q[0] * Math.sin(a), q[0] * Math.cos(a), -dr / len, dz / len * Math.sin(a), dz / len * Math.cos(a));
            }
          }
          v.index.push(first, first + 2, first + 1, first + 1, first + 2, first + 3);
        }
      }
      finish('latheTool');
      slab([[tip + 45, -r - 5], [tip + 70, -r - 5], [tip + 70, r + 5], [tip + 45, r + 5]], 2 * r + 10);
      slab([[tip + 50, r + 5], [tip + 64, r + 5], [tip + 64, r + 45], [tip + 50, r + 45]], 14);
      finish('latheShank');
      return;
    }
    const inBore = t.type === 'BORE' || t.type === 'THREADBORE';
    const side = inBore ? -1 : 1; // a boring tool cuts outwards from inside
    let insert = [];
    if (t.type === 'GROOVE') insert = [[0, 0], [t.width, 0], [t.width, 12], [0, 12]];
    else if (isThreadTool(t.type)) {
      const half = 1.8, high = half / Math.tan(t.angle / 2 * PI / 180);
      insert = [[0, 0], [half, side * high], [-half, side * high]];
    } else {
      const r = Math.max(t.nose, 0.05), shaped = { ...t, nose: r };
      for (let k = 0; k <= 10; k++) {
        const dz = r * (1 - Math.cos(k * PI / 20));
        insert.push([dz, side * latheProfile(shaped, dz)]);
      }
      const length = t.type === 'BORE' ? 5 : INSERT_LENGTH, height = t.type === 'BORE' ? 3.5 : 9;
      insert.push([length, side * latheProfile(shaped, length)], [length, side * height], [r + 1.5, side * height]);
    }
    slab(insert, 3);
    finish('latheTool');
    if (inBore) {
      slab([[3, -4], [60, -4], [60, -1], [3, -1]], 4); // bar reaching into the hole
      slab([[52, -1], [64, -1], [64, 45], [52, 45]], 10);
    } else if (t.type === 'GROOVE') {
      slab([[0.2, 11], [Math.max(t.width - 0.2, 0.4), 11], [Math.max(t.width - 0.2, 0.4), 24], [0.2, 24]], 4);
      slab([[-3, 22], [t.width + 3, 22], [t.width + 3, 48], [-3, 48]], 10);
    } else {
      const back = isThreadTool(t.type) ? -8 : 0; // the threading point is in the middle
      slab([[2 + back, 7], [14 + back, 7], [14 + back, 48], [2 + back, 48]], 10);
    }
    finish('latheShank');
  }

  // ---- the machines ------------------------------------------------------------

  drawMill(state, options) {
    const stock = this.stock, t = options.tableMoves, p = state.pos;
    // Either the table slides under a still spindle, or the part stays put.
    const cx = stock.x + stock.w / 2, cy = stock.y + stock.l / 2;
    const work = t ? [-p.x, -p.y, 0] : [-cx, -cy, 0];
    const head = t ? [0, 0, p.z] : [p.x - cx, p.y - cy, p.z];
    const onTable = (x, y, z) => [work[0] + x, work[1] + y, z];
    const onHead = (x, y, z) => [head[0] + x, head[1] + y, head[2] + z];

    const tableW = Math.max(320, stock.w * 1.9), tableL = Math.max(150, stock.l * 1.35);
    const reach = Math.max(150, stock.l * 1.35) + 25; // column clears the table at full travel
    if (options.machine) {
      // Fixture plate under the stock, held down by four socket-head screws.
      const plateTop = -stock.t - 0.05;
      this.box(onTable(cx, cy, plateTop - 4), [stock.w + 30, stock.l + 30, 8], plate, 1.2);
      for (const sx of [-1, 1])
        for (const sy of [-1, 1]) {
          const at = onTable(cx + sx * (stock.w / 2 + 8), cy + sy * (stock.l / 2 + 8), plateTop);
          this.rod(at, 5.5, 0.6, chrome);
          this.rod([at[0], at[1], at[2] + 0.6], 3.8, 3.4, blackSteel);
          this.rod([at[0], at[1], at[2] + 4], 1.9, 0.15, bellows, 6);
        }
      // Table: a slab with T-slots between raised lands, and a trough round the ends.
      const top = -stock.t - 8.1;
      this.box(onTable(cx, cy, top - 15), [tableW, tableL, 18], millTable, 2);
      const slots = Math.max(3, Math.trunc(tableL / 50)), pitch = tableL / (slots + 1);
      for (let i = 0; i <= slots; i++) {
        const edge = i === 0 || i === slots;
        const width = edge ? (tableL - (slots - 1) * pitch) / 2 - 3.5 : pitch - 7;
        const y = i === 0 ? -tableL / 2 + width / 2 : i === slots ? tableL / 2 - width / 2
          : -tableL / 2 + (tableL - (slots - 1) * pitch) / 2 + (i - 0.5) * pitch;
        this.box(onTable(cx, cy + y, top - 3), [tableW, width, 6], millTable, 0.8);
      }
      for (const sx of [-1, 1]) this.box(onTable(cx + sx * (tableW / 2 + 7), cy, top - 14), [14, tableL, 24], paint, 4);

      if (t) {
        const floorZ = -stock.t - 32;
        // Saddle riding on the base, which slides with the table's left-right travel only.
        this.box([0, work[1] + cy, floorZ - 8], [150, tableL * 0.8, 16], dark, 3);
        for (const x of [-58, 58]) this.box([x, 10, floorZ - 19], [18, reach * 2 + 10, 6], millGround, 1);
        this.box([0, 20, floorZ - 46], [tableW * 0.62, reach * 2 + 40, 48], paint, 9);
        this.box([0, 20, floorZ - 84], [tableW * 0.8, reach * 2 + 80, 28], dark, 5);
        // Column, with its rails and a folded way cover.
        this.box([0, reach + 50, floorZ + 160], [130, 92, 440], paint, 14);
        for (const x of [-40, 40]) this.box([x, reach + 1, floorZ + 195], [13, 7, 390], millGround, 1.5);
        for (let i = 0; i < 9; i++) this.box([0, reach + 2, floorZ + 14 + i * 7], [62, 9 - (i % 2) * 4, 7], bellows, 1.5);
      }
    }

    // The cutter, spinning while the program runs.
    this.frame = place(...head);
    this.drawSpindle(options, t ? reach : 70, true);
    this.frame = place(0, 0, 0);
  }

  drawSpindle(options, depthBody, casing) {
    const onHead = (x, y, z) => [x, y, z];
    // The cutter, spinning while the program runs.
    const r = this.toolShape.diameter / 2, toolTop = this.toolTop;
    this.draw(this.meshes.tool, spun(0, 0, 0, -options.spin), cutter);
    this.rod(onHead(0, 0, toolTop), r * 0.96, 16, chrome);
    if (!options.machine) return;
    const nut = Math.max(12, r + 5), z = toolTop + 12;
    // Collet nut, holder with its V flange, then the spindle nose.
    this.turnedPart(onHead(0, 0, z), [[0, 0], [nut - 3, 0], [nut, 3], [nut, 4], [0, 4]], chrome);
    this.turnedPart(onHead(0, 0, z + 4), [[0, 0], [nut, 0], [nut, 9], [0, 9]], blackSteel, 8);
    this.turnedPart(onHead(0, 0, z + 13), [[0, 0], [nut, 0], [nut - 1.5, 2], [nut + 4, 14], [nut + 9, 15], [nut + 9, 18], [nut + 5, 20], [nut + 9, 22], [nut + 9, 25], [0, 25]], blackSteel);
    const nose = Math.max(26, nut + 11);
    this.turnedPart(onHead(0, 0, z + 38), [[0, 0], [nose - 4, 0], [nose - 2, 2], [nose - 2, 8], [nose, 10], [nose, 40], [nose - 3, 43], [0, 43]], chrome);
    if (!casing) return;
    this.box(onHead(0, (depthBody - 34) / 2, toolTop + 129), [100, depthBody + 34, 96], enamel, 16);
    this.box(onHead(0, -34.6, toolTop + 140), [62, 1.6, 26], dark, 0.7);
    for (const x of [-20, -10]) this.rod(onHead(x, -36, toolTop + 140), 2.6, 1, x < -15 ? green : amber);
    // Motor with cooling fins.
    this.rod(onHead(0, 4, toolTop + 177), 31, 58, dark);
    for (let i = 0; i < 8; i++) this.rod(onHead(0, 4, toolTop + 182 + i * 6.5), 34, 2.2, blackSteel);
    this.rod(onHead(0, 4, toolTop + 235), 33, 9, enamel);
  }

  releaseChunks() {
    for (const c of this.chunkMeshes) { release(this.gl, c.raw); release(this.gl, c.cut); }
    this.chunkMeshes = [];
  }

  // Remake the blocks of triangles the tool has changed since they were last drawn.
  updateChunks(map) {
    const send = m => {
      if (!m.index.length) return null;
      const b = new Builder();
      for (let i = 0; i < m.vertices.length; i += 6) b.push(...m.vertices.slice(i, i + 6));
      for (let i = 0; i < m.index.length; i += 3) b.index.push(m.index[i], m.index[i + 1], m.index[i + 2]);
      return upload(this.gl, b);
    };
    const nx = map.chunks(0), ny = map.chunks(1), nz = map.chunks(2);
    for (let z = 0, i = 0; z < nz; z++)
      for (let y = 0; y < ny; y++)
        for (let x = 0; x < nx; x++, i++) {
          const c = this.chunkMeshes[i] ??= { raw: null, cut: null, drawn: 0 };
          if (c.drawn === map.stamps[i]) continue;
          c.drawn = map.stamps[i];
          const { raw, cut } = map.meshChunk(x, y, z);
          release(this.gl, c.raw);
          release(this.gl, c.cut);
          c.raw = send(raw);
          c.cut = send(cut);
        }
  }

  drawChunks(model) {
    for (const c of this.chunkMeshes) {
      this.draw(c.raw, model, rawMetal);
      this.draw(c.cut, model, cutMetal);
    }
  }

  // The trunnion: a cradle that tilts about X (the A axis) carrying a round table
  // that turns (the C axis). The head above moves in X, Y and Z.
  drawFive(state, options) {
    const stock = this.stock, moves = options.tableMoves;
    const r = discRadius(stock), w = r + 14, floorZ = baseTop(stock), reach = r + 120;
    const still = place(0, 0, 0), tilt = moves ? aboutX(state.a) : still;
    const part = partMatrix(stock, state, options);
    this.drawChunks(part);
    if (options.machine) {
      // The C table, with two slots so its turning can be seen.
      this.frame = moves ? product(tilt, aboutZ(state.c)) : still;
      this.rod([0, 0, -10], r, 9.9, millTable);
      this.box([0, 0, -0.35], [r * 1.9, 5, 0.5], blackSteel, 0);
      this.box([0, 0, -0.34], [5, r * 1.9, 0.5], blackSteel, 0);
      this.box([r - 5, 0, -0.2], [7, 7, 0.5], marker, 0);
      // The A cradle it sits on.
      this.frame = tilt;
      this.rod([0, 0, -22], r * 0.6, 12, chrome);
      this.box([0, 0, -28], [w * 2, r * 1.3, 12], paint, 4);
      for (const x of [-w, w]) this.box([x, 0, -11], [12, r * 1.1, 46], paint, 4);
      this.rod([w + 6, 0, 0], 13, 16, chrome, 48, true);
      this.rod([-w - 22, 0, 0], 13, 16, chrome, 48, true);
      this.frame = still;
      // Bearing housings, base and column.
      for (const x of [-w - 30, w + 30]) {
        this.box([x, 0, (floorZ + 4) / 2], [20, 52, 4 - floorZ], dark, 5);
        this.rod([x - 11, 0, 0], 19, 22, blackSteel, 48, true);
      }
      this.box([0, 20, floorZ - 10], [w * 2 + 96, Math.max(r * 2.2, 130) + 40, 20], millTable, 3);
      this.box([0, 40, floorZ - 44], [w * 2 + 60, reach * 2, 48], paint, 9);
      this.box([0, reach + 50, floorZ + 160], [130, 92, 400], paint, 14);
      for (const x of [-40, 40]) this.box([x, reach + 1, floorZ + 180], [13, 7, 350], millGround, 1.5);
      for (let i = 0; i < 9; i++) this.box([0, reach + 2, floorZ + 14 + i * 7], [62, 9 - (i % 2) * 4, 7], bellows, 1.5);
    }
    // The head: upright when the table does the turning, tilted round the part when not.
    const at = place(...moved(part, state.pos));
    this.frame = moves ? at : product(at, product(aboutZ(-state.c), aboutX(-state.a)));
    this.drawSpindle(options, reach, moves);
    this.frame = still;
  }

  drawLathe(state, options) {
    const stock = this.stock, meshes = this.meshes;
    const mid = this.barMiddle(), radius = stock.diameter / 2, chuckFace = -stock.length - mid;
    const turned3d = options.cutaway ? 0 : options.spin; // a cut-away window stays put
    this.draw(meshes.rawBar, place(0, 0, 0, turned3d), rawMetal);
    this.draw(meshes.cutBar, place(0, 0, 0, turned3d), cutMetal);
    this.draw(meshes.sectionBar, place(0, 0, 0), sectionMetal);
    const grip = Math.max(radius + 18, 34); // outer radius of the chuck
    const off = this.barSplit ? ejection(options.finished, this.part.held > 0, grip + 14 - this.partRadius) : { open: 0, out: 0, drop: 0 };
    this.draw(meshes.looseRaw, place(off.out, 0, -off.drop, turned3d), rawMetal);
    this.draw(meshes.looseCut, place(off.out, 0, -off.drop, turned3d), cutMetal);
    this.draw(meshes.looseSection, place(off.out, 0, -off.drop), sectionMetal);

    const t = this.toolShape;
    const tip = [state.pos.z - mid, 0, state.pos.x];
    this.draw(meshes.latheTool, place(...tip), insertGold);
    this.draw(meshes.latheShank, place(...tip), t.type === 'DRILL' ? drillSteel : blackSteel);

    // Chuck: stepped body, three stepped jaws gripping the bar.
    const chuck = Math.max(radius + 18, 34);
    this.turnedPart([chuckFace - 30, 0, 0],
      [[0, 0], [chuck - 3, 0], [chuck, 3], [chuck, 20], [chuck - 2.5, 22.5], [chuck * 0.82, 22.5], [chuck * 0.8, 21], [chuck * 0.76, 21], [chuck * 0.74, 22.5], [0, 22.5]],
      chuckSteel, 72, true);
    for (let k = 0; k < 3; k++) {
      const a = (90 + 120 * k) * PI / 180 + options.spin;
      const part = (x, r, size, material, round) =>
        this.draw(this.block(size, round), place(chuckFace + x, r * Math.cos(a), r * Math.sin(a), a), material);
      const inner = Math.max(radius, 2) + off.open, slide = chuck - inner - 2;
      part(-5.6, inner + slide / 2, [4, slide, 13], jaw, 0.8);                      // slide
      part(-0.8, inner + 4.5, [13.6, 9, 11], jaw, 1);                               // gripping step
      part(-3.2, inner + 11, [8.8, 5, 11], jaw, 0.8);                               // back step
      part(-7.2, (inner + chuck) / 2 + 3, [0.6, slide * 0.7, 16], blackSteel, 0.2); // jaw guide
      const b = a + PI / 3, kr = chuck * 0.88;
      this.turnedPart([chuckFace - 7.6, kr * Math.cos(b), kr * Math.sin(b)], [[0, 0], [3.2, 0], [3.2, 0.4], [0, 0.4]], hole, 4, true);
    }
    if (!options.machine) return;

    const length = stock.length + stock.face, floorZ = -chuck - 8;
    // Spindle nose and headstock, with a face plate.
    this.turnedPart([chuckFace - 52, 0, 0], [[0, 0], [chuck * 0.62, 0], [chuck * 0.62, 10], [chuck * 0.5, 12], [chuck * 0.5, 22], [0, 22]], latheChrome, 64, true);
    this.box([chuckFace - 90, 8, -2], [76, chuck * 2 + 26, chuck * 2 + 18], paint, 10);
    this.box([chuckFace - 51.6, 8, chuck + 1], [1.2, chuck * 1.2, 10], enamel, 0.4);
    // Bed with two ground V ways, lead screw and chip tray.
    const bedX = length * 0.1 - 25, bedLength = length + 200;
    this.box([bedX, 8, floorZ - 28], [bedLength, chuck * 2 + 36, 32], dark, 5);
    for (const y of [-chuck * 0.6, chuck * 0.6])
      this.draw(this.block([bedLength - 6, 8, 8], 1), place(bedX, y + 8, floorZ - 12, PI / 4), latheGround);
    this.rod([bedX - bedLength / 2, -chuck - 8, floorZ - 30], 3.2, bedLength, latheChrome, 24, true);
    this.box([bedX, 8, floorZ - 52], [bedLength + 20, chuck * 2 + 60, 8], dark, 3);
    for (const x of [bedX - bedLength / 2 + 25, bedX + bedLength / 2 - 25]) this.box([x, 8, floorZ - 76], [42, chuck * 2 + 30, 40], paint, 8);
    // Tailstock, parked well clear of the work.
    const tail = stock.face - mid + 92;
    this.box([tail + 26, 8, floorZ - 4], [46, chuck * 1.5, 16], paint, 4);
    this.box([tail + 30, 8, floorZ / 2], [34, 30, -floorZ], paint, 8);
    this.rod([tail - 4, 8, 0], 14, 50, paint, 48, true);
    this.rod([tail - 18, 8, 0], 8, 16, latheChrome, 48, true);
    this.turnedPart([tail - 30, 8, 0], [[0, 0], [6, 12], [0, 12]], latheChrome, 48, true);

    // Turret: an eight-sided disc over the tool, on a slide reaching back to the bed.
    const sx = t.type === 'BORE' || t.type === 'THREADBORE' ? 58 : t.type === 'DRILL' ? 57 : t.type === 'GROOVE' ? t.width / 2 : 8;
    const sz = t.type === 'DRILL' ? t.diameter / 2 + 56 : 58;
    const post = [tip[0] + sx, 0, tip[2] + sz];
    this.box(post, [30, 30, 22], blackSteel, 2.5);
    for (const x of [-7, 7]) {
      this.box([post[0] + x, -15.4, post[2]], [6, 1.4, 6], latheChrome, 0.6);
      this.box([post[0] + x, -16.2, post[2]], [2.6, 0.6, 2.6], hole, 0.2);
    }
    this.turnedPart([post[0] - 14, 0, post[2] + 26], [[0, 0], [28, 0], [31, 3], [31, 25], [28, 28], [0, 28]], chuckSteel, 8, true);
    this.rod([post[0] - 17, 0, post[2] + 26], 11, 34, latheChrome, 48, true);
    for (const dy of [-26, 26]) this.box([post[0], dy, post[2] + 26], [20, 10, 16], blackSteel, 2);
    const back = chuck + 52, hub = post[2] + 26;
    this.box([post[0], back / 2 + 8, hub], [30, back - 16, 22], enamel, 7);
    // The slide it rides on leans back behind the bed, as on a slant-bed lathe.
    this.box([post[0], back + 14, hub - 6], [54, 30, 52], dark, 9);
    this.box([post[0], back + 24, (hub + floorZ) / 2 - 20], [44, 26, Math.max(hub - floorZ - 20, 20)], dark, 7);
    this.box([post[0], back + 24, floorZ - 20], [66, 40, 22], paint, 6);
    for (const z of [-14, 8]) this.box([post[0], back - 2, hub + z - 4], [60, 4, 5], latheGround, 1);
  }

  // The panorama is painted once into a texture; each frame only looks it up.
  paintShop(shop) {
    const gl = this.gl, width = 2048, height = 640;
    if (!this.pano) {
      this.pano = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.pano);
      for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR],
        [gl.TEXTURE_WRAP_S, gl.REPEAT], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      this.panoFbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.panoFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.pano, 0);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.panoFbo);
    gl.viewport(0, 0, width, height);
    gl.disable(gl.DEPTH_TEST);
    gl.useProgram(this.panoShader);
    gl.uniform1i(this.panoShader.at('shop'), shop);
    gl.bindVertexArray(this.emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this.painted = shop;
  }

  // The mill's stock, drawn from the height texture.
  drawStock(offset) {
    const gl = this.gl, program = this.depthPass ? this.stockDepth : this.stockShader;
    gl.useProgram(program);
    gl.uniform3f(program.at('offset'), ...offset);
    gl.uniform1f(program.at('bottom'), -this.stock.t);
    gl.uniform1i(program.at('heights'), 0);
    if (!this.depthPass) gl.uniform3f(program.at('cellSize'), this.cellX, this.cellY, 1);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.heights);
    for (const mesh of this.shown ? [this.meshes.stock, this.meshes.underside] : [this.meshes.stock]) {
      gl.bindVertexArray(mesh.vao);
      gl.drawElements(gl.TRIANGLES, mesh.count, gl.UNSIGNED_INT, 0);
    }
  }

  // The finished part by itself, centred on the origin.
  drawPart(options) {
    const stock = this.stock, map = this.shown;
    if (stock.five) return this.drawChunks(place(-(stock.x + stock.w / 2), -(stock.y + stock.l / 2), stock.t / 2));
    if (!stock.bar) return this.drawStock([-(stock.x + stock.w / 2), -(stock.y + stock.l / 2), stock.t / 2]);
    const from = -stock.length + this.part.from * map.dx, to = this.part.to === map.nx ? stock.face : -stock.length + this.part.to * map.dx;
    const x = this.barMiddle() - (from + to) / 2;
    this.draw(this.meshes.looseRaw, place(x, 0, 0), rawMetal);
    this.draw(this.meshes.looseCut, place(x, 0, 0), cutMetal);
    if (options.cutaway) this.draw(this.meshes.looseSection, place(x, 0, 0), sectionMetal);
  }

  drawScene(state, options) {
    if (this.shown) return this.drawPart(options);
    const stock = this.stock;
    if (stock.bar) {
      this.drawLathe(state, options);
      this.drawChips();
      return;
    }
    if (stock.five) {
      this.drawFive(state, options);
      this.drawChips();
      return;
    }
    this.drawMill(state, options);
    this.drawChips();
    const cx = stock.x + stock.w / 2, cy = stock.y + stock.l / 2;
    this.drawStock(options.tableMoves ? [-state.pos.x, -state.pos.y, 0] : [-cx, -cy, 0]);
  }

  /** Draw a picture. options: { path, machine, tableMoves, cutaway, spin, playing, dt } */
  render(options) {
    const gl = this.gl, canvas = this.canvas;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(1, Math.round(canvas.clientWidth * ratio)), height = Math.max(1, Math.round(canvas.clientHeight * ratio));
    if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);

    const sim = this.sim;
    let state, eye, viewProjection, lightMatrix;
    if (sim || this.shown) {
      if (this.shown) {
        if (this.stock.bar && (this.barStale || this.barCutaway !== options.cutaway)) {
          this.buildBar(this.shown, options.cutaway, this.part.from, this.part.to, ['looseRaw', 'looseCut', 'looseSection']);
          this.barCutaway = options.cutaway;
          this.barStale = false;
        }
      } else {
      state = sim.state();
      const stock = this.stock, lathe = stock.bar;
      if (!lathe) this.buildTool(state.tool);
      else {
        const t = state.tool ?? newTool(1, 'TURN');
        if (this.toolKey !== t.number || !this.toolShape || !sameShape(t, this.toolShape)) {
          this.toolKey = t.number;
          this.toolShape = t;
          this.buildLatheTool(t);
        }
      }
      const changed = sim.takeChanged();
      this.moveChips(state, options, changed);
      const split = options.finished >= 0;
      if (lathe && (this.barStale || changed || this.barCutaway !== options.cutaway || this.barSplit !== split)) {
        const map = sim.map;
        this.measurePart(map);
        this.buildBar(map, options.cutaway, 0, split ? this.part.held : map.nx, ['rawBar', 'cutBar', 'sectionBar']);
        this.buildBar(map, options.cutaway, split ? this.part.from : 0, split ? this.part.to : 0, ['looseRaw', 'looseCut', 'looseSection']);
        this.barSplit = split;
        this.barCutaway = options.cutaway;
        this.barStale = false;
      }
      if (stock.five) this.updateChunks(sim.map);
      else if (!lathe && changed) {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.heights);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, sim.map.nx, sim.map.ny, gl.RED, gl.FLOAT, sim.map.heights);
      }
      }
      const stock = this.stock, lathe = stock.bar;

      // Camera looking at `target`, Z up.
      const { yaw, pitch, distance, target } = this;
      const dir = [Math.sin(yaw) * Math.cos(pitch), -Math.cos(yaw) * Math.cos(pitch), Math.sin(pitch)];
      eye = target.map((v, i) => v + dir[i] * distance);
      const f = normalise(sub(target, eye));
      const right = [Math.cos(yaw), Math.sin(yaw), 0];
      const n = Math.max(1, distance * 0.02), far = distance * 20 + 4000, k = 1 / Math.tan(35 * PI / 360);
      const proj = [[k / (width / height), 0, 0, 0], [0, k, 0, 0], [0, 0, (far + n) / (n - far), 2 * far * n / (n - far)], [0, 0, -1, 0]];
      viewProjection = multiply(proj, viewRows(eye, right, cross(right, f), f));

      // The lamp's view: a square box around the work, seen from the sun's direction.
      const size = stock.five ? Math.max(discRadius(stock) * 9, 330) : lathe ? Math.max(stock.length * 2.2, stock.diameter * 4, 220) : Math.max(stock.w * 2.4, stock.l * 2.8, 330);
      const sun = normalise([-0.3487, -0.5480, 0.7605]);
      const lamp = sun.map(v => v * size * 2), lf = sun.map(v => -v);
      const ls = normalise(cross(lf, [0, 0, 1]));
      const zn = size * 0.5, zf = size * 4;
      const ortho = [[1 / (size * 0.75), 0, 0, 0], [0, 1 / (size * 0.75), 0, 0], [0, 0, -2 / (zf - zn), -(zf + zn) / (zf - zn)], [0, 0, 0, 1]];
      lightMatrix = multiply(ortho, viewRows(lamp, ls, cross(ls, lf), lf));

      // Pass 1: what the lamp can see.
      this.depthPass = true;
      for (const p of [this.solidDepth, this.stockDepth]) {
        gl.useProgram(p);
        gl.uniformMatrix4fv(p.at('viewProjection'), false, lightMatrix);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFbo);
      gl.viewport(0, 0, SHADOW_SIZE, SHADOW_SIZE);
      gl.enable(gl.DEPTH_TEST);
      gl.depthMask(true);
      gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.enable(gl.POLYGON_OFFSET_FILL);
      gl.polygonOffset(1.5, 4);
      this.drawScene(state, options);
      gl.disable(gl.POLYGON_OFFSET_FILL);
      this.depthPass = false;
    }

    const shop = this.shown ? 0 : options.shop || 0;
    if (shop && shop !== this.painted) this.paintShop(shop);

    // Pass 2: the picture.
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, width, height);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.disable(gl.DEPTH_TEST);
    if (shop) {
      // The backdrop looks up and down less than the camera does, and wider, so the
      // room stays in view when looking down at the machine.
      const yaw = this.yaw, p = this.pitch * 0.3 + 0.08, k = Math.tan(30 * PI / 180), aspect = width / height;
      const fwd = [-Math.sin(yaw) * Math.cos(p), Math.cos(yaw) * Math.cos(p), -Math.sin(p)], s = [Math.cos(yaw), Math.sin(yaw), 0];
      const u = cross(s, fwd);
      gl.useProgram(this.shopShader);
      gl.uniform3f(this.shopShader.at('forward'), ...fwd);
      gl.uniform3f(this.shopShader.at('across'), s[0] * k * aspect, s[1] * k * aspect, 0);
      gl.uniform3f(this.shopShader.at('above'), u[0] * k, u[1] * k, u[2] * k);
      gl.uniform1i(this.shopShader.at('pano'), 0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.pano);
    } else {
      gl.useProgram(this.backShader);
    }
    gl.bindVertexArray(this.emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.enable(gl.DEPTH_TEST);

    if (sim || this.shown) {
      const stock = this.stock;
      for (const p of [this.solid, this.stockShader, this.lineShader]) {
        gl.useProgram(p);
        gl.uniformMatrix4fv(p.at('viewProjection'), false, viewProjection);
        if (p === this.lineShader) continue;
        gl.uniform3fv(p.at('eye'), eye);
        gl.uniformMatrix4fv(p.at('lightMatrix'), false, lightMatrix);
        gl.uniform1i(p.at('shadowMap'), 1);
      }
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.shadowTexture);
      gl.activeTexture(gl.TEXTURE0);

      const lathe = stock.bar;
      gl.useProgram(this.solid); // marks on the bar turn with it
      gl.uniform1f(this.solid.at('turn'), options.cutaway ? options.spin : 0);
      gl.uniform1f(this.solid.at('unmarked'), this.shown || stock.five ? 1 : 0);
      this.drawScene(state, options);
      if (options.machine && !this.shown && !shop) { // the plain floor
        const z = stock.five ? baseTop(stock) - 118 : lathe ? -Math.max(stock.diameter / 2 + 18, 34) - 104 : -stock.t - 130;
        const radius = Math.max(stock.w * 6, stock.length * 6, stock.diameter * 8, 1100);
        gl.useProgram(this.solid);
        gl.uniform3f(this.solid.at('centre'), 0, 0, radius);
        this.box([0, 0, z - 1], [radius * 2, radius * 2, 2], floorPaint, 0);
      }

      if (options.path && !this.shown) {
        const cx = stock.x + stock.w / 2, cy = stock.y + stock.l / 2;
        const work = lathe ? [0, 0, 0] : options.tableMoves ? [-state.pos.x, -state.pos.y, 0] : [-cx, -cy, 0];
        const along = stock.five ? partMatrix(stock, state, options) : place(...work);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.colorMask(true, true, true, false); // keep the picture opaque
        this.lines(this.meshes.cutPath, along, 0.05, 0.55, 1, 0.9);
        this.lines(this.meshes.rapidPath, along, 1, 0.48, 0.1, 0.6);
        gl.colorMask(true, true, true, true);
        gl.disable(gl.BLEND);
      }
    }
    gl.bindVertexArray(null);
    return state;
  }
}
