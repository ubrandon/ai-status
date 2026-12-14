'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWindowList, recentRepos, repoRows } = require('../src/sessions/repos');

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-status-windows-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('window registrations follow folder changes, window disposal and crashed hosts', (t) => {
  const dir = temporary(t);
  const a = createWindowList(dir, 100, (pid) => pid === 101);
  const b = createWindowList(dir, 101);
  a.update(['/git/mine']);
  b.update(['/git/b', '/git/c']);
  assert.deepEqual(a.others(), ['/git/b', '/git/c']);
  b.update(['/git/d']);
  assert.deepEqual(a.others(), ['/git/d']);
  b.update([]);
  assert.deepEqual(a.others(), []);
  b.update(['/git/e']);
  b.dispose();
  fs.writeFileSync(path.join(dir, '102.json'), JSON.stringify({ folders: ['/git/stale'] }));
  assert.deepEqual(a.others(), []);
  a.dispose();
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('recent local Git repos keep their order, including worktrees, without links, missing or remote duplicates', async (t) => {
  const dir = temporary(t);
  const folder = (name) => path.join(dir, name);
  fs.mkdirSync(folder('one/.git'), { recursive: true });
  fs.mkdirSync(folder('two'));
  fs.writeFileSync(folder('two/.git'), 'gitdir: ../one/.git/worktrees/two');
  fs.symlinkSync(folder('one'), folder('alias'));
  const local = (name) => ({ folderUri: { scheme: 'file', fsPath: folder(name) } });
  const workspaces = [{ ...local('one'), remoteAuthority: 'ssh' }, {}, local('two'), local('one'), local('alias'), local('gone'), local('.')];
  assert.deepEqual(await recentRepos({ workspaces }), [folder('two'), folder('one')]);
  assert.deepEqual(await recentRepos(undefined), []);
});

test('only six recent shortcuts, excluding open repos even without chats and retaining quiet chat groups', () => {
  const recent = Array.from({ length: 12 }, (_, i) => `/git/repo-${i}`);
  const groups = [{ key: recent[11], name: 'repo-11', sessions: [{ state: 'idle' }] }];
  const [section] = repoRows(groups, recent.slice(0, 1), recent.slice(1, 2), recent, () => false);
  assert.deepEqual(section.buttons.map((row) => row.key), [...recent.slice(2, 8), recent[11]]);
});
