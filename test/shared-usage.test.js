'use strict';
const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

// The shared answer lives under the home folder, so this file runs in a home of its own.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-status-shared-'));
process.env.HOME = home;
const shared = require('../src/usage/shared');
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('one window at a time may read, and a lock left by a closed window expires', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-status-claim-'));
  const release = shared.claim('claude', dir);
  assert.equal(typeof release, 'function');
  assert.equal(shared.claim('claude', dir), undefined);
  assert.equal(typeof shared.claim('codex', dir), 'function');
  release();
  const again = shared.claim('claude', dir);
  assert.equal(typeof again, 'function');
  const lock = path.join(dir, 'usage-claude.lock');
  const old = new Date(Date.now() - shared.LOCK_STALE_MS - 1000);
  fs.utimesSync(lock, old, old);
  assert.equal(typeof shared.claim('claude', dir), 'function');
});

test('an answer is read again once due, sooner after a failure', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-status-due-'));
  assert.equal(shared.readShared('claude', dir), undefined);
  shared.writeShared('claude', { at: 1000, snapshot: { updatedAt: 1000 } }, dir);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'usage-claude.json')).mode & 0o077, 0);
  assert.deepEqual(shared.readShared('claude', dir), { at: 1000, snapshot: { updatedAt: 1000 } });
  assert.equal(shared.due(undefined, 300_000, 0), true);
  assert.equal(shared.due({ at: 1000 }, 300_000, 200_000), false);
  assert.equal(shared.due({ at: 1000 }, 300_000, 301_000), true);
  assert.equal(shared.due({ at: 1000, error: 'offline' }, 300_000, 60_500), false);
  assert.equal(shared.due({ at: 1000, error: 'offline' }, 300_000, 62_000), true);
  // Failures in a row wait twice as long each time, up to half an hour.
  assert.equal(shared.due({ at: 1000, error: 'offline', failures: 3 }, 300_000, 200_000), false);
  assert.equal(shared.due({ at: 1000, error: 'offline', failures: 3 }, 300_000, 242_000), true);
  assert.equal(shared.due({ at: 1000, error: 'offline', failures: 20 }, 300_000, 1_700_000), false);
  assert.equal(shared.due({ at: 1000, error: 'offline', failures: 20 }, 300_000, 1_802_000), true);
  shared.noteReader('codex', 4321, dir);
  assert.equal(shared.readerPid('codex', dir), 4321);
  assert.equal(shared.readerPid('claude', dir), 0);
  shared.clearReader('codex', 9999, dir);
  assert.equal(shared.readerPid('codex', dir), 4321);
  shared.clearReader('codex', 4321, dir);
  assert.equal(shared.readerPid('codex', dir), 0);
});

// Two VS Code windows of the extension, with Claude and Codex replaced by counted fakes.
function windowsOf(reads, gates) {
  const fake = (id) => ({
    discover: async () => `/bin/${id}`,
    read: async () => { reads[id] = (reads[id] ?? 0) + 1; await gates[id]?.promise; return { account: { email: 'a@b' }, limits: { rateLimits: { primary: { usedPercent: 10, windowDurationMins: 10080 } } }, updatedAt: Date.now() }; },
  });
  const fakes = {
    './client': { discover: fake('codex').discover, readUsage: fake('codex').read },
    './claude-client': { discoverClaude: fake('claude').discover, readClaudeUsage: fake('claude').read },
    './antigravity-client': { discoverAntigravity: fake('antigravity').discover, readAntigravityUsage: fake('antigravity').read },
  };
  const bars = [];
  const vscode = {
    StatusBarAlignment: { Right: 2 }, ThemeColor: class {},
    MarkdownString: class { appendMarkdown() {} appendText() {} },
    window: { createStatusBarItem: () => { const bar = { show() {}, dispose() {} }; bars.push(bar); return bar; } },
    workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }), onDidChangeConfiguration: () => ({ dispose() {} }) },
    commands: { registerCommand: (name, run) => { commands.push([name, run]); return { dispose() {} }; } },
    env: { openExternal() {} }, Uri: { parse: (value) => value },
  };
  const commands = [];
  const load = Module._load;
  Module._load = function (request, parent, ...rest) {
    if (request === 'vscode') return vscode;
    if (parent?.filename?.includes(`${path.sep}usage${path.sep}`) && fakes[request]) return fakes[request];
    return load.call(this, request, parent, ...rest);
  };
  const extensionFile = require.resolve('../src/usage/extension');
  delete require.cache[extensionFile];
  const extension = require(extensionFile);
  Module._load = load;
  const open = () => { const context = { subscriptions: [] }; extension.activate(context); return context; };
  return { open, bars, commands };
}

test('windows share one reading: a second window takes the first one\'s answer, and a click reads at once', async () => {
  mock.timers.enable({ apis: ['setInterval'] });
  try {
    const reads = {};
    let release;
    const gates = { claude: { promise: new Promise((resolve) => { release = resolve; }) } };
    const { open, bars, commands } = windowsOf(reads, gates);
    open();
    await settle();
    open();  // opened while the first is still reading Claude
    await settle();
    assert.deepEqual(reads, { codex: 1, claude: 1, antigravity: 1 });
    const claudeBars = bars.filter((bar) => bar.name === 'Claude Account Usage');
    assert.match(claudeBars[1].text, /sync~spin/);  // waiting on the other window, not "unavailable"
    release();
    await settle();
    await settle();
    mock.timers.tick(30_000);
    await settle();
    assert.deepEqual(reads, { codex: 1, claude: 1, antigravity: 1 });
    assert.match(claudeBars[1].text, /^Claude 90%/);
    const refresh = commands.filter(([name]) => name === 'claudeUsage.refresh').at(-1)[1];
    await refresh();
    assert.equal(reads.claude, 2);
  } finally { mock.timers.reset(); }
});
