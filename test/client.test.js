'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { readUsage, discover } = require('../src/usage/client');

function mockServer(respond) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.kill = signal => {
    child.signalCode = signal;
    queueMicrotask(() => child.emit('close', null, signal));
  };
  const requests = [];
  let buffer = '';
  child.stdin.on('data', chunk => {
    buffer += chunk.toString();
    while (buffer.includes('\n')) {
      const i = buffer.indexOf('\n');
      const message = JSON.parse(buffer.slice(0, i));
      buffer = buffer.slice(i + 1);
      requests.push(message);
      queueMicrotask(() => {
        const reply = respond(message);
        if (reply) child.stdout.write(JSON.stringify(reply) + '\n');
      });
    }
  });
  return { child, requests, spawnProcess: () => child };
}

test('handshake only calls read methods and cleans up its process', async () => {
  const mock = mockServer(message => {
    if (message.id === 1) return { id: 1, result: {} };
    if (message.id === 2) return { id: 2, result: { account: { type: 'chatgpt', planType: 'pro', workspaceName: 'test' } } };
    if (message.id === 3) return { id: 3, result: { accountId: "unused", rateLimits: { primary: { usedPercent: 38 } } } };
  });
  const result = await readUsage('codex', { spawnProcess: mock.spawnProcess });
  assert.equal(result.limits.rateLimits.primary.usedPercent, 38);
  assert.equal('accountId' in result.limits, false);
  assert.equal('workspaceName' in result.account, false);
  assert.deepEqual(mock.requests.map(r => r.method), ['initialize', 'initialized', 'account/read', 'account/rateLimits/read']);
  assert.equal(mock.child.signalCode, 'SIGTERM');
});

for (const account of [null, { type: 'apiKey' }]) {
  test(`does not request subscription limits for ${account?.type || 'signed-out'} account`, async () => {
    const mock = mockServer(message => message.id === 1 ? { id: 1, result: {} } : message.id === 2 ? { id: 2, result: { account } } : null);
    await assert.rejects(readUsage('codex', { spawnProcess: mock.spawnProcess }), /Sign in|not a ChatGPT subscription/);
    assert.equal(mock.requests.some(r => r.method === 'account/rateLimits/read'), false);
  });
}

test('timeouts stop an unresponsive process', async () => {
  const mock = mockServer(() => null);
  await assert.rejects(readUsage('codex', { timeoutMs: 15, spawnProcess: mock.spawnProcess }), /in time/);
  assert.equal(mock.child.signalCode, 'SIGTERM');
});

test('cancellation stops an active refresh', async () => {
  const mock = mockServer(() => null);
  const controller = new AbortController();
  const result = readUsage('codex', { signal: controller.signal, spawnProcess: mock.spawnProcess });
  controller.abort();
  await assert.rejects(result, /cancelled/);
  assert.equal(mock.child.signalCode, 'SIGTERM');
});

test('upstream error details are not exposed in the UI', async () => {
  const mock = mockServer(message => ({ id: message.id, error: { message: 'private upstream information' } }));
  await assert.rejects(readUsage('codex', { spawnProcess: mock.spawnProcess }), error => !error.message.includes('private'));
});

test('rejects relative executable configuration', async () => {
  await assert.rejects(discover('./untrusted/codex'), /absolute/);
});
