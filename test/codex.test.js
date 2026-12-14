'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCodexReader, parseRollout, readLine, markCodexSeen, markManyCodexSeen } = require('../src/sessions/codex');
const { summarize, hideSession } = require('../src/sessions/sessions');

const line = (entry) => JSON.stringify(entry);
const meta = (id, source = 'vscode', cwd = '/git/repo') => line({ timestamp: '2026-10-12T19:00:00Z', type: 'session_meta', payload: { id, cwd, source } });
const event = (type, timestamp, extra = {}) => line({ timestamp, type: 'event_msg', payload: { type, ...extra } });
const now = Date.parse('2026-10-12T20:00:00Z');

function codexHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-status-'));
  fs.mkdirSync(path.join(dir, 'sessions', '2026', '10', '12'), { recursive: true });
  return dir;
}

function writeRollout(dir, name, lines, day = '12') {
  const folder = path.join(dir, 'sessions', '2026', '10', day);
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, `rollout-${name}.jsonl`);
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

function reader(dir, options = {}) {
  return createCodexReader({ codexDir: dir, hiddenFile: path.join(dir, 'hidden.json'), seenFile: path.join(dir, 'seen.json'), running: () => true, now: () => now, ...options });
}

test('the latest turn event sets the state', () => {
  assert.equal(parseRollout([event('task_started', '2026-10-12T19:00:00Z')].join('\n')).turn, 'working');
  assert.equal(parseRollout([event('task_started', '2026-10-12T19:00:00Z'), event('task_complete', '2026-10-12T19:01:00Z')].join('\n')).turn, 'done');
  assert.equal(parseRollout([event('task_started', '2026-10-12T19:00:00Z'), event('turn_aborted', '2026-10-12T19:01:00Z')].join('\n')).turn, 'idle');
});

test('chats list with their thread names, and subagent rollouts are left out', () => {
  const dir = codexHome();
  writeRollout(dir, 'a', [meta('a'), event('task_started', '2026-10-12T19:50:00Z'), event('user_message', '2026-10-12T19:50:01Z', { message: 'fix the bug\nplease' })]);
  writeRollout(dir, 'b', [meta('b'), event('user_message', '2026-10-12T19:00:00Z', { message: 'plan the release' }), event('task_complete', '2026-10-12T19:10:00Z')]);
  writeRollout(dir, 'g', [meta('g', { subagent: { other: 'guardian' } }), event('task_started', '2026-10-12T19:55:00Z')]);
  fs.writeFileSync(path.join(dir, 'session_index.jsonl'), [line({ id: 'b', thread_name: 'Plan the release' }), line({ id: 'g', thread_name: 'Guardian review' })].join('\n'));

  const sessions = reader(dir)();

  assert.deepEqual(sessions.map(({ id, kind, state, title, repo }) => ({ id, kind, state, title, repo })).sort((x, y) => x.id.localeCompare(y.id)), [
    { id: 'a', kind: 'codex', state: 'working', title: 'fix the bug', repo: 'repo' },
    { id: 'b', kind: 'codex', state: 'done', title: 'Plan the release', repo: 'repo' },
  ]);
});

test('a turn started long before the tail is still found', () => {
  const dir = codexHome();
  const output = event('item_completed', '2026-10-12T19:40:00Z', { text: 'x'.repeat(400_000) });
  writeRollout(dir, 'long', [meta('long'), event('user_message', '2026-10-12T19:00:00Z', { message: 'go' }), event('task_started', '2026-10-12T19:00:01Z'), ...Array(30).fill(output)]);

  const [session] = reader(dir)();

  assert.equal(session.state, 'working');
  assert.equal(session.title, 'go');
});

test('a completion split at the start of the last 256 KiB counts as finished', () => {
  const dir = codexHome();
  const done = event('task_complete', '2026-10-12T19:10:00Z');
  const padding = ' '.repeat(256 * 1024 - done.length + 18);
  writeRollout(dir, 'split', [meta('split'), event('user_message', '2026-10-12T19:00:00Z', { message: 'go' }),
    event('task_started', '2026-10-12T19:00:01Z'), done, padding]);
  assert.equal(reader(dir)()[0].state, 'done');
});

