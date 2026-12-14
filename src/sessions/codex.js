'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { RECENT_MS, readHidden, repoName, writeAtomic } = require('./sessions');
const { sharedProcessTable } = require('./process');
const { readerPid } = require('../usage/shared');

const CODEX_DIR = path.join(os.homedir(), '.codex');
const SEEN_FILE = path.join(os.homedir(), '.claude', 'session-status-codex-seen.json');
const HEAD_BYTES = 1024 * 1024;
const TAIL_BYTES = 256 * 1024;
const SCAN_BYTES = 1024 * 1024;
// Rollouts are filed by the day they started; a chat carried on for days stays in its first day's folder.
const DAYS_BACK = 7;
const PROCESS_CHECK_MS = 10 * 1000;
const TURN_STATES = { task_started: 'working', task_complete: 'done', turn_aborted: 'idle' };
// Codex's own server, as `ps` lists it: the program, then `app-server` among its arguments.
const SERVER = /(^|\/)codex\s(.*\s)?app-server(\s|$)/;
const TURN_MARKERS = Object.keys(TURN_STATES).map((kind) => Buffer.from(`"type":"event_msg","payload":{"type":"${kind}"`));

function readRange(file, start, end) {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(Math.max(0, end - start));
    const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, start);
    return bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead);
  } finally { fs.closeSync(fd); }
}

// The chat's first line: who started it (a subagent's rollout is skipped) and in which folder.
function parseMeta(text) {
  try {
    const end = text.indexOf('\n');
    const entry = JSON.parse(end < 0 ? text : text.slice(0, end));
    if (entry.type !== 'session_meta') return undefined;
    const { id, cwd, source } = entry.payload ?? {};
    const parentId = source?.subagent?.thread_spawn?.parent_thread_id;
    return id ? { id, cwd: cwd ?? '', subagent: Boolean(source && typeof source === 'object' && source.subagent), parentId: typeof parentId === 'string' ? parentId : undefined } : undefined;
  } catch { return undefined; }
}

// The latest turn's state, the last event time and the first and last prompts, from whole lines of a rollout.
function parseRollout(text) {
  const info = {};
  for (const raw of text.split('\n')) {
    if (!raw || !raw.includes('"event_msg"')) continue;
    let entry;
    try { entry = JSON.parse(raw); } catch { continue; }
    if (entry.type !== 'event_msg') continue;
    const at = Date.parse(entry.timestamp) || 0;
    const kind = entry.payload?.type;
    if (TURN_STATES[kind]) [info.turn, info.turnAt] = [TURN_STATES[kind], at];
    if (kind === 'task_started') info.startedAt = at;
    if (kind === 'user_message') info.promptAt = at;
    if (kind === 'user_message' && typeof entry.payload.message === 'string') {
      info.firstPrompt ??= entry.payload.message;
      info.lastPrompt = entry.payload.message;
    }
    if (at > (info.lastActivity ?? 0)) info.lastActivity = at;
  }
  return info;
}

// A turn can run for many MB of tool output, so its start is found by searching the raw bytes backwards from the end.
function findLastTurn(file, end) {
  const overlap = Math.max(...TURN_MARKERS.map((marker) => marker.length));
  for (let stop = end; stop > 0; stop -= SCAN_BYTES) {
    const start = Math.max(0, stop - SCAN_BYTES - overlap);
    const chunk = readRange(file, start, stop);
    let limit = chunk.length;
    while (limit > 0) {
      let at = -1;
      for (const marker of TURN_MARKERS) {
        const idx = chunk.lastIndexOf(marker, limit - 1);
        if (idx > at) at = idx;
      }
      if (at < 0) break;
      const lineStart = chunk.lastIndexOf(0x0a, at) + 1;
      const lineEnd = chunk.indexOf(0x0a, at);
      const text = lineStart > 0 && lineEnd >= 0
        ? chunk.subarray(lineStart, lineEnd).toString('utf8')
        : readLine(file, start + at);
      const { turn, turnAt } = parseRollout(text);
      if (turn) return turn === 'working' ? { turn, turnAt, startedAt: turnAt } : { turn, turnAt };
      limit = lineStart > 0 ? lineStart - 1 : 0;
    }
  }
  return {};
}

