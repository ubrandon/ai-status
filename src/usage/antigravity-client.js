'use strict';
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { executable } = require('./locate');

const SERVICE_PATH = '/exa.language_server_pb.LanguageServerService';
const READY_POLL_MS = 150;

async function discoverAntigravity(configured = '', { homedir = os.homedir(), pathEnv = process.env.PATH || '' } = {}) {
  if (configured) {
    if (!path.isAbsolute(configured) || !await executable(configured)) {
      throw new Error('Choose an existing absolute Antigravity executable path in settings.');
    }
    return configured;
  }
  const filename = process.platform === 'win32' ? 'agy.exe' : 'agy';
  const candidates = [
    path.join(homedir, '.gemini', 'bin', filename),
    path.join(homedir, '.gemini', 'antigravity', 'bin', filename),
    ...pathEnv.split(path.delimiter).filter((dir) => path.isAbsolute(dir)).map((dir) => path.join(dir, filename)),
  ];
  for (const candidate of candidates) {
    if (await executable(candidate)) return candidate;
  }
  throw new Error('Antigravity CLI (agy) was not found. Set Antigravity Usage: Executable Path to the official agy executable.');
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
    server.on('error', reject);
  });
}

function windowDurationMins(bucket) {
  const hint = String(bucket?.window || bucket?.bucketId || '').toLowerCase();
  if (/(?:^|[^a-z0-9])weekly(?:$|[^a-z0-9])/.test(hint)) return 10080;
  if (/(?:^|[^a-z0-9])daily(?:$|[^a-z0-9])/.test(hint)) return 1440;
  const hours = /(?:^|[^a-z0-9])(\d+)\s*h(?:$|[^a-z0-9])/.exec(hint);
  if (hours) return Number(hours[1]) * 60;
  const days = /(?:^|[^a-z0-9])(\d+)\s*d(?:$|[^a-z0-9])/.exec(hint);
  if (days) return Number(days[1]) * 1440;
  const mins = /(?:^|[^a-z0-9])(\d+)\s*m(?:$|[^a-z0-9])/.exec(hint);
  if (mins) return Number(mins[1]);
  return undefined;
}

function toWindow(bucket) {
  if (!bucket || !Number.isFinite(bucket.remainingFraction)) return null;
  const remaining = Math.max(0, Math.min(1, bucket.remainingFraction));
  const reset = typeof bucket.resetTime === 'string' ? Date.parse(bucket.resetTime) : NaN;
  return {
    usedPercent: Math.round((1 - remaining) * 1e6) / 1e4,
    windowDurationMins: windowDurationMins(bucket),
    resetsAt: Number.isFinite(reset) ? reset / 1000 : null,
  };
}

function groupToLimit(group, limitId) {
  const parsed = (Array.isArray(group?.buckets) ? group.buckets : [])
    .map(toWindow)
    .filter(Boolean)
    .sort((a, b) => (a.windowDurationMins || Infinity) - (b.windowDurationMins || Infinity));
  if (!parsed.length) return null;
  const limit = {
    limitId,
    limitName: group.displayName || limitId,
    primary: parsed[0],
  };
  if (parsed[1]) limit.secondary = parsed[1];
  return limit;
}

function isMainGeminiGroup(group) {
  const name = String(group?.displayName || '');
  if (/^gemini\s+models$/i.test(name)) return true;
  if (/\bargon\b/i.test(name)) return false;
  return /\bgemini\b/i.test(name);
}