test('a growing rollout is read from where the last read stopped', () => {
  const dir = codexHome();
  const file = writeRollout(dir, 'a', [meta('a'), event('user_message', '2026-10-12T19:00:00Z', { message: 'go' }), event('task_started', '2026-10-12T19:00:01Z')]);
  const read = reader(dir);
  assert.equal(read()[0].state, 'working');

  fs.appendFileSync(file, event('task_complete', '2026-10-12T19:30:00Z').slice(0, 30));
  assert.equal(read()[0].state, 'working', 'half a line is left for the next read');

  fs.appendFileSync(file, event('task_complete', '2026-10-12T19:30:00Z').slice(30) + '\n');
  const [session] = read();
  assert.equal(session.state, 'done');
  assert.equal(session.updatedAt, Date.parse('2026-10-12T19:30:00Z'));
});

test('a rollout first seen empty or with half its opening line is listed once that line is whole', () => {
  const dir = codexHome();
  const file = writeRollout(dir, 'a', []);
  fs.writeFileSync(file, '');
  const read = reader(dir);
  assert.equal(read().length, 0);

  fs.appendFileSync(file, meta('a').slice(0, 20));
  assert.equal(read().length, 0);

  fs.appendFileSync(file, meta('a').slice(20) + '\n' + event('user_message', '2026-10-12T19:00:00Z', { message: 'go' }) + '\n');
  assert.deepEqual(read().map(({ id, title }) => ({ id, title })), [{ id: 'a', title: 'go' }]);
});

test('chats started days ago but active today are listed, old ones are not', () => {
  const dir = codexHome();
  const old = writeRollout(dir, 'old', [meta('old'), event('user_message', '2026-10-10T10:00:00Z', { message: 'old' }), event('task_complete', '2026-10-10T10:05:00Z')], '10');
  fs.utimesSync(old, new Date('2026-10-10T10:05:00Z'), new Date('2026-10-10T10:05:00Z'));
  writeRollout(dir, 'carried', [meta('carried'), event('user_message', '2026-10-10T10:00:00Z', { message: 'carried on' }), event('task_complete', '2026-10-12T19:45:00Z')], '10');

  assert.deepEqual(reader(dir)().map((session) => session.id), ['carried']);
});

test('finished chats count until seen, hidden ones wait for newer activity, and nothing runs with Codex closed', () => {
  const dir = codexHome();
  const file = writeRollout(dir, 'a', [meta('a'), event('user_message', '2026-10-12T19:00:00Z', { message: 'go' }), event('task_complete', '2026-10-12T19:10:00Z')]);
  const read = reader(dir);

  assert.equal(summarize(read()).unseen, 1);
  markCodexSeen('a', path.join(dir, 'seen.json'), now);
  assert.equal(summarize(read()).unseen, 0);

  hideSession('a', path.join(dir, 'hidden.json'), now);
  assert.deepEqual(read(), []);
  fs.appendFileSync(file, event('task_started', '2026-10-12T20:00:01Z') + '\n');
  assert.equal(read()[0].state, 'working');

  assert.equal(reader(dir, { running: () => false })()[0].state, 'closed');
});

