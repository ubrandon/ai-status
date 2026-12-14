'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

// The usage indicators with another window holding the read: `state.shared` is that window's answer, `state.claimed`
// whether this window may read.
function fixture() {
  const state = { shared: undefined, written: [], claimed: false, bars: [], intervals: [], commands: {} };
  const vscode = {
    StatusBarAlignment: { Right: 2 }, ThemeColor: class {},
    MarkdownString: class { value = ''; appendMarkdown() {} appendText(text) { this.value += text; } },
    Uri: { parse: (value) => value },
    window: { createStatusBarItem: () => { const bar = { show() {}, dispose() {} }; state.bars.push(bar); return bar; } },
    workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }), onDidChangeConfiguration: () => ({ dispose() {} }) },
    commands: { registerCommand: (name, fn) => { state.commands[name] = fn; return { dispose() {} }; }, executeCommand: async () => undefined },
    env: { openExternal: async () => true },
  };
  const file = path.join(__dirname, '../src/usage/extension.js');
  const requireLocal = createRequire(file);
  const shared = requireLocal('./shared');
  const failing = async () => { throw new Error('not here'); };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module, exports: module.exports, console, Date, AbortController,
    setInterval: (fn) => { state.intervals.push(fn); return fn; }, clearInterval() {},
    require: (id) => {
      if (id === 'vscode') return vscode;
      if (id === './shared') return { ...shared, readShared: () => state.shared, writeShared: (id, value) => state.written.push([id, value]), claim: () => (state.claimed ? () => {} : undefined) };
      if (id === './client') return { discover: failing, readUsage: failing };
      if (id === './claude-client') return { discoverClaude: failing, readClaudeUsage: failing };
      if (id === './antigravity-client') return { discoverAntigravity: failing, readAntigravityUsage: failing };
      return requireLocal(id);
    },
  }, { filename: file });
  module.exports.activate({ subscriptions: [] });
  return Object.assign(state, { tick: () => state.intervals.forEach((fn) => fn()) });
}

test('a window waiting on another stops spinning once that window\'s read fails', async () => {
  const app = fixture();
  assert.match(app.bars[0].text, /sync~spin/);
  app.shared = { at: Date.now(), error: 'Codex is not signed in' };
  app.tick();
  assert.doesNotMatch(app.bars[0].text, /sync~spin/);
  assert.match(app.bars[0].text, /unavailable/);
});

test('a click during a refresh in another window waits for its result and explains the shared allowance', async () => {
  const app = fixture();
  await app.commands['codexUsage.refresh']();
  assert.equal(app.written.length, 0);
  const main = { limitId: 'codex', primary: { usedPercent: 0, windowDurationMins: 10080 } };
  app.shared = { at: Date.now(), snapshot: { account: {}, limits: { rateLimits: main, rateLimitsByLimitId: { codex: main } }, updatedAt: Date.now() } };
  app.tick();
  assert.equal(app.bars[0].text, 'Codex (shared) 100%');
  assert.match(app.bars[0].tooltip.value, /Weekly: 100% left/);
  assert.match(app.bars[0].tooltip.value, /no separate Astra/i);
  assert.doesNotMatch(app.bars[0].tooltip.value, /Claude|Antigravity/);
});

test('a failed forced refresh preserves a newer shared snapshot instead of wiping it', async () => {
  const app = fixture();
  app.claimed = true;
  const cached = { account: { email: 'a@b' }, limits: { rateLimits: { primary: { usedPercent: 20, windowDurationMins: 300 } } }, updatedAt: Date.now() };
  app.shared = { at: Date.now() + 1000, snapshot: cached };
  await app.commands['codexUsage.refresh']();
  const last = app.written.filter(([id]) => id === 'codex').at(-1)[1];
  assert.deepEqual(last.snapshot, cached);
  assert.match(last.error, /not here/);
});
