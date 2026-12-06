'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const {
  createAntigravityReader,
  createSharedAntigravityWatch,
  hasWaitingSteps,
  parseWorkspaceCwd,
  parseTimestamp,
  markAntigravitySeen,
  markManyAntigravitySeen,
} = require('../src/sessions/antigravity');
const { sharedProcessTable } = require('../src/sessions/process');
const { hideSession, isUnseen } = require('../src/sessions/sessions');
const { STATES, writeIcons } = require('../src/sessions/icons');

function makeTemp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ai-status-ag-'));
}

function createSummaryDb(dir, rows = []) {
  const dbFile = path.join(dir, 'conversation_summaries.db');
  const db = new DatabaseSync(dbFile);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      title text NOT NULL DEFAULT "",
      preview text NOT NULL DEFAULT "",
      step_count integer NOT NULL DEFAULT 0,
      last_modified_time datetime NOT NULL,
      workspace_uris text NOT NULL,
      status text NOT NULL DEFAULT "",
      source text NOT NULL DEFAULT "",
      project_id text NOT NULL DEFAULT "",
      agent_name text NOT NULL DEFAULT "",
      parent_conversation_id text NOT NULL DEFAULT "",
      nesting_depth integer NOT NULL DEFAULT 0,
      not_fully_idle numeric NOT NULL DEFAULT 0,
      killed numeric NOT NULL DEFAULT 0,
      last_user_input_time datetime NOT NULL,
      raw_summary blob
    );
  `);
  const insert = db.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, title, preview, step_count, last_modified_time,
      workspace_uris, status, parent_conversation_id, nesting_depth,
      not_fully_idle, killed, last_user_input_time, raw_summary
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of rows) {
    insert.run(
      row.id,
      row.title ?? '',
      row.preview ?? '',
      row.stepCount ?? 5,
      row.modified ?? '2026-11-19 03:00:00.000000+00:00',
      JSON.stringify(row.uris ?? ['file:///Users/test/repo']),
      row.status ?? 'CASCADE_RUN_STATUS_IDLE',
      row.parentId ?? '',
      row.nestingDepth ?? 0,
      row.notFullyIdle ? 1 : 0,
      row.killed ? 1 : 0,
      row.userInput ?? '2026-11-19 02:59:00.000000+00:00',
      row.rawSummary ?? null,
    );
  }
  db.close();
  return dbFile;
}

// Encodes a minimal protobuf message containing field 8 (wire type 2 = 0x42) with payload.
function waitingProto() {
  return Buffer.from([0x0a, 0x02, 0x68, 0x69, 0x42, 0x03, 0x08, 0x01, 0x10]);
}

function nonWaitingProto() {
  // Field 1 (title="hi"), field 5 (status=2), field 21 (not_fully_idle=1)
  return Buffer.from([0x0a, 0x02, 0x68, 0x69, 0x28, 0x02, 0xa8, 0x01, 0x01]);
}

test('parses waiting_steps protobuf field, workspace URIs, and UTC timestamps', () => {
  assert.equal(hasWaitingSteps(waitingProto()), true);
  assert.equal(hasWaitingSteps(nonWaitingProto()), false);
  assert.equal(hasWaitingSteps(null), false);
  assert.equal(parseWorkspaceCwd('["file:///Users/test/my%20repo"]'), '/Users/test/my repo');
  assert.equal(parseWorkspaceCwd('[]'), '');
  assert.equal(parseTimestamp('2026-11-19 03:09:59.228806+00:00'), Date.parse('2026-11-19T03:09:59.228806+00:00'));
});

test('reads Antigravity conversations from SQLite, maps states, and rolls up subagents', () => {
  const dir = makeTemp();
  const now = Date.parse('2026-11-19T03:10:00Z');
  createSummaryDb(dir, [
    { id: 'c-run', title: 'Working chat', status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: true, modified: '2026-11-19 03:09:00+00:00' },
    { id: 'c-wait', title: 'Needs approval', status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: true, rawSummary: waitingProto(), modified: '2026-11-19 03:08:00+00:00' },
    { id: 'c-done', title: 'Finished chat', status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 10, modified: '2026-11-19 03:05:00+00:00' },
    { id: 'c-killed', title: 'Stopped chat', status: 'CASCADE_RUN_STATUS_IDLE', killed: true, stepCount: 4, modified: '2026-11-19 03:04:00+00:00' },
    { id: 'c-parent', title: 'Parent with child', status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 8, modified: '2026-11-19 03:01:00+00:00' },
    { id: 'c-child', title: 'Child task', parentId: 'c-parent', nestingDepth: 1, status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: true, modified: '2026-11-19 03:09:30+00:00' },
    { id: 'c-old', title: 'Old chat', status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 5, modified: '2026-11-15 00:00:00+00:00', userInput: '2026-11-15 00:00:00+00:00' },
    { id: 'c-empty', title: '', preview: '', status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 0, modified: '2026-11-19 03:09:00+00:00' },
  ]);
  fs.mkdirSync(path.join(dir, 'conversations'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'conversations', 'c-done.db'), Buffer.alloc(420_000));

  const read = createAntigravityReader({
    dir,
    hiddenFile: path.join(dir, 'hidden.json'),
    seenFile: path.join(dir, 'seen.json'),
    running: () => true,
    now: () => now,
  });

  const sessions = read();
  const byId = Object.fromEntries(sessions.map((s) => [s.id, s]));
  assert.deepEqual(Object.keys(byId).sort(), ['c-done', 'c-killed', 'c-parent', 'c-run', 'c-wait']);
  assert.equal(byId['c-run'].state, 'working');
  assert.equal(byId['c-run'].kind, 'antigravity');
  assert.equal(byId['c-run'].cwd, '/Users/test/repo');
  assert.equal(byId['c-wait'].state, 'waiting');
  assert.equal(byId['c-done'].state, 'done');
  assert.equal(byId['c-done'].size, 400_000);
  assert.equal(isUnseen(byId['c-done']), true);
  assert.equal(byId['c-killed'].state, 'idle');
  assert.equal(byId['c-parent'].state, 'working');
  assert.equal(byId['c-parent'].activeAgents, 1);
  assert.equal(byId['c-parent'].updatedAt, Date.parse('2026-11-19T03:09:30Z'));
});

test('Antigravity seen, hidden, and closed states work like Codex', () => {
  const dir = makeTemp();
  const now = Date.parse('2026-11-19T03:10:00Z');
  const hiddenFile = path.join(dir, 'hidden.json');
  const seenFile = path.join(dir, 'seen.json');
  createSummaryDb(dir, [
    { id: 'c1', title: 'Done chat', status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 5, modified: '2026-11-19 03:05:00+00:00' },
  ]);

  let live = true;
  const read = createAntigravityReader({ dir, hiddenFile, seenFile, running: () => live, now: () => now });
  assert.equal(isUnseen(read()[0]), true);

  markAntigravitySeen('c1', seenFile, now);
  assert.equal(isUnseen(read()[0]), false);

  live = false;
  assert.equal(read()[0].state, 'closed');

  live = true;
  hideSession('c1', hiddenFile, now);
  assert.deepEqual(read(), []);
});

test('icons include Antigravity for every state and theme', () => {
  const dir = makeTemp();
  const icons = writeIcons(dir);
  for (const state of STATES) {
    const entry = icons[`antigravity-${state}`];
    assert.ok(entry?.light && entry?.dark, `missing antigravity-${state}`);
    const svg = fs.readFileSync(entry.dark, 'utf8');
    assert.match(svg, /<svg/);
    assert.match(svg, /#669DF6/);
    assert.equal(svg.includes('animateTransform'), state === 'working');
  }
});

test('Antigravity reader caches parsed DB state across unchanged ticks and rejects oversized varints', () => {
  const dir = makeTemp();
  const now = Date.parse('2026-11-19T03:10:00Z');
  const hiddenFile = path.join(dir, 'hidden.json');
  const seenFile = path.join(dir, 'seen.json');
  createSummaryDb(dir, [
    { id: 'c1', title: 'One', status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 5, modified: '2026-11-19 03:05:00+00:00' },
    { id: 'c2', title: 'Two', status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 5, modified: '2026-11-19 03:05:00+00:00' },
  ]);
  let reads = 0;
  const orig = require('../src/sessions/antigravity');
  const read = orig.createAntigravityReader({
    dir,
    hiddenFile,
    seenFile,
    running: () => true,
    readRows: (dbFile) => {
      reads++;
      const db = new DatabaseSync(dbFile, { readOnly: true });
      try { return db.prepare('SELECT * FROM conversation_summaries').all(); } finally { db.close(); }
    },
    now: () => now,
  });
  assert.equal(read().length, 2);
  assert.equal(read().length, 2);
  assert.equal(reads, 1);

  markManyAntigravitySeen(['c1', 'c2'], seenFile, now);
  assert.equal(read().filter((s) => isUnseen(s)).length, 0);
  assert.equal(reads, 1);

  // Oversized 6-byte varint tag must return false instead of looping/wrapping shift.
  assert.equal(hasWaitingSteps(Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x01])), false);
});

function createConversationDb(dir, id, steps = []) {
  const convDir = path.join(dir, 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  const dbFile = path.join(convDir, `${id}.db`);
  const db = new DatabaseSync(dbFile);
  db.exec('CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0);');
  const insert = db.prepare('INSERT INTO steps (idx, step_type, status) VALUES (?, ?, ?)');
  for (const step of steps) insert.run(step.idx, step.type ?? 132, step.status);
  db.close();
  return dbFile;
}

test('live conversation DB overrides stale idle summary while steps run and avoids spurious WAL unseen bumps', () => {
  const dir = makeTemp();
  const baseTime = Date.parse('2026-11-19T03:05:00Z');
  const now = Date.parse('2026-11-19T03:10:00Z');
  const hiddenFile = path.join(dir, 'hidden.json');
  const seenFile = path.join(dir, 'seen.json');
  createSummaryDb(dir, [
    { id: 'c-live', title: 'Clobbered active chat', status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: false, stepCount: 10, modified: '2026-11-19 03:05:00+00:00' },
  ]);
  const convDb = createConversationDb(dir, 'c-live', [
    ...Array.from({ length: 14 }, (_, idx) => ({ idx, status: 3 })),
    { idx: 14, status: 2 },
  ]);
  const t1 = new Date(baseTime + 60_000);
  fs.utimesSync(convDb, t1, t1);

  const read = createAntigravityReader({ dir, hiddenFile, seenFile, running: () => true, now: () => now });
  let [session] = read();
  assert.equal(session.state, 'working');
  assert.equal(session.updatedAt, t1.getTime());

  // Step finishes -> transitions to done (unseen) with updated completedAt.
  const db = new DatabaseSync(convDb);
  db.exec('UPDATE steps SET status = 3 WHERE idx = 14');
  db.close();
  const t2 = new Date(baseTime + 120_000);
  fs.utimesSync(convDb, t2, t2);

  [session] = read();
  assert.equal(session.state, 'done');
  assert.equal(session.completedAt, t2.getTime());
  assert.equal(isUnseen(session), true);

  markAntigravitySeen('c-live', seenFile, t2.getTime());
  [session] = read();
  assert.equal(isUnseen(session), false);

  // Subsequent mtime change with identical step_count and active_steps = 0 (WAL checkpoint) must NOT mark seen chat unseen.
  const t3 = new Date(baseTime + 180_000);
  fs.utimesSync(convDb, t3, t3);
  [session] = read();
  assert.equal(session.state, 'done');
  assert.equal(session.completedAt, t2.getTime());
  assert.equal(isUnseen(session), false);
});

test('parseTimestamp normalizes pre-epoch timestamps to 0 so unhidden chats stay visible', () => {
  assert.equal(parseTimestamp('0001-01-01 00:00:00+00:00'), 0);
  assert.equal(parseTimestamp(-62135596800000), 0);

  const dir = makeTemp();
  const now = Date.parse('2026-11-19T03:10:00Z');
  createSummaryDb(dir, [
    { id: 'c-zero', title: 'Subagent-less zero input time', status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 5, modified: '2026-11-19 03:05:00+00:00', userInput: '0001-01-01 00:00:00+00:00' },
  ]);
  const read = createAntigravityReader({
    dir,
    hiddenFile: path.join(dir, 'hidden.json'),
    seenFile: path.join(dir, 'seen.json'),
    running: () => true,
    now: () => now,
  });
  const sessions = read();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].id, 'c-zero');
});

test('createSharedAntigravityWatch detects agy --hub in sharedProcessTable and ignores helper processes', () => {
  const origSnapshot = sharedProcessTable.snapshot;
  let table;
  sharedProcessTable.snapshot = () => table;
  try {
    const watch = createSharedAntigravityWatch(() => 999);
    assert.equal(watch(), true, 'returns true before first snapshot');

    table = new Map([
      [100, { pid: 100, command: '/Users/test/.gemini/bin/agy mic-serve --addr 127.0.0.1:0' }],
      [101, { pid: 101, command: '/Users/test/.gemini/bin/agy usage --json' }],
      [999, { pid: 999, command: '/Users/test/.gemini/bin/agy --hub --hub-port=12345' }],
    ]);
    assert.equal(watch(), false);

    table.set(200, { pid: 200, command: '/Users/test/.gemini/bin/agy --hub --hub-port=61040 --app_data_dir=antigravity' });
    assert.equal(watch(), true);
  } finally {
    sharedProcessTable.snapshot = origSnapshot;
  }
});

test('an older copy of a chat written over a newer one is passed over, so the chat neither steps back nor leaves the list', () => {
  const dir = makeTemp();
  const now = Date.parse('2026-11-19T03:10:00Z');
  const row = (fields) => ({
    conversation_id: 'c-day', title: 'Carried on today', preview: '', killed: 0, not_fully_idle: 0,
    workspace_uris: '["file:///Users/test/repo"]', parent_conversation_id: '', nesting_depth: 0, raw_summary: null, ...fields,
  });
  const today = row({ status: 'CASCADE_RUN_STATUS_IDLE', step_count: 184, last_modified_time: '2026-11-19 03:05:00+00:00', last_user_input_time: '2026-11-19 03:00:00+00:00' });
  const yesterday = row({ status: 'CASCADE_RUN_STATUS_RUNNING', not_fully_idle: 1, step_count: 170, last_modified_time: '2026-11-17 20:34:00+00:00', last_user_input_time: '2026-11-17 20:20:00+00:00' });
  const behind = row({ status: 'CASCADE_RUN_STATUS_RUNNING', not_fully_idle: 1, step_count: 180, last_modified_time: '2026-11-19 03:05:00+00:00', last_user_input_time: '2026-11-19 03:00:00+00:00' });
  const later = row({ status: 'CASCADE_RUN_STATUS_RUNNING', not_fully_idle: 1, step_count: 150, last_modified_time: '2026-11-19 03:09:00+00:00', last_user_input_time: '2026-11-19 03:08:00+00:00' });
  let rows = [today];
  const dbFile = path.join(dir, 'conversation_summaries.db');
  const write = (next) => { rows = next; fs.writeFileSync(dbFile, String(Math.random())); };
  write([today]);
  const read = createAntigravityReader({ dir, hiddenFile: path.join(dir, 'hidden.json'), seenFile: path.join(dir, 'seen.json'), running: () => true, readRows: () => rows, now: () => now });
  const shown = () => read().map((session) => [session.id, session.state, session.updatedAt]);
  const fresh = [['c-day', 'done', Date.parse('2026-11-19T03:05:00Z')]];
  assert.deepEqual(shown(), fresh);

  // Yesterday's copy, more than a day old: alone it would take the chat off the list.
  write([yesterday]);
  assert.deepEqual(shown(), fresh);
  // A copy from the same moment with fewer steps, still saying it runs.
  write([behind]);
  assert.deepEqual(shown(), fresh);
  // A later change is taken as it is, fewer steps and all (the chat was rolled back and prompted again).
  write([later]);
  assert.deepEqual(shown(), [['c-day', 'working', Date.parse('2026-11-19T03:09:00Z')]]);
  // A chat deleted from the database goes, and is not remembered if its id returns.
  write([]);
  assert.deepEqual(shown(), []);
  write([{ ...yesterday, status: 'CASCADE_RUN_STATUS_IDLE', not_fully_idle: 0 }]);
  assert.deepEqual(shown(), []);
});

test('in the background the databases are read on a worker thread, and the list shows the last answer meanwhile', async () => {
  const dir = makeTemp();
  const now = Date.parse('2026-11-19T03:10:00Z');
  createSummaryDb(dir, [
    { id: 'c-bg', title: 'Read off the main thread', status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 10, modified: '2026-11-19 03:05:00+00:00' },
  ]);
  const convDb = createConversationDb(dir, 'c-bg', [...Array.from({ length: 11 }, (_, idx) => ({ idx, status: 3 })), { idx: 11, status: 2 }]);
  fs.utimesSync(convDb, new Date(now - 60_000), new Date(now - 60_000));
  const read = createAntigravityReader({ dir, hiddenFile: path.join(dir, 'hidden.json'), seenFile: path.join(dir, 'seen.json'), running: () => true, background: true, now: () => now });
  const until = async (check) => {
    for (let tries = 0; tries < 200; tries++) {
      const sessions = read();
      if (check(sessions)) return sessions;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return read();
  };
  try {
    // Nothing has been read yet, and the first call doesn't wait for it.
    assert.deepEqual(read(), []);
    assert.equal((await until((sessions) => sessions.length === 1))[0].title, 'Read off the main thread');
    // The chat's own database, read the same way, shows the step still running.
    assert.equal((await until((sessions) => sessions[0]?.state === 'working'))[0].state, 'working');

    // A change to the summaries arrives on a later call.
    const db = new DatabaseSync(path.join(dir, 'conversation_summaries.db'));
    db.exec("UPDATE conversation_summaries SET title = 'Renamed', last_modified_time = '2026-11-19 03:06:00+00:00'");
    db.close();
    assert.equal((await until((sessions) => sessions[0]?.title === 'Renamed'))[0].title, 'Renamed');
  } finally {
    read.dispose();
  }
});

test('windows share the newest copies, so one opened after an older copy was written still lists the chat', () => {
  const dir = makeTemp();
  let now = Date.parse('2026-11-19T03:10:00Z');
  const row = (fields) => ({
    conversation_id: 'c-day', title: 'Carried on today', preview: '', killed: 0, not_fully_idle: 0, status: 'CASCADE_RUN_STATUS_IDLE',
    workspace_uris: '["file:///Users/test/repo"]', parent_conversation_id: '', nesting_depth: 0, ...fields,
  });
  const today = row({ step_count: 184, last_modified_time: '2026-11-19 03:05:00+00:00', last_user_input_time: '2026-11-19 03:00:00+00:00', raw_summary: waitingProto() });
  const yesterday = row({ step_count: 170, last_modified_time: '2026-11-17 20:34:00+00:00', last_user_input_time: '2026-11-17 20:20:00+00:00', raw_summary: null });
  let rows = [today];
  const dbFile = path.join(dir, 'conversation_summaries.db');
  const newestFile = path.join(dir, 'shared', 'antigravity-newest.json');
  const write = (next) => { rows = next; fs.writeFileSync(dbFile, String(Math.random())); };
  const open = () => createAntigravityReader({ dir, hiddenFile: path.join(dir, 'hidden.json'), seenFile: path.join(dir, 'seen.json'), running: () => true, readRows: () => rows, newestFile, now: () => now });
  const shown = (read) => read().map((session) => [session.id, session.state]);
  write([today]);
  const first = open();
  // The blob that says the chat waits for an answer comes through the file whole.
  assert.deepEqual(shown(first), [['c-day', 'waiting']]);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(newestFile, 'utf8'))), ['c-day']);

  // An older copy lands, and then a window opens: on its own it would not list the chat.
  write([yesterday]);
  assert.deepEqual(shown(createAntigravityReader({ dir, hiddenFile: path.join(dir, 'hidden.json'), seenFile: path.join(dir, 'seen.json'), running: () => true, readRows: () => rows, now: () => now })), []);
  const second = open();
  assert.deepEqual(shown(second), [['c-day', 'waiting']]);

  // A window that only ever saw the older copy takes the newer one from the file on its next look at it.
  fs.rmSync(newestFile);
  const behind = open();
  assert.deepEqual(shown(behind), []);
  now += 6000;
  assert.deepEqual(shown(first), [['c-day', 'waiting']]);
  now += 6000;
  assert.deepEqual(shown(behind), [['c-day', 'waiting']]);

  // A chat deleted from the database leaves the file too, and a damaged file is ignored.
  write([]);
  now += 6000;
  assert.deepEqual(shown(first), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(newestFile, 'utf8')), {});
  fs.writeFileSync(newestFile, '{not json');
  write([today]);
  now += 6000;
  assert.deepEqual(shown(open()), [['c-day', 'waiting']]);
});
