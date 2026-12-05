'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { realPath } = require('../sessions/sessions');
const { startNow } = require('../sessions/process');

const CONFIG = path.join('.vscode', 'ai-status.json');
const SCRIPTS = ['dev', 'start', 'serve'];
const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'build', 'out']);
const INSPECTOR_PORTS = new Set([9229, 9230]);
const INTERPRETERS = new Set(['node', 'python', 'python3', 'bun', 'deno', 'ruby']);
// Editors, assistants and the game itself sit in the repo and hold ports too, but are never servers to stop. Nor is
// adb's daemon: a dev script's `adb reverse` starts it in the repo, and it outlives every server there. Nor a browser a
// chat or test started with its profile in the repo and a debugging port open.
const NEVER = /Visual Studio Code|Code Helper|Cursor\.app|Google Chrome|Chromium|chrome-headless-shell|(^|\/)claude(\s|$)|@anthropic-ai\/|(^|\/)codex(\s|$)|@openai\/codex|(^|\/)agy(\s|$)|(^|\/)adb(\s|$)/;
const GODOT = /(^|\/)Godot[^/\s]*(\s|$)/;
// Servers that listen on UDP or start from elsewhere, so a TCP listener check alone misses them.
const SERVER_ARGS = /(^|\s)--server(\s|=|$)|(^|\/)llama-server(\s|$)/;

function run(file, args) {
  return new Promise((resolve) => execFile(file, args, { maxBuffer: 32 * 1024 * 1024 }, (_error, stdout) => resolve(stdout || '')));
}

// `ps -axww -o pid=,ppid=,command=`
function parseProcesses(text) {
  const processes = new Map();
  for (const line of text.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (match) processes.set(Number(match[1]), { pid: Number(match[1]), ppid: Number(match[2]), command: match[3] });
  }
  return processes;
}

// `lsof -F pn` output: a `p<pid>` line, then that process's `n<name>` lines.
function parseLsof(text) {
  const names = new Map();
  let pid;
  for (const line of text.split('\n')) {
    if (line[0] === 'p') { pid = Number(line.slice(1)); if (!names.has(pid)) names.set(pid, []); }
    else if (line[0] === 'n' && pid) names.get(pid).push(line.slice(1));
  }
  return names;
}

function portsOf(names) {
  const ports = [];
  for (const name of names) {
    const colon = name.lastIndexOf(':');
    if (colon < 0) continue;
    const port = Number(name.slice(colon + 1));
    if (Number.isInteger(port) && port > 0) ports.push(port);
  }
  return ports;
}

const within = (file, folder) => Boolean(file) && Boolean(folder) && (file === folder || file.startsWith(folder.endsWith(path.sep) ? folder : folder + path.sep));

function inside(file, folder) {
  return within(file, folder) || within(realPath(file), realPath(folder));
}

function mentions(command, folder) {
  const matches = (dir) => Boolean(dir) && new RegExp(`${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=[/\\s"']|$)`).test(command);
  const real = realPath(folder);
  return matches(folder) || (real !== folder && matches(real));
}

// A short name for a server's command: the npm package or script it runs, then its first word.
function label(command) {
  if (/(^|\/)llama-server(\s|$)/.test(command)) return 'llama-server';
  if (GODOT.test(command)) return 'Godot server';
  const tokens = command.split(/\s+/);
  const pkg = /node_modules\/((?:@[^/\s]+\/)?[^/\s]+)\//.exec(command);
  let index = 0;
  let name = path.basename(tokens[0]);
  if (pkg) {
    index = tokens.findIndex((token) => token.includes(`node_modules/${pkg[1]}/`));
    name = pkg[1];
  } else if (INTERPRETERS.has(name.replace(/[\d.]+$/, '')) && tokens[1] && !tokens[1].startsWith('-')) {
    index = 1;
    name = path.basename(tokens[1]).replace(/\.(m?js|py|ts)$/, '');
  }
  const verb = tokens[index + 1];
  return verb && /^[a-z][\w-]*$/.test(verb) ? `${name} ${verb}` : name;
}

