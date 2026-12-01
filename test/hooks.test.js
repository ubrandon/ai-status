'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync, execFile } = require('node:child_process');
const { createReader, markSeen, summarize } = require('../src/sessions/sessions');

function hooks() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-progress-hooks-'));
  const script = path.join(__dirname, '../hooks/session-status.sh');
  const dir = path.join(home, '.claude/session-status');
  const base = { session_id: 'root', cwd: '/git/repo', transcript_path: '/test/root.jsonl' };
  const run = (state, data) => {
    const output = execFileSync('bash', [script, state], { input: JSON.stringify({ ...base, ...data }), env: { ...process.env, HOME: home } });
    assert.equal(output.toString(), '');
  };
  const read = () => JSON.parse(fs.readFileSync(path.join(dir, 'root.json'), 'utf8'));
  const child = (id) => ({ id, type: 'subagent', status: 'running' });
  run('working', { hook_event_name: 'UserPromptSubmit' });
  return { home, dir, script, base, run, read, child };
}

test('simultaneous agent starts and stops do not lose counts or resurrect completed agents', async () => {
  const h = hooks();
  const ids = Array.from({ length: 10 }, (_, i) => `child-${i}`);
  async function run(state, data) {
    const child = execFile('bash', [h.script, state], { env: { ...process.env, HOME: h.home } });
    const complete = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => code === 0 ? resolve() : reject(new Error(`exit ${code}`)));
    });
    child.stdin.end(JSON.stringify({ ...h.base, ...data }));
    await complete;
  }
  await Promise.all(ids.map((id) => run('agent-start', { hook_event_name: 'SubagentStart', agent_id: id })));
  assert.equal(h.read().activeAgents, 10);
  h.run('done', { hook_event_name: 'Stop', background_tasks: ids.map(h.child) });
  await Promise.all(ids.map((id) => run('agent-stop', { hook_event_name: 'SubagentStop', agent_id: id, background_tasks: ids.filter((other) => other !== id).map(h.child) })));
  assert.equal(h.read().activeAgents, 0);
  assert.equal(h.read().state, 'done');
});

test('finishing one child never completes a parent that has not stopped', () => {
  const h = hooks();
  h.run('agent-start', { hook_event_name: 'SubagentStart', agent_id: 'a' });
  h.run('agent-stop', { hook_event_name: 'SubagentStop', agent_id: 'a', background_tasks: [] });
  assert.equal(h.read().state, 'working');
  h.run('done', { hook_event_name: 'Stop', background_tasks: [] });
  assert.equal(h.read().state, 'done');
  const completedAt = h.read().completedAt;
  h.run('done', { hook_event_name: 'Stop', background_tasks: [] });
  assert.equal(h.read().completedAt, completedAt);
});

test('shell tasks and scheduled wakeups prevent a completion checkmark', () => {
  const h = hooks();
  h.run('done', { hook_event_name: 'Stop', background_tasks: [{ id: 'shell', type: 'shell', status: 'running', command: 'secret command' }] });
  assert.equal(h.read().state, 'working');
  assert.equal(JSON.stringify(h.read()).includes('secret command'), false);
  h.run('done', { hook_event_name: 'Stop', background_tasks: [], session_crons: [{ id: 'wake', prompt: 'secret prompt' }] });
  assert.equal(h.read().state, 'idle');
  assert.equal(JSON.stringify(h.read()).includes('secret prompt'), false);
  h.run('done', { hook_event_name: 'Stop', background_tasks: [], session_crons: [] });
  assert.equal(h.read().state, 'done');
});

test('an agent resumed after a stop is working again, and waiting is preserved during background work', () => {
  const h = hooks();
  h.run('done', { hook_event_name: 'Stop', background_tasks: [] });
  h.run('agent-stop', { hook_event_name: 'SubagentStop', agent_id: 'a', background_tasks: [] });
  h.run('agent-start', { hook_event_name: 'SubagentStart', agent_id: 'a' });
  assert.equal(h.read().state, 'working');
  h.run('waiting', { hook_event_name: 'Notification', notification_type: 'permission_prompt' });
  h.run('agent-stop', { hook_event_name: 'SubagentStop', agent_id: 'a', background_tasks: [] });
  assert.equal(h.read().state, 'waiting');
});

test('seen updates do not overwrite background status and final completion is unseen again', () => {
  const h = hooks();
  h.run('done', { hook_event_name: 'Stop', background_tasks: [] });
  const reader = createReader({ dir: h.dir, projectsDir: path.join(h.home, 'missing'), hiddenFile: path.join(h.home, 'hidden'), alive: () => true });
  markSeen('root', h.dir);
  assert.equal(summarize(reader()).unseen, 0);
  const seenFile = path.join(h.dir, 'root.seen');
  fs.writeFileSync(seenFile, String(h.read().completedAt));
  h.run('agent-start', { hook_event_name: 'SubagentStart', agent_id: 'a' });
  assert.equal(h.read().state, 'working');
  h.run('agent-stop', { hook_event_name: 'SubagentStop', agent_id: 'a', background_tasks: [] });
  assert.equal(summarize(reader()).unseen, 1);
});

test('hook installation preserves unrelated configuration and is idempotent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hook-install-'));
  const file = path.join(dir, 'settings.json');
  const existing = { theme: 'custom', permissions: { allow: ['test'] }, hooks: { SubagentStart: [{ hooks: [{ type: 'command', command: 'other-hook' }] }], Stop: [{ hooks: [{ type: 'command', command: 'existing-stop' }] }] } };
  fs.writeFileSync(file, JSON.stringify(existing));
  const script = path.join(__dirname, '../hooks/install-status-hooks.py');
  execFileSync('python3', [script, '--settings', file]);
  const after = fs.readFileSync(file, 'utf8');
  const data = JSON.parse(after);
  assert.deepEqual(data.permissions, existing.permissions);
  assert.equal(data.theme, existing.theme);
  assert.deepEqual(data.hooks.Stop[0], existing.hooks.Stop[0]);
  assert.equal(data.hooks.Stop.length, 2);
  assert.equal(Object.keys(data.hooks).length, 11);
  assert.equal(data.hooks.PostToolUse[0].matcher, '*');
  assert.deepEqual(data.hooks.SubagentStart[0], existing.hooks.SubagentStart[0]);
  assert.equal(data.hooks.SubagentStart.length, 2);
  assert.equal(data.hooks.SubagentStop.length, 1);
  assert.equal(data.hooks.StopFailure.length, 1);
  execFileSync('python3', [script, '--settings', file]);
  assert.equal(fs.readFileSync(file, 'utf8'), after);
});
