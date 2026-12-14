'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

class EventEmitter {
  listeners = new Set();
  event = (listener) => { this.listeners.add(listener); return { dispose: () => this.listeners.delete(listener) }; };
  fire(value) { for (const listener of this.listeners) listener(value); }
  dispose() { this.listeners.clear(); }
}
const settle = () => new Promise((resolve) => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const chat = (id, extra = {}) => ({ id, kind: 'claude', title: `Chat ${id}`, cwd: '/git/mine', state: 'done', seenAt: 0, updatedAt: 1000, ...extra });

function fixture(initial, initialTabs = [], recent = []) {
  const state = { others: [], requests: [], recent, sessions: initial, marks: [], reads: 0, errors: [], opened: [], views: [], intervals: [], open: async () => undefined };
  const commands = new Map();
  const tabsChanged = new EventEmitter();
  const groupsChanged = new EventEmitter();
  const windowChanged = new EventEmitter();
  const tabGroups = { all: initialTabs, activeTabGroup: initialTabs[0], onDidChangeTabs: tabsChanged.event, onDidChangeTabGroups: groupsChanged.event };
  const uri = (value) => ({ fsPath: value, toString: () => value });
  const vscode = {
    EventEmitter, Uri: { file: uri, parse: uri, joinPath: (base, value) => uri(path.join(base.fsPath, value)) },
    StatusBarAlignment: { Left: 1 }, ThemeColor: class {}, ThemeIcon: class {},
    TreeItem: class { constructor(label) { this.label = label; } }, TreeItemCollapsibleState: { Expanded: 2 },
    workspace: { workspaceFolders: [{ uri: uri('/git/mine') }], onDidChangeWorkspaceFolders: new EventEmitter().event },
    window: {
      state: { focused: true }, tabGroups, onDidChangeWindowState: windowChanged.event,
      createStatusBarItem: () => ({ show() {}, dispose() {} }),
      createTreeView: (id, options) => {
        const visibility = new EventEmitter();
        const view = { id, options, visible: true, selection: [], onDidChangeVisibility: visibility.event, dispose() {},
          reveal: async (element) => { view.selection = element ? [element] : []; } };
        state.views.push(view); return view;
      },
      showErrorMessage: async (message) => { state.errors.push(message); },
    },
    env: { uriScheme: 'vscode', openExternal: async (url) => { state.opened.push(url.toString()); return state.open(url); } },
    commands: {
      registerCommand: (id, handler) => { commands.set(id, handler); return { dispose() {} }; },
      executeCommand: async (id, ...args) => {
        if (id === '_workbench.getRecentlyOpened') return state.recent;
        state.opened.push([id, ...args]);
        return state.open(id, ...args);
      },
    },
  };
  const file = path.join(__dirname, '../src/sessions/extension.js');
  const requireLocal = createRequire(file);
  const helpers = requireLocal('./sessions');
  const seen = (id) => { state.marks.push(id); const session = state.sessions.find((s) => s.id === id); if (session) session.seenAt = Date.now(); };
  const module = { exports: {} };
  const context = { subscriptions: [], globalStorageUri: uri('/test-storage') };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module, exports: module.exports, console,
    setInterval: (fn) => { state.intervals.push(fn); return fn; }, clearInterval() {},
    require: (id) => {
      if (id === 'vscode') return vscode;
      if (id === './repos') return {
        ...requireLocal(id), recentRepos: async (history) => history,
        createWindowList: () => ({ update() {}, others: () => state.others, dispose() {} }),
      };
      if (id === './sessions') return { ...helpers, createReader: () => () => { state.reads++; return state.sessions.filter((s) => s.kind === 'claude').map((s) => ({ ...s })); }, markSeen: seen, claimOpenRequest: () => undefined, requestOpen(session) { state.requests.push(session); } };
      if (id === './codex') return { createCodexReader: () => () => state.sessions.filter((s) => s.kind === 'codex').map((s) => ({ ...s })), markCodexSeen: seen };
      if (id === './antigravity') return { createAntigravityReader: () => () => state.sessions.filter((s) => s.kind === 'antigravity').map((s) => ({ ...s })), markAntigravitySeen: seen };
      if (id === './icons') return { writeIcons: () => ({}) };
      return requireLocal(id);
    },
  }, { filename: file });
  module.exports.activate(context);
  return Object.assign(state, {
    tick: () => state.intervals[0](),
    click: (item) => commands.get(item.command.command)(...item.command.arguments),
    select: (session) => commands.get('claudeSessionStatus.open')(session),
    selected: () => state.views[0].selection[0]?.id,
    tabs: (groups) => { tabGroups.all = groups; tabGroups.activeTabGroup = groups.find((g) => g.isActive) ?? groups[0]; tabsChanged.fire({ opened: [], closed: [], changed: groups.flatMap((g) => g.tabs) }); },
    focus: (focused) => { vscode.window.state.focused = focused; windowChanged.fire({ focused }); },
    dispose: () => context.subscriptions.forEach((s) => s.dispose()),
  });
}

