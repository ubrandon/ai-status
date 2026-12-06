'use strict';
const { spawn } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const { executable } = require('./locate');

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const AUTH_ERROR_PATTERN = /not logged in|sign in|unauthenticated|authenticate/i;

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

function windowDurationMins(bucket) {
  const hint = String(bucket?.window || bucket?.bucketId || bucket?.id || '').toLowerCase();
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
  const remainingRaw = bucket?.remainingFraction ?? bucket?.remaining_fraction;
  if (!bucket || !Number.isFinite(remainingRaw)) return null;
  const remaining = Math.max(0, Math.min(1, remainingRaw));
  const resetRaw = bucket?.resetTime ?? bucket?.reset_time;
  const reset = typeof resetRaw === 'string' ? Date.parse(resetRaw) : NaN;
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
    limitName: group.displayName || group.name || limitId,
    primary: parsed[0],
  };
  if (parsed[1]) limit.secondary = parsed[1];
  return limit;
}

function isMainGeminiGroup(group) {
  const name = String(group?.displayName || group?.name || '');
  if (/^gemini\s+models$/i.test(name)) return true;
  if (/\bargon\b/i.test(name)) return false;
  return /\bgemini\b/i.test(name);
}

function normalizeAntigravityUsage(quotaResponse, userStatusResponse = {}, now = Date.now()) {
  const groups = quotaResponse?.command?.data?.groups ?? quotaResponse?.response?.groups ?? quotaResponse?.groups;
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

function parseUsageJson(stdout) {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split('\n').map((line) => line.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].startsWith('{')) continue;
      try { return JSON.parse(lines[i]); } catch { /* keep looking */ }
    }
    return null;
  }
}

function readAntigravityUsage(binary, { timeoutMs = 25000, signal, spawnProcess = spawn, onSpawn } = {}) {
  return new Promise((resolve, reject) => {
    let done = false;
    let child;
    let timer;
    let killTimer;
    let stdout = '';
    let stderr = '';
    let totalBytes = 0;

    const finish = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (child && child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGTERM'); } catch { /* exited */ }
        killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* exited */ } }, 2000);
        killTimer.unref();
      }
      error ? reject(error) : resolve(value);
    };

    const abort = () => finish(new Error('Antigravity usage refresh cancelled.'));
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => finish(new Error('Antigravity did not return usage in time. Try refreshing.')), timeoutMs);

    try {
      child = spawnProcess(binary, ['usage', '--json'], {
        cwd: os.homedir(),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      });
    } catch {
      return finish(new Error('Unable to launch Antigravity. Check the executable path.'));
    }

    if (child.pid) onSpawn?.(child.pid);

    const appendChunk = (target, chunk) => {
      if (totalBytes >= MAX_OUTPUT_BYTES) return target;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      const remaining = MAX_OUTPUT_BYTES - totalBytes;
      const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
      totalBytes += slice.length;
      return target + slice.toString('utf8');
    };

    child.stdout?.on('data', (chunk) => { stdout = appendChunk(stdout, chunk); });
    child.stderr?.on('data', (chunk) => { stderr = appendChunk(stderr, chunk); });

    child.once('error', () => finish(new Error('Unable to launch Antigravity. Check the executable path.')));
    child.once('close', (code) => {
      clearTimeout(killTimer);
      if (done) return;
      const combined = `${stdout}\n${stderr}`;
      if (AUTH_ERROR_PATTERN.test(combined)) {
        return finish(new Error('Sign in to Antigravity in VS Code or run agy, then refresh.'));
      }
      if (code !== 0) {
        return finish(new Error('Antigravity could not read account usage. Check your sign-in and try again.'));
      }
      const parsed = parseUsageJson(stdout);
      if (!parsed) {
        return finish(new Error('Antigravity could not read account usage. Check your sign-in and try again.'));
      }
      if (parsed.status && parsed.status !== 'SUCCESS') {
        const detail = `${parsed.error || ''} ${parsed.response || ''}`;
        if (AUTH_ERROR_PATTERN.test(detail)) {
          return finish(new Error('Sign in to Antigravity in VS Code or run agy, then refresh.'));
        }
        return finish(new Error('Antigravity could not read account usage. Check your sign-in and try again.'));
      }
      try {
        finish(null, normalizeAntigravityUsage(parsed));
      } catch (error) {
        const message = /returned no|Sign in/.test(error?.message || '')
          ? error.message
          : 'Antigravity could not read account usage. Check your sign-in and try again.';
        finish(new Error(message));
      }
    });
  });
}

module.exports = { discoverAntigravity, readAntigravityUsage, normalizeAntigravityUsage, windowDurationMins };
