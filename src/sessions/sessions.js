'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalize, sharedProcessTable, startNow } = require('./process');

const STATUS_DIR = path.join(os.homedir(), '.claude', 'session-status');
const PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');
const HIDDEN_FILE = path.join(os.homedir(), '.claude', 'session-status-hidden.json');
const OPEN_FILE = path.join(os.homedir(), '.claude', 'session-status-open.json');
const OPEN_REQUEST_MS = 60 * 1000;
const TAIL_BYTES = 256 * 1024;
// A turn can write more than the tail (a screenshot is one long line), so a first read that finds no title or message
// looks further back, up to this.
const MAX_TAIL_BYTES = 16 * 1024 * 1024;
const INTERRUPT_PREFIX = '[Request interrupted by user';
const RECENT_MS = 24 * 60 * 60 * 1000;
const ALWAYS_SHOWN = new Set(['working', 'waiting']);
// A chat's leftover files (its lock, seen mark, half-written temporaries) once nothing has touched them for this long.
const LEFTOVER_MS = 60 * 60 * 1000;
const SWEEP_MS = 10 * 60 * 1000;
const OLD_STAT_MS = 30 * 1000;

// Alive only if a process has the number and, when the hook recorded its start time, started then: numbers are reused,
// so a chat left behind by a crash would otherwise show as running, and End could stop whatever has its number now.
// A record with no process to check (the hook couldn't name one) counts as running for a day after its last change.
function isAlive(pid, record, startOf = sharedProcessTable.startOf, now = Date.now()) {
  if (!Number.isInteger(pid) || pid <= 1) return !record?.at || now - record.at * 1000 < RECENT_MS;
  try { process.kill(pid, 0); } catch (error) { if (error.code !== 'EPERM') return false; }
  const expected = normalize(record?.pidStart);
  if (!expected) return true;
  const listed = startOf(pid, (record.at || 0) * 1000);
  return !listed || listed.start === expected;
}

// The files a chat leaves in the status folder: <id>.json, .seen, .lock and temporaries named <id>.<anything>.tmp.
const chatOf = (name) => name.slice(0, name.indexOf('.'));

function removeChat(dir, id) {
  for (const suffix of ['json', 'seen', 'lock']) {
    try { fs.unlinkSync(path.join(dir, `${id}.${suffix}`)); } catch { /* already gone */ }
  }
}

// Clears what ended chats leave: a lock or seen mark with no status beside it, and any temporary, once untouched for an hour.
function sweepLeftovers(dir, now = Date.now()) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return; }
  const live = new Set(names.filter((name) => name.endsWith('.json')).map(chatOf));
  for (const name of names) {
    if (name.endsWith('.json') || !name.includes('.')) continue;
    if (!name.endsWith('.tmp') && live.has(chatOf(name))) continue;
    const file = path.join(dir, name);
    try { if (now - fs.statSync(file).mtimeMs > LEFTOVER_MS) fs.unlinkSync(file); } catch { /* gone meanwhile */ }
  }
}

function readTail(file, bytes = TAIL_BYTES) {
  const fd = fs.openSync(file, 'r');
  try {
    const { size } = fs.fstatSync(fd);
    const start = Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - start);
    const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, start);
    const text = buffer.toString('utf8', 0, bytesRead);
    if (start <= 0) return text;
    const nl = text.indexOf('\n');
    return nl < 0 ? '' : text.slice(nl + 1);
  } finally { fs.closeSync(fd); }
}

// Written beside the target and renamed over it, named per process so two windows writing at once never share one.
function writeAtomic(file, text) {
  const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.writeFileSync(temporary, text);
    fs.renameSync(temporary, file);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* never written */ }
    throw error;
  }
}

