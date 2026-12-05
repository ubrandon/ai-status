'use strict';
const path = require('node:path');
const { execFile } = require('node:child_process');
const vscode = require('vscode');
const { CONFIG, serverKey, portOf, detectServers, detectGame, lastFirst, gameArgs, godotApp, runningFor, stopPlan, urlFor, scan, stop } = require('./servers');

// The timer's step, and how often it looks while a server is starting. Otherwise a look costs more than it finds
// (ps and lsof over every process), so they are further apart; a click or the window coming forward looks at once.
const POLL_MS = 3000;
const IDLE_POLL_MS = 9000;
const UNFOCUSED_POLL_MS = 15000;
const STARTING_MS = 60000;
const PRIORITY = 98;
const LAST_MODE = 'aiStatus.game.lastMode';
const LAST_SERVER_MODE = 'aiStatus.servers.lastMode:';

// The buttons run commands the repo itself names (its scripts, .vscode/ai-status.json, its engine), so a repo not yet
// trusted gets none of them until it is.
function activate(context) {
  if (vscode.workspace.isTrusted !== false) return run(context);
  context.subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(() => run(context)));
}

function run(context) {
  const toggle = vscode.window.createStatusBarItem('aiStatus.servers', vscode.StatusBarAlignment.Left, PRIORITY);
  toggle.name = 'Repo Servers';
  toggle.command = 'aiStatus.servers.toggle';
  const game = vscode.window.createStatusBarItem('aiStatus.game', vscode.StatusBarAlignment.Left, PRIORITY - 20);
  game.name = 'Launch Game';
  game.command = 'aiStatus.game.launch';
  const items = new Map();
  const terminals = new Map();
  const starting = new Map();
  // The mode each server was last started in, whose URL wins over the server's own.
  const chosen = new Map();
  let definitions = [];
  let gameInfo;
  let running = [];
  let processes = new Map();
  let polledAt = 0;
  let inflight = null;
  let disposed = false;
  const stopTimers = new Set();

  function roots() {
    return (vscode.workspace.workspaceFolders ?? []).filter(({ uri }) => uri.scheme === 'file').map(({ uri }) => uri.fsPath);
  }

  function urlOf(definition, mine) {
    return urlFor({ ...definition, url: chosen.get(serverKey(definition))?.url ?? definition.url }, mine);
  }

  function detect() {
    definitions = roots().flatMap((root) => detectServers(root));
    gameInfo = roots().map((root) => detectGame(root)).find(Boolean);
    for (const [key, item] of items) if (!definitions.some((definition) => serverKey(definition) === key)) { item.dispose(); items.delete(key); }
    definitions.forEach((definition, index) => {
      const key = serverKey(definition);
      if (items.has(key)) return;
      const item = vscode.window.createStatusBarItem(`aiStatus.server.${key.replace(/\n/g, ':')}`, vscode.StatusBarAlignment.Left, PRIORITY - 1 - index);
      item.name = `Server: ${definition.name}`;
      items.set(key, item);
    });
    render();
  }

  async function poll(force = false) {
    if (disposed) return;
    if (inflight) {
      if (!force) return;
      await inflight;
      if (disposed) return;
    }
    const now = Date.now();
    const wait = !vscode.window.state.focused ? UNFOCUSED_POLL_MS : starting.size ? POLL_MS : IDLE_POLL_MS;
    // Half a step of slack, as a timer never lands exactly on its step.
    if (!force && now - polledAt < wait - POLL_MS / 2) return;
    polledAt = now;
    const current = (async () => {
      ({ processes, servers: running } = await scan(roots()));
    })();
    inflight = current;
    try { await current; } finally { if (inflight === current) inflight = null; }
    if (!disposed) render();
  }

  function render() {
    for (const [key, at] of starting) if (Date.now() - at > STARTING_MS || definitions.some((definition) => serverKey(definition) === key && runningFor(definition, definitions, running).length)) starting.delete(key);

    if (running.length) {
      toggle.text = `$(debug-stop) Servers (${running.length})`;
      toggle.tooltip = tooltip('Click to stop every server running from this repo:', running.map(describe));
      toggle.show();
    } else if (definitions.length) {
      toggle.text = '$(play) Servers';
      toggle.tooltip = tooltip('Nothing running. Click to start:', definitions.map(startLine));
      toggle.show();
    } else toggle.hide();

    for (const definition of definitions) {
      const key = serverKey(definition);
      const item = items.get(key);
      const mine = runningFor(definition, definitions, running);
      const url = urlOf(definition, mine);
      const port = url && portOf(url);
      item.command = { command: 'aiStatus.servers.show', title: 'Open or start', arguments: [key] };
      if (mine.length) {
        item.text = `$(globe) ${definition.name}${port ? ` :${port}` : ''}`;
        item.tooltip = tooltip(url ? `Click to open ${url}` : `${definition.name} is running (no port yet)`, mine.map(describe));
      } else if (starting.has(key)) {
        item.text = `$(sync~spin) ${definition.name}`;
        item.tooltip = `Starting \`${definition.command}\` in ${definition.cwd}. Click to show its terminal.`;
      } else {
        item.text = `$(circle-slash) ${definition.name}`;
        item.tooltip = `Not running. Click to start ${startLine(definition)} in ${definition.cwd}`;
      }
      item.show();
    }

    if (gameInfo) {
      game.text = `$(game) ${gameInfo.name}`;
      game.tooltip = gameInfo.modes.length
        ? tooltip(`Launch ${path.basename(gameInfo.root)} in ${engineName(gameInfo)}, picking how it starts:`, gameInfo.modes.map((mode) => `${mode.name}: \`${gameArgs(gameInfo, mode).join(' ')}\``))
        : `Launch ${path.basename(gameInfo.root)} in ${engineName(gameInfo)}${gameInfo.args.length ? ` with ${gameInfo.args.join(' ')}` : ''}`;
      game.show();
    } else game.hide();
  }

  async function start(definition) {
    const mode = await pickServerMode(definition);
    if (mode === undefined) return;
    const key = serverKey(definition);
    if (mode) chosen.set(key, mode);
    let terminal = terminals.get(key);
    if (!terminal || terminal.exitStatus) {
      terminal = vscode.window.createTerminal({ name: definition.name, cwd: definition.cwd, iconPath: new vscode.ThemeIcon('globe') });
      terminals.set(key, terminal);
    }
    terminal.sendText(mode?.command ?? definition.command);
    terminal.show(true);
    starting.set(key, Date.now());
    render();
  }

  // Nothing running: starts the repo's servers. Something running: stops them; each server's own button opens it.
  async function toggleServers() {
    await poll(true);
    if (!running.length) {
      for (const definition of definitions) await start(definition);
      return;
    }
    await stopAll();
  }

  // Ctrl+C in its terminal for a server that must shut down cleanly (`stop: "interrupt"`) and runs in the terminal the
  // extension started; signals for the rest, so leftovers that outlived that terminal's command stop too. A terminal
  // of a server stopped that way stays, where its own shutdown runs.
  async function stopAll() {
    const stopped = running;
    const shells = new Map();
    for (const definition of definitions) {
      const terminal = terminals.get(serverKey(definition));
      if (definition.stop === 'interrupt' && terminal && !terminal.exitStatus) shells.set(definition, await terminal.processId);
    }
    const { interrupted, signalled } = stopPlan(stopped, definitions, shells, processes);
    for (const definition of interrupted) terminals.get(serverKey(definition))?.sendText('\u0003', false);
    stop(signalled, processes);
    for (const definition of definitions) {
      if (shells.has(definition) || !runningFor(definition, definitions, signalled).length) continue;
      terminals.get(serverKey(definition))?.dispose();
      terminals.delete(serverKey(definition));
    }
    vscode.window.setStatusBarMessage(`Stopping ${stopped.map((server) => server.name).join(', ')}`, 4000);
    const schedulePoll = (delay) => {
      const handle = setTimeout(() => { stopTimers.delete(handle); poll(true); }, delay);
      stopTimers.add(handle);
    };
    schedulePoll(800);
    schedulePoll(3500);
    if (interrupted.length) schedulePoll(15000);
  }

  async function show(key) {
    const definition = definitions.find((candidate) => serverKey(candidate) === key);
    if (!definition) return;
    // Looked up afresh, so a server started or stopped elsewhere since the last look isn't started twice or opened dead.
    await poll(true);
    const mine = runningFor(definition, definitions, running);
    const url = urlOf(definition, mine);
    if (mine.length && url) return openUrl(url);
    if (mine.length || starting.has(key)) return terminals.get(key)?.show();
    await start(definition);
  }

  // With modes, the last one launched is first in the list, so Enter starts it again.
  async function pickMode(info) {
    if (!info.modes.length) return null;
    const last = context.workspaceState.get(LAST_MODE);
    const picked = await vscode.window.showQuickPick(lastFirst(info.modes, last).map((mode) => ({
      label: mode.name,
      description: mode.name === last ? 'last used' : undefined,
      detail: mode.detail ?? gameArgs(info, mode).join(' '),
      mode,
    })), { title: `Launch ${path.basename(info.root)}`, placeHolder: 'How should the game start?' });
    if (!picked) return undefined;
    await context.workspaceState.update(LAST_MODE, picked.mode.name);
    return picked.mode;
  }

  // A server's modes, picked on each start like the game's; null without modes, undefined when the pick is dismissed.
  async function pickServerMode(definition) {
    if (!definition.modes.length) return null;
    const key = LAST_SERVER_MODE + serverKey(definition);
    // Modes were once remembered by folder alone.
    const last = context.workspaceState.get(key) ?? context.workspaceState.get(LAST_SERVER_MODE + definition.cwd);
    const picked = await vscode.window.showQuickPick(lastFirst(definition.modes, last).map((mode) => ({
      label: mode.name,
      description: mode.name === last ? 'last used' : undefined,
      detail: mode.detail ?? mode.command,
      mode,
    })), { title: `Start ${definition.name}`, placeHolder: 'Which way should it start?' });
    if (!picked) return undefined;
    await context.workspaceState.update(key, picked.mode.name);
    return picked.mode;
  }

  async function launchGame() {
    const info = gameInfo;
    if (!info) return;
    const app = godotApp(info.app);
    if (!app) return vscode.window.showErrorMessage(info.app
      ? `The game's engine was not found at ${info.app} ("game.app" in ${CONFIG}).`
      : `Godot was not found in /Applications. Set "game.app" in ${CONFIG}.`);
    const mode = await pickMode(info);
    if (mode === undefined) return;
    execFile('open', ['-n', '-a', app, '--args', '--path', info.root, ...gameArgs(info, mode)], (error) => {
      if (error) vscode.window.showErrorMessage(`Could not launch the game: ${error.message}`);
    });
    vscode.window.setStatusBarMessage(`Launching ${path.basename(info.root)}${mode ? ` (${mode.name})` : ''}…`, 4000);
  }

  let watchers = [];
  let watcherDisposables = [];
  function watchFolders() {
    watcherDisposables.forEach((d) => d.dispose());
    watchers.forEach((w) => w.dispose());
    watchers = roots().map((root) => vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, '{package.json,*/package.json,project.godot,.vscode/ai-status.json}')));
    watcherDisposables = watchers.flatMap((watcher) => [watcher.onDidCreate, watcher.onDidChange, watcher.onDidDelete].map((event) => event(detect)));
  }
  watchFolders();

  const timer = setInterval(poll, POLL_MS);
  context.subscriptions.push(toggle, game,
    {
      dispose: () => {
        disposed = true;
        clearInterval(timer);
        stopTimers.forEach(clearTimeout);
        stopTimers.clear();
        watcherDisposables.forEach((d) => d.dispose());
        watchers.forEach((w) => w.dispose());
        items.forEach((item) => item.dispose());
      },
    },
    vscode.workspace.onDidChangeWorkspaceFolders(() => { watchFolders(); detect(); poll(true); }),
    vscode.window.onDidChangeWindowState((state) => state.focused && poll(true)),
    vscode.window.onDidCloseTerminal((closed) => { for (const [key, terminal] of terminals) if (terminal === closed) terminals.delete(key); }),
    vscode.commands.registerCommand('aiStatus.servers.toggle', toggleServers),
    vscode.commands.registerCommand('aiStatus.servers.show', show),
    vscode.commands.registerCommand('aiStatus.game.launch', launchGame));
  detect();
  poll(true);
}