test('each kind, state and theme has its own icon, and only a working chat\'s badge moves', () => {
  const { chatIcon, writeIcons, STATES } = require('../src/sessions/icons');
  const files = writeIcons(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-icons-')), 'icons'));

  assert.equal(Object.keys(files).length, 3 * STATES.length);
  for (const { light, dark } of Object.values(files)) assert.ok(fs.readFileSync(light, 'utf8').startsWith('<svg') && fs.existsSync(dark));
  assert.notEqual(chatIcon('claude', 'done', 'dark'), chatIcon('codex', 'done', 'dark'));
  assert.notEqual(chatIcon('codex', 'done', 'light'), chatIcon('codex', 'done', 'dark'));
  assert.deepEqual(STATES.filter((state) => chatIcon('codex', state, 'dark').includes('animate')), ['working']);
});

test('a parent completion waits for every linked descendant and uses the last completion time', () => {
  const dir = codexHome();
  const source = (parent) => ({ subagent: { thread_spawn: { parent_thread_id: parent, depth: 1 } } });
  writeRollout(dir, 'root', [meta('root'), event('user_message', '2026-10-12T19:00:00Z', { message: 'go' }), event('task_complete', '2026-10-12T19:10:00Z')]);
  writeRollout(dir, 'child', [meta('child', source('root')), event('task_complete', '2026-10-12T19:11:00Z')]);
  const leaf = writeRollout(dir, 'leaf', [meta('leaf', source('child')), event('task_started', '2026-10-12T19:09:00Z')]);
  const read = reader(dir);
  assert.deepEqual(read().map((s) => [s.id, s.state]), [['root', 'working']]);
  assert.equal(summarize(read()).unseen, 0);
  markCodexSeen('root', path.join(dir, 'seen.json'), Date.parse('2026-10-12T19:15:00Z'));
  fs.appendFileSync(leaf, event('task_complete', '2026-10-12T19:20:00Z') + '\n');
  const [done] = read();
  assert.equal(done.state, 'done');
  assert.equal(done.completedAt, Date.parse('2026-10-12T19:20:00Z'));
  assert.equal(summarize([done]).unseen, 1);
});

test('a child finishing cannot complete a parent that is still working', () => {
  const dir = codexHome();
  writeRollout(dir, 'root', [meta('root'), event('user_message', '2026-10-12T19:00:00Z', { message: 'go' }), event('task_started', '2026-10-12T19:00:00Z')]);
  writeRollout(dir, 'child', [meta('child', { subagent: { thread_spawn: { parent_thread_id: 'root' } } }), event('task_complete', '2026-10-12T19:10:00Z')]);
  assert.equal(reader(dir)()[0].state, 'working');
});

test('silent children older than a day still prevent the parent completion checkmark', () => {
  const dir = codexHome();
  writeRollout(dir, 'root', [meta('root'), event('user_message', '2026-10-12T19:00:00Z', { message: 'go' }), event('task_complete', '2026-10-12T19:10:00Z')]);
  const file = writeRollout(dir, 'child', [meta('child', { subagent: { thread_spawn: { parent_thread_id: 'root' } } }), event('task_started', '2026-10-10T19:00:00Z')], '10');
  fs.utimesSync(file, new Date('2026-10-10T19:00:00Z'), new Date('2026-10-10T19:00:00Z'));
  assert.equal(reader(dir)()[0].state, 'working');
});

test('a child with a partial completion remains running and an unrelated child cannot affect another root', () => {
  const dir = codexHome();
  for (const id of ['one', 'two']) writeRollout(dir, id, [meta(id), event('user_message', '2026-10-12T19:00:00Z', { message: 'go' }), event('task_complete', '2026-10-12T19:10:00Z')]);
  const file = writeRollout(dir, 'child', [meta('child', { subagent: { thread_spawn: { parent_thread_id: 'one' } } }), event('task_started', '2026-10-12T19:00:00Z')]);
  const read = reader(dir);
  assert.equal(read().find((s) => s.id === 'one').state, 'working');
  const end = event('task_complete', '2026-10-12T19:20:00Z');
  fs.appendFileSync(file, end.slice(0, 45));
  assert.equal(read().find((s) => s.id === 'one').state, 'working');
  assert.equal(read().find((s) => s.id === 'two').state, 'done');
  fs.appendFileSync(file, end.slice(45) + '\n');
  assert.equal(read().find((s) => s.id === 'one').state, 'done');
});

test('a child aborted after the parent reply does not manufacture a completed checkmark', () => {
  const dir = codexHome();
  const root = writeRollout(dir, 'root', [meta('root'), event('user_message', '2026-10-12T19:00:00Z', { message: 'go' }), event('task_complete', '2026-10-12T19:10:00Z')]);
  writeRollout(dir, 'child', [meta('child', { subagent: { thread_spawn: { parent_thread_id: 'root' } } }), event('turn_aborted', '2026-10-12T19:20:00Z')]);
  const read = reader(dir);
  assert.equal(read()[0].state, 'idle');
  assert.equal(summarize(read()).unseen, 0);
  fs.appendFileSync(root, event('task_complete', '2026-10-12T19:30:00Z') + '\n');
  assert.equal(read()[0].state, 'done');
});

test('a turn begun before every running Codex server started was cut off, and the usage reader is not a server', () => {
  const { serverStarts } = require('../src/sessions/codex');
  const ps = [
    '  100 Mon Oct 12 19:30:00 2026 /x/bin/codex -c features.code_mode_host=true app-server --analytics-default-enabled',
    '  200 Mon Oct 12 19:50:00 2026 /x/bin/codex -s read-only -a never app-server',
    '  300 Mon Oct 12 18:00:00 2026 pgrep -f codex.* app-server',
  ].join('\n');
  assert.deepEqual(serverStarts(ps, 200), [new Date(2026, 9, 12, 19, 30).getTime()]);
  assert.equal(serverStarts(ps).length, 2);

  const dir = codexHome();
  writeRollout(dir, 'lost', [meta('lost'), event('user_message', '2026-10-12T19:00:00Z', { message: 'go' }), event('task_started', '2026-10-12T19:00:00Z')]);
  writeRollout(dir, 'root', [meta('root'), event('user_message', '2026-10-12T19:40:00Z', { message: 'go' }), event('task_complete', '2026-10-12T19:45:00Z')]);
  writeRollout(dir, 'child', [meta('child', { subagent: { thread_spawn: { parent_thread_id: 'root' } } }), event('task_started', '2026-10-12T19:00:00Z')]);
  const running = Object.assign(() => true, { oldest: () => Date.parse('2026-10-12T19:30:00Z') });
  const states = Object.fromEntries(reader(dir, { running })().map((s) => [s.id, s.state]));
  assert.deepEqual(states, { lost: 'idle', root: 'done' });
  running.oldest = () => Date.parse('2026-10-12T18:00:00Z');
  assert.deepEqual(Object.fromEntries(reader(dir, { running })().map((s) => [s.id, s.state])), { lost: 'working', root: 'working' });
});

test('an ended chat at work stays off the list until its next prompt', () => {
  const dir = codexHome();
  const file = writeRollout(dir, 'a', [meta('a'), event('user_message', '2026-10-12T19:00:00Z', { message: 'go' }), event('task_started', '2026-10-12T19:00:00Z')]);
  const read = reader(dir);
  assert.equal(read()[0].state, 'working');
  hideSession('a', path.join(dir, 'hidden.json'), Date.parse('2026-10-12T19:05:00Z'));
  fs.appendFileSync(file, event('agent_message', '2026-10-12T19:06:00Z') + '\n' + event('task_complete', '2026-10-12T19:07:00Z') + '\n');
  assert.deepEqual(read(), []);
  fs.appendFileSync(file, event('user_message', '2026-10-12T19:08:00Z', { message: 'more' }) + '\n');
  assert.equal(read().length, 1);
});

test('long turns without trailing newline, quoted markers in output, hidden completion staying hidden, and batch seen', () => {
  const dir = codexHome();
  // Quoted marker in tool output after real task_started, plus missing trailing newline at EOF.
  const quoted = line({ timestamp: '2026-10-12T19:01:00Z', type: 'response_item', payload: { type: 'message', text: '"type":"event_msg","payload":{"type":"task_complete"' + 'x'.repeat(300_000) } });
  const file = path.join(dir, 'sessions', '2026', '10', '12', 'rollout-quoted.jsonl');
  fs.writeFileSync(file, [
    meta('q'),
    event('user_message', '2026-10-12T19:00:00Z', { message: 'start' }),
    event('task_started', '2026-10-12T19:00:01Z'),
    quoted,
  ].join('\n'));
  const read = reader(dir);
  assert.equal(read()[0].state, 'working');

  // Hide after reload while turn start was outside the tail; completing it must keep it hidden.
  hideSession('q', path.join(dir, 'hidden.json'), Date.parse('2026-10-12T19:02:00Z'));
  fs.appendFileSync(file, '\n' + event('task_complete', '2026-10-12T19:03:00Z'));
  assert.deepEqual(read(), []);

  // readLine near EOF without trailing newline must not pad with NUL bytes.
  const noNewline = path.join(dir, 'sessions', '2026', '10', '12', 'rollout-eof.jsonl');
  const lastEvent = event('task_started', '2026-10-12T19:05:00Z');
  fs.writeFileSync(noNewline, [meta('e'), lastEvent].join('\n'));
  const pos = fs.statSync(noNewline).size - Math.floor(lastEvent.length / 2);
  assert.equal(parseRollout(readLine(noNewline, pos)).turn, 'working');

  const seenFile = path.join(dir, 'nested', 'seen.json');
  markCodexSeen('a', seenFile, 1000);
  markManyCodexSeen(['b', 'c'], seenFile, 2000);
  assert.deepEqual(JSON.parse(fs.readFileSync(seenFile, 'utf8')), { a: 1000, b: 2000, c: 2000 });
});

test('writeIcons leaves unchanged SVGs untouched on subsequent calls', () => {
  const { writeIcons } = require('../src/sessions/icons');
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-icons-mtime-')), 'icons');
  const files = writeIcons(dir);
  const sample = files['claude-done'].dark;
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(sample, past, past);
  const before = fs.statSync(sample).mtimeMs;
  writeIcons(dir);
  assert.equal(fs.statSync(sample).mtimeMs, before);
});