// Reads the title, last prompt, cwd, last message time, and whether the latest turn was interrupted (Stop hooks don't fire on interrupts).
// What the text doesn't hold is left undefined, so an earlier read can fill it in.
function parseTranscriptTail(text) {
  let customTitle, aiTitle, lastPrompt, lastMessage;
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0 && !(customTitle && lastPrompt && lastMessage); i--) {
    const line = lines[i];
    if (!line) continue;
    if (lastMessage) {
      if (!((!customTitle && line.includes('"customTitle"'))
        || (!customTitle && !aiTitle && line.includes('"aiTitle"'))
        || (!lastPrompt && line.includes('"lastPrompt"')))) continue;
    } else if (!line.includes('"user"') && !line.includes('"assistant"')
      && !line.includes('"customTitle"') && !line.includes('"aiTitle"') && !line.includes('"lastPrompt"')) {
      continue;
    }
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!customTitle && entry.customTitle) customTitle = entry.customTitle;
    if (!aiTitle && entry.aiTitle) aiTitle = entry.aiTitle;
    if (!lastPrompt && entry.lastPrompt) lastPrompt = entry.lastPrompt;
    if (!lastMessage && (entry.type === 'user' || entry.type === 'assistant') && !entry.isSidechain && !entry.isMeta) lastMessage = entry;
  }
  const content = lastMessage?.type === 'user' ? lastMessage.message?.content : undefined;
  const texts = typeof content === 'string' ? [content] : Array.isArray(content) ? content.filter((part) => part.type === 'text').map((part) => part.text) : [];
  return {
    title: customTitle || aiTitle,
    lastPrompt,
    cwd: lastMessage?.cwd,
    lastActivity: lastMessage ? Date.parse(lastMessage.timestamp) || 0 : undefined,
    interrupted: lastMessage ? texts.some((value) => value?.startsWith(INTERRUPT_PREFIX)) : undefined,
  };
}

const complete = (info) => Boolean((info.title || info.lastPrompt) && info.lastActivity !== undefined);

// Fields the newer text lacks keep their earlier values: a title or message older than the tail is still the latest one.
function mergeInfo(earlier, newer) {
  const merged = { ...earlier };
  for (const [key, value] of Object.entries(newer)) if (value !== undefined) merged[key] = value;
  return merged;
}