// A server as its start tooltips show it: its command, or the modes it asks between.
function startLine(definition) {
  return definition.modes.length
    ? `${definition.name}: pick ${definition.modes.map((mode) => mode.name).join(' or ')}`
    : `${definition.name}: \`${definition.command}\``;
}

// VS Code's integrated browser, unless `aiStatus.servers.openIn` says the system's or this VS Code has none.
async function openUrl(url) {
  if (vscode.workspace.getConfiguration('aiStatus.servers').get('openIn', 'vscode') === 'vscode') {
    try {
      await vscode.commands.executeCommand('workbench.action.browser.open', url);
      return;
    } catch { /* no integrated browser in this VS Code */ }
  }
  await vscode.env.openExternal(vscode.Uri.parse(url));
}

function describe(server) {
  return `${server.name}${server.ports.length ? ` (port ${server.ports.join(', ')})` : ''}, pid ${server.pid}, in ${server.cwd}`;
}

// The engine's name as its app is called: Godot, or a repo's own engine build.
function engineName(info) {
  return info.app ? path.basename(info.app, '.app') : 'Godot';
}

function tooltip(title, lines) {
  const text = new vscode.MarkdownString(`**${title}**\n\n${lines.map((line) => `- ${line}`).join('\n')}`);
  text.supportThemeIcons = true;
  return text;
}

module.exports = { activate };
