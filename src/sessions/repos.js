'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { isAlive, realPath, repoRoot, summarize, writeAtomic } = require('./sessions');
const { startNow } = require('./process');

// One local extension host per VS Code window. A shared assistant process
// doesn't tell us which folders are still open in other windows.
function createWindowList(dir, pid = process.pid, alive = isAlive) {
  const file = path.join(dir, `${pid}.json`);
  const pidStart = startNow(pid);
  return {
    update(folders) {
      if (!folders.length) return this.dispose();
      try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeAtomic(file, JSON.stringify({ folders, pidStart, at: Date.now() / 1000 }));
      } catch (error) { console.error(error); }
    },
    others() {
      const folders = new Set();
      let names;
      try { names = fs.readdirSync(dir); } catch { return []; }
      for (const name of names) {
        const other = /^(\d+)\.json$/.exec(name);
        if (!other || Number(other[1]) === pid) continue;
        const record = path.join(dir, name);
        try {
          const data = JSON.parse(fs.readFileSync(record, 'utf8'));
          if (!alive(Number(other[1]), data)) {
            fs.unlinkSync(record);
            continue;
          }
          for (const folder of data.folders) if (typeof folder === 'string' && path.isAbsolute(folder)) folders.add(folder);
        } catch { /* A window can close during the read. */ }
      }
      return [...folders];
    },
    dispose() {
      try { fs.unlinkSync(file); } catch { /* Already gone. */ }
    },
  };
}

// Only local Git folders, in VS Code's order. Bound filesystem work even
// when the history is large, and keep it off the one-second chat poll.
async function recentRepos(history) {
  const repos = new Map();
  for (const entry of history?.workspaces?.slice(0, 50) ?? []) {
    const uri = entry?.folderUri;
    const folder = uri?.fsPath ?? uri?.path;
    if (entry?.remoteAuthority || uri?.scheme !== 'file' || uri.authority || !folder || !path.isAbsolute(folder)) continue;
    try {
      await fs.promises.access(path.join(folder, '.git'));
      const key = realPath(folder);
      if (!repos.has(key)) repos.set(key, folder);
      if (repos.size === 12) break;
    } catch { /* Moved, inaccessible or not a repo. */ }
  }
  return [...repos.values()];
}

function repoRows(groups, folders, others, recent, visible) {
  const open = new Set([...folders, ...others].map(repoRoot));
  const expanded = [];
  const quiet = new Map();
  for (const group of groups) {
    const key = repoRoot(group.key);
    const inWindow = open.has(key);
    const { working, waiting, unseen } = summarize(group.sessions);
    if (group.current || !key || inWindow || working || waiting || group.sessions.some(visible)) {
      expanded.push({ ...group, inWindow });
      open.add(key);
    } else {
      quiet.set(key, { key, name: group.name, unseen });
    }
  }

  // Keep every repo with chats reachable even without VS Code history.
  const buttons = [];
  for (const folder of recent) {
    const key = realPath(folder);
    if (open.has(key)) continue;
    buttons.push({ key: folder, name: path.basename(key), unseen: quiet.get(key)?.unseen ?? 0 });
    quiet.delete(key);
    if (buttons.length === 6) break;
  }
  buttons.push(...quiet.values());
  if (buttons.length) expanded.push({ buttons });
  return expanded;
}

module.exports = { createWindowList, recentRepos, repoRows };
