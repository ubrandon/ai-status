'use strict';
const vscode = require('vscode');
const { createReader, createOrder, readHidden, sizeLabel, summarize, isUnseen, markSeen, endSession, unhideAll, requestOpen, claimOpenRequest, folderFor, repoRoot, groupByRepo, ago } = require('./sessions');
const { createCodexReader, markCodexSeen, markManyCodexSeen } = require('./codex');
const { NEWEST_FILE, createAntigravityReader, markAntigravitySeen, markManyAntigravitySeen } = require('./antigravity');
const { writeIcons } = require('./icons');
const { sessionKey, readTabs, createSelection } = require('./selection');
const { createWindowList, recentRepos, repoRows } = require('./repos');

const POLL_MS = 1000;
// A window not in front only keeps its badge and status bar right, so it looks less often; focusing it refreshes at once.
const UNFOCUSED_POLL_MS = 5000;
const VIEW_RETRY_MS = 5000;
const VIEW_RETRIES = 60;
const ICONS = {
  working: ['loading~spin', 'charts.orange', 'Working'],
  waiting: ['bell-dot', 'charts.yellow', 'Needs input'],
  done: ['check', 'charts.green', 'Finished'],
  idle: ['circle-outline', undefined, 'Idle'],
  closed: ['circle-small', 'disabledForeground', 'Not running'],
};
const KINDS = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' };
// Both lists hold all kinds, each chat's icon showing which assistant it is: one in Claude Code's panel above its
// chat, one in a tab of its own.
const VIEWS = {
  claude: { id: 'claudeSessionStatus.sessions', kinds: ['claude', 'codex', 'antigravity'], kindIcons: true },
  chats: { id: 'aiStatus.chats', kinds: ['claude', 'codex', 'antigravity'], kindIcons: true },
};

