'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  discoverAntigravity,
  readAntigravityUsage,
  normalizeAntigravityUsage,
  windowDurationMins,
} = require('../src/usage/antigravity-client');

function fakeChild() {
  const child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.killed = [];
  child.kill = (sig) => {
    child.killed.push(sig);
    child.signalCode = sig;
    queueMicrotask(() => child.emit('close', null, sig));
  };
  return child;
}

test('discovers agy from ~/.gemini/bin or configured absolute path and rejects relative paths', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-status-ag-bin-'));
  const binDir = path.join(tmp, '.gemini', 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const bin = path.join(binDir, process.platform === 'win32' ? 'agy.exe' : 'agy');
  fs.writeFileSync(bin, '#!/bin/sh\n');
  fs.chmodSync(bin, 0o755);

  assert.equal(await discoverAntigravity('', { homedir: tmp, pathEnv: '' }), bin);
  assert.equal(await discoverAntigravity(bin), bin);
  await assert.rejects(() => discoverAntigravity('relative/agy'), /absolute Antigravity executable/);
  await assert.rejects(() => discoverAntigravity('', { homedir: path.join(tmp, 'empty'), pathEnv: '' }), /Antigravity CLI/);
});

test('normalizes RetrieveUserQuotaSummary groups, windows, and account metadata', () => {
  const quota = {
    response: {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.9557, resetTime: '2026-11-26T02:47:51Z' },
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.8999, resetTime: '2026-11-19T07:47:51Z' },
          ],
        },
        {
          displayName: 'Claude and GPT models',
          buckets: [
            { bucketId: '3p-5h', window: '5h', remainingFraction: 1, resetTime: '2026-11-19T08:09:20Z' },
            { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 1, resetTime: '2026-11-26T03:09:20Z' },
          ],
        },
        {
          displayName: 'Gemini 4 Argon',
          buckets: [
            { bucketId: 'gemini-argon-wtu-weekly', window: 'weekly', remainingFraction: 0.75, resetTime: '2026-11-26T03:09:20Z' },
          ],
        },
      ],
    },
  };
  const userStatus = {
    userStatus: {
      email: 'dev@example.com',
      planStatus: { planInfo: { planName: 'Pro' } },
    },
  };
  const normalized = normalizeAntigravityUsage(quota, userStatus, 12345);
  assert.deepEqual(normalized.account, { email: 'dev@example.com', planType: 'Pro' });
  assert.equal(normalized.updatedAt, 12345);
  assert.equal(normalized.limits.rateLimits.limitId, 'antigravity');
  assert.equal(normalized.limits.rateLimits.limitName, 'Gemini Models');
  assert.equal(normalized.limits.rateLimits.primary.windowDurationMins, 300);
  assert.ok(Math.abs(normalized.limits.rateLimits.primary.usedPercent - 10.01) < 1e-6);
  assert.equal(normalized.limits.rateLimits.secondary.windowDurationMins, 10080);
  assert.equal(normalized.limits.rateLimitsByLimitId.group_2.limitName, 'Gemini 4 Argon');
  assert.equal(normalized.limits.rateLimitsByLimitId.group_2.primary.usedPercent, 25);
  assert.equal(windowDurationMins({ window: 'daily' }), 1440);
});

test('missing or non-numeric Antigravity quota fails instead of fabricating 100%', () => {
  assert.throws(() => normalizeAntigravityUsage({}), /no usage data/);
  assert.throws(() => normalizeAntigravityUsage({ response: { groups: [{ displayName: 'Gemini Models', buckets: [{ window: '5h' }] }] } }), /no numeric allowance/);
});

