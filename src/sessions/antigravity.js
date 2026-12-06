'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { Worker } = require('node:worker_threads');
const { fileURLToPath } = require('node:url');
const { readSummariesSqlite, readConversationStepsSqlite } = require('./antigravity-db');
const { RECENT_MS, readHidden, repoName, writeAtomic } = require('./sessions');
const { sharedProcessTable } = require('./process');
const { readerPid } = require('../usage/shared');

const ANTIGRAVITY_DIR = path.join(os.homedir(), '.gemini', 'antigravity');
const SEEN_FILE = path.join(os.homedir(), '.claude', 'session-status-antigravity-seen.json');
// The newest copy seen of each recent chat, shared by every window (see `newestRows`).
const NEWEST_FILE = path.join(os.homedir(), '.claude', 'ai-status', 'antigravity-newest.json');
// How often a window looks at that file, and at most writes it.
const NEWEST_SYNC_MS = 5 * 1000;
const PROCESS_CHECK_MS = 10 * 1000;
const LIVE_RECHECK_MS = 15 * 60 * 1000;
const ALWAYS_SHOWN = new Set(['working', 'waiting']);
const HUB_SERVER = /(^|\/)agy\s(.*\s)?--hub(\s|$)/;
const WORKING_STATUSES = new Set([
  'CASCADE_RUN_STATUS_RUNNING',
  'CASCADE_RUN_STATUS_BUSY',
  'CASCADE_RUN_STATUS_CANCELING',
]);

// A read the worker hasn't answered in this long is given up on, and the worker started again.
const WORKER_STALE_MS = 30 * 1000;

function firstLine(text) {
  const prompt = String(text ?? '').trim().split('\n')[0];
  return prompt.length > 120 ? `${prompt.slice(0, 119)}…` : prompt;
}

