'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { parseStarts, createProcessStarts, createProcessTable, startNow, normalize } = require('../src/sessions/process');
const { isAlive, createReader, endSession, sweepLeftovers } = require('../src/sessions/sessions');

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ai-status-process-'));
const hook = path.join(__dirname, '..', 'hooks', 'session-status.sh');
// A process list as `ps -axo pid=,lstart=` prints it, taken whenever the test says.
const listing = (text) => (done) => done(text);

test('start times are read from ps the same way the hook records them', () => {
  const starts = parseStarts('    1 Sat Nov  1 08:00:00 2026\n  4242 Mon Nov  3 09:15:02 2026\n');
  assert.equal(starts.get(1), 'Sat Nov 1 08:00:00 2026');
  assert.equal(starts.get(4242), 'Mon Nov 3 09:15:02 2026');
  const mine = startNow(process.pid);
  assert.match(mine, /^\w{3} \w{3} \d{1,2} \d\d:\d\d:\d\d \d{4}$/);
  assert.equal(startNow(2 ** 22 + 7), undefined);

  // The hook's own record of this test process (its parent) carries the very start time the extension reads.
  const home = tempDir();
  execFileSync('bash', [hook, 'working'], { input: JSON.stringify({ session_id: 'p1', hook_event_name: 'UserPromptSubmit', cwd: '/x' }), env: { ...process.env, HOME: home } });
  const record = JSON.parse(fs.readFileSync(path.join(home, '.claude/session-status/p1.json'), 'utf8'));
  assert.equal(record.pid, process.pid);
  assert.equal(record.pidStart, mine);
  assert.equal(record.pidName, 'node');
});

test('a reused process number is not the chat\'s process, judged only by a list taken after the chat last wrote', () => {
  let clock = 10_000;
  let text = `${process.pid} Sat Nov 1 08:00:00 2026\n`;
  const startOf = createProcessStarts({ interval: 1000, list: (done) => done(text), now: () => clock });
  const record = { pid: process.pid, pidStart: 'Sat Nov  1 08:00:00 2026', at: 5 };
  assert.equal(isAlive(process.pid, record, startOf), true);
  assert.equal(isAlive(process.pid, { ...record, pidStart: 'Fri Oct 31 07:00:00 2026' }, startOf), false);
  // Written after the last list: that list can't speak for it, so the chat is trusted until the next.
  assert.equal(isAlive(process.pid, { ...record, pidStart: 'Fri Oct 31 07:00:00 2026', at: 20 }, startOf), true);
  // Not in a newer list at all: whatever has the number now started since.
  text = '';
  clock += 1000;
  assert.equal(isAlive(process.pid, { ...record, at: 10.5 }, startOf), false);
  // Records from before start times were kept are judged by the number alone.
  assert.equal(isAlive(process.pid, { pid: process.pid }, startOf), true);
  assert.equal(isAlive(2 ** 22 + 7, record, startOf), false);
});

test('a chat left behind by a crash leaves the list with its files, and End never stops what has its number now', () => {
  const dir = tempDir();
  const write = (name, value) => fs.writeFileSync(path.join(dir, name), typeof value === 'string' ? value : JSON.stringify(value));
  write('gone.json', { id: 'gone', state: 'working', pid: 4242, pidStart: 'Sat Nov 1 08:00:00 2026', at: 900 });
  write('gone.seen', '1');
  write('gone.lock', '');
  write('kept.json', { id: 'kept', state: 'working', pid: 5151, pidStart: 'Sun Nov 2 08:00:00 2026', at: 900 });
  const alive = (pid, record) => pid === 5151 && record.pidStart === 'Sun Nov 2 08:00:00 2026';
  const read = createReader({ dir, projectsDir: path.join(dir, 'none'), hiddenFile: path.join(dir, 'hidden.json'), alive, now: () => 1_000_000 });
  const [kept] = read();
  assert.deepEqual(read().map((session) => session.id), ['kept']);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['kept.json']);
  assert.equal(kept.pidStart, 'Sun Nov 2 08:00:00 2026');

  const killed = [];
  const kill = (pid) => killed.push(pid);
  const live = () => true;
  assert.equal(endSession(kept, { file: path.join(dir, 'hidden.json'), kill, alive: live, startOf: () => 'Mon Nov 3 10:00:00 2026', now: 950_000 }), false);
  assert.deepEqual(killed, []);
  assert.equal(endSession(kept, { file: path.join(dir, 'hidden.json'), kill, alive: live, startOf: () => normalize('Sun Nov  2 08:00:00 2026'), now: 950_000 }), true);
  assert.deepEqual(killed, [5151]);
});

test('leftover locks, seen marks and temporaries go after an hour; a live chat\'s files stay', () => {
  const dir = tempDir();
  const now = Date.now();
  const make = (name, ageMs) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, '');
    fs.utimesSync(file, new Date(now - ageMs), new Date(now - ageMs));
  };
  const hour = 60 * 60 * 1000;
  make('live.json', 2 * hour);
  make('live.lock', 2 * hour);
  make('live.seen', 2 * hour);
  make('live.123.tmp', 2 * hour);
  make('ended.lock', 2 * hour);
  make('ended.seen', 2 * hour);
  make('recent.lock', 10 * 60 * 1000);
  make('recent.seen.tmp', 10 * 60 * 1000);
  sweepLeftovers(dir, now);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['live.json', 'live.lock', 'live.seen', 'recent.lock', 'recent.seen.tmp']);
});

test('a record with no process to check ages out after a day instead of running forever', () => {
  const day = 24 * 60 * 60 * 1000;
  assert.equal(isAlive(0, { at: 1000 }, undefined, 1_000_000 + day - 1000), true);
  assert.equal(isAlive(1, { at: 1000 }, undefined, 1_000_000 + day + 1000), false);
  assert.equal(isAlive(undefined, undefined), true);
});

test('createProcessTable parses start times and commands from one snapshot and deduplicates concurrent polls', () => {
  let calls = 0;
  let clock = 10_000;
  let pendingDone;
  const table = createProcessTable({
    interval: 5000,
    list: (done) => { calls++; pendingDone = done; },
    now: () => clock,
  });
  assert.equal(table.snapshot(), undefined);
  assert.equal(table.startOf(100, 5000), undefined);
  assert.equal(calls, 1, 'second call while pending does not start another ps');
  pendingDone('  100 Mon Oct 12 19:30:00 2026 /x/bin/codex app-server\n');
  assert.equal(table.snapshot().get(100).command, '/x/bin/codex app-server');
  assert.deepEqual(table.startOf(100, 5000), { start: 'Mon Oct 12 19:30:00 2026' });
  assert.equal(table.startOf(100, 10_000), undefined);
});
