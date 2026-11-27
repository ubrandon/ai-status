'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const hook = path.join(__dirname, '..', 'hooks', 'session-status.sh');

function chat() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-status-hook-speed-'));
  const file = path.join(home, '.claude/session-status/s1.json');
  const base = { session_id: 's1', cwd: '/x/repo', transcript_path: '/x/t.jsonl' };
  // Compact, as Claude sends it, so the fast path can see the event's name.
  const run = (state, data) => execFileSync('bash', [hook, state], { input: JSON.stringify({ ...base, ...data }), env: { ...process.env, HOME: home } }).toString();
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const write = (record) => fs.writeFileSync(file, JSON.stringify(record));
  return { file, run, read, write };
}

test('a finished tool call in a working chat leaves its record untouched, without starting Python', () => {
  const c = chat();
  c.run('working', { hook_event_name: 'UserPromptSubmit' });
  const before = fs.readFileSync(c.file, 'utf8');
  // A fake process number the Python path would replace on a prompt: the fast path never looks it up.
  c.write({ ...JSON.parse(before), pid: 99999 });
  const kept = fs.readFileSync(c.file, 'utf8');
  for (let i = 0; i < 3; i++) assert.equal(c.run('working', { hook_event_name: 'PostToolUse', tool_name: 'Bash' }), '');
  assert.equal(fs.readFileSync(c.file, 'utf8'), kept);
});

test('a tool call still changes what it must: back to work after a question, a subagent\'s activity, an old record', () => {
  const c = chat();
  c.run('working', { hook_event_name: 'UserPromptSubmit' });
  c.run('waiting', { hook_event_name: 'Notification', notification_type: 'permission_prompt' });
  assert.equal(c.read().state, 'waiting');
  c.run('working', { hook_event_name: 'PostToolUse' });
  assert.equal(c.read().state, 'working');

  // A subagent's call is counted, and keeps the chat's recorded process rather than finding its own.
  c.write({ ...c.read(), pid: 99999, pidStart: 'Sat Nov 1 08:00:00 2026' });
  c.run('working', { hook_event_name: 'PostToolUse', agent_id: 'helper' });
  assert.equal(c.read().activeAgents, 1);
  assert.equal(c.read().pid, 99999);

  // A prompt finds the process again.
  c.run('working', { hook_event_name: 'UserPromptSubmit' });
  assert.equal(c.read().pid, process.pid);

  // A record written before start times were kept has its process found on the next call.
  const { pidStart, ...old } = c.read();
  c.write({ ...old, agents: {}, activeAgents: 0, backgroundCount: 0 });
  c.run('working', { hook_event_name: 'PostToolUse' });
  assert.ok(c.read().pidStart);
});

test('ending a chat removes its seen mark with its record', () => {
  const c = chat();
  c.run('working', { hook_event_name: 'UserPromptSubmit' });
  const seen = c.file.replace(/\.json$/, '.seen');
  fs.writeFileSync(seen, '1');
  c.run('ended', {});
  assert.equal(fs.existsSync(c.file), false);
  assert.equal(fs.existsSync(seen), false);
});

test('a large tool result, and text outside ASCII, are read the same', () => {
  const c = chat();
  c.run('working', { hook_event_name: 'UserPromptSubmit', prompt: 'café ☕ 日本語' });
  assert.equal(c.read().state, 'working');
  const kept = fs.readFileSync(c.file, 'utf8');
  // The fast path: nothing changes, however big the result.
  c.run('working', { hook_event_name: 'PostToolUse', tool_response: { file: 'é'.repeat(500000) } });
  assert.equal(fs.readFileSync(c.file, 'utf8'), kept);
  // The Python path: a question, then a big result, puts the chat back to work.
  c.run('waiting', { hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Allow “rm”?' });
  assert.equal(c.read().state, 'waiting');
  c.run('working', { hook_event_name: 'PostToolUse', tool_response: { file: 'é'.repeat(500000) } });
  assert.equal(c.read().state, 'working');
});