// Servers running from the given folders: processes listening on a TCP port (or known UDP servers) whose working
// folder is inside one, or whose command names one. A server's child processes group under it.
function findServers({ processes, listening, cwds, roots, exclude = [] }) {
  const excluded = new Set(exclude);
  const candidates = new Set(listening.keys());
  for (const proc of processes.values()) if (SERVER_ARGS.test(proc.command)) candidates.add(proc.pid);
  const matched = new Map();
  for (const pid of candidates) {
    const proc = processes.get(pid);
    if (!proc || excluded.has(pid) || NEVER.test(proc.command)) continue;
    if (GODOT.test(proc.command) && !SERVER_ARGS.test(proc.command)) continue;
    const cwd = cwds.get(pid);
    const root = roots.find((folder) => inside(cwd, folder) || mentions(proc.command, folder));
    if (root) matched.set(pid, { root, cwd: inside(cwd, root) ? cwd : root });
  }
  const groups = new Map();
  for (const pid of matched.keys()) {
    let top = pid;
    const visited = new Set([pid]);
    for (let up = processes.get(pid).ppid; up > 1 && processes.has(up) && !visited.has(up); up = processes.get(up).ppid) {
      visited.add(up);
      if (matched.has(up)) top = up;
    }
    if (!groups.has(top)) groups.set(top, { pid: top, ...matched.get(top), command: processes.get(top).command, name: label(processes.get(top).command), ports: [] });
    groups.get(top).ports.push(...(listening.get(pid) ?? []));
  }
  return [...groups.values()].map((group) => ({ ...group, ports: [...new Set(group.ports)].sort((a, b) => a - b) }));
}

function descendants(pid, processes) {
  const found = [];
  const queue = [pid];
  while (queue.length) {
    const parent = queue.shift();
    for (const proc of processes.values()) if (proc.ppid === parent && !found.includes(proc.pid)) { found.push(proc.pid); queue.push(proc.pid); }
  }
  return found;
}

function ancestors(pid, processes) {
  const found = [];
  for (let at = pid; at > 1 && processes.has(at) && !found.includes(at); at = processes.get(at).ppid) found.push(at);
  return found;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return undefined; }
}

function readConfig(root) {
  return readJson(path.join(root, CONFIG)) ?? {};
}

// What can be started: the repo's `servers` in .vscode/ai-status.json, or else every package.json (the root's and
// its folders') with a dev, start or serve script. A configured server's `modes` are the commands to pick from on
// each start; `stop: "interrupt"` stops it with Ctrl+C in its terminal, for a server that must shut down cleanly.
function detectServers(root, config = readConfig(root)) {
  if (Array.isArray(config.servers)) {
    return config.servers.map((server) => {
      const modes = (Array.isArray(server.modes) ? server.modes : [])
        .filter((mode) => mode && typeof mode.name === 'string' && mode.name && typeof mode.command === 'string' && mode.command)
        .map((mode) => ({ name: mode.name, command: mode.command, detail: mode.detail, url: mode.url }));
      return {
        name: server.name || path.basename(path.resolve(root, server.cwd || '.')),
        cwd: path.resolve(root, server.cwd || '.'),
        command: server.command || modes[0]?.command,
        url: server.url,
        modes,
        stop: server.stop === 'interrupt' ? 'interrupt' : 'signal',
      };
    }).filter((server) => server.command);
  }
  let folders = [];
  try {
    folders = fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !SKIPPED_DIRS.has(entry.name))
      .map((entry) => path.join(root, entry.name));
  } catch { /* unreadable folder */ }
  const servers = [];
  for (const folder of [root, ...folders]) {
    const scripts = readJson(path.join(folder, 'package.json'))?.scripts ?? {};
    const script = SCRIPTS.find((name) => typeof scripts[name] === 'string');
    if (script) servers.push({ name: path.basename(folder), cwd: folder, command: `npm run ${script}`, modes: [], stop: 'signal' });
  }
  return servers;
}

// A Godot project gets a game button; `game` in the config gives its arguments, or false hides it. Its `modes` are
// the ways to start it, picked on each click, each mode's arguments added after the game's own. Its `app` is the
// engine to run, a path from the repo's folder when not absolute (a repo with its own engine build beside it).
function detectGame(root, config = readConfig(root)) {
  if (config.game === false || !fs.existsSync(path.join(root, 'project.godot'))) return undefined;
  const modes = (Array.isArray(config.game?.modes) ? config.game.modes : [])
    .filter((mode) => mode && typeof mode.name === 'string' && mode.name)
    .map((mode) => ({ name: mode.name, args: Array.isArray(mode.args) ? mode.args : [], detail: mode.detail }));
  return { root, name: config.game?.name || 'Game', args: Array.isArray(config.game?.args) ? config.game.args : [], app: typeof config.game?.app === 'string' && config.game.app ? path.resolve(root, config.game.app) : undefined, modes };
}

// A pick list's order: the mode used last first, so Enter repeats it; the rest as configured.
function lastFirst(modes, last) {
  return [...modes].sort((a, b) => (b.name === last) - (a.name === last));
}

// The command line for a launch: the game's arguments, then the mode's.
function gameArgs(game, mode) {
  return [...game.args, ...(mode?.args ?? [])];
}