function activate(context) {
  const readClaude = createReader();
  const readCodex = createCodexReader();
  const readAntigravity = createAntigravityReader({ background: true, newestFile: NEWEST_FILE });
  const order = createOrder();
  // A failure reading one kind of chat leaves the others listed, and that kind as it last read.
  const lastRead = new Map();
  const readSessions = () => {
    const hidden = readHidden();
    return [readClaude, readCodex, readAntigravity].flatMap((read) => {
      try { lastRead.set(read, read({ hidden })); } catch (error) { console.error(error); }
      return lastRead.get(read) ?? [];
    });
  };
  const changed = new vscode.EventEmitter();
  let chatIcons = {};
  try { chatIcons = writeIcons(vscode.Uri.joinPath(context.globalStorageUri, 'icons').fsPath); } catch (error) { console.error(error); }
  let sessions = [];
  const groups = { claude: [], chats: [] };
  const windows = createWindowList(vscode.Uri.joinPath(context.globalStorageUri, 'windows').fsPath);
  windows.update(workspacePaths());
  let others = [];
  let recent = [];
  let historyVersion = 0;
  let signature = '';
  const selection = createSelection();
  let visible = new Set();
  let opening = false;
  let openVersion = 0;
  let openQueue = Promise.resolve();
  let disposed = false;
  const revealing = new Set();
  let refreshedAt = 0;

  const bar = vscode.window.createStatusBarItem('claudeSessionStatus', vscode.StatusBarAlignment.Left, 100);
  bar.name = 'Claude Session Status';
  bar.command = 'claudeSessionStatus.pick';

  // A view can be missing from a window whose extension list changed while it ran (an old copy held the id);
  // everything else keeps working and the view is attached once the window has it.
  const views = {};
  function attachView(name) {
    if (views[name]) return true;
    const icons = VIEWS[name].kindIcons ? chatIcons : undefined;
    try {
      views[name] = vscode.window.createTreeView(VIEWS[name].id, {
        treeDataProvider: {
          onDidChangeTreeData: changed.event,
          getTreeItem: (element) => toTreeItem(element, icons, marker(element)),
          getChildren: (element) => element ? element.sessions ?? element.buttons ?? [] : groups[name],
          getParent: (element) => groups[name].find((group) => (group.sessions ?? group.buttons).includes(element)),
        },
      });
    } catch { return false; }
    context.subscriptions.push(views[name], views[name].onDidChangeVisibility(highlight));
    render();
    return true;
  }
  const attachViews = () => Object.keys(VIEWS).map(attachView).every(Boolean);

  async function refreshHistory() {
    const version = ++historyVersion;
    let repos;
    try {
      repos = await recentRepos(await vscode.commands.executeCommand('_workbench.getRecentlyOpened'));
    } catch { return; } // Some editors lack this command. Keep the repos from chat history.
    if (disposed || version !== historyVersion) return;
    recent = repos;
    syncUi();
  }

  function syncUi() {
    const folders = workspacePaths();
    const snapshot = readTabs(vscode.window.tabGroups, sessions, folders);
    visible = snapshot.visible;
    if (!opening) selection.observe(snapshot, sessions);
    seeVisible();
    sessions = order(sessions);
    const byKinds = new Map();
    for (const name of Object.keys(VIEWS)) {
      const kindsKey = VIEWS[name].kinds.join(',');
      if (!byKinds.has(kindsKey)) {
        const list = groupByRepo(ofKind(...VIEWS[name].kinds), folders);
        byKinds.set(kindsKey, repoRows(list, folders, others, recent, (session) => visible.has(sessionKey(session))));
      }
      groups[name] = byKinds.get(kindsKey);
    }
    // Only what the lists and status bar show: a chat at work writes messages all the time, which changes none of it.
    const shown = (session) => [sessionKey(session), session.state, session.title, isUnseen(session), ago(session.updatedAt), session.size, session.activeAgents, session.cwd, session.pid];
    const rows = [...byKinds.values()].map((list) => list.map((group) => group.buttons ?? [group.key, group.current, group.inWindow]));
    const next = JSON.stringify([rows, sessions.map(shown), sessionKey(selection.current(sessions)), [...visible]]);
    if (next !== signature) {
      signature = next;
      render();
      changed.fire();
    }
    highlight();
  }

  function refresh(checkHistory = false) {
    refreshedAt = Date.now();
    const next = windows.others();
    if (checkHistory || !historyVersion || JSON.stringify(next) !== JSON.stringify(others)) {
      others = next;
      void refreshHistory();
    }
    // Only the focused window claims, so a repo open in two windows switches the one just brought forward.
    const request = vscode.window.state.focused && claimOpenRequest(workspacePaths());
    sessions = readSessions();
    syncUi();
    if (request) void switchTo(request.id, request.kind);
  }

  // A selected sidebar link is not proof that it is still showing. Only tabs
  // verified as visible can automatically consume later completion badges.
  function seeVisible() {
    if (!vscode.window.state.focused || opening) return;
    const toMark = sessions.filter((session) => visible.has(sessionKey(session)) && isUnseen(session));
    if (toMark.length) markSeenList(toMark);
  }

  function marker(session) {
    if (visible.has(sessionKey(session))) return 'viewing';
    return sessionKey(session) === sessionKey(selection.current(sessions)) ? 'selected' : undefined;
  }

  function ofKind(...kinds) {
    return sessions.filter((session) => kinds.includes(session.kind));
  }

  function selectedRow(name) {
    return selection.current(groups[name].flatMap((group) => group.sessions ?? []));
  }

  function highlight() {
    if (opening || disposed) return;
    for (const [name, view] of Object.entries(views)) {
      if (!view.visible || revealing.has(view)) continue;
      const current = selectedRow(name);
      // A group selection clears a stale chat highlight without moving keyboard
      // focus. TreeView has no public API for setting an empty selection.
      const target = current ?? (view.selection[0]?.id && groups[name].find((group) => group.sessions?.some((session) => sessionKey(session) === sessionKey(view.selection[0]))));
      if (!target || view.selection[0] === target || (current && sessionKey(view.selection[0]) === sessionKey(current))) continue;
      revealing.add(view);
      Promise.resolve(view.reveal(target, { select: true, focus: false })).then(() => {
        revealing.delete(view);
        // An older reveal may finish after a newer choice. Correct it in order.
        if (sessionKey(selectedRow(name)) !== sessionKey(current)) highlight();
      }, () => { revealing.delete(view); });
    }
  }

  function render() {
    const { working, waiting } = summarize(sessions);
    const kinds = Object.entries(KINDS).map(([kind, name]) => {
      const counts = summarize(ofKind(kind));
      const parts = [];
      if (counts.working) parts.push(`$(loading~spin) ${counts.working}`);
      if (counts.waiting) parts.push(`$(bell-dot) ${counts.waiting}`);
      if (counts.unseen) parts.push(`$(check) ${counts.unseen}`);
      return parts.length ? `${name} ${parts.join('  ')}` : '';
    }).filter(Boolean);
    bar.text = kinds.length ? kinds.join('   ') : '$(circle-outline) Claude · Codex · Antigravity';
    bar.backgroundColor = waiting ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    bar.tooltip = sessions.length
      ? sessions.map((session) => `${ICONS[session.state]?.[2] ?? session.state}: ${session.title} (${KINDS[session.kind]}, ${session.repo})`).join('\n')
      : 'No open Claude, Codex or Antigravity chats';
    bar.show();

    for (const [name, view] of Object.entries(views)) {
      const counts = summarize(ofKind(...VIEWS[name].kinds));
      const active = counts.working + counts.waiting;
      view.badge = active ? { value: active, tooltip: `${counts.working} working, ${counts.waiting} need input` } : undefined;
    }
  }

  async function openRepo(folder) {
    if (!groups.chats.some((group) => group.buttons?.some((button) => button.key === folder))) return;
    try {
      await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(folder), { forceNewWindow: true, forceLocalWindow: true });
    } catch (error) {
      void vscode.window.showErrorMessage(`Could not open repo: ${error.message ?? error}`);
    }
  }

  async function open(session) {
    if (!session) return;
    // A chat with no folder has no window of its own to go to, so it opens here.
    if (!session.cwd || folderFor(session.cwd, workspacePaths())) return switchTo(session.id, session.kind);
    // VS Code focuses the session's window if that folder is already open there (or opens one); that window then claims the request.
    requestOpen(session);
    refresh();
    return vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(repoRoot(session.cwd)), { forceNewWindow: true });
  }

  // Runs inside every refresh, so a write that fails leaves the chat unseen and the list still updating.
  function seen(session) {
    try {
      if (session.kind === 'codex') markCodexSeen(session.id);
      else if (session.kind === 'antigravity') markAntigravitySeen(session.id);
      else markSeen(session.id);
    } catch (error) { console.error(error); }
  }

  function markSeenList(list) {
    const codexIds = [];
    const antigravityIds = [];
    const now = Date.now();
    for (const session of list) {
      if (session.kind === 'codex' && markManyCodexSeen) codexIds.push(session.id);
      else if (session.kind === 'antigravity' && markManyAntigravitySeen) antigravityIds.push(session.id);
      else seen(session);
      session.seenAt = now;
    }
    try { if (codexIds.length) markManyCodexSeen(codexIds, undefined, now); } catch (error) { console.error(error); }
    try { if (antigravityIds.length) markManyAntigravitySeen(antigravityIds, undefined, now); } catch (error) { console.error(error); }
  }

  function switchTo(id, kind) {
    const version = ++openVersion;
    opening = true;
    // Serialize opens so an earlier slow command cannot replace the final click.
    openQueue = openQueue.catch((error) => { console.error(error); }).then(async () => {
      if (version !== openVersion || disposed) return false;
      try {
        if (kind === 'codex') {
          const opened = await vscode.env.openExternal(vscode.Uri.parse(`${vscode.env.uriScheme}://openai.chatgpt/local/${encodeURIComponent(id)}`));
          if (!opened) throw new Error('Codex did not accept the chat link.');
        } else if (kind === 'antigravity') {
          await vscode.commands.executeCommand('antigravity.openConversation', id);
        } else {
          await vscode.commands.executeCommand('claude-vscode.editor.open', id, undefined, undefined, undefined, undefined, { programmatic: 'honor-preferred-location' });
        }
        if (version !== openVersion || disposed) return false;
        sessions = readSessions();
        const session = sessions.find((item) => item.id === id && item.kind === kind);
        selection.opened({ id, kind }, readTabs(vscode.window.tabGroups, sessions, workspacePaths()));
        if (session && isUnseen(session) && vscode.window.state.focused) seen(session);
        return true;
      } catch (error) {
        if (version === openVersion && !disposed) void vscode.window.showErrorMessage(`Could not open ${KINDS[kind] ?? 'the'} chat: ${error.message ?? error}`);
        return false;
      } finally {
        if (version === openVersion && !disposed) { opening = false; refresh(); }
      }
    });
    return openQueue;
  }

  async function pick() {
    const choice = await vscode.window.showQuickPick(
      sessions.map((session) => ({ label: `$(${ICONS[session.state]?.[0] ?? 'circle-outline'}) ${session.title}`, description: `${KINDS[session.kind]} · ${session.repo} · ${ago(session.updatedAt)}`, session })),
      { placeHolder: sessions.length ? 'Open a Claude, Codex or Antigravity chat' : 'No open Claude, Codex or Antigravity chats' },
    );
    await open(choice?.session);
  }

  function markAllSeen() {
    markSeenList(sessions.filter(isUnseen));
    refresh();
  }

  // Asks first only for a Claude chat at work, the one case where ending cuts something off: its turn stops part way.
  // Codex and Antigravity chats share one process with every other, so ending one only takes it off the list, where
  // it stays until its next prompt.
  async function end(session) {
    if (!session?.id) return;
    if (session.kind === 'codex' || session.kind === 'antigravity') {
      endSession({ id: session.id });
      return refresh();
    }
    if (session.state === 'working') {
      const choice = await vscode.window.showWarningMessage(`End "${session.title}"?`,
        { modal: true, detail: 'It is still working; its turn stops where it is. Its conversation is kept; open it again from the list to carry on.' }, 'End');
      if (choice !== 'End') return;
    }
    // The chat on screen moves to the next one first, so the panel never shows a chat whose process just stopped.
    if (selection.current(ofKind('claude'))?.id === session.id) {
      const next = ofKind('claude').filter((other) => other.id !== session.id && folderFor(other.cwd, workspacePaths()))
        .sort((a, b) => b.updatedAt - a.updatedAt)[0];
      if (next) {
        if (!await switchTo(next.id, next.kind)) return;
      }
    }
    endSession(session);
    refresh();
  }

  function showEnded() {
    unhideAll();
    refresh();
  }

  const tick = () => { if (vscode.window.state.focused || Date.now() - refreshedAt >= UNFOCUSED_POLL_MS) refresh(); };
  const timer = setInterval(tick, POLL_MS);
  let attempts = 0;
  const retry = attachViews() ? undefined : setInterval(() => { if (attachViews() || ++attempts >= VIEW_RETRIES) clearInterval(retry); }, VIEW_RETRY_MS);
  context.subscriptions.push(bar, changed, windows, { dispose: () => { disposed = true; clearInterval(timer); clearInterval(retry); readAntigravity.dispose?.(); } },
    vscode.commands.registerCommand('aiStatus.openRepo', openRepo),
    vscode.commands.registerCommand('claudeSessionStatus.open', open),
    vscode.commands.registerCommand('claudeSessionStatus.pick', pick),
    vscode.commands.registerCommand('claudeSessionStatus.markAllSeen', markAllSeen),
    vscode.commands.registerCommand('claudeSessionStatus.end', end),
    vscode.commands.registerCommand('claudeSessionStatus.showEnded', showEnded));
  for (const event of [vscode.window.tabGroups?.onDidChangeTabs, vscode.window.tabGroups?.onDidChangeTabGroups]) {
    if (event) context.subscriptions.push(event(syncUi));
  }
  context.subscriptions.push(
    vscode.window.onDidChangeWindowState((state) => { if (state.focused) refresh(true); }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => { windows.update(workspacePaths()); refresh(true); }),
  );
  refresh();
}