test('activity in a background chat does not select it or mark it read on startup', async () => {
  const app = fixture([chat('a', { updatedAt: Date.now() })]);
  await settle();
  assert.equal(app.selected(), undefined);
  assert.deepEqual(app.marks, []);
  app.dispose();
});

test('a later background prompt cannot replace a chat opened from the list', async () => {
  const a = chat('a'); const b = chat('b'); const app = fixture([a, b]);
  await app.select(a); await settle();
  b.updatedAt = Date.now() + 1000;
  app.tick(); await settle();
  assert.equal(app.selected(), 'a');
  assert.deepEqual(app.marks, ['a']);
  app.dispose();
});

test('a refused Codex link does not select the chat or mark it seen', async () => {
  const b = chat('b', { kind: 'codex' }); const app = fixture([b]);
  app.open = async () => false;
  await app.select(b); await settle();
  assert.notEqual(app.selected(), 'b');
  assert.deepEqual(app.marks, []);
  assert.equal(app.errors.length, 1);
  app.dispose();
});

test('a pending open does not mark an unseen chat read', async () => {
  const b = chat('b'); const app = fixture([b]); const wait = deferred();
  app.open = () => wait.promise;
  const opening = app.select(b); await settle();
  app.tick(); await settle();
  assert.deepEqual(app.marks, []);
  wait.resolve(); await opening; await settle();
  assert.equal(app.selected(), 'b');
  assert.deepEqual(app.marks, ['b']);
  app.dispose();
});

test('switching a real Claude editor tab follows the tab without a new prompt', async () => {
  const a = chat('a'); const b = chat('b'); const app = fixture([a, b]);
  await app.select(a);
  const tab = { label: b.title, input: { viewType: 'mainThreadWebview-claudeVSCodePanel' }, isActive: true };
  app.tabs([{ isActive: true, activeTab: tab, tabs: [tab] }]);
  await settle();
  assert.equal(app.selected(), 'b');
  assert.ok(app.marks.includes('b'));
  app.dispose();
});

const claudeTab = (title) => ({ label: title, input: { viewType: 'mainThreadWebview-claudeVSCodePanel' }, isActive: true });
const codexTab = (id, title = 'Codex') => ({ label: title, input: { viewType: 'chatgpt.conversationEditor', uri: { scheme: 'openai-codex', authority: 'route', path: `/local/${id}` } }, isActive: true });
const group = (tab, isActive = true) => ({ isActive, activeTab: tab, tabs: [tab] });

test('Codex tabs use their thread ID even when the title is missing or duplicated', async () => {
  const app = fixture([chat('a', { kind: 'codex' }), chat('b', { kind: 'codex' })], [group(codexTab('b'))]);
  await settle();
  assert.equal(app.selected(), 'b');
  assert.deepEqual(app.marks, ['b']);
  app.dispose();
});

test('duplicate Claude titles cannot pick or mark either conversation as seen', async () => {
  const app = fixture([chat('a', { title: 'Same title' }), chat('b', { title: 'Same title' })], [group(claudeTab('Same title'))]);
  await settle();
  assert.equal(app.selected(), undefined);
  assert.deepEqual(app.marks, []);
  app.dispose();
});