function parseTimestamp(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : 0;
  if (typeof value !== 'string' || !value) return 0;
  const iso = value.includes('T') ? value : value.replace(' ', 'T');
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function parseWorkspaceCwd(raw) {
  if (!raw) return '';
  let uris;
  try { uris = Array.isArray(raw) ? raw : JSON.parse(raw); } catch { return ''; }
  if (!Array.isArray(uris)) return '';
  for (const uri of uris) {
    if (typeof uri !== 'string' || !uri) continue;
    if (uri.startsWith('file://')) {
      try { return fileURLToPath(uri); } catch { continue; }
    }
    if (path.isAbsolute(uri)) return uri;
  }
  return '';
}

// CascadeTrajectorySummary encodes repeated `waiting_steps` at protobuf field 8 (wire type 2).
function hasWaitingSteps(rawSummary) {
  if (!rawSummary || !rawSummary.length) return false;
  const buf = Buffer.isBuffer(rawSummary) ? rawSummary : Buffer.from(rawSummary);
  let i = 0;
  while (i < buf.length) {
    let tag = 0;
    let shift = 0;
    while (i < buf.length) {
      const byte = buf[i++];
      tag |= (byte & 0x7f) << shift;
      if (!(byte & 0x80)) break;
      shift += 7;
      if (shift > 28) return false;
    }
    const field = tag >>> 3;
    const wire = tag & 7;
    if (wire === 0) {
      while (i < buf.length && (buf[i++] & 0x80)) { /* skip varint */ }
    } else if (wire === 1) {
      i += 8;
    } else if (wire === 2) {
      let len = 0;
      let lenShift = 0;
      while (i < buf.length) {
        const byte = buf[i++];
        len |= (byte & 0x7f) << lenShift;
        if (!(byte & 0x80)) break;
        lenShift += 7;
        if (lenShift > 28) return false;
      }
      if (len < 0 || i + len > buf.length) return false;
      if (field === 8 && len > 0) return true;
      i += len;
    } else if (wire === 5) {
      i += 4;
    } else {
      return false;
    }
  }
  return false;
}

function fileStat(file) {
  try { return fs.statSync(file); } catch { return null; }
}

function conversationStat(dir, id) {
  const dbFile = path.join(dir, 'conversations', `${id}.db`);
  const walFile = `${dbFile}-wal`;
  const db = fileStat(dbFile);
  const wal = fileStat(walFile);
  if (db || wal) {
    const bytes = (db?.size || 0) + (wal?.size || 0);
    const mtimeMs = Math.max(db?.mtimeMs || 0, wal?.mtimeMs || 0);
    const sigPart = (s) => (s ? `${s.ino}:${s.mtimeMs}:${s.size}` : '');
    return {
      dbFile,
      exists: Boolean(db),
      size: bytes > 0 ? Math.round(bytes / 1e5) * 1e5 : 0,
      mtimeMs,
      signature: `${sigPart(db)}|${sigPart(wal)}`,
    };
  }
  const transcript = fileStat(path.join(dir, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'));
  return {
    dbFile,
    exists: false,
    size: transcript ? Math.round(transcript.size / 1e5) * 1e5 : 0,
    mtimeMs: transcript?.mtimeMs || 0,
    signature: '',
  };
}

function dbSignature(dbFile) {
  const part = (file) => {
    try { const stat = fs.statSync(file); return `${stat.ino}:${stat.mtimeMs}:${stat.size}`; } catch { return ''; }
  };
  return `${part(dbFile)}|${part(`${dbFile}-wal`)}`;
}

// Antigravity conversations share the local `agy --hub` process, so when none runs they show "not running". The hub
// the usage indicator starts for a moment to read the allowance (`reader`, its pid) is not one of them.
function createAntigravityWatch({ interval = PROCESS_CHECK_MS, reader = () => readerPid('antigravity') } = {}) {
  let running = true;
  let checkedAt = 0;
  let pending = false;
  return function antigravityRunning() {
    if (!pending && Date.now() - checkedAt >= interval) {
      pending = true;
      checkedAt = Date.now();
      execFile('pgrep', ['-f', 'agy.* --hub'], (error, stdout) => {
        pending = false;
        if (!error || error.code === 1) {
          const skip = reader();
          running = !error && String(stdout).split('\n').some((line) => Number(line) > 0 && Number(line) !== skip);
        }
      });
    }
    return running;
  };
}

function createSharedAntigravityWatch(reader = () => readerPid('antigravity')) {
  return function antigravityRunning() {
    const table = sharedProcessTable.snapshot();
    if (!table) return true;
    const skip = reader();
    for (const proc of table.values()) {
      if (proc.pid !== skip && HUB_SERVER.test(proc.command)) return true;
    }
    return false;
  };
}

// The database reads, made on a worker thread. `take` hands back the answer to an earlier request, as `{ signature,
// value }` with the file's signature when it was asked for, or undefined while there is none, and asks again when the
// file has changed since. A list drawn meanwhile uses what it already had, so a busy database never holds it up.
function createBackgroundDb({ staleMs = WORKER_STALE_MS, now = Date.now } = {}) {
  let worker;
  let nextId = 0;
  const slots = new Map();
  const dropPending = () => { for (const slot of slots.values()) slot.pending = undefined; };
  function stop() {
    const old = worker;
    worker = undefined;
    dropPending();
    if (old) void old.terminate();
  }
  function start() {
    const started = new Worker(path.join(__dirname, 'antigravity-worker.js'));
    started.unref();
    started.on('message', ({ id, value, error }) => {
      for (const slot of slots.values()) {
        if (slot.pending?.id !== id) continue;
        if (error === undefined) slot.done = { signature: slot.pending.signature, value };
        slot.pending = undefined;
      }
    });
    const gone = () => { if (worker === started) { worker = undefined; dropPending(); } };
    started.on('error', gone);
    started.on('exit', gone);
    return started;
  }
  return {
    take(kind, file, signature, direct) {
      const key = `${kind}:${file}`;
      let slot = slots.get(key);
      if (!slot) slots.set(key, slot = {});
      const done = slot.done;
      slot.done = undefined;
      if (slot.pending && now() - slot.pending.at > staleMs) stop();
      if (!slot.pending && (!done || done.signature !== signature)) {
        try {
          worker ??= start();
          slot.pending = { id: ++nextId, signature, at: now() };
          worker.postMessage({ id: slot.pending.id, kind, file });
        } catch {
          // No worker threads here: read on this thread, as before.
          slot.pending = undefined;
          return { signature, value: direct(file) };
        }
      }
      return done;
    },
    forget(kind, file) { slots.delete(`${kind}:${file}`); },
    dispose: stop,
  };
}

function createAntigravityReader({
  dir = ANTIGRAVITY_DIR,
  hiddenFile,
  seenFile = SEEN_FILE,
  running = createSharedAntigravityWatch(),
  readRows = readSummariesSqlite,
  readConversation = readConversationStepsSqlite,
  background = false,
  newestFile,
  now = Date.now,
} = {}) {
  const dbFile = path.join(dir, 'conversation_summaries.db');
  let cache = { signature: '', summaries: [] };
  let shared = { checkedAt: -Infinity, wroteAt: -Infinity, signature: '', text: '' };
  let adoptedSince = false;
  const liveConvs = new Map();
  const newest = new Map();
  // In the extension the reads run on a worker thread (`background`), and the list shows the last answer until the
  // next one arrives; otherwise they run here, at once.
  const db = background ? createBackgroundDb({ now }) : undefined;
  const conversationFile = (id) => path.join(dir, 'conversations', `${id}.db`);
  const fetchRows = (signature) => (db ? db.take('summaries', dbFile, signature, readRows) : { signature, value: readRows(dbFile) });
  const fetchConversation = (file, signature) => (db ? db.take('conversation', file, signature, readConversation) : { signature, value: readConversation(file) });

  // Each window's `agy --hub` writes the summaries, and one behind the others writes its older copy of a chat over a
  // newer one, for seconds or minutes: a chat at work steps back, and one carried on today can fall back to
  // yesterday's row and off the list. So the newest copy seen of each chat is kept, and an older one is passed over.
  const versionOf = (row) => ({ modifiedAt: parseTimestamp(row.last_modified_time), steps: Number(row.step_count) || 0, row });
  const older = (version, known) => version.modifiedAt < known.modifiedAt || (version.modifiedAt === known.modifiedAt && version.steps < known.steps);

  // A window just opened has seen nothing yet, and one in the background looks less often and can miss a newer copy,
  // so the windows share what they know in `newestFile`. Takes from it every copy newer than this window's own;
  // returns whether it took any.
  function adoptShared(currentTime, force = false) {
    if (!newestFile) return false;
    if (!force && currentTime >= shared.checkedAt && currentTime - shared.checkedAt < NEWEST_SYNC_MS) return false;
    shared.checkedAt = currentTime;
    const signature = dbSignature(newestFile);
    if (signature === shared.signature) return false;
    shared.signature = signature;
    let entries;
    try {
      shared.text = fs.readFileSync(newestFile, 'utf8');
      entries = JSON.parse(shared.text);
    } catch { return false; }
    if (!entries || typeof entries !== 'object') return false;
    let adopted = false;
    for (const [id, entry] of Object.entries(entries)) {
      if (!entry || typeof entry !== 'object' || entry.conversation_id !== id) continue;
      const version = versionOf({ ...entry, raw_summary: typeof entry.raw_summary === 'string' ? Buffer.from(entry.raw_summary, 'base64') : null });
      const known = newest.get(id);
      if (known && !older(known, version)) continue;
      newest.set(id, version);
      adopted = true;
    }
    return adopted;
  }

  // Writes this window's newest copies of the chats still listed (the last day's), after taking in any the file has
  // that this window lacks, so two windows writing in turn settle on the newest of both.
  function shareNewest(currentTime) {
    if (!newestFile || !cache.ids) return;
    if (currentTime >= shared.wroteAt && currentTime - shared.wroteAt < NEWEST_SYNC_MS) return;
    shared.wroteAt = currentTime;
    if (adoptShared(currentTime, true)) adoptedSince = true;
    const entries = {};
    for (const id of [...newest.keys()].sort()) {
      const { modifiedAt, row } = newest.get(id);
      if (!cache.ids.has(id) || modifiedAt < currentTime - RECENT_MS) continue;
      entries[id] = { ...row, raw_summary: row.raw_summary?.length ? Buffer.from(row.raw_summary).toString('base64') : null };
    }
    const text = JSON.stringify(entries);
    if (text === shared.text) return;
    try {
      fs.mkdirSync(path.dirname(newestFile), { recursive: true });
      writeAtomic(newestFile, text);
      shared.text = text;
      shared.signature = dbSignature(newestFile);
    } catch { /* the next look tries again */ }
  }

  function newestRows(rows) {
    const ids = new Set();
    const kept = [];
    for (const row of rows) {
      if (!row || typeof row.conversation_id !== 'string' || !row.conversation_id) continue;
      const id = row.conversation_id;
      ids.add(id);
      const version = versionOf(row);
      const known = newest.get(id);
      if (known && older(version, known)) {
        kept.push(known.row);
        continue;
      }
      newest.set(id, version);
      kept.push(row);
    }
    for (const id of newest.keys()) if (!ids.has(id)) newest.delete(id);
    cache.ids = ids;
    return kept;
  }

  function buildSummaries(rows) {
    const entries = rows
      .filter((row) => row && typeof row.conversation_id === 'string' && row.conversation_id)
      .map((row) => {
        const modifiedAt = parseTimestamp(row.last_modified_time);
        const userInputAt = parseTimestamp(row.last_user_input_time);
        const waiting = hasWaitingSteps(row.raw_summary);
        const working = WORKING_STATUSES.has(row.status) || Boolean(row.not_fully_idle);
        const killed = Boolean(row.killed);
        const stepCount = Number(row.step_count) || 0;
        return {
          id: row.conversation_id,
          parentId: typeof row.parent_conversation_id === 'string' && row.parent_conversation_id ? row.parent_conversation_id : undefined,
          nested: Number(row.nesting_depth) > 0,
          title: firstLine(row.title) || firstLine(row.preview),
          cwd: parseWorkspaceCwd(row.workspace_uris),
          status: row.status || '',
          waiting,
          working,
          killed,
          stepCount,
          modifiedAt,
          userInputAt,
          lastActivity: Math.max(modifiedAt, userInputAt),
        };
      });

    const children = new Map();
    for (const entry of entries) {
      if (!entry.parentId) continue;
      if (!children.has(entry.parentId)) children.set(entry.parentId, []);
      children.get(entry.parentId).push(entry);
    }

    function descendants(id, visited = new Set()) {
      if (visited.has(id)) return { active: 1, waiting: false, finishedAt: 0, lastActivity: 0 };
      visited.add(id);
      const result = { active: 0, waiting: false, finishedAt: 0, lastActivity: 0 };
      for (const child of children.get(id) ?? []) {
        const nested = descendants(child.id, visited);
        const childActive = child.working || child.waiting;
        result.active += nested.active + (childActive ? 1 : 0);
        result.waiting = result.waiting || child.waiting || nested.waiting;
        if (!childActive && !child.killed && child.stepCount > 0) {
          result.finishedAt = Math.max(result.finishedAt, child.modifiedAt);
        }
        result.finishedAt = Math.max(result.finishedAt, nested.finishedAt);
        result.lastActivity = Math.max(result.lastActivity, nested.lastActivity, child.lastActivity);
      }
      visited.delete(id);
      return result;
    }

    const summaries = [];
    for (const entry of entries) {
      if (entry.parentId || entry.nested) continue;
      const agents = descendants(entry.id);
      const updatedAt = Math.max(entry.lastActivity, agents.lastActivity);
      const baseState = (entry.waiting || agents.waiting)
        ? 'waiting'
        : (entry.working || agents.active > 0)
          ? 'working'
          : entry.killed
            ? 'idle'
            : entry.stepCount > 0 && entry.status === 'CASCADE_RUN_STATUS_IDLE'
              ? 'done'
              : 'idle';
      summaries.push({
        id: entry.id,
        baseState,
        activeAgents: agents.active,
        completedAt: baseState === 'done' ? Math.max(entry.modifiedAt, agents.finishedAt) : undefined,
        cwd: entry.cwd,
        repo: repoName(entry.cwd),
        title: entry.title,
        updatedAt,
        userInputAt: entry.userInputAt,
        modifiedAt: entry.modifiedAt,
        stepCount: entry.stepCount,
        killed: entry.killed,
      });
    }
    return summaries;
  }

  function loadSummaries(currentTime) {
    const adopted = adoptShared(currentTime) || adoptedSince;
    const signature = dbSignature(dbFile);
    const unchanged = Boolean(signature) && signature === cache.signature;
    if (unchanged && !(adopted && cache.rows)) {
      shareNewest(currentTime);
      return cache.summaries;
    }
    try {
      // Copies taken from the other windows are applied to the rows already read; otherwise the database is read.
      const read = unchanged ? { signature, value: cache.rows } : fetchRows(signature);
      if (!read) return cache.summaries;
      adoptedSince = false;
      const summaries = buildSummaries(newestRows(read.value));
      cache = { signature: read.signature, summaries, rows: read.value, ids: cache.ids };
      const ids = new Set(summaries.map((summary) => summary.id));
      for (const id of liveConvs.keys()) {
        if (ids.has(id)) continue;
        liveConvs.delete(id);
        db?.forget('conversation', conversationFile(id));
      }
      shareNewest(currentTime);
      return summaries;
    } catch { return cache.summaries; }
  }

  function readAntigravitySessions(options = {}) {
    const currentTime = now();
    const since = currentTime - RECENT_MS;
    const hidden = options.hidden ?? readHidden(hiddenFile);
    const seen = readSeen(seenFile);
    const live = running();
    const summaries = loadSummaries(currentTime);
    const sessions = [];
    for (const summary of summaries) {
      if (!ALWAYS_SHOWN.has(summary.baseState) && summary.updatedAt < since) continue;
      const hiddenAt = hidden[summary.id] ?? 0;
      // An ended chat stays off the list until its next prompt: one at work writes on, which alone would bring it back.
      if (hiddenAt > 0 && (summary.userInputAt || summary.updatedAt) <= hiddenAt) continue;
      const title = summary.title || (ALWAYS_SHOWN.has(summary.baseState) ? 'New session' : '');
      if (!title) continue;

      const conv = conversationStat(dir, summary.id);
      if (live && conv.exists) {
        const cached = liveConvs.get(summary.id);
        if (!cached || cached.signature !== conv.signature) {
          const shouldQuery = conv.mtimeMs > summary.modifiedAt
            || currentTime - conv.mtimeMs < LIVE_RECHECK_MS
            || summary.baseState === 'working'
            || (cached?.activeSteps || 0) > 0;
          if (shouldQuery) {
            const read = fetchConversation(conv.dbFile, conv.signature);
            const res = read?.value;
            if (res) {
              const unchanged = cached && res.stepCount === cached.stepCount && res.activeSteps === cached.activeSteps;
              liveConvs.set(summary.id, {
                signature: read.signature,
                activeSteps: res.activeSteps,
                stepCount: res.stepCount,
                changedAt: unchanged ? cached.changedAt : conv.mtimeMs,
              });
            }
          } else {
            liveConvs.set(summary.id, {
              signature: conv.signature,
              activeSteps: 0,
              stepCount: summary.stepCount,
              changedAt: 0,
            });
          }
        }
      }

      const liveInfo = liveConvs.get(summary.id);
      const liveActive = live && Boolean(liveInfo && liveInfo.activeSteps > 0 && !(summary.killed && summary.modifiedAt > conv.mtimeMs));
      const effectiveBaseState = summary.baseState === 'waiting'
        ? 'waiting'
        : (summary.baseState === 'working' || liveActive)
          ? 'working'
          : (liveInfo && liveInfo.stepCount > summary.stepCount && !summary.killed)
            ? 'done'
            : summary.baseState;
      const state = !live ? 'closed' : effectiveBaseState;
      const liveAhead = Boolean(liveInfo && (liveInfo.activeSteps > 0 || liveInfo.stepCount > summary.stepCount));
      const updatedAt = liveAhead ? Math.max(summary.updatedAt, liveInfo.changedAt || 0) : summary.updatedAt;
      const completedAt = state === 'done'
        ? (liveAhead ? Math.max(summary.completedAt || summary.modifiedAt || 0, liveInfo.changedAt || 0) : summary.completedAt)
        : undefined;

      sessions.push({
        id: summary.id,
        kind: 'antigravity',
        state,
        activeAgents: live ? summary.activeAgents : 0,
        completedAt,
        cwd: summary.cwd,
        repo: summary.repo,
        title,
        updatedAt,
        seenAt: seen[summary.id] || 0,
        pid: 0,
        size: conv.size,
      });
    }
    return sessions;
  }
  readAntigravitySessions.dispose = () => db?.dispose();
  return readAntigravitySessions;
}

function readSeen(file = SEEN_FILE) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}

function markManyAntigravitySeen(ids, file = SEEN_FILE, now = Date.now()) {
  if (!ids.length) return;
  const seen = Object.fromEntries(Object.entries(readSeen(file)).filter(([, at]) => now - at < RECENT_MS));
  for (const id of ids) seen[id] = now;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomic(file, JSON.stringify(seen));
}

function markAntigravitySeen(id, file = SEEN_FILE, now = Date.now()) {
  markManyAntigravitySeen([id], file, now);
}

module.exports = {
  ANTIGRAVITY_DIR,
  NEWEST_FILE,
  createAntigravityReader,
  createAntigravityWatch,
  createSharedAntigravityWatch,
  hasWaitingSteps,
  parseWorkspaceCwd,
  parseTimestamp,
  markAntigravitySeen,
  markManyAntigravitySeen,
};
