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
  child.pid = 4242;
  child.exitCode = null;
  child.signalCode = null;
  child.killed = [];
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = (sig) => {
    child.killed.push(sig);
    child.signalCode = sig;
    queueMicrotask(() => child.emit('close', null, sig));
  };
  return child;
}

function sampleCliUsage() {
  return {
    conversation_id: '',
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.5, reset_time: '2026-12-11T22:32:00Z' },
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.1234, reset_time: '2026-12-05T22:22:53Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
            ],
          },
          {
            name: 'Gemini 4 Argon',
            buckets: [
              { id: 'gemini-argon-wtu-weekly', window: 'weekly', remaining_fraction: 0.75, reset_time: '2026-12-11T22:32:00Z' },
            ],
          },
        ],
      },
    },
  };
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

test('normalizes both agy usage --json and legacy RPC quota formats', () => {
  const cli = normalizeAntigravityUsage(sampleCliUsage(), {}, 54321);
  assert.equal(cli.updatedAt, 54321);
  assert.equal(cli.limits.rateLimits.limitId, 'antigravity');
  assert.equal(cli.limits.rateLimits.limitName, 'Gemini Models');
  assert.equal(cli.limits.rateLimits.primary.windowDurationMins, 300);
  assert.ok(Math.abs(cli.limits.rateLimits.primary.usedPercent - 87.66) < 1e-6);
  assert.equal(cli.limits.rateLimits.secondary.windowDurationMins, 10080);
  assert.equal(cli.limits.rateLimitsByLimitId.group_2.limitName, 'Gemini 4 Argon');
  assert.equal(cli.limits.rateLimitsByLimitId.group_2.primary.usedPercent, 25);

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
  assert.equal(windowDurationMins({ id: 'gemini_5h_window' }), 300);
});

test('missing or non-numeric Antigravity quota fails instead of fabricating 100%', () => {
  assert.throws(() => normalizeAntigravityUsage({}), /no usage data/);
  assert.throws(() => normalizeAntigravityUsage({ response: { groups: [{ displayName: 'Gemini Models', buckets: [{ window: '5h' }] }] } }), /no numeric allowance/);
});

test('readAntigravityUsage runs agy usage --json without spawning a hub', async () => {
  const child = fakeChild();
  let spawnCall;
  let spawnedPid;
  const pending = readAntigravityUsage('/fake/agy', {
    onSpawn: (pid) => { spawnedPid = pid; },
    spawnProcess: (binary, args, options) => {
      spawnCall = { binary, args, options };
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.from(JSON.stringify(sampleCliUsage()) + '\n'));
        child.exitCode = 0;
        child.emit('close', 0, null);
      });
      return child;
    },
  });
  const result = await pending;

  assert.equal(spawnCall.binary, '/fake/agy');
  assert.deepEqual(spawnCall.args, ['usage', '--json']);
  assert.equal(spawnCall.args.includes('--hub'), false);
  assert.equal(spawnCall.options.shell, false);
  assert.equal(spawnedPid, 4242);
  assert.equal(result.limits.rateLimits.primary.usedPercent, 87.66);
  assert.deepEqual(child.killed, []);
});

test('signed-out and failing agy usage --json runs report clear errors', async () => {
  const child1 = fakeChild();
  await assert.rejects(
    () => readAntigravityUsage('/fake/agy', {
      spawnProcess: () => {
        queueMicrotask(() => {
          child1.stderr.emit('data', 'You are not logged into Antigravity.\n');
          child1.exitCode = 1;
          child1.emit('close', 1, null);
        });
        return child1;
      },
    }),
    /Sign in to Antigravity/,
  );

  const child2 = fakeChild();
  await assert.rejects(
    () => readAntigravityUsage('/fake/agy', {
      spawnProcess: () => {
        queueMicrotask(() => {
          child2.stderr.emit('data', 'unexpected failure');
          child2.exitCode = 1;
          child2.emit('close', 1, null);
        });
        return child2;
      },
    }),
    /could not read account usage/,
  );
});

test('cancellation and timeouts stop the spawned agy usage child', async () => {
  const child = fakeChild();
  const controller = new AbortController();
  const pending = readAntigravityUsage('/fake/agy', {
    signal: controller.signal,
    spawnProcess: () => child,
  });
  setTimeout(() => controller.abort(), 30);
  await assert.rejects(() => pending, /cancelled/);
  assert.deepEqual(child.killed, ['SIGTERM']);

  const child2 = fakeChild();
  await assert.rejects(
    () => readAntigravityUsage('/fake/agy', {
      timeoutMs: 30,
      spawnProcess: () => child2,
    }),
    /did not return usage in time/,
  );
  assert.deepEqual(child2.killed, ['SIGTERM']);
});

test('windowDurationMins parses underscore-delimited IDs', () => {
  assert.equal(windowDurationMins({ bucketId: 'gemini_5h_window' }), 300);
  assert.equal(windowDurationMins({ bucketId: 'quota_weekly_cap' }), 10080);
  assert.equal(windowDurationMins({ bucketId: 'limit_24h_cap' }), 1440);
  assert.equal(windowDurationMins({ bucketId: 'daily_reset' }), 1440);
});