function normalizeAntigravityUsage(quotaResponse, userStatusResponse = {}, now = Date.now()) {
  const groups = quotaResponse?.response?.groups ?? quotaResponse?.groups;
  if (!Array.isArray(groups) || !groups.length) {
    throw new Error('Antigravity returned no usage data.');
  }
  const mainIndex = groups.findIndex(isMainGeminiGroup);
  const chosenIndex = mainIndex >= 0 ? mainIndex : 0;
  const byId = {};
  let main = null;

  for (const [index, group] of groups.entries()) {
    const isMain = index === chosenIndex;
    const id = isMain ? 'antigravity' : `group_${index}`;
    const limit = groupToLimit(group, id);
    if (!limit) continue;
    byId[id] = limit;
    if (isMain) main = limit;
  }

  if (!main) throw new Error('Antigravity returned no numeric allowance.');
  const userStatus = userStatusResponse?.userStatus || {};
  const planType = userStatus.planStatus?.planInfo?.planName || undefined;
  return {
    account: { email: userStatus.email, planType },
    limits: { rateLimits: main, rateLimitsByLimitId: byId },
    updatedAt: now,
  };
}

function readAntigravityUsage(binary, { timeoutMs = 25000, signal, spawnProcess = spawn, fetchImpl = fetch, findPort = freePort, onSpawn } = {}) {
  return new Promise((resolve, reject) => {
    let done = false;
    let child;
    let timer;
    let pollTimer;
    let killTimer;
    const rpcAbort = new AbortController();
    const finish = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(pollTimer);
      signal?.removeEventListener('abort', abort);
      rpcAbort.abort();
      if (child) {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGTERM'); } catch { /* exited */ }
          killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* exited */ } }, 2000);
          killTimer.unref();
        }
      }
      error ? reject(error) : resolve(value);
    };
    const abort = () => finish(new Error('Antigravity usage refresh cancelled.'));
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => finish(new Error('Antigravity did not return usage in time. Try refreshing.')), timeoutMs);

    (async () => {
      let port;
      try { port = await findPort(); }
      catch { return finish(new Error('Unable to allocate a local port for Antigravity usage.')); }
      if (done) return;

      const token = crypto.randomUUID();
      try {
        child = spawnProcess(binary, ['--hub', `--hub-port=${port}`, '--app_data_dir=antigravity'], {
          cwd: os.homedir(),
          stdio: ['ignore', 'ignore', 'ignore'],
          windowsHide: true,
          shell: false,
          // Use the same signed-in host mode as the official VS Code extension.
          env: {
            ...process.env,
            AGY_ENABLE_HUB: '1',
            AGY_REQUIRE_AUTHENTICATED_UI_BOOTSTRAP: '1',
            ANTIGRAVITY_VSCODE_HOST: '1',
            ANTIGRAVITY_SERVER_CSRF_TOKEN: token,
          },
        });
      } catch {
        return finish(new Error('Unable to launch Antigravity. Check the executable path.'));
      }
      if (child.pid) onSpawn?.(child.pid);
      child.once('error', () => finish(new Error('Unable to launch Antigravity. Check the executable path.')));
      child.once('close', () => { clearTimeout(killTimer); finish(new Error('Antigravity closed before returning account usage.')); });

      const rpc = async (method) => {
        const res = await fetchImpl(`http://127.0.0.1:${port}${SERVICE_PATH}/${method}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-codeium-csrf-token': token,
          },
          body: '{}',
          signal: rpcAbort.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      };

      const poll = async () => {
        if (done) return;
        let auth;
        try { auth = await rpc('GetAuthStatus'); }
        catch {
          if (!done) pollTimer = setTimeout(poll, READY_POLL_MS);
          return;
        }
        if (done) return;
        if (auth?.authResult?.hasValidAuth !== true) {
          return finish(new Error('Sign in to Antigravity in VS Code, then refresh.'));
        }
        try {
          const [quota, userStatus] = await Promise.all([
            rpc('RetrieveUserQuotaSummary'),
            rpc('GetUserStatus').catch(() => ({})),
          ]);
          finish(null, normalizeAntigravityUsage(quota, userStatus));
        } catch (error) {
          const message = /returned no|Sign in/.test(error?.message || '')
            ? error.message
            : 'Antigravity could not read account usage. Check your sign-in and try again.';
          finish(new Error(message));
        }
      };
      pollTimer = setTimeout(poll, READY_POLL_MS);
    })();
  });
}

module.exports = { discoverAntigravity, readAntigravityUsage, normalizeAntigravityUsage, windowDurationMins };
