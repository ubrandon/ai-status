'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Every VS Code window shows the same allowances, so the last answer is kept here for all of them: one window starts
// Claude or Codex to read it, the others take its answer.
const DIR = path.join(os.homedir(), '.claude', 'ai-status');
// Longer than a read's own time limit and the kill after it, so a lock left by a window that closed mid-read expires.
const LOCK_STALE_MS = 60 * 1000;

const cacheFile = (id, dir) => path.join(dir, `usage-${id}.json`);

// The last answer: `{ at, snapshot, error }`, `at` when it was read (ms).
function readShared(id, dir = DIR) {
  try {
    const value = JSON.parse(fs.readFileSync(cacheFile(id, dir), 'utf8'));
    return value && Number.isFinite(value.at) ? value : undefined;
  } catch { return undefined; }
}

function writeShared(id, value, dir = DIR) {
  let temporary;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const file = cacheFile(id, dir);
    temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } catch {
    if (temporary) try { fs.unlinkSync(temporary); } catch { /* never written */ }
    /* the next window to look reads again */
  }
}

// Returns a function that releases the claim when this window may read now, or undefined while another window reads.
// When the folder can't be locked at all, every window reads for itself, as before sharing.
function claim(id, dir = DIR, now = Date.now()) {
  const lock = path.join(dir, `usage-${id}.lock`);
  try { fs.mkdirSync(dir, { recursive: true }); } catch { return () => {}; }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
      return () => { try { fs.unlinkSync(lock); } catch { /* already released */ } };
    } catch (error) {
      if (error.code !== 'EEXIST') return () => {};
      try {
        if (now - fs.statSync(lock).mtimeMs < LOCK_STALE_MS) return undefined;
        fs.unlinkSync(lock);
      } catch { /* released meanwhile: try again */ }
    }
  }
  return undefined;
}

// Whether an answer is old enough to read again: the refresh interval, or after a failure a minute, doubling with
// each failure in a row (`failures`) up to half an hour, so being offline or signed out doesn't start a read a minute.
function due(shared, refreshMs, now = Date.now(), retryMs = 60 * 1000, maxRetryMs = 30 * 60 * 1000) {
  if (!shared) return true;
  if (!shared.error) return now - shared.at >= refreshMs;
  const wait = Math.min(retryMs, refreshMs) * 2 ** Math.max(0, (shared.failures || 1) - 1);
  return now - shared.at >= Math.min(wait, Math.max(refreshMs, maxRetryMs));
}

// The process a window started to read usage. It is the same program as the assistant's own server, so the chat lists
// leave it out when they check whether that server runs.
const readerFile = (id, dir) => path.join(dir, `usage-${id}.reader`);

function noteReader(id, pid, dir = DIR) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(readerFile(id, dir), String(pid));
  } catch { /* the lists then count it for the moment it runs */ }
}

function readerPid(id, dir = DIR) {
  try { return Number(fs.readFileSync(readerFile(id, dir), 'utf8')) || 0; } catch { return 0; }
}

function clearReader(id, pid, dir = DIR) {
  try {
    if (!pid || readerPid(id, dir) === pid) fs.unlinkSync(readerFile(id, dir));
  } catch { /* already gone */ }
}

module.exports = { DIR, LOCK_STALE_MS, readShared, writeShared, claim, due, noteReader, readerPid, clearReader };
