// Where programs live: in the browser's own storage, or in a folder on the
// computer (Chrome and Edge only). Paths use "/" and are relative to the root.

const KEY = 'cnc-sim-files-v1';
export const parentOf = p => p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
export const nameOf = p => p.slice(p.lastIndexOf('/') + 1);
export const join = (folder, name) => folder ? folder + '/' + name : name;
export const within = (path, root) => path === root || path.startsWith(root + '/');
export const isGcodeName = name => /\.(nc|ngc|gcode|gc|g|tap|cnc|ncc)$/i.test(name);

export function validName(name) {
  if (!name) return 'Type a name.';
  if (/[\\/:*?"<>|\x00-\x1f]/.test(name)) return 'A name cannot contain \\ / : * ? " < > |';
  if (name === '.' || name === '..' || /[. ]$/.test(name)) return 'A name cannot end with a dot or a space.';
  return '';
}

const sorted = entries => entries.sort((a, b) => (b.folder - a.folder) || a.name.localeCompare(b.name));

export class BrowserStore {
  constructor() {
    this.label = 'My programs';
    this.canChange = true; // rename and delete
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(KEY)); } catch { /* start afresh */ }
    this.files = saved?.files ?? {};
    this.folders = saved?.folders ?? [];
    this.empty = !saved;
  }
  persist() {
    try {
      localStorage.setItem(KEY, JSON.stringify({ files: this.files, folders: this.folders }));
    } catch {
      throw new Error('The browser will not store any more. Download your programs to keep them.');
    }
  }
  async list(folder) {
    const out = new Map();
    for (const path of [...this.folders, ...Object.keys(this.files)]) {
      if (parentOf(path) !== folder) continue;
      out.set(nameOf(path), { name: nameOf(path), folder: !(path in this.files) });
    }
    return sorted([...out.values()]);
  }
  async read(path) {
    if (!(path in this.files)) throw new Error(`${path} is no longer there.`);
    return this.files[path];
  }
  async exists(path) { return path in this.files || this.folders.includes(path); }
  async write(path, text) {
    const before = this.files[path];
    this.files[path] = text;
    try {
      this.persist();
    } catch (error) {
      if (before === undefined) delete this.files[path];
      else this.files[path] = before;
      throw error;
    }
  }
  async createFile(path, text) {
    if (await this.exists(path)) throw new Error(`${nameOf(path)} already exists.`);
    await this.write(path, text);
  }
  async createFolder(path) {
    if (await this.exists(path)) throw new Error(`${nameOf(path)} already exists.`);
    this.folders.push(path);
    this.persist();
  }
  async rename(from, to) {
    if (await this.exists(to)) throw new Error(`${nameOf(to)} already exists.`);
    const moved = p => within(p, from) ? to + p.slice(from.length) : p;
    this.folders = this.folders.map(moved);
    this.files = Object.fromEntries(Object.entries(this.files).map(([p, t]) => [moved(p), t]));
    this.persist();
  }
  async remove(path) {
    this.folders = this.folders.filter(p => !within(p, path));
    for (const p of Object.keys(this.files)) if (within(p, path)) delete this.files[p];
    this.persist();
  }
}

// A real folder, through the File System Access API. Renaming and deleting are
// left to the computer's own file manager, which has a recycle bin.
export class FolderStore {
  constructor(handle) {
    this.root = handle;
    this.label = handle.name;
    this.canChange = false;
  }
  async folder(path, create = false) {
    let handle = this.root;
    for (const part of path ? path.split('/') : []) handle = await handle.getDirectoryHandle(part, { create });
    return handle;
  }
  async file(path, create = false) {
    return (await this.folder(parentOf(path))).getFileHandle(nameOf(path), { create });
  }
  async list(folder) {
    const out = [];
    for await (const [name, handle] of (await this.folder(folder)).entries())
      if (!name.startsWith('.')) out.push({ name, folder: handle.kind === 'directory' });
    return sorted(out);
  }
  async read(path) {
    const file = await (await this.file(path)).getFile();
    if (file.size > 4e6) throw new Error(`${nameOf(path)} is too large to open.`);
    return file.text();
  }
  async exists(path) {
    try {
      const folder = await this.folder(parentOf(path));
      for await (const name of folder.keys()) if (name.toLowerCase() === nameOf(path).toLowerCase()) return true;
    } catch { /* the folder is missing */ }
    return false;
  }
  async write(path, text) {
    const out = await (await this.file(path, true)).createWritable();
    await out.write(text);
    await out.close();
  }
  async createFile(path, text) {
    if (await this.exists(path)) throw new Error(`${nameOf(path)} already exists.`);
    await this.write(path, text);
  }
  async createFolder(path) {
    if (await this.exists(path)) throw new Error(`${nameOf(path)} already exists.`);
    await this.folder(path, true);
  }
}
