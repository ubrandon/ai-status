'use strict';
const vscode = require('vscode');
const { discover, readUsage } = require('./client');
const { discoverClaude, readClaudeUsage } = require('./claude-client');
const { discoverAntigravity, readAntigravityUsage } = require('./antigravity-client');
const { windows, buckets, windowLabel, summarize, resetsIn } = require('./usage');
const { readShared, writeShared, claim, due, noteReader, clearReader } = require('./shared');

// How often each window looks at the shared answer; only one reads again once it's due.
const CHECK_MS = 30 * 1000;

function activate(context) {
  createIndicator(context, { id: 'codex', name: 'Codex', priority: 100, discover, read: readUsage, dashboard: 'https://chatgpt.com/codex/settings/usage' });
  createIndicator(context, { id: 'claude', name: 'Claude', priority: 99, discover: discoverClaude, read: readClaudeUsage, dashboard: 'https://claude.ai/settings/usage', experimental: true });
  createIndicator(context, { id: 'antigravity', name: 'Antigravity', priority: 98, discover: discoverAntigravity, read: readAntigravityUsage, dashboard: 'https://antigravity.google' });
}

function createIndicator(context, provider) {
  const prefix = `${provider.id}Usage`;
  const bar = vscode.window.createStatusBarItem(prefix, vscode.StatusBarAlignment.Right, provider.priority);
  bar.name = `${provider.name} Account Usage`;
  bar.command = `${prefix}.refresh`;
  let snapshot;
  let error;
  let busy = false;
  let disposed = false;
  let timer;
  let controller;
  let adoptedAt = 0;
  let failures = 0;  // reads failed in a row, here or in another window
  let elsewhere = false;  // another window is reading

  function render() {
    const summary = snapshot ? summarize(snapshot.limits, Date.now(), provider.id, provider.name) : null;
    const stale = Boolean(error || summary?.stale);
    bar.text = snapshot ? `${summary.text}${stale ? ' (stale)' : ''}`
      : busy || elsewhere ? `$(sync~spin) ${provider.name} usage` : `$(warning) ${provider.name}: unavailable`;
    bar.backgroundColor = stale || (!busy && !elsewhere && !snapshot) ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    const tip = new vscode.MarkdownString();
    tip.appendMarkdown(`**${provider.name} account allowance**\n\n`);
    if (provider.experimental) tip.appendText('Uses Claude’s experimental local usage interface.\n\n');
    if (error) tip.appendText(`${error}\n\n`);
    if (summary?.stale) tip.appendText('A reported window has reached its reset time. Refresh to check the new allowance.\n\n');
    if (snapshot) {
      tip.appendText(`Account: ${snapshot.account?.email || `${provider.name} account`} (${snapshot.account?.planType || 'plan unavailable'})\n\n`);
      for (const bucket of buckets(snapshot.limits)) {
        tip.appendText(`${bucket.limitName || bucket.limitId || provider.name}\n`);
        const limits = windows(bucket);
        if (!limits.length) tip.appendText('No numeric allowance reported.\n');
        for (const limit of limits) {
          tip.appendText(`${windowLabel(limit.windowDurationMins)}: ${Math.floor(limit.remaining)}% left\n`);
          if (Number.isFinite(limit.resetsAt)) tip.appendText(`Resets in ${resetsIn(limit.resetsAt)} (${new Date(limit.resetsAt * 1000).toLocaleString()})\n`);
        }
        if (bucket.credits?.unlimited) tip.appendText('Credits: unlimited\n');
        else if (bucket.credits?.hasCredits && bucket.credits.balance != null) tip.appendText(`Credits: ${bucket.credits.balance}\n`);
        tip.appendText('\n');
      }
      tip.appendText(`Last updated: ${new Date(snapshot.updatedAt).toLocaleTimeString()}\n\n`);
    }
    if (provider.id === 'codex' && summary) {
      if (summary.model === 'Astra') tip.appendText('Codex reports a separate Astra limit. Each percentage applies to its own allowance.\n\n');
      else if (summary.remaining != null) tip.appendText('Codex reports a shared allowance with no separate Astra limit. Different models can use it at different rates.\n\n');
    }
    if (provider.id === 'claude') tip.appendText('Claude shows the allowance for all models, then Fable’s own limit when reported.\n\n');
    if (provider.id === 'antigravity') tip.appendText('Antigravity shows the Gemini Models allowance, then Argon’s own limit when reported.\n\n');
    tip.appendText(`Percentages show how much is left, shortest window first. Parentheses show the next reset in local time. This uses the local ${provider.name} account, which can differ from Chat. Click to refresh.\n\n`);
    tip.appendMarkdown(`[Account dashboard](${provider.dashboard}) · [Settings](command:${prefix}.settings)`);
    tip.isTrusted = { enabledCommands: [`${prefix}.settings`] };
    bar.tooltip = tip;
    bar.accessibilityInformation = { label: bar.text.replace(/\$\([^)]+\)/g, '').trim() };
    bar.show();
  }

  function refreshMs() {
    const requested = vscode.workspace.getConfiguration(prefix).get('refreshSeconds', 300);
    return (Number.isFinite(requested) ? Math.max(60, Math.min(3600, requested)) : 300) * 1000;
  }

  // Takes another window's newer answer, which also means that window has finished reading.
  function adopt(shared) {
    if (!shared || shared.at <= adoptedAt) return;
    adoptedAt = shared.at;
    elsewhere = false;
    if (shared.snapshot) snapshot = shared.snapshot;
    error = shared.error;
    failures = shared.failures || 0;
    if (!disposed) render();
  }

  // Reads again only when the shared answer is due, and only in one window at a time; a click reads at once.
  async function refresh(force = false) {
    if (busy || disposed) return;
    const shared = readShared(provider.id);
    adopt(shared);
    // A click skips the timer but still shares an in-progress read with the other windows.
    if (!force && !due(shared, refreshMs())) { if (!disposed) render(); return; }
    const release = claim(provider.id);
    if (elsewhere !== !release) { elsewhere = !release; render(); }
    if (!release) return;
    busy = true;
    controller = new AbortController();
    let spawnedPid = 0;
    render();
    try {
      const binary = await provider.discover(vscode.workspace.getConfiguration(prefix).get('executablePath', ''));
      snapshot = await provider.read(binary, {
        signal: controller.signal,
        onSpawn: (pid) => { spawnedPid = pid; noteReader(provider.id, pid); },
      });
      error = undefined;
      failures = 0;
    } catch (failure) { error = failure.message; failures += 1; }
    finally {
      busy = false;
      if (spawnedPid) clearReader?.(provider.id, spawnedPid);
      if (!disposed) {
        adoptedAt = Date.now();
        writeShared(provider.id, { at: adoptedAt, snapshot, error, failures });
        render();
      }
      release();
    }
  }

  function schedule() {
    clearInterval(timer);
    timer = setInterval(() => refresh(), CHECK_MS);
  }

  context.subscriptions.push(bar,
    vscode.commands.registerCommand(`${prefix}.refresh`, () => refresh(true)),
    vscode.commands.registerCommand(`${prefix}.openDashboard`, () => vscode.env.openExternal(vscode.Uri.parse(provider.dashboard))),
    vscode.commands.registerCommand(`${prefix}.settings`, () => vscode.commands.executeCommand('workbench.action.openSettings', '@ext:local-tools.ai-status')),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration(prefix)) {
        schedule();
        refresh(event.affectsConfiguration(`${prefix}.executablePath`));
      }
    }),
    { dispose() { disposed = true; clearInterval(timer); controller?.abort(); } }
  );
  schedule();
  refresh();
}

module.exports = { activate };