test('truncated Claude titles match only a unique conversation in this workspace', async () => {
  const app = fixture([chat('a', { title: 'A longer title for a conversation' }), chat('b', { title: 'A longer title for another workspace', cwd: '/git/other' })], [group(claudeTab('A longer title for…'))]);
  await settle();
  assert.equal(app.selected(), 'a');
  assert.deepEqual(app.marks, ['a']);
  app.dispose();
});

test('ordinary files with matching names do not count as chat tabs', async () => {
  const app = fixture([chat('a')], [group({ label: 'Chat a', input: { uri: { scheme: 'file', path: '/Chat a' } } })]);
  await settle();
  assert.equal(app.selected(), undefined);
  assert.deepEqual(app.marks, []);
  app.dispose();
});

test('an unrecognized chat tab clears the old chat highlight', async () => {
  const a = chat('a'); const app = fixture([a]);
  await app.select(a); await settle();
  app.tabs([group(claudeTab('New session'))]); await settle();
  assert.notEqual(app.selected(), 'a');
  app.dispose();
});

test('closing a tracked tab clears its highlight without selecting a different conversation', async () => {
  const app = fixture([chat('a')], [group(claudeTab('Chat a'))]);
  await settle(); assert.equal(app.selected(), 'a');
  app.tabs([]); await settle();
  assert.notEqual(app.selected(), 'a');
  app.dispose();
});

test('a hidden window does not consume completion badges until it gains focus', async () => {
  const a = chat('a', { state: 'working' });
  const app = fixture([a], [group(claudeTab(a.title))]);
  app.focus(false);
  a.state = 'done'; app.tick(); await settle();
  assert.deepEqual(app.marks, []);
  app.focus(true); await settle();
  assert.deepEqual(app.marks, ['a']);
  app.dispose();
});

test('visible tabs in separate groups are seen without selecting a hidden tab', async () => {
  const a = chat('a'); const b = chat('b', { kind: 'codex' }); const c = chat('c');
  const first = group(claudeTab(a.title)); first.tabs.push(claudeTab(c.title));
  const app = fixture([a, b, c], [first, group(codexTab('b'), false)]);
  await settle();
  assert.equal(app.selected(), 'a');
  assert.deepEqual(app.marks.sort(), ['a', 'b']);
  app.dispose();
});

test('sidebar selection alone does not consume a later completion badge', async () => {
  const a = chat('a', { state: 'working' }); const app = fixture([a]);
  await app.select(a); await settle();
  a.state = 'done'; app.tick(); await settle();
  assert.equal(app.selected(), 'a');
  assert.deepEqual(app.marks, []);
  const provider = app.views[0].options.treeDataProvider;
  const item = provider.getTreeItem(provider.getChildren(provider.getChildren()[0])[0]);
  assert.match(item.description, /^selected ·/);
  assert.match(item.tooltip, /Last opened from this list/);
  app.dispose();
});

test('rapid opens are serialized and only the final successful request selects or marks read', async () => {
  const a = chat('a'); const b = chat('b'); const c = chat('c'); const app = fixture([a, b, c]);
  const wait = deferred();
  app.open = (_command, id) => id === 'a' ? wait.promise : Promise.resolve();
  const first = app.select(a); await settle();
  const second = app.select(b); const third = app.select(c); await settle();
  assert.equal(app.opened.length, 1);
  assert.deepEqual(app.marks, []);
  wait.resolve(); await Promise.all([first, second, third]); await settle();
  assert.deepEqual(app.opened.map((entry) => entry[1]), ['a', 'c']);
  assert.equal(app.selected(), 'c');
  assert.deepEqual(app.marks, ['c']);
  app.dispose();
});