// The whole line round a position, for a turn event cut by a chunk's edge.
function readLine(file, position) {
  const before = readRange(file, Math.max(0, position - SCAN_BYTES), position);
  const after = readRange(file, position, position + SCAN_BYTES);
  const lineEnd = after.indexOf(0x0a);
  return Buffer.concat([before.subarray(before.lastIndexOf(0x0a) + 1), lineEnd < 0 ? after : after.subarray(0, lineEnd)]).toString('utf8');
}

// Later values win, except the first prompt.
function mergeInfo(older, newer) {
  const merged = { ...older };
  for (const [key, value] of Object.entries(newer)) if (value !== undefined && !(key === 'firstPrompt' && older.firstPrompt)) merged[key] = value;
  return merged;
}

function firstLine(text) {
  const prompt = text.trim().split('\n')[0];
  return prompt.length > 120 ? `${prompt.slice(0, 119)}…` : prompt;
}

// `ps -axww -o pid=,lstart=,command=` in the C locale: when each Codex server started (ms; 0 when unreadable), leaving
// out the one the usage indicator starts for a moment to read the allowance (`skip`, its pid).
function serverStarts(text, skip = 0) {
  const starts = [];
  for (const line of text.split('\n')) {
    const match = /^\s*(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(line);
    if (match && Number(match[1]) !== skip && SERVER.test(match[3])) starts.push(Date.parse(match[2].replace(/\s+/g, ' ')) || 0);
  }
  return starts;
}

// Whether VS Code's Codex is running at all: its threads have no process of their own, so a turn left "working"
// by a closed window would otherwise spin forever. Checked in the background; true until the first check says otherwise.
// `oldest()` is when the longest-running server started (0 when unknown): a turn begun before it has no server left.
function createProcessWatch({ interval = PROCESS_CHECK_MS, reader = () => readerPid('codex') } = {}) {
  let starts;
  let checkedAt = 0;
  let pending = false;
  const codexRunning = () => {
    if (!pending && Date.now() - checkedAt >= interval) {
      pending = true;
      checkedAt = Date.now();
      execFile('ps', ['-axww', '-o', 'pid=,lstart=,command='], { env: { ...process.env, LC_ALL: 'C' }, maxBuffer: 32 * 1024 * 1024 },
        (error, stdout) => {
          pending = false;
          if (!error) starts = serverStarts(stdout, reader());
        });
    }
    return !starts || starts.length > 0;
  };
  codexRunning.oldest = () => (starts?.length ? Math.min(...starts) : 0);
  return codexRunning;
}

function createSharedProcessWatch(reader = () => readerPid('codex')) {
  const codexRunning = () => {
    const table = sharedProcessTable.snapshot();
    if (!table) return true;
    const skip = reader();
    for (const proc of table.values()) {
      if (proc.pid !== skip && SERVER.test(proc.command)) return true;
    }
    return false;
  };
  codexRunning.oldest = () => {
    const table = sharedProcessTable.snapshot();
    if (!table) return 0;
    const skip = reader();
    let oldest = Infinity;
    for (const proc of table.values()) {
      if (proc.pid !== skip && SERVER.test(proc.command)) {
        const ms = Date.parse(proc.start) || 0;
        if (ms < oldest) oldest = ms;
      }
    }
    return oldest === Infinity ? 0 : oldest;
  };
  return codexRunning;
}

// Lists recent Codex chats from its rollouts, read incrementally: a long chat's rollout runs to tens of MB.
function createCodexReader({ codexDir = CODEX_DIR, hiddenFile, seenFile = SEEN_FILE, running = createSharedProcessWatch(), now = Date.now } = {}) {
  const rollouts = new Map();
  let index = { mtimeMs: -1, size: -1, names: new Map() };

  function threadNames() {
    const file = path.join(codexDir, 'session_index.jsonl');
    try {
      const { mtimeMs, size } = fs.statSync(file);
      if (mtimeMs === index.mtimeMs && size === index.size) return index.names;
      const names = new Map();
      for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
        try { const entry = JSON.parse(raw); if (entry.id && entry.thread_name) names.set(entry.id, entry.thread_name); } catch { /* partial line */ }
      }
      index = { mtimeMs, size, names };
    } catch { /* no index yet */ }
    return index.names;
  }

  // Reads only what was appended since the last read; a rewritten (shorter) file is read again from scratch, and so is
  // one first seen before its opening line was whole (Codex creates the file empty and writes the chat's details after).
  function rolloutInfo(file, stat) {
    let cached = rollouts.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached;
    try {
      if (!cached || !cached.meta || stat.size < cached.parsedTo) {
        const head = readRange(file, 0, Math.min(stat.size, HEAD_BYTES)).toString('utf8');
        const meta = parseMeta(head);
        cached = { meta, parsedTo: stat.size, info: {} };
        if (meta && (!meta.subagent || meta.parentId)) {
          const start = Math.max(0, stat.size - TAIL_BYTES);
          const tail = readRange(file, start, stat.size);
          cached.parsedTo = start + tail.lastIndexOf(0x0a) + 1;
          const info = parseTail(file, tail, start);
          cached.info = mergeInfo({ firstPrompt: parseRollout(head.slice(0, head.lastIndexOf('\n') + 1)).firstPrompt }, info);
        }
      } else if (cached.meta && (!cached.meta.subagent || cached.meta.parentId) && stat.size > cached.parsedTo) {
        if (stat.size - cached.parsedTo > 4 * SCAN_BYTES) {
          const start = Math.max(0, stat.size - TAIL_BYTES);
          const tail = readRange(file, start, stat.size);
          const info = parseTail(file, tail, start);
          cached.info = mergeInfo(cached.info, info);
          cached.parsedTo = Math.max(cached.parsedTo, start + tail.lastIndexOf(0x0a) + 1);
        } else {
          const added = readRange(file, cached.parsedTo, stat.size);
          const whole = added.lastIndexOf(0x0a) + 1;
          cached.info = mergeInfo(cached.info, parseRollout(added.subarray(0, whole).toString('utf8')));
          cached.parsedTo += whole;
        }
      }
      Object.assign(cached, { mtimeMs: stat.mtimeMs, size: stat.size });
      rollouts.set(file, cached);
      return cached;
    } catch { return { info: {} }; }
  }

  function recentRollouts() {
    const found = [];
    for (let day = 0; day < DAYS_BACK; day++) {
      const date = new Date(now());
      date.setDate(date.getDate() - day);
      const folder = path.join(codexDir, 'sessions', String(date.getFullYear()), pad(date.getMonth() + 1), pad(date.getDate()));
      let names;
      try { names = fs.readdirSync(folder).filter((name) => name.endsWith('.jsonl')); } catch { continue; }
      for (const name of names) {
        const file = path.join(folder, name);
        let stat;
        try { stat = fs.statSync(file); } catch { continue; }
        // A child may still be running without new output. Keep its lifecycle
        // and intermediate parents even when their last write is older than a day.
        found.push({ file, stat });
      }
    }
    return found;
  }

  return function readCodexSessions(options = {}) {
    const since = now() - RECENT_MS;
    const hidden = options.hidden ?? readHidden(hiddenFile);
    const seen = readSeen(seenFile);
    const names = threadNames();
    const live = running();
    // Each window has its own server, and a turn only runs in the one that started it. A turn still "working" that
    // began before every running server started was cut off when its window closed or reloaded.
    const oldest = running.oldest?.() || 0;
    const cutOff = (info) => info.turn === 'working' && oldest > 0 && info.turnAt > 0 && info.turnAt < oldest;
    const sessions = [];
    const recent = recentRollouts();
    const liveFiles = new Set(recent.map((item) => item.file));
    for (const file of rollouts.keys()) if (!liveFiles.has(file)) rollouts.delete(file);
    const entries = recent.map(({ file, stat }) => ({ ...rolloutInfo(file, stat), stat }));
    const children = new Map();
    for (const entry of entries) {
      if (!entry.meta?.parentId) continue;
      if (!children.has(entry.meta.parentId)) children.set(entry.meta.parentId, []);
      children.get(entry.meta.parentId).push(entry);
    }
    function descendants(id, visited = new Set()) {
      if (visited.has(id)) return { active: 1, finishedAt: 0, cancelledAt: 0, lastActivity: 0 };
      visited.add(id);
      const result = { active: 0, finishedAt: 0, cancelledAt: 0, lastActivity: 0 };
      for (const child of children.get(id) ?? []) {
        const nested = descendants(child.meta.id, visited);
        result.active += nested.active + (!child.info.turn || (child.info.turn === 'working' && !cutOff(child.info)) ? 1 : 0);
        result.finishedAt = Math.max(result.finishedAt, nested.finishedAt, child.info.turn === 'done' ? child.info.turnAt || 0 : 0);
        result.cancelledAt = Math.max(result.cancelledAt, nested.cancelledAt, child.info.turn === 'idle' ? child.info.turnAt || 0 : 0);
        result.lastActivity = Math.max(result.lastActivity, nested.lastActivity, child.info.lastActivity || 0);
      }
      visited.delete(id);
      return result;
    }
    for (const { meta, info, stat } of entries) {
      if (!meta || meta.subagent) continue;
      const agents = descendants(meta.id);
      const updatedAt = Math.max(info.lastActivity || stat.mtimeMs, agents.lastActivity);
      // An ended chat stays off the list until its next prompt or turn: one at work writes on, which alone would bring it back.
      const begunAt = Math.max(info.promptAt || 0, info.startedAt || 0, info.turn === 'working' ? info.turnAt || 0 : 0) || updatedAt;
      if (updatedAt < since || begunAt <= (hidden[meta.id] ?? 0)) continue;
      const title = names.get(meta.id) || (info.firstPrompt && firstLine(info.firstPrompt)) || (info.lastPrompt && firstLine(info.lastPrompt));
      if (!title) continue;
      const cancelledAfterReply = info.turn === 'done' && agents.cancelledAt > (info.turnAt || 0);
      const state = !live ? 'closed' : agents.active ? 'working' : cancelledAfterReply || cutOff(info) ? 'idle' : info.turn ?? 'idle';
      sessions.push({
        id: meta.id,
        kind: 'codex',
        state,
        activeAgents: live ? agents.active : 0,
        completedAt: state === 'done' ? Math.max(info.turnAt || 0, agents.finishedAt) : undefined,
        cwd: meta.cwd,
        repo: repoName(meta.cwd),
        title,
        updatedAt,
        seenAt: seen[meta.id] || 0,
        pid: 0,
        size: Math.round(stat.size / 1e5) * 1e5,
      });
    }
    return sessions;
  };
}

