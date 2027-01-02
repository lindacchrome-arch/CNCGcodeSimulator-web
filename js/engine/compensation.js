// G41/G42 radius compensation. Port of src/core/compensation.cpp.

// A point or direction in the plane being compensated: XY on the mill, Z-X on the lathe.
const add = (p, q) => ({ a: p.a + q.a, b: p.b + q.b });
const sub = (p, q) => ({ a: p.a - q.a, b: p.b - q.b });
const mul = (p, k) => ({ a: p.a * k, b: p.b * k });
const dot = (p, q) => p.a * q.a + p.b * q.b;
const cross = (p, q) => p.a * q.b - p.b * q.a;
const length = p => Math.hypot(p.a, p.b);
const unit = p => mul(p, 1 / Math.max(length(p), 1e-12));

export function compensate(prog, ranges) {
  const lathe = prog.lathe;
  const plane = v => lathe ? { a: v.z, b: v.x } : { a: v.x, b: v.y };
  const input = prog.segments;
  const out = [];
  let copied = 0;

  for (const range of ranges) {
    const first = range.first, last = Math.min(range.last, input.length);
    if (first >= last || !(range.radius > 0)) continue;
    for (let i = copied; i < first; i++) out.push(input[i]);
    copied = last;

    // The corners of the programmed path, leaving out moves that stay put in this plane.
    const path = [plane(input[first].from)];
    const corner = []; // path index reached by each segment
    for (let i = first; i < last; i++) {
      if (length(sub(plane(input[i].to), path[path.length - 1])) > 1e-7) path.push(plane(input[i].to));
      corner.push(path.length - 1);
    }
    const n = path.length;
    if (n < 2) {
      for (let i = first; i < last; i++) out.push(input[i]);
      continue;
    }
    const r = range.radius;
    const normal = i => { // to the chosen side of the piece ending at corner i
      const d = unit(sub(path[i], path[i - 1]));
      return mul({ a: d.b, b: -d.a }, range.side);
    };
    // The tool position (or lathe tool tip) for a nose centre.
    const tool = centre => lathe ? sub(centre, { a: r, b: range.inside ? -r : r }) : centre;

    const at = Array.from({ length: n }, () => []); // the points the tool passes through at each corner
    at[0] = [path[0]];
    for (let i = 1; i < n; i++) {
      if (i + 1 === n) at[i] = [tool(add(path[i], mul(normal(i), r)))];
      else if (i === 1) at[i] = [tool(add(path[i], mul(normal(i + 1), r)))];
      else {
        const n1 = normal(i), n2 = normal(i + 1);
        const turn = cross(sub(path[i], path[i - 1]), sub(path[i + 1], path[i]));
        if (turn * range.side > 0 && dot(n1, n2) < 0.985) { // roll round the corner
          const from = Math.atan2(n1.b, n1.a);
          const sweep = Math.atan2(cross(n1, n2), dot(n1, n2));
          const steps = Math.max(1, Math.ceil(Math.abs(sweep) / 0.2));
          for (let k = 0; k <= steps; k++) {
            const angle = from + sweep * k / steps;
            at[i].push(tool(add(path[i], mul({ a: Math.cos(angle), b: Math.sin(angle) }, r))));
          }
        } else at[i] = [tool(add(path[i], mul(add(n1, n2), r / Math.max(1 + dot(n1, n2), 0.05))))];
      }
    }
    // A piece that now runs backwards means the tool does not fit that corner.
    for (let i = 2; i < n; i++) {
      const moved = sub(at[i][0], at[i - 1][at[i - 1].length - 1]);
      if (dot(moved, sub(path[i], path[i - 1])) < -1e-6 && length(moved) > 0.02) {
        const s = corner.indexOf(i);
        const line = s >= 0 ? input[first + s].line : range.line;
        prog.problems.push({ line, severity: 'error', message: 'The tool radius is too large for this inside corner; the real control would stop here' });
        break;
      }
    }

    const place = (v, p) => lathe ? { x: p.b, y: v.y, z: p.a } : { x: p.a, y: p.b, z: v.z };
    let pos = input[first].from, reached = 0;
    const emit = (s, to) => {
      out.push({ ...s, from: pos, to });
      pos = to;
    };
    for (let i = first; i < last; i++) {
      const c = corner[i - first];
      if (c !== reached) {
        const end = place(input[i].to, at[c][0]);
        emit(input[i], end);
        for (let k = 1; k < at[c].length; k++) emit(input[i], place(end, at[c][k]));
        reached = c;
      } else emit(input[i], place(input[i].to, plane(pos))); // a plunge or lift
    }
    if (last < input.length) { // the next move starts from wherever compensation left the tool
      out.push({ ...input[last], from: pos });
      copied = last + 1;
    }
  }
  for (let i = copied; i < input.length; i++) out.push(input[i]);

  // Lengths changed, so the times do too.
  let time = 0;
  for (const s of out) {
    let seconds = s.t1 - s.t0;
    // On the 5-axis mill nothing was moved, and a time may come from the table turning.
    if (!prog.stock.five && s.feed > 0 && s.type !== 'dwell' && s.type !== 'toolchange')
      seconds = Math.hypot(s.to.x - s.from.x, s.to.y - s.from.y, s.to.z - s.from.z) / s.feed * 60;
    s.t0 = time;
    s.t1 = time += seconds;
  }
  prog.segments = out;
  prog.duration = time;
  prog.problems.sort((x, y) => x.line - y.line);
}