test('a failed command leaves the previous selection and permits the next open', async () => {
  const a = chat('a'); const b = chat('b'); const app = fixture([a, b]);
  await app.select(a); await settle();
  app.open = async () => { throw new Error('provider unavailable'); };
  assert.equal(await app.select(b), false); await settle();
  assert.equal(app.selected(), 'a');
  assert.deepEqual(app.marks, ['a']);
  assert.equal(app.errors.length, 1);
  app.open = async () => undefined;
  await app.select(b); await settle();
  assert.equal(app.selected(), 'b');
  app.dispose();
});

test('an old delayed tree reveal cannot overwrite the latest selection', async () => {
  const a = chat('a'); const b = chat('b'); const app = fixture([a, b]);
  const wait = deferred(); const view = app.views[0];
  const reveal = view.reveal;
  view.reveal = async (element) => { if (element.id === 'a') await wait.promise; await reveal(element); };
  await app.select(a); await settle();
  await app.select(b); await settle();
  wait.resolve(); await settle(); await settle();
  assert.equal(app.selected(), 'b');
  assert.equal(app.views[1].selection[0].id, 'b');
  app.dispose();
});

test('opening a chat in another workspace does not mark it read in the originating window', async () => {
  const b = chat('b', { cwd: '/git/other' }); const app = fixture([b]);
  await app.select(b); await settle();
  assert.deepEqual(app.marks, []);
  assert.equal(app.selected(), undefined);
  assert.equal(app.opened[0][0], 'vscode.openFolder');
  app.dispose();
});

test('a chat renamed inside the active editor is rematched without a new prompt', async () => {
  const a = chat('a'); const b = chat('b'); const tab = claudeTab(a.title);
  const app = fixture([a, b], [group(tab)]); await settle();
  tab.label = b.title; app.tabs([group(tab)]); await settle();
  assert.equal(app.selected(), 'b');
  app.dispose();
});

test('a sidebar open is not replaced by the editor tab that was already active', async () => {
  const a = chat('a'); const b = chat('b'); const tab = claudeTab(a.title);
  const app = fixture([a, b], [group(tab)]); await settle();
  await app.select(b); await settle();
  app.tick(); await settle();
  assert.equal(app.selected(), 'b');
  a.title = 'Renamed in background'; tab.label = a.title;
  app.tick(); await settle();
  assert.equal(app.selected(), 'b');
  app.dispose();
});

test('a working chat\'s new messages do not redraw the list; a change that shows does', async () => {
  const a = chat('a', { state: 'working', updatedAt: Date.now() - 2000, size: 300000 });
  const app = fixture([a]); await settle();
  let redraws = 0;
  app.views[0].options.treeDataProvider.onDidChangeTreeData(() => { redraws++; });
  a.updatedAt = Date.now(); app.tick(); await settle();
  assert.equal(redraws, 0);
  a.state = 'done'; app.tick(); await settle();
  assert.equal(redraws, 1);
  a.title = 'Renamed'; app.tick(); await settle();
  assert.equal(redraws, 2);
  app.dispose();
});

test('opening an Antigravity chat runs antigravity.openConversation and marks it seen', async () => {
  const g = chat('ag-1', { kind: 'antigravity' });
  const app = fixture([g]); await settle();
  await app.select(g); await settle();
  assert.deepEqual(app.opened, [['antigravity.openConversation', 'ag-1']]);
  assert.equal(app.selected(), 'ag-1');
  assert.deepEqual(app.marks, ['ag-1']);
  app.dispose();
});

test('a chat with no folder opens in this window, not in a new window at the disk\'s root', async () => {
  const b = chat('b', { cwd: '' }); const app = fixture([b]);
  await app.select(b); await settle();
  assert.equal(app.opened[0][0], 'claude-vscode.editor.open');
  assert.equal(app.selected(), 'b');
  app.dispose();
});

test('a chat opened from the list that then ends lets the open tab be followed again', async () => {
  const a = chat('a'); const b = chat('b'); const c = chat('c'); const tab = claudeTab(a.title);
  const app = fixture([a, b, c], [group(tab)]); await settle();
  await app.select(b); await settle();
  app.sessions = [a, c]; app.tick(); await settle();
  tab.label = c.title; app.tick(); await settle();
  assert.equal(app.selected(), 'c');
  app.dispose();
});

