// Turning cycles and threading, as on a Fanuc-style lathe control.
// Port of src/core/lathe_cycles.cpp. Mixed into the interpreter.
import { fmt, readNumber } from './directives.js';

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

export const latheCycles = {
  moveTo(x, z, cutting) {
    if (cutting) this.cut({ x, y: 0, z });
    else this.rapid({ x, y: 0, z });
  },

  // One pass along a thread: the feed per turn is the pitch.
  threadPass(x0, x1, z1, pitch) {
    this.moveTo(x0, this.pos.z, false);
    this.lead = pitch;
    this.phase = z1;
    this.cut({ x: x1, y: 0, z: z1 });
    this.lead = 0;
  },

  // G90 turns and G94 faces: go in, cut along, cut out, and come back to the start.
  turningCycle(to, p, facing) {
    const start = { ...this.pos }, setup = this.setup;
    // Later blocks give only the new depth; the rest carries over.
    if ('R' in p) setup.taper = p.R * this.unit;
    if (!facing && ('Z' in p || 'W' in p)) setup.z = to.z;
    if (facing && ('X' in p || 'U' in p)) setup.x = to.x;
    const taper = setup.taper;
    const end = { x: facing ? setup.x : to.x, z: facing ? to.z : setup.z };
    if (facing) {
      this.moveTo(start.x, end.z + taper, false);
      this.moveTo(end.x, end.z, true);
      this.moveTo(end.x, start.z, true);
    } else {
      this.moveTo(end.x + taper, start.z, false);
      this.moveTo(end.x, end.z, true);
      this.moveTo(start.x, end.z, true);
    }
    this.rapid(start);
  },

  // G92: one threading pass per block.
  threadingCycle(to, p) {
    if ('Z' in p || 'W' in p) this.setup.z = to.z;
    const start = { ...this.pos };
    if (!(this.feed > 0)) return this.error('G92 threading needs the pitch as F');
    this.threadPass(to.x, to.x, this.setup.z, this.feed);
    this.moveTo(start.x, this.pos.z, false);
    this.rapid(start);
  },

  // G76: the whole thread from one pair of blocks. X is the finished (root) diameter.
  multiThread(p) {
    const setup = this.setup, U = this.unit;
    if (!('X' in p || 'U' in p || 'Z' in p || 'W' in p)) { // first block
      if ('P' in p) setup.springs = clamp(Math.trunc(Math.trunc(clamp(p.P, 0, 999999)) / 10000), 0, 20);
      if ('Q' in p) setup.minDepth = Math.max(p.Q / 1000 * U, 0.01); // microns
      if ('R' in p) setup.finish = Math.max(p.R * U, 0);
      return;
    }
    const start = { ...this.pos };
    const height = 'P' in p ? p.P / 1000 * U : 0, first = 'Q' in p ? p.Q / 1000 * U : 0;
    if (!(height > 0 && first > 0 && this.feed > 0)) return this.error('G76 needs the thread height P and first cut Q (in microns) and the pitch F');
    const endX = 'X' in p ? p.X * this.radiusPerX * U : 'U' in p ? start.x + p.U * this.radiusPerX * U : start.x;
    const endZ = 'Z' in p ? p.Z * U : 'W' in p ? start.z + p.W * U : start.z;
    // An outside thread is cut inwards; one in a bore is cut outwards.
    const outward = start.x > endX ? -1 : 1;
    const crest = endX - outward * height, taper = 'R' in p ? p.R * U : 0;
    const pass = depth => {
      const r = crest + outward * depth;
      this.threadPass(r + taper, r, endZ, this.feed);
      this.moveTo(start.x, this.pos.z, false);
      this.moveTo(start.x, start.z, false);
    };
    const rough = Math.max(height - setup.finish, 0);
    let depth = 0;
    for (let n = 1; depth < rough - 1e-9 && n <= 200; n++) {
      depth = Math.min(rough, Math.max(first * Math.sqrt(n), depth + setup.minDepth));
      pass(depth);
    }
    for (let k = 0; k <= setup.springs; k++) pass(height);
  },

  findBlock(number) {
    for (let i = 0; i < this.lines.length; i++) {
      const s = this.lines[i].trim();
      if (!/^[Nn]/.test(s)) continue;
      const v = readNumber(s, 1);
      if (v && Math.trunc(v.value) === number) return i;
    }
    return -1;
  },

  // Reads the blocks that describe a finished shape, without machining them.
  readProfile(first, last) {
    const segments = this.prog.segments.length;
    const keep = { pos: this.pos, time: this.time, feed: this.feed, motion: this.motion, line: this.line, spindleOn: this.spindleOn };
    this.capturing = true;
    for (let i = first; i <= last; i++) this.runLine(i);
    this.capturing = false;
    const points = this.prog.segments.slice(segments).map(s => ({ x: s.to.x, z: s.to.z }));
    this.prog.segments.length = segments;
    Object.assign(this, keep);
    return points;
  },

  // G70 finishes a profile; G71 and G72 rough it in layers; G73 repeats it, closer each time.
  contourCycle(code, p) {
    const name = 'G' + code / 10, setup = this.setup, U = this.unit;
    if (!('P' in p) || !('Q' in p)) { // first block of G71, G72 or G73
      if (code === 710 && 'U' in p) setup.depth = p.U * U;
      if (code === 720 && 'W' in p) setup.depth = p.W * U;
      if (code === 730) {
        setup.reliefX = 'U' in p ? p.U * U : 0;
        setup.reliefZ = 'W' in p ? p.W * U : 0;
        setup.passes = 'R' in p ? clamp(Math.trunc(p.R), 1, 200) : 1;
      } else if ('R' in p) setup.retract = Math.abs(p.R * U);
      if (code === 700) this.error('G70 needs P and Q, the first and last block numbers of the profile');
      return;
    }
    const first = this.findBlock(Math.trunc(p.P)), last = this.findBlock(Math.trunc(p.Q));
    if (first < 0 || last < 0 || last < first) return this.error(`${name} cannot find blocks N${fmt(p.P)} to N${fmt(p.Q)}`);
    const start = { ...this.pos };
    if (code === 700) {
      for (let i = first; i <= last; i++) this.runLine(i);
      this.rapid(start);
      return;
    }
    const shape = this.readProfile(first, last);
    this.next = Math.max(this.next, last + 1); // the profile blocks are not run again
    if (shape.length < 2) return this.error(name + ' needs a profile of at least two moves');
    // Finishing allowance, left on for G70. U is on the diameter.
    const ux = 'U' in p ? p.U * U * this.radiusPerX : 0, wz = 'W' in p ? p.W * U : 0;
    for (const q of shape) { q.x += ux; q.z += wz; }
    const head = shape[0], tail = shape[shape.length - 1];
    const follow = (dx, dz) => {
      this.moveTo(head.x + dx, head.z + dz, false);
      for (let i = 1; i < shape.length; i++) this.moveTo(shape[i].x + dx, shape[i].z + dz, true);
    };
    if (code === 730) {
      for (let k = 0; k < setup.passes; k++) {
        const left = setup.passes > 1 ? 1 - k / (setup.passes - 1) : 0;
        follow(setup.reliefX * left, setup.reliefZ * left);
        this.rapid(start);
      }
      return;
    }
    const facing = code === 720;
    const d = setup.depth, e = setup.retract;
    if (!(d > 0)) return this.error(name + ' needs a first block with the depth of cut');
    // a is the direction the layers step in, b the direction each layer is cut.
    const a = q => facing ? q.z : q.x, b = q => facing ? q.x : q.z;
    const sa = facing ? start.z : start.x, sb = facing ? start.x : start.z;
    const sign = sa > a(head) ? 1 : -1;
    let deepest = a(head);
    for (const q of shape) deepest = sign > 0 ? Math.min(deepest, a(q)) : Math.max(deepest, a(q));
    const move = (va, vb, cutting) => facing ? this.moveTo(vb, va, cutting) : this.moveTo(va, vb, cutting);
    const back = sb > b(tail) ? 1 : -1;
    for (let n = 1; n <= 2000; n++) {
      const level = sa - sign * d * n;
      if ((level - deepest) * sign <= 1e-9) break;
      // Cut until this layer meets the finished shape.
      let stop = b(tail);
      for (let i = 0; i < shape.length; i++) {
        if ((a(shape[i]) - level) * sign < 0) continue;
        stop = b(shape[i]);
        if (i) {
          const p0 = a(shape[i - 1]), p1 = a(shape[i]);
          const t = Math.abs(p1 - p0) > 1e-12 ? (level - p0) / (p1 - p0) : 1;
          stop = b(shape[i - 1]) + (b(shape[i]) - b(shape[i - 1])) * clamp(t, 0, 1);
        }
        break;
      }
      if ((sb - stop) * back <= 1e-9) continue;
      move(level, sb, false);
      move(level, stop, true);
      move(level + sign * e, stop + back * e, true);
      move(level + sign * e, sb, false);
    }
    this.rapid(start);
    follow(0, 0); // one pass over the whole shape evens out the steps
    this.rapid(start);
  },

  // G74 pecks along Z (end grooves, deep holes); G75 pecks along X (wide grooves).
  peckCycle(alongZ, p) {
    const setup = this.setup, U = this.unit;
    if (!('X' in p || 'U' in p || 'Z' in p || 'W' in p)) {
      if ('R' in p) setup.retract = Math.abs(p.R * U);
      return;
    }
    const start = { ...this.pos };
    const endX = 'X' in p ? p.X * this.radiusPerX * U : 'U' in p ? start.x + p.U * this.radiusPerX * U : start.x;
    const endZ = 'Z' in p ? p.Z * U : 'W' in p ? start.z + p.W * U : start.z;
    // P is the X amount and Q the Z amount, both in microns.
    const px = 'P' in p ? Math.abs(p.P) / 1000 * U : 0, qz = 'Q' in p ? Math.abs(p.Q) / 1000 * U : 0;
    const peck = alongZ ? qz : px, stepOver = alongZ ? px : qz;
    const from = alongZ ? start.z : start.x, to = alongZ ? endZ : endX;
    const across = alongZ ? start.x : start.z, acrossEnd = alongZ ? endX : endZ;
    if (!(peck > 0)) return this.error((alongZ ? 'G74 needs the peck depth Q' : 'G75 needs the peck depth P') + ' (in microns)');
    if (Math.abs(to - from) / peck > 5000) return this.error('The peck depth is too small for this cut');
    const steps = stepOver > 0 && Math.abs(acrossEnd - across) > 1e-9 ? Math.ceil(Math.abs(acrossEnd - across) / stepOver - 1e-9) : 0;
    const down = to < from ? -1 : 1;
    const move = (depth, side, cutting) => alongZ ? this.moveTo(side, depth, cutting) : this.moveTo(depth, side, cutting);
    for (let k = 0; k <= Math.min(steps, 1000); k++) {
      const side = steps ? across + (acrossEnd - across) * k / steps : across;
      move(from, side, false);
      for (let depth = from; (to - depth) * down > 1e-9;) {
        depth += down * Math.min(peck, Math.abs(to - depth));
        move(depth, side, true);
        if ((to - depth) * down > 1e-9) move(depth - down * setup.retract, side, false);
      }
      move(from, side, false);
    }
    this.rapid(start);
  },

  // G81 to G83 on the lathe: drilling on the centre line, along Z.
  latheDrill(p) {
    const start = { ...this.pos }, U = this.unit;
    if (!('Z' in p) && !('W' in p)) return this.error('A drilling cycle needs the hole depth Z');
    const bottom = 'Z' in p ? p.Z * U : start.z + p.W * U;
    const clear = 'R' in p ? p.R * U : start.z;
    const q = 'Q' in p ? Math.abs(p.Q) * U : 0;
    if (bottom >= clear) return this.error('The hole depth Z must be behind the retract height R');
    if (q > 0 && (clear - bottom) / q > 5000) return this.error('Peck depth Q is too small for this hole');
    this.moveTo(0, clear, false);
    if (q > 0) {
      for (let depth = clear; depth > bottom + 1e-9;) {
        depth = Math.max(bottom, depth - q);
        this.moveTo(0, depth, true);
        if (depth <= bottom + 1e-9) break;
        this.moveTo(0, clear, false);
        this.moveTo(0, depth + 0.25, false);
      }
    } else this.moveTo(0, bottom, true);
    this.moveTo(0, clear, false);
    if (Math.abs(start.x) > 1e-9) this.rapid(start);
  },
};
