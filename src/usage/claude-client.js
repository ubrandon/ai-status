'use strict';
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { executable, fromExtensions } = require('./locate');

async function discoverClaude(configured = '') {
  if (configured) {
    if (!path.isAbsolute(configured) || !await executable(configured)) throw new Error('Choose an existing absolute Claude executable path in settings.');
    return configured;
  }
  const appData = process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support')
    : process.platform === 'win32' ? process.env.APPDATA : path.join(os.homedir(), '.config');
  const platform = `${process.platform}-${process.arch}`;
  const filename = process.platform === 'win32' ? 'claude.exe' : 'claude';
  if (appData) {
    for (const edition of ['Code', 'Code - Insiders']) {
      const root = path.join(appData, edition, 'agent-host', 'sdk-cache', 'claude');
      const versions = (await fs.readdir(root).catch(() => [])).filter(v => /^\d+\.\d+\.\d+$/.test(v)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const version of versions) {
        const candidate = path.join(root, version, platform, 'node_modules', '@anthropic-ai', `claude-agent-sdk-${platform}`, filename);
        if (await executable(candidate)) return candidate;
      }
    }
  }
  const bundled = await fromExtensions('anthropic.claude-code', folder => [path.join(folder, 'resources', 'native-binary', filename)]);
  if (bundled) return bundled;
  const directories = [path.join(os.homedir(), '.local', 'bin'), ...(process.env.PATH || '').split(path.delimiter)];
  for (const directory of directories.filter(p => path.isAbsolute(p))) {
    const candidate = path.join(directory, filename);
    if (await executable(candidate)) return candidate;
  }
  throw new Error('Claude was not found. Set Claude Usage: Executable Path to a recent official Claude executable.');
}

function normalizeUsage(usage, account = {}, now = Date.now()) {
  if (!usage?.rate_limits_available) throw new Error('Claude subscription limits are unavailable for this local sign-in.');
  if (!usage.rate_limits) throw new Error('Claude recognizes your subscription but returned no usage data. Try refreshing later; this does not mean you are signed out.');
  const window = (value, minutes) => {
    if (!value || !Number.isFinite(value.utilization)) return null;
    const reset = typeof value.resets_at === 'string' ? Date.parse(value.resets_at) : NaN;
    return { usedPercent: value.utilization, windowDurationMins: minutes, resetsAt: Number.isFinite(reset) ? reset / 1000 : null };
  };
  const rates = usage.rate_limits;
  const main = { limitId: 'claude', limitName: 'Claude (all models)', primary: window(rates.five_hour, 300), secondary: window(rates.seven_day, 10080) };
  if (!main.primary && !main.secondary) throw new Error('Claude returned no numeric subscription allowance.');
  const byId = { claude: main };
  const scoped = Array.isArray(rates.model_scoped) ? rates.model_scoped : [];
  const represented = new Set();
  for (const [index, value] of scoped.entries()) {
    const primary = window(value, 10080);
    if (!primary) continue;
    const name = value.display_name || 'Model-specific';
    represented.add(name.toLowerCase());
    byId[`model_${index}`] = { limitId: `model_${index}`, limitName: name, primary };
  }
  for (const [index, value] of (Array.isArray(rates.limits) ? rates.limits : []).entries()) {
    if (value.kind !== 'weekly_scoped') continue;
    const name = value.scope?.model?.display_name || value.scope?.surface?.display_name;
    if (!name || represented.has(name.toLowerCase())) continue;
    const primary = window({ utilization: value.percent, resets_at: value.resets_at }, 10080);
    if (!primary) continue;
    represented.add(name.toLowerCase());
    byId[`scoped_${index}`] = { limitId: `scoped_${index}`, limitName: name, primary };
  }
  for (const [key, value] of Object.entries(rates)) {
    if (!key.startsWith('seven_day_') || key === 'seven_day_breakdown') continue;
    const primary = window(value, 10080);
    if (!primary) continue;
    const name = key.slice('seven_day_'.length).replaceAll('_', ' ');
    if (represented.has(name.toLowerCase())) continue;
    byId[key] = { limitId: key, limitName: name, primary };
  }
  return { account: { email: account.email, planType: usage.subscription_type || account.subscriptionType }, limits: { rateLimits: main, rateLimitsByLimitId: byId }, updatedAt: now };
}

function readClaudeUsage(binary, { timeoutMs = 25000, signal, spawnProcess = spawn } = {}) {
  return new Promise((resolve, reject) => {
    let done = false;
    let child;
    let lines;
    let timer;
    let killTimer;
    let account;
    const finish = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      lines?.close();
      if (child) {
        try { child.stdin.end(); } catch { /* already closed */ }
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGTERM'); } catch { /* exited */ }
          killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* exited */ } }, 2000);
          killTimer.unref();
        }
      }
      error ? reject(error) : resolve(value);
    };
    const abort = () => finish(new Error('Claude usage refresh cancelled.'));
    if (signal?.aborted) return abort();
    try {
      child = spawnProcess(binary, [
        '--print', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
        '--no-session-persistence', '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
        '--setting-sources', '', '--settings', '{"disableAllHooks":true,"remoteControlAtStartup":false}'
      ], { cwd: os.homedir(), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, shell: false,
        env: { ...process.env, DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1' } });
    } catch { return finish(new Error('Unable to launch Claude. Check the executable path.')); }
    timer = setTimeout(() => finish(new Error('Claude did not return usage in time. Try refreshing.')), timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    child.once('error', () => finish(new Error('Unable to launch Claude. Check the executable path.')));
    child.once('close', () => { clearTimeout(killTimer); finish(new Error('Claude closed before returning usage. A newer Claude version may be required.')); });
    child.stdin.on('error', () => finish(new Error('The Claude connection closed. Try refreshing.')));
    const send = message => { if (!done) child.stdin.write(JSON.stringify(message) + '\n'); };
    lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', line => {
      if (done) return;
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message.type === 'control_request') {
        send({ type: 'control_response', response: { subtype: 'error', request_id: message.request_id, error: 'This client only reads account usage.' } });
        return;
      }
      if (message.type !== 'control_response') return;
      const response = message.response;
      if (!['usage_init', 'usage_read'].includes(response?.request_id)) return;
      if (response.subtype !== 'success') return finish(new Error('Claude could not read usage. Check your sign-in; this experimental interface may require an update.'));
      if (response.request_id === 'usage_init') {
        account = response.response?.account || {};
        send({ type: 'control_request', request_id: 'usage_read', request: { subtype: 'get_usage' } });
      } else {
        try { finish(null, normalizeUsage(response.response, account)); }
        catch (error) { finish(error); }
      }
    });
    send({ type: 'control_request', request_id: 'usage_init', request: { subtype: 'initialize' } });
  });
}

module.exports = { discoverClaude, readClaudeUsage, normalizeUsage };