test('switching tabs and unfocusing the window do not trigger disk session reads', async () => {
  const a = chat('a'); const b = chat('b');
  const app = fixture([a, b]);
  await settle();
  assert.equal(app.reads, 1);

  const tab = claudeTab(b.title);
  app.tabs([group(tab)]);
  app.focus(false);
  await settle();
  assert.equal(app.reads, 1);
  assert.equal(app.selected(), 'b');

  app.focus(true);
  await settle();
  assert.equal(app.reads, 2);
  app.dispose();
});

test('both trees hide closed repo chats and offer one click to open just the folder', async () => {
  const app = fixture([chat('here'), chat('b', { cwd: '/git/other' })], [], ['/git/mine', '/git/plain', '/git/other']);
  await settle();
  for (const { options: { treeDataProvider: tree } } of app.views) {
    const [here, recent] = tree.getChildren();
    assert.equal(tree.getTreeItem(here).description, 'this window');
    assert.equal(tree.getTreeItem(recent).label, 'Recently opened');
    const [plain, other] = tree.getChildren(recent);
    assert.equal(tree.getTreeItem(plain).label, 'plain');
    assert.equal(tree.getParent(other), recent);
    assert.equal(tree.getChildren(other).length, 0);
    const button = tree.getTreeItem(other);
    assert.equal(button.label, 'other');
    assert.equal(button.description, '1 unread · Open ↗');
    assert.equal(button.contextValue, undefined);
    await app.click(button);
  }
  assert.equal(app.opened.length, 2);
  for (const [command, uri, options] of app.opened) {
    assert.equal(command, 'vscode.openFolder');
    assert.equal(uri.fsPath, '/git/other');
    assert.equal(options.forceNewWindow, true);
    assert.equal(options.forceLocalWindow, true);
  }
  assert.deepEqual(app.requests, []);
  assert.deepEqual(app.marks, []);
  app.dispose();
});

test('other windows and background work move into and out of the list without losing chats', async () => {
  const b = chat('b', { cwd: '/git/other', state: 'idle' });
  const app = fixture([b]);
  const tree = app.views[0].options.treeDataProvider;
  const first = () => tree.getTreeItem(tree.getChildren()[0]);
  assert.equal(first().label, 'Recently opened');
  app.others = ['/git/other'];
  app.tick();
  assert.equal(first().description, 'other window');
  assert.equal(tree.getChildren(tree.getChildren()[0])[0].id, 'b');
  app.others = [];
  app.tick();
  assert.equal(first().label, 'Recently opened');
  for (const state of ['working', 'waiting']) {
    b.state = state;
    app.tick();
    assert.equal(first().description, `background · 1 ${state}`);
  }
  b.state = 'closed';
  app.tick();
  assert.equal(first().label, 'Recently opened');
  app.dispose();
});

test('recent buttons work without chats and refresh when the window comes forward', async () => {
  const app = fixture([], [], ['/git/one']);
  await settle();
  const tree = app.views[0].options.treeDataProvider;
  const button = () => tree.getTreeItem(tree.getChildren(tree.getChildren()[0])[0]);
  const previous = button();
  assert.equal(previous.label, 'one');
  app.recent = ['/git/two'];
  app.focus(true);
  await settle();
  assert.equal(button().label, 'two');
  await app.click(previous);
  assert.deepEqual(app.opened, []);
  app.open = async () => { throw new Error('missing folder'); };
  await app.click(button());
  assert.match(app.errors[0], /missing folder/);
  app.dispose();
});

test('a visible Codex tab from another folder stays listed until the tab closes', async () => {
  const b = chat('b', { kind: 'codex', cwd: '/git/other' });
  const app = fixture([b], [group(codexTab('b'))]);
  await settle();
  const tree = app.views[0].options.treeDataProvider;
  assert.equal(tree.getChildren(tree.getChildren()[0])[0].id, 'b');
  assert.equal(app.selected(), 'b');
  app.tabs([]);
  await settle();
  assert.equal(tree.getTreeItem(tree.getChildren()[0]).label, 'Recently opened');
  app.dispose();
});
