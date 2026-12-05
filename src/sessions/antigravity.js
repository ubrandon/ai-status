'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');
const { fileURLToPath } = require('node:url');
const { RECENT_MS, readHidden, repoName, writeAtomic } = require('./sessions');
const { readerPid } = require('../usage/shared');

const ANTIGRAVITY_DIR = path.join(os.homedir(), '.gemini', 'antigravity');
const SEEN_FILE = path.join(os.homedir(), '.claude', 'session-status-antigravity-seen.json');
const PROCESS_CHECK_MS = 10 * 1000;
const SIZE_CHECK_MS = 10 * 1000;
const ALWAYS_SHOWN = new Set(['working', 'waiting']);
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
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value !== 'string' || !value) return 0;
  const iso = value.includes('T') ? value : value.replace(' ', 'T');
  return Date.parse(iso) || 0;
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

function fileSize(file) {
  try { return fs.statSync(file).size; } catch { return 0; }
}

function conversationSize(dir, id) {
  const db = path.join(dir, 'conversations', `${id}.db`);
  const bytes = fileSize(db) + fileSize(`${db}-wal`);
  if (bytes > 0) return Math.round(bytes / 1e5) * 1e5;
  const transcript = path.join(dir, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  return Math.round(fileSize(transcript) / 1e5) * 1e5;
}

function dbSignature(dbFile) {
  const part = (file) => {
    try { const stat = fs.statSync(file); return `${stat.mtimeMs}:${stat.size}`; } catch { return ''; }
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
        const skip = reader();
        running = !error && String(stdout).split('\n').some((line) => Number(line) > 0 && Number(line) !== skip);
      });
    }
    return running;
  };
}

function createAntigravityReader({
  dir = ANTIGRAVITY_DIR,
  hiddenFile,
  seenFile = SEEN_FILE,
  running = createAntigravityWatch(),
  readRows = readSummariesSqlite,
  now = Date.now,
} = {}) {
  const dbFile = path.join(dir, 'conversation_summaries.db');
  let cache = { signature: '', summaries: [] };

  function buildSummaries(rows, currentTime) {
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
        size: conversationSize(dir, entry.id),
        sizeCheckedAt: currentTime,
      });
    }
    return summaries;
  }

  function loadSummaries(currentTime) {
    const signature = dbSignature(dbFile);
    if (signature && signature === cache.signature) return cache.summaries;
    try {
      const summaries = buildSummaries(readRows(dbFile), currentTime);
      cache = { signature, summaries };
      return summaries;
    } catch { return cache.summaries; }
  }

  return function readAntigravitySessions(options = {}) {
    const currentTime = now();
    const since = currentTime - RECENT_MS;
    const hidden = options.hidden ?? readHidden(hiddenFile);
    const seen = readSeen(seenFile);
    const live = running();
    const summaries = loadSummaries(currentTime);
    const sessions = [];
    for (const summary of summaries) {
      const state = !live ? 'closed' : summary.baseState;
      if (!ALWAYS_SHOWN.has(state) && summary.updatedAt < since) continue;
      // An ended chat stays off the list until its next prompt: one at work writes on, which alone would bring it back.
      if ((summary.userInputAt || summary.updatedAt) <= (hidden[summary.id] ?? 0)) continue;
      const title = summary.title || (ALWAYS_SHOWN.has(state) ? 'New session' : '');
      if (!title) continue;
      if (live && ALWAYS_SHOWN.has(state) && (currentTime - summary.sizeCheckedAt >= SIZE_CHECK_MS || currentTime < summary.sizeCheckedAt)) {
        summary.size = conversationSize(dir, summary.id);
        summary.sizeCheckedAt = currentTime;
      }

      sessions.push({
        id: summary.id,
        kind: 'antigravity',
        state,
        activeAgents: live ? summary.activeAgents : 0,
        completedAt: state === 'done' ? summary.completedAt : undefined,
        cwd: summary.cwd,
        repo: summary.repo,
        title,
        updatedAt: summary.updatedAt,
        seenAt: seen[summary.id] || 0,
        pid: 0,
        size: summary.size,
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
  hasWaitingSteps,
  parseWorkspaceCwd,
  parseTimestamp,
  markAntigravitySeen,
  markManyAntigravitySeen,
};
