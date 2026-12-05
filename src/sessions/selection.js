'use strict';
const { folderFor } = require('./sessions');

const sessionKey = (session) => (session?.id ? `${session.kind}:${session.id}` : '');
const normalized = (value) => (value ?? '').replace(/\s+/g, ' ').trim();

function tabKind(tab) {
  const input = tab?.input;
  if (!input) return undefined;
  if (/(?:^|[-.])claudeVSCodePanel$/.test(input.viewType ?? '')) return 'claude';
  if (/(?:^|[-.])chatgpt\.(?:conversationEditor|panelView)$/.test(input.viewType ?? '')) return 'codex';
  if (/(?:^|[-.])jetski-web\.editor$/.test(input.viewType ?? '')) return 'antigravity';
  return undefined;
}

// Custom editor URIs contain an exact identity. Claude webview tabs expose only a
// label, so duplicate or truncated titles must match exactly one local session.
function sessionForTab(tab, sessions, folders) {
  const kind = tabKind(tab);
  if (!kind) return undefined;
  if (kind === 'codex' && tab.input.uri) {
    const uri = tab.input.uri;
    if (uri.scheme !== 'openai-codex' || uri.authority !== 'route') return undefined;
    const match = /^\/local\/([^/]+)\/?$/.exec(uri.path);
    if (!match) return undefined;
    let id;
    try { id = decodeURIComponent(match[1]); } catch { return undefined; }
    return sessions.find((session) => session.kind === kind && session.id === id);
  }
  const label = normalized(tab.label);
  if (!label || /^(?:Claude Code|Codex(?: Agent)?|Antigravity|New (?:chat|session|conversation))$/i.test(label)) return undefined;
  const candidates = sessions.filter((session) => {
    if (session.kind !== kind || !folderFor(session.cwd, folders)) return false;
    const title = normalized(session.title);
    return title === label || (label.endsWith('…') && label.length > 1 && title.startsWith(label.slice(0, -1)));
  });
  return candidates.length === 1 ? candidates[0] : undefined;
}

function readTabs(tabGroups, sessions, folders) {
  const activeTab = tabGroups?.activeTabGroup?.activeTab;
  const visible = new Set();
  for (const group of tabGroups?.all ?? []) {
    const session = sessionForTab(group.activeTab, sessions, folders);
    if (session) visible.add(sessionKey(session));
  }
  return { activeTab, active: sessionForTab(activeTab, sessions, folders), isChat: Boolean(tabKind(activeTab)), visible };
}

// Selection belongs to one window. Transcript activity and hook timestamps are
// deliberately absent: neither proves that a conversation is on screen.
function createSelection() {
  let selected, source, previousTab, previousKey, previousLabel;
  const remember = (snapshot) => {
    previousTab = snapshot.activeTab;
    previousKey = sessionKey(snapshot.active);
    previousLabel = snapshot.activeTab?.label;
  };
  return {
    observe(snapshot, sessions) {
      const tabChanged = snapshot.activeTab !== previousTab;
      const identityChanged = sessionKey(snapshot.active) !== previousKey || snapshot.activeTab?.label !== previousLabel;
      if (tabChanged || (source !== 'opened' && identityChanged)) {
        if (snapshot.isChat) {
          selected = snapshot.active && { kind: snapshot.active.kind, id: snapshot.active.id };
          source = 'tab';
        } else if (source === 'tab') {
          selected = undefined;
          source = undefined;
        }
      }
      // A chat that left the list takes its mode with it, so the open tab's next chat or title is followed again.
      if (selected && !sessions.some((session) => sessionKey(session) === sessionKey(selected))) {
        selected = undefined;
        source = undefined;
      }
      remember(snapshot);
    },
    opened(session, snapshot) {
      selected = { kind: session.kind, id: session.id };
      source = sessionKey(snapshot.active) === sessionKey(session) ? 'tab' : 'opened';
      remember(snapshot);
    },
    current(sessions) { return sessions.find((session) => sessionKey(session) === sessionKey(selected)); },
  };
}

module.exports = { sessionKey, sessionForTab, readTabs, createSelection };