test('readAntigravityUsage spawns short-lived hub with CSRF token, reads quota, and stops child', async () => {
  const child = fakeChild();
  let spawnCall;
  const calls = [];
  const result = await readAntigravityUsage('/fake/agy', {
    findPort: async () => 54321,
    spawnProcess: (binary, args, options) => {
      spawnCall = { binary, args, options };
      return child;
    },
    fetchImpl: async (url, init) => {
      calls.push({ url, headers: init.headers });
      assert.equal(init.headers['x-codeium-csrf-token'], spawnCall.options.env.ANTIGRAVITY_SERVER_CSRF_TOKEN);
      if (url.endsWith('/GetAuthStatus')) {
        return { ok: true, json: async () => ({ authResult: { hasValidAuth: true } }) };
      }
      if (url.endsWith('/RetrieveUserQuotaSummary')) {
        return {
          ok: true,
          json: async () => ({
            response: {
              groups: [{
                displayName: 'Gemini Models',
                buckets: [{ bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.9, resetTime: '2026-11-19T07:47:51Z' }],
              }],
            },
          }),
        };
      }
      if (url.endsWith('/GetUserStatus')) {
        return { ok: true, json: async () => ({ userStatus: { email: 'user@example.com', planStatus: { planInfo: { planName: 'Pro' } } } }) };
      }
      return { ok: false, status: 404 };
    },
  });

  assert.equal(spawnCall.binary, '/fake/agy');
  assert.deepEqual(spawnCall.args, ['--hub', '--hub-port=54321', '--app_data_dir=antigravity']);
  assert.equal(spawnCall.options.shell, false);
  assert.equal(spawnCall.options.env.AGY_ENABLE_HUB, '1');
  assert.equal(spawnCall.options.env.AGY_REQUIRE_AUTHENTICATED_UI_BOOTSTRAP, '1');
  assert.equal(spawnCall.options.env.ANTIGRAVITY_VSCODE_HOST, '1');
  assert.equal(result.account.email, 'user@example.com');
  assert.equal(result.limits.rateLimits.primary.usedPercent, 10);
  assert.deepEqual(child.killed, ['SIGTERM']);
  assert.ok(calls.some((c) => c.url.endsWith('/RetrieveUserQuotaSummary')));
});

test('signed-out Antigravity account reports sign-in message and cleans up child', async () => {
  const child = fakeChild();
  await assert.rejects(
    () => readAntigravityUsage('/fake/agy', {
      findPort: async () => 54322,
      spawnProcess: () => child,
      fetchImpl: async () => ({ ok: true, json: async () => ({ authResult: { hasValidAuth: false } }) }),
    }),
    /Sign in to Antigravity/,
  );
  assert.deepEqual(child.killed, ['SIGTERM']);
});

test('cancellation and timeouts stop the spawned Antigravity child', async () => {
  const child = fakeChild();
  const controller = new AbortController();
  const pending = readAntigravityUsage('/fake/agy', {
    findPort: async () => 54323,
    signal: controller.signal,
    spawnProcess: () => child,
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
  });
  setTimeout(() => controller.abort(), 30);
  await assert.rejects(() => pending, /cancelled/);
  assert.deepEqual(child.killed, ['SIGTERM']);

  const child2 = fakeChild();
  await assert.rejects(
    () => readAntigravityUsage('/fake/agy', {
      timeoutMs: 30,
      findPort: async () => 54324,
      spawnProcess: () => child2,
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
    }),
    /did not return usage in time/,
  );
  assert.deepEqual(child2.killed, ['SIGTERM']);
});

test('windowDurationMins parses underscore-delimited IDs and fetch receives an abortable signal', async () => {
  assert.equal(windowDurationMins({ bucketId: 'gemini_5h_window' }), 300);
  assert.equal(windowDurationMins({ bucketId: 'quota_weekly_cap' }), 10080);
  assert.equal(windowDurationMins({ bucketId: 'limit_24h_cap' }), 1440);
  assert.equal(windowDurationMins({ bucketId: 'daily_reset' }), 1440);

  const child = fakeChild();
  let seenSignal;
  await assert.rejects(
    () => readAntigravityUsage('/fake/agy', {
      timeoutMs: 200,
      findPort: async () => 54325,
      spawnProcess: () => child,
      fetchImpl: async (_url, init) => {
        seenSignal = init.signal;
        return new Promise(() => {});
      },
    }),
    /did not return usage in time/,
  );
  assert.equal(seenSignal?.aborted, true);
});