function parseTail(file, tail, start) {
  const info = parseRollout(dropPartialFirst(tail, start));
  // Include the first line in the backwards scan in case a turn event straddles the cut.
  if (!info.turn && start > 0) Object.assign(info, findLastTurn(file, start + tail.indexOf(0x0a) + 1));
  return info;
}

function dropPartialFirst(buffer, start) {
  const text = buffer.toString('utf8');
  const whole = text.slice(0, text.lastIndexOf('\n') + 1);
  return start > 0 ? whole.slice(whole.indexOf('\n') + 1) : whole;
}

function pad(number) {
  return String(number).padStart(2, '0');
}

function readSeen(file = SEEN_FILE) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}

// Codex chats have no status file to carry seenAt, so it lives in a list beside the hidden one; old entries are pruned.
function markManyCodexSeen(ids, file = SEEN_FILE, now = Date.now()) {
  if (!ids.length) return;
  const seen = Object.fromEntries(Object.entries(readSeen(file)).filter(([, at]) => now - at < RECENT_MS));
  for (const id of ids) seen[id] = now;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomic(file, JSON.stringify(seen));
}

function markCodexSeen(id, file = SEEN_FILE, now = Date.now()) {
  markManyCodexSeen([id], file, now);
}

module.exports = { createCodexReader, createProcessWatch, serverStarts, parseRollout, parseMeta, readLine, findLastTurn, markCodexSeen, markManyCodexSeen };
