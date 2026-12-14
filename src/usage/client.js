'use strict';
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { executable, fromExtensions } = require('./locate');

async function discover(configured = '') {
  if (configured) {
    if (!path.isAbsolute(configured) || !await executable(configured)) throw new Error('Choose an existing absolute Codex executable path in settings.');
    return configured;
  }
  const appData = process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support')
    : process.platform === 'win32' ? process.env.APPDATA : path.join(os.homedir(), '.config');
  const platforms = { 'darwin-arm64': 'aarch64-apple-darwin', 'darwin-x64': 'x86_64-apple-darwin', 'linux-x64': 'x86_64-unknown-linux-musl', 'linux-arm64': 'aarch64-unknown-linux-musl', 'win32-x64': 'x86_64-pc-windows-msvc', 'win32-arm64': 'aarch64-pc-windows-msvc' };
  const platform = `${process.platform}-${process.arch}`;
  const filename = process.platform === 'win32' ? 'codex.exe' : 'codex';
  if (appData && platforms[platform]) {
    for (const edition of ['Code', 'Code - Insiders']) {
      const root = path.join(appData, edition, 'agent-host', 'sdk-cache', 'codex');
      const versions = (await fs.readdir(root).catch(() => [])).filter(v => /^\d+\.\d+\.\d+$/.test(v)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const version of versions) {
        const candidate = path.join(root, version, platform, 'node_modules', '@openai', `codex-${platform}`, 'vendor', platforms[platform], 'bin', filename);
        if (await executable(candidate)) return candidate;
      }
    }
  }
  const bundled = await fromExtensions('openai.chatgpt', async folder => {
    const bin = path.join(folder, 'bin');
    return (await fs.readdir(bin).catch(() => [])).map(dir => path.join(bin, dir, filename));
  });
  if (bundled) return bundled;
  for (const directory of (process.env.PATH || '').split(path.delimiter).filter(p => path.isAbsolute(p))) {
    const candidate = path.join(directory, filename);
    if (await executable(candidate)) return candidate;
  }
  throw new Error('Codex was not found. Set Codex Usage: Executable Path to the official Codex CLI.');
}

function readUsage(binary, { timeoutMs = 25000, signal, spawnProcess = spawn, onSpawn } = {}) {
  return new Promise((resolve, reject) => {
    let done = false;
    let account;
    let child;
    let lines;
    let timer;
    let killTimer;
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
    const abort = () => finish(new Error('Usage refresh cancelled.'));
    if (signal?.aborted) return abort();
    try {
      child = spawnProcess(binary, ['-s', 'read-only', '-a', 'never', 'app-server'], {
        cwd: os.homedir(), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, shell: false,
        env: { ...process.env, RUST_LOG: 'off' }
      });
    } catch { return finish(new Error('Unable to launch Codex. Check the executable path.')); }
    if (child.pid) onSpawn?.(child.pid);
    timer = setTimeout(() => finish(new Error('Codex did not return usage in time. Try refreshing.')), timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    child.once('error', () => finish(new Error('Unable to launch Codex. Check the executable path.')));
    child.once('close', () => { clearTimeout(killTimer); finish(new Error('Codex closed before returning account usage.')); });
    child.stdin.on('error', () => finish(new Error('The Codex connection closed. Try refreshing.')));
    const send = message => { if (!done) child.stdin.write(JSON.stringify(message) + '\n'); };
    lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', line => {
      if (done) return;
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message.error && [1, 2, 3].includes(message.id)) return finish(new Error('Codex could not read account usage. Check your Codex sign-in and try again.'));
      if (message.id === 1) {
        send({ method: 'initialized' });
        send({ id: 2, method: 'account/read', params: { refreshToken: false } });
      } else if (message.id === 2) {
        account = message.result?.account;
        if (!account) return finish(new Error('Sign in to the local Codex CLI with your ChatGPT account, then refresh.'));
        if (account.type !== 'chatgpt') return finish(new Error('The local Codex account is not a ChatGPT subscription. API-key usage is not supported.'));
        send({ id: 3, method: 'account/rateLimits/read' });
      } else if (message.id === 3) {
        if (!message.result || typeof message.result !== 'object') return finish(new Error('Codex returned no usage data.'));
        // Only keep fields the indicator needs in the shared cache.
        const { email, planType } = account;
        const { rateLimits, rateLimitsByLimitId } = message.result;
        finish(null, { account: { email, planType }, limits: { rateLimits, rateLimitsByLimitId }, updatedAt: Date.now() });
      } else if (message.method && message.id !== undefined) {
        send({ id: message.id, error: { code: -32601, message: 'This client only reads account usage.' } });
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'codex_usage_status', title: 'Codex Usage Status', version: '0.1.0' } } });
  });
}

module.exports = { discover, readUsage };