function godotApp(configured, applications = '/Applications') {
  if (configured) return fs.existsSync(configured) ? configured : undefined;
  try {
    const apps = fs.readdirSync(applications).filter((name) => /^Godot.*\.app$/.test(name)).sort((a, b) => (a === 'Godot.app' ? -1 : b === 'Godot.app' ? 1 : a.localeCompare(b)));
    return apps.length ? path.join(applications, apps[0]) : undefined;
  } catch { return undefined; }
}

// One server among the repo's: two can share a folder, so the folder alone doesn't name one.
function serverKey(definition) {
  return `${definition.cwd}\n${definition.name}`;
}

// An address as typed in the config may leave out its scheme (`localhost:5173`); it is a web page all the same.
function withScheme(url) {
  return /^[a-z][a-z\d+.-]*:\/\//i.test(url) ? url : `http://${url}`;
}

// The port an address reaches, its scheme's own when it names none; undefined for one that isn't an address.
function portOf(url) {
  try {
    const parsed = new URL(withScheme(url));
    return Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80);
  } catch { return undefined; }
}

// The definition a running server belongs to: the one with the most specific folder, and among several in that folder,
// the one whose address the server listens on, else the first.
function ownerOf(server, definitions) {
  const owners = definitions.filter((other) => inside(server.cwd, other.cwd));
  const longest = Math.max(...owners.map((other) => realPath(other.cwd).length));
  const nearest = owners.filter((other) => realPath(other.cwd).length === longest);
  return nearest.find((other) => other.url && (server.ports ?? []).includes(portOf(other.url))) ?? nearest[0];
}

// The running servers started from a definition's folder.
function runningFor(definition, definitions, running) {
  return running.filter((server) => ownerOf(server, definitions) === definition);
}

// How a click stops each server: Ctrl+C for one running in the terminal of a definition that asks for it (`shells`,
// definition → that terminal's shell pid), signals for every other, leftovers in the folder included.
function stopPlan(servers, definitions, shells, processes) {
  const shellOf = (server) => [...shells].find(([definition, shell]) => shell
    && runningFor(definition, definitions, [server]).length
    && ancestors(server.pid, processes).includes(shell))?.[0];
  return {
    interrupted: [...new Set(servers.map(shellOf).filter(Boolean))],
    signalled: servers.filter((server) => !shellOf(server)),
  };
}

function urlFor(definition, servers) {
  if (definition.url) return withScheme(definition.url);
  const port = servers.flatMap((server) => server.ports).find((value) => !INSPECTOR_PORTS.has(value));
  return port ? `http://localhost:${port}` : undefined;
}

async function scan(roots, exclude = []) {
  if (!roots.length) return { processes: new Map(), servers: [] };
  const [ps, tcp] = await Promise.all([run('ps', ['-axww', '-o', 'pid=,ppid=,command=']), run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pn'])]);
  const processes = parseProcesses(ps);
  const listening = new Map([...parseLsof(tcp)].map(([pid, names]) => [pid, portsOf(names)]));
  const excluded = new Set([...exclude, ...ancestors(process.pid, processes)]);
  const candidates = new Set();
  const consider = (pid) => {
    const proc = processes.get(pid);
    if (!proc || excluded.has(pid) || NEVER.test(proc.command)) return;
    if (GODOT.test(proc.command) && !SERVER_ARGS.test(proc.command)) return;
    candidates.add(pid);
  };
  for (const pid of listening.keys()) consider(pid);
  for (const proc of processes.values()) if (SERVER_ARGS.test(proc.command)) consider(proc.pid);
  const cwdText = candidates.size ? await run('lsof', ['-a', '-d', 'cwd', '-F', 'pn', '-p', [...candidates].join(',')]) : '';
  const cwds = new Map([...parseLsof(cwdText)].map(([pid, names]) => [pid, names[0]]));
  return { processes, servers: findServers({ processes, listening, cwds, roots, exclude: [...excluded] }) };
}

// SIGTERM to each server and its children, then SIGKILL to whatever is still running a moment later.
function stop(servers, processes, graceMs = 2500) {
  const pids = [...new Set(servers.flatMap((server) => [server.pid, ...descendants(server.pid, processes)]))];
  const starts = new Map(pids.map((pid) => [pid, startNow(pid)]));
  const signal = (pid, name) => { try { process.kill(pid, name); return true; } catch { return false; } };
  const signalled = pids.filter((pid) => signal(pid, 'SIGTERM'));
  setTimeout(() => signalled.forEach((pid) => {
    const expected = starts.get(pid);
    if (!expected || startNow(pid) === expected) signal(pid, 'SIGKILL');
  }), graceMs).unref?.();
  return signalled;
}

module.exports = { CONFIG, serverKey, portOf, parseProcesses, parseLsof, portsOf, label, findServers, descendants, ancestors, readConfig, detectServers, detectGame, lastFirst, gameArgs, godotApp, runningFor, stopPlan, urlFor, scan, stop };