function workspacePaths() {
  // A remote window's folders (SSH, container) are paths on another machine; the chats listed here are this one's.
  return (vscode.workspace.workspaceFolders ?? []).filter(({ uri }) => !uri.scheme || uri.scheme === 'file').map(({ uri }) => uri.fsPath);
}

function toTreeItem(element, icons, marker) {
  if (element.buttons) {
    const item = new vscode.TreeItem('Recently opened', vscode.TreeItemCollapsibleState.Expanded);
    item.id = 'recent-repos';
    item.description = 'closed repos';
    item.iconPath = new vscode.ThemeIcon('history');
    return item;
  }
  if (element.sessions) return toGroupItem(element);
  if (element.key) {
    const item = new vscode.TreeItem(element.name);
    item.id = `open-repo:${element.key}`;
    item.description = [element.unseen && `${element.unseen} unread`, 'Open ↗'].filter(Boolean).join(' · ');
    item.tooltip = `Open ${element.key} in a new window`;
    item.iconPath = new vscode.ThemeIcon('folder');
    item.command = { command: 'aiStatus.openRepo', title: 'Open repo', arguments: [element.key] };
    return item;
  }
  return toSessionItem(element, icons, marker);
}

function toGroupItem(group) {
  const { working, waiting } = summarize(group.sessions);
  const item = new vscode.TreeItem(group.name, vscode.TreeItemCollapsibleState.Expanded);
  item.id = `repo:${group.key}`;
  const location = group.current ? 'this window' : group.inWindow ? 'other window' : group.key && 'background';
  item.description = [location, working && `${working} working`, waiting && `${waiting} waiting`].filter(Boolean).join(' · ');
  item.tooltip = group.key;
  item.iconPath = new vscode.ThemeIcon(group.inWindow ? 'root-folder-opened' : 'root-folder');
  return item;
}