// Lists today's chats from Claude's transcripts, with live state from the hook's status files layered on top.
function createReader({ dir = STATUS_DIR, projectsDir = PROJECTS_DIR, hiddenFile = HIDDEN_FILE, alive = isAlive, tail = readTail, now = Date.now } = {}) {
  const transcripts = new Map();
  const projectFiles = new Map();
  const fileStats = new Map();
  let projectsCache = { mtimeMs: -1, names: [] };
  let sweptAt = 0;

  function transcriptInfo(file, stat) {
    try {
      const { mtimeMs, size } = stat ?? fs.statSync(file);
      const cached = transcripts.get(file);
      if (cached && cached.mtimeMs === mtimeMs && cached.size === size) return cached.info;
      let info = parseTranscriptTail(tail(file, TAIL_BYTES));
      if (cached) info = mergeInfo(cached.info, info);
      for (let bytes = TAIL_BYTES * 8; !complete(info) && bytes / 8 < size && bytes <= MAX_TAIL_BYTES; bytes *= 8) {
        const older = parseTranscriptTail(tail(file, bytes));
        info = cached ? mergeInfo(cached.info, older) : older;
      }
      transcripts.set(file, { mtimeMs, size, info });
      return info;
    } catch { return {}; }
  }

  // Claude rewrites old transcripts (e.g. on reload), so mtime only pre-filters; the last message time decides.
  function recentTranscripts(since, currentTime) {
    const found = new Map();
    const seenFiles = new Set();
    let rootStat;
    try { rootStat = fs.statSync(projectsDir); } catch {
      projectsCache = { mtimeMs: -1, names: [] };
      projectFiles.clear();
      return { found, seenFiles };
    }
    if (rootStat.mtimeMs !== projectsCache.mtimeMs) {
      let names;
      try { names = fs.readdirSync(projectsDir); } catch { return { found, seenFiles }; }
      projectsCache = { mtimeMs: rootStat.mtimeMs, names };
    }
    const activeProjects = new Set(projectsCache.names);
    for (const cachedProject of projectFiles.keys()) {
      if (!activeProjects.has(cachedProject)) projectFiles.delete(cachedProject);
    }
    for (const project of projectsCache.names) {
      const projectDir = path.join(projectsDir, project);
      let dirStat;
      try { dirStat = fs.statSync(projectDir); } catch { projectFiles.delete(project); continue; }
      let entry = projectFiles.get(project);
      let dirChanged = false;
      if (!entry || entry.mtimeMs !== dirStat.mtimeMs) {
        let names;
        try { names = fs.readdirSync(projectDir).filter((name) => name.endsWith('.jsonl')); } catch { continue; }
        entry = { mtimeMs: dirStat.mtimeMs, names };
        projectFiles.set(project, entry);
        dirChanged = true;
      }
      for (const name of entry.names) {
        const file = path.join(projectDir, name);
        seenFiles.add(file);
        const cachedStat = fileStats.get(file);
        let stat = cachedStat?.stat;
        if (!cachedStat || dirChanged || stat.mtimeMs >= since || currentTime - cachedStat.checkedAt >= OLD_STAT_MS || currentTime < cachedStat.checkedAt) {
          try { stat = fs.statSync(file); } catch { fileStats.delete(file); continue; }
          fileStats.set(file, { stat, checkedAt: currentTime });
        }
        if (stat.mtimeMs >= since) found.set(path.basename(name, '.jsonl'), { file, stat });
      }
    }
    return { found, seenFiles };
  }

  function liveRecords() {
    const records = new Map();
    let names;
    try { names = fs.readdirSync(dir).filter((name) => name.endsWith('.json')); } catch { return records; }
    for (const name of names) {
      const file = path.join(dir, name);
      let record;
      try { record = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
      if (alive(record.pid, record, undefined, now())) records.set(record.id, record);
      else removeChat(dir, chatOf(name));
    }
    return records;
  }

  return function readSessions(options = {}) {
    const currentTime = now();
    const since = currentTime - RECENT_MS;
    if (currentTime - sweptAt >= SWEEP_MS) {
      sweptAt = currentTime;
      sweepLeftovers(dir, sweptAt);
    }
    const records = liveRecords();
    const { found, seenFiles } = recentTranscripts(since, currentTime);
    const liveFiles = new Set(seenFiles);
    for (const record of records.values()) if (record.transcript) liveFiles.add(record.transcript);
    for (const file of fileStats.keys()) if (!seenFiles.has(file)) fileStats.delete(file);
    for (const file of transcripts.keys()) if (!liveFiles.has(file)) transcripts.delete(file);
    const hidden = options.hidden ?? readHidden(hiddenFile);
    const sessions = [];
    for (const id of new Set([...records.keys(), ...found.keys()])) {
      const record = records.get(id);
      const transcript = found.get(id);
      const info = transcript ? transcriptInfo(transcript.file, transcript.stat) : record?.transcript ? transcriptInfo(record.transcript) : {};
      const recordState = record?.state === 'working' && info.interrupted && !record.activeAgents && !record.backgroundCount ? 'idle' : record?.state;
      const state = recordState ?? 'closed';
      const updatedAt = Math.max((record?.at || 0) * 1000, info.lastActivity || 0);
      if (!ALWAYS_SHOWN.has(state) && updatedAt < since) continue;
      if (!ALWAYS_SHOWN.has(state) && state !== 'done' && !info.title && !info.lastPrompt) continue;
      if (updatedAt <= (hidden[id] ?? 0)) continue;

      const cwd = record?.cwd ?? info.cwd ?? '';
      const rawSize = transcript ? transcript.stat.size : (transcripts.get(record?.transcript)?.size ?? fileSize(record?.transcript));
      sessions.push({
        id,
        kind: 'claude',
        state,
        cwd,
        repo: repoName(cwd),
        title: info.title || info.lastPrompt || 'New session',
        updatedAt,
        completedAt: record?.completedAt || (state === 'done' ? (record?.at || 0) * 1000 : undefined),
        seenAt: Math.max(record?.seenAt || 0, readSeenAt(id, dir)),
        activeAgents: record?.activeAgents || 0,
        pid: Number.isInteger(record?.pid) && record.pid > 1 ? record.pid : 0,
        pidStart: record?.pidStart || '',
        // Rounded to 100 kB so a chat growing as it works doesn't redraw the list every poll.
        size: Math.round(rawSize / 1e5) * 1e5,
      });
    }
    return sessions.sort(compareSessions);
  };
}

function fileSize(file) {
  try { return file ? fs.statSync(file).size : 0; } catch { return 0; }
}

// A small mark on chats that are slow to switch to, as Claude loads the whole transcript, images included;
// a tree item's description can't take a colour, so the colour comes from the mark.
const SIZE_MARKS = [[20e6, ''], [100e6, '🔸 '], [Infinity, '🔺 ']];

function sizeLabel(bytes) {
  if (!bytes) return '';
  const mark = SIZE_MARKS.find(([limit]) => bytes < limit)[1];
  const mb = bytes / 1e6;
  return `${mark}${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

const STATE_ORDER = { waiting: 0, working: 1, done: 2, idle: 3, closed: 4 };

function compareSessions(a, b) {
  return (STATE_ORDER[a.state] ?? 5) - (STATE_ORDER[b.state] ?? 5) || b.updatedAt - a.updatedAt;
}

// Unseen completions first, seen/inactive chats next, work and input requests after them, chats no longer running last.
// Only entering a different group changes placement; message times never do.
function createOrder({ now = Date.now } = {}) {
  const placements = new Map();
  let nextPosition = 0;
  const key = (session) => `${session.kind ?? ''}:${session.id}`;
  const rank = (session) => session.state === 'closed' ? 3 : isUnseen(session) ? 0 : ['working', 'waiting'].includes(session.state) ? 2 : 1;
  const enteredAt = (session) => rank(session) === 0 ? session.completedAt ?? session.updatedAt : rank(session) === 1 ? session.seenAt || session.updatedAt : session.updatedAt;
  return function order(sessions) {
    const changed = sessions.filter((session) => placements.get(key(session))?.rank !== rank(session))
      .sort((a, b) => (enteredAt(a) || 0) - (enteredAt(b) || 0) || key(b).localeCompare(key(a)));
    for (const session of changed) placements.set(key(session), { rank: rank(session), position: ++nextPosition });
    for (const session of sessions) {
      placements.get(key(session)).lastListed = now();
    }
    for (const [id, placement] of placements) if (now() - placement.lastListed > RECENT_MS) placements.delete(id);
    return [...sessions].sort((a, b) => rank(a) - rank(b) || placements.get(key(b)).position - placements.get(key(a)).position);
  };
}

function isUnseen(session) {
  return session.state === 'done' && (session.seenAt || 0) < (session.completedAt ?? session.updatedAt);
}

// Separate from hook state so a seen update cannot overwrite a concurrent agent event.
function readSeenAt(id, dir) {
  try { return Number(fs.readFileSync(path.join(dir, `${id}.seen`), 'utf8')) || 0; } catch { return 0; }
}

function markSeen(id, dir = STATUS_DIR, now = Date.now()) {
  try { writeAtomic(path.join(dir, `${id}.seen`), String(now)); } catch { /* session ended meanwhile */ }
}

function readHidden(file = HIDDEN_FILE) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}

// Hidden until the chat has newer activity; entries older than the list window are pruned.
function hideSession(id, file = HIDDEN_FILE, now = Date.now()) {
  const hidden = Object.fromEntries(Object.entries(readHidden(file)).filter(([, at]) => now - at < RECENT_MS));
  hidden[id] = now;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomic(file, JSON.stringify(hidden));
}

// Ends a chat: stops its Claude process if it still runs (its transcript is kept, so it can be reopened) and takes it
// off the list until it has newer activity. Returns whether a process was stopped. A process whose start time isn't the
// one the hook recorded is another program given the chat's old number, and is left alone.
function endSession(session, { file = HIDDEN_FILE, kill = process.kill, alive = isAlive, startOf = startNow, now = Date.now() } = {}) {
  let stopped = false;
  const same = !session?.pidStart || startOf(session.pid) === normalize(session.pidStart);
  if (session?.pid > 1 && same && alive(session.pid)) {
    try { kill(session.pid, 'SIGTERM'); stopped = true; } catch { /* already gone */ }
  }
  hideSession(session.id, file, now);
  return stopped;
}

function unhideAll(file = HIDDEN_FILE) {
  try { fs.unlinkSync(file); } catch { /* nothing hidden */ }
}

// Asks whichever window has the chat's folder open to switch to it; focusing that window alone leaves its last chat showing.
function requestOpen(session, file = OPEN_FILE, now = Date.now()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomic(file, JSON.stringify({ id: session.id, kind: session.kind, cwd: session.cwd, at: now }));
}

// Returns the pending request if it belongs to one of these folders, removing it so only one window acts on it.
function claimOpenRequest(folders, file = OPEN_FILE, now = Date.now()) {
  let request;
  try { request = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return undefined; }
  const fresh = now - request.at < OPEN_REQUEST_MS;
  if (fresh && !folderFor(request.cwd, folders)) return undefined;
  try { fs.unlinkSync(file); } catch { return undefined; }
  return fresh ? request : undefined;
}

function summarize(sessions) {
  return {
    working: sessions.filter((session) => session.state === 'working').length,
    waiting: sessions.filter((session) => session.state === 'waiting').length,
    unseen: sessions.filter(isUnseen).length,
  };
}

const realPaths = new Map();

// A folder as the disk names it, so a repo opened through a link and chats started in its real folder (or the other
// way round) match; a folder that no longer exists is named from its nearest folder that does.
function realPath(folder) {
  if (!folder) return '';
  if (!realPaths.has(folder)) {
    let real;
    try { real = fs.realpathSync.native(folder); } catch {
      const parent = path.dirname(folder);
      real = parent === folder ? folder : path.join(realPath(parent), path.basename(folder));
    }
    realPaths.set(folder, real);
  }
  return realPaths.get(folder);
}

const within = (cwd, folder) => cwd === folder || cwd.startsWith(folder.endsWith(path.sep) ? folder : folder + path.sep);

function folderFor(cwd, folders) {
  if (!cwd) return undefined;
  return folders.find((folder) => within(cwd, folder)) ?? folders.find((folder) => within(realPath(cwd), realPath(folder)));
}

const repoRoots = new Map();

// Nearest ancestor with a .git entry, so subfolder chats from other windows share their repo's group; by its real path,
// so one repo reached through a link and its real folder is one group.
function repoRoot(cwd) {
  if (!cwd) return '';
  if (!repoRoots.has(cwd)) {
    let dir = realPath(cwd);
    while (!fs.existsSync(path.join(dir, '.git')) && path.dirname(dir) !== dir) dir = path.dirname(dir);
    repoRoots.set(cwd, fs.existsSync(path.join(dir, '.git')) ? realPath(dir) : realPath(cwd));
  }
  return repoRoots.get(cwd);
}

// A chat's repo by name, whichever of its folders the chat is in.
function repoName(cwd) {
  return cwd ? path.basename(repoRoot(cwd)) : '';
}

// How much a chat needs looking at, for ordering repos: a finish not yet seen, then work or a question, then chats at
// rest (finished and seen, or idle), then closed ones. Chats within a repo keep the list's own order.
function urgency(session) {
  if (isUnseen(session)) return 0;
  if (session.state === 'working' || session.state === 'waiting') return 1;
  return session.state === 'closed' ? 3 : 2;
}

// One group per repo: this window's folders first while one of their chats is running, then by each group's most
// urgent chat, so a repo at work sits above one whose chats are only finished, and a repo whose chats have all closed
// falls below every other, this window's included. Repos alike keep the order of their chats in the input.
function groupByRepo(sessions, folders) {
  const groups = new Map();
  for (const session of sessions) {
    const folder = folderFor(session.cwd, folders);
    const key = folder ?? repoRoot(session.cwd);
    if (!groups.has(key)) groups.set(key, { key, name: path.basename(realPath(key)) || 'Unknown folder', current: Boolean(folder), sessions: [] });
    groups.get(key).sessions.push(session);
  }
  const pinned = (group) => group.current && group.sessions.some((session) => session.state !== 'closed');
  const most = (group) => Math.min(...group.sessions.map(urgency));
  return [...groups.values()].sort((a, b) => pinned(b) - pinned(a) || most(a) - most(b));
}

function ago(timestamp, now = Date.now()) {
  const minutes = Math.floor((now - timestamp) / 60000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

module.exports = { STATUS_DIR, RECENT_MS, writeAtomic, readTail, isAlive, sweepLeftovers, createReader, createOrder, readHidden, compareSessions, parseTranscriptTail, sizeLabel, summarize, isUnseen, markSeen, hideSession, endSession, unhideAll, requestOpen, claimOpenRequest, realPath, folderFor, repoRoot, repoName, groupByRepo, ago };
