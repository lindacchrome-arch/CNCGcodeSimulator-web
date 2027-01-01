// Small WebGL 2 helpers: programs, meshes and vectors.

export function compile(gl, vertex, fragment) {
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost()) console.error(gl.getShaderInfoLog(shader));
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('Shader program failed: ' + gl.getProgramInfoLog(program));
  const locations = new Map();
  program.at = name => {
    if (!locations.has(name)) locations.set(name, gl.getUniformLocation(program, name));
    return locations.get(name);
  };
  return program;
}

// Vertices (x, y, z, nx, ny, nz) gathered into a growing typed array.
export class Builder {
  constructor() {
    this.data = new Float32Array(1024);
    this.count = 0; // vertices
    this.index = [];
  }
  push(x, y, z, nx = 0, ny = 0, nz = 0) {
    const at = this.count * 6;
    if (at + 6 > this.data.length) {
      const bigger = new Float32Array(this.data.length * 2);
      bigger.set(this.data);
      this.data = bigger;
    }
    const d = this.data;
    d[at] = x; d[at + 1] = y; d[at + 2] = z; d[at + 3] = nx; d[at + 4] = ny; d[at + 5] = nz;
    return this.count++;
  }
  /** Two triangles over the four vertices starting at `a`. */
  quad(a) { this.index.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
}

export function upload(gl, builder) {
  const mesh = { vao: gl.createVertexArray(), vbo: gl.createBuffer(), ebo: null, count: builder.count };
  gl.bindVertexArray(mesh.vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, mesh.vbo);
  gl.bufferData(gl.ARRAY_BUFFER, builder.data.subarray(0, builder.count * 6), gl.STATIC_DRAW);
  for (let i = 0; i < 2; i++) {
    gl.enableVertexAttribArray(i);
    gl.vertexAttribPointer(i, 3, gl.FLOAT, false, 24, i * 12);
  }
  if (builder.index.length) {
    mesh.ebo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, mesh.ebo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(builder.index), gl.STATIC_DRAW);
    mesh.count = builder.index.length;
  }
  gl.bindVertexArray(null);
  return mesh;
}

export function release(gl, mesh) {
  if (!mesh) return;
  gl.deleteVertexArray(mesh.vao);
  gl.deleteBuffer(mesh.vbo);
  gl.deleteBuffer(mesh.ebo);
}

export const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const normalise = a => {
  const n = Math.max(Math.sqrt(dot(a, a)), 1e-12);
  return [a[0] / n, a[1] / n, a[2] / n];
};

// Matrices are column by column, as OpenGL wants them.
/** Move to `at`, after turning about X by `angle`. */
export function place(x, y, z, angle = 0) {
  const c = Math.cos(angle), s = Math.sin(angle);
  return [1, 0, 0, 0, 0, c, s, 0, 0, -s, c, 0, x, y, z, 1];
}
/** Turn about Z, then move. */
export function spun(x, y, z, angle) {
  const c = Math.cos(angle), s = Math.sin(angle);
  return [c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, x, y, z, 1];
}
/** Rows of the matrix for a camera at `eye` looking along `f`, with `s` to the right and `u` up. */
export const viewRows = (eye, s, u, f) =>
  [[s[0], s[1], s[2], -dot(s, eye)], [u[0], u[1], u[2], -dot(u, eye)], [-f[0], -f[1], -f[2], dot(f, eye)], [0, 0, 0, 1]];
export function multiply(a, b) {
  const out = new Float32Array(16);
  for (let row = 0; row < 4; row++)
    for (let col = 0; col < 4; col++) {
      let sum = 0;
      for (let m = 0; m < 4; m++) sum += a[row][m] * b[m][col];
      out[col * 4 + row] = sum;
    }
  return out;
}