// With icons, the item's icon is its assistant's mark with the state on its corner.
function toSessionItem(session, icons, marker) {
  const seenDone = session.state === 'done' && !isUnseen(session);
  const [icon, color, label] = seenDone ? ['pass', undefined, 'Finished'] : ICONS[session.state] ?? ICONS.idle;
  const item = new vscode.TreeItem(session.title);
  item.id = sessionKey(session);
  item.contextValue = 'session';
  item.description = [marker, ago(session.updatedAt), sizeLabel(session.size)].filter(Boolean).join(' · ');
  item.tooltip = [KINDS[session.kind], label, session.activeAgents ? `${session.activeAgents} agent${session.activeAgents === 1 ? '' : 's'} running` : undefined, marker === 'viewing' ? 'Visible in an editor tab' : marker === 'selected' ? 'Last opened from this list; the sidebar may have switched since then' : undefined, sizeLabel(session.size), session.cwd].filter(Boolean).join(' · ');
  const files = icons?.[`${session.kind}-${seenDone ? 'seen' : session.state}`];
  item.iconPath = files
    ? { light: vscode.Uri.file(files.light), dark: vscode.Uri.file(files.dark) }
    : new vscode.ThemeIcon(icon, color && new vscode.ThemeColor(color));
  item.command = { command: 'claudeSessionStatus.open', title: 'Open session', arguments: [session] };
  return item;
}

function deactivate() {}

module.exports = { activate, deactivate };
