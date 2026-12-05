'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

async function executable(file) {
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile()) return null;
    await fs.access(file, process.platform === 'win32' ? 0 : 1);
    return file;
  } catch { return null; }
}

// Folders VS Code installs extensions into: this extension's own parent first, so a custom extensions folder counts.
function extensionRoots() {
  const roots = [path.resolve(__dirname, '..', '..', '..'),
    path.join(os.homedir(), '.vscode', 'extensions'), path.join(os.homedir(), '.vscode-insiders', 'extensions')];
  return [...new Set(roots)];
}

// The newest installed extension `<id>-<version>[-<platform>]` for this platform, and the executable inside it.
// `inside` maps an extension folder to the candidate executable paths within it.
async function fromExtensions(id, inside, roots = extensionRoots(), platform = `${process.platform}-${process.arch}`) {
  const pattern = new RegExp(`^${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(\\d+(?:\\.\\d+)*)(?:-(.+))?$`);
  const found = [];
  for (const root of roots) {
    for (const name of await fs.readdir(root).catch(() => [])) {
      const match = pattern.exec(name);
      if (match && (!match[2] || match[2] === platform)) found.push({ folder: path.join(root, name), version: match[1] });
    }
  }
  found.sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }));
  for (const { folder } of found) {
    for (const candidate of await inside(folder)) {
      if (await executable(candidate)) return candidate;
    }
  }
  return null;
}

module.exports = { executable, extensionRoots, fromExtensions };
