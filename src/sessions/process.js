'use strict';
const { execFile, execFileSync } = require('node:child_process');

// ps prints start times in the C locale here and in the hook, so the two compare as text.
const ENV = { ...process.env, LC_ALL: 'C' };
const PROCESS_CHECK_MS = 5000;

const normalize = (text) => (text ?? '').replace(/\s+/g, ' ').trim();

// `ps -axo pid=,lstart=`: each running process's start time, which tells it from a later process given its number.
function parseStarts(text) {
  const starts = new Map();
  for (const line of text.split('\n')) {
    const match = /^\s*(\d+)\s+(\S.*?)\s*$/.exec(line);
    if (match) starts.set(Number(match[1]), normalize(match[2]));
  }
  return starts;
}

function listStarts(done) {
  execFile('ps', ['-axo', 'pid=,lstart='], { env: ENV, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => done(error ? undefined : stdout));
}

// Every process's start time, listed in the background every few seconds. `startOf(pid, since)` answers only from a
// list taken after `since` (ms), so a process newer than the list is never judged by an older one that had its number.
function createProcessStarts({ interval = PROCESS_CHECK_MS, list = listStarts, now = Date.now } = {}) {
  let starts;
  let takenAt = 0;
  let requestedAt = 0;
  let pending = false;
  return function startOf(pid, since = 0) {
    if (!pending && now() - requestedAt >= interval) {
      pending = true;
      const at = now();
      requestedAt = at;
      list((text) => {
        pending = false;
        if (typeof text === 'string') [starts, takenAt] = [parseStarts(text), at];
      });
    }
    return starts && takenAt > since ? { start: starts.get(pid) } : undefined;
  };
}

function listTable(done) {
  execFile('ps', ['-axww', '-o', 'pid=,lstart=,command='], { env: ENV, maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => done(error ? undefined : stdout));
}

function parseProcessTable(text) {
  const table = new Map();
  for (const line of text.split('\n')) {
    const match = /^\s*(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    table.set(pid, { pid, start: normalize(match[2]), command: match[3] });
  }
  return table;
}

// Single background `ps -axww -o pid=,lstart=,command=` snapshot shared by Claude start-time checks and Codex server checks.
function createProcessTable({ interval = PROCESS_CHECK_MS, list = listTable, now = Date.now } = {}) {
  let table;
  let takenAt = 0;
  let requestedAt = 0;
  let pending = false;
  function refresh() {
    if (!pending && now() - requestedAt >= interval) {
      pending = true;
      const at = now();
      requestedAt = at;
      list((text) => {
        pending = false;
        if (typeof text === 'string') [table, takenAt] = [parseProcessTable(text), at];
      });
    }
  }
  return {
    startOf(pid, since = 0) {
      refresh();
      return table && takenAt > since ? { start: table.get(pid)?.start } : undefined;
    },
    snapshot() {
      refresh();
      return table;
    },
  };
}

const sharedProcessTable = createProcessTable();

// One process's start time, read at once: checked before stopping it.
function startNow(pid) {
  try {
    return normalize(execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })) || undefined;
  } catch { return undefined; }
}

module.exports = { normalize, parseStarts, parseProcessTable, createProcessStarts, createProcessTable, sharedProcessTable, startNow };
