'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');
const { fileURLToPath } = require('node:url');
const { RECENT_MS, readHidden, repoName, writeAtomic } = require('./sessions');
const { sharedProcessTable } = require('./process');
const { readerPid } = require('../usage/shared');

const ANTIGRAVITY_DIR = path.join(os.homedir(), '.gemini', 'antigravity');
const SEEN_FILE = path.join(os.homedir(), '.claude', 'session-status-antigravity-seen.json');
const PROCESS_CHECK_MS = 10 * 1000;
const LIVE_RECHECK_MS = 15 * 60 * 1000;
const ALWAYS_SHOWN = new Set(['working', 'waiting']);
const HUB_SERVER = /(^|\/)agy\s(.*\s)?--hub(\s|$)/;
const WORKING_STATUSES = new Set([
  'CASCADE_RUN_STATUS_RUNNING',
  'CASCADE_RUN_STATUS_BUSY',
  'CASCADE_RUN_STATUS_CANCELING',
]);

let DatabaseSync;
try { ({ DatabaseSync } = require('node:sqlite')); } catch { DatabaseSync = undefined; }

const SUMMARY_QUERY = `
  SELECT conversation_id, title, preview, status, not_fully_idle, killed,
         last_modified_time, last_user_input_time, workspace_uris,
         parent_conversation_id, nesting_depth, step_count, raw_summary
  FROM conversation_summaries
`;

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

function readSummariesSqlite(dbFile) {
  if (!fs.existsSync(dbFile)) return [];
  if (DatabaseSync) {
    const db = new DatabaseSync(dbFile, { readOnly: true, timeout: 1000 });
    try { return db.prepare(SUMMARY_QUERY).all(); }
    finally { db.close(); }
  }
  // Fallback when node:sqlite is unavailable: raw_summary is hex-encoded so JSON stays valid UTF-8.
  const query = `PRAGMA query_only=ON; SELECT conversation_id, title, preview, status, not_fully_idle, killed,
    last_modified_time, last_user_input_time, workspace_uris, parent_conversation_id, nesting_depth, step_count,
    hex(raw_summary) AS raw_summary_hex FROM conversation_summaries;`;
  const stdout = execFileSync('/usr/bin/sqlite3', ['-json', '-cmd', '.timeout 1000', dbFile, query], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (!stdout.trim()) return [];
  return JSON.parse(stdout).map((row) => ({
    ...row,
    raw_summary: row.raw_summary_hex ? Buffer.from(row.raw_summary_hex, 'hex') : null,
  }));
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

function readConversationStepsSqlite(convDbFile) {
  if (!fs.existsSync(convDbFile)) return undefined;
  const query = 'SELECT COUNT(*) AS step_count, COALESCE(SUM(CASE WHEN status IN (1, 2) THEN 1 ELSE 0 END), 0) AS active_steps FROM steps';
  try {
    let row;
    if (DatabaseSync) {
      const db = new DatabaseSync(convDbFile, { readOnly: true, timeout: 250 });
      try { row = db.prepare(query).get(); }
      finally { db.close(); }
    } else {
      const stdout = execFileSync('/usr/bin/sqlite3', ['-json', '-cmd', '.timeout 250', convDbFile, `PRAGMA query_only=ON; ${query};`], { encoding: 'utf8', maxBuffer: 1024 * 1024 });
      row = stdout.trim() ? JSON.parse(stdout)[0] : undefined;
    }
    if (!row) return undefined;
    return { stepCount: Number(row.step_count) || 0, activeSteps: Number(row.active_steps) || 0 };
  } catch { return undefined; }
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

function createAntigravityReader({
  dir = ANTIGRAVITY_DIR,
  hiddenFile,
  seenFile = SEEN_FILE,
  running = createSharedAntigravityWatch(),
  readRows = readSummariesSqlite,
  readConversation = readConversationStepsSqlite,
  now = Date.now,
} = {}) {
  const dbFile = path.join(dir, 'conversation_summaries.db');
  let cache = { signature: '', summaries: [] };
  const liveConvs = new Map();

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

  function loadSummaries() {
    const signature = dbSignature(dbFile);
    if (signature && signature === cache.signature) return cache.summaries;
    try {
      const summaries = buildSummaries(readRows(dbFile));
      cache = { signature, summaries };
      const ids = new Set(summaries.map((summary) => summary.id));
      for (const id of liveConvs.keys()) {
        if (!ids.has(id)) liveConvs.delete(id);
      }
      return summaries;
    } catch { return cache.summaries; }
  }

  return function readAntigravitySessions(options = {}) {
    const currentTime = now();
    const since = currentTime - RECENT_MS;
    const hidden = options.hidden ?? readHidden(hiddenFile);
    const seen = readSeen(seenFile);
    const live = running();
    const summaries = loadSummaries();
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
            const res = readConversation(conv.dbFile);
            if (res) {
              const unchanged = cached && res.stepCount === cached.stepCount && res.activeSteps === cached.activeSteps;
              liveConvs.set(summary.id, {
                signature: conv.signature,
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
  };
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
  createAntigravityReader,
  createAntigravityWatch,
  createSharedAntigravityWatch,
  hasWaitingSteps,
  parseWorkspaceCwd,
  parseTimestamp,
  markAntigravitySeen,
  markManyAntigravitySeen,
};
