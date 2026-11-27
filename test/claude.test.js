'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { normalizeUsage, readClaudeUsage } = require('../src/usage/claude-client');
const { summarize, buckets } = require('../src/usage/usage');

const usage = { subscription_type: 'max', rate_limits_available: true, rate_limits: {
  five_hour: { utilization: 0, resets_at: null },
  seven_day: { utilization: 46, resets_at: '2099-09-19T16:59:59Z' },
  model_scoped: [{ display_name: 'Fable', utilization: 89, resets_at: '2099-09-19T17:00:00Z' }]
} };

test('Claude keeps the overall allowance and adds Fable when a Fable limit is reported', () => {
  const result = normalizeUsage(usage, { email: 'test@example.com' });
  const { resetsAtLabel } = require('../src/usage/usage');
  assert.equal(summarize(result.limits, Date.now(), 'claude', 'Claude').text, `Claude 100% 54%(${resetsAtLabel(Date.parse('2099-09-19T16:59:59Z') / 1000)}) · Fable 11%(${resetsAtLabel(Date.parse('2099-09-19T17:00:00Z') / 1000)})`);
  assert.equal(buckets(result.limits).length, 2);
  assert.equal(result.account.planType, 'max');
  assert.equal(result.limits.rateLimits.primary.resetsAt, null);
  assert.equal(result.limits.rateLimitsByLimitId.model_0.primary.usedPercent, 89);
});

test('unavailable or missing Claude values never become a full allowance', () => {
  assert.throws(() => normalizeUsage({ rate_limits_available: false }), /unavailable/);
  assert.throws(() => normalizeUsage({ rate_limits_available: true, rate_limits: { five_hour: { utilization: null } } }), /no numeric/);
});

test('missing usage data for a valid subscription is not reported as a login failure', () => {
  assert.throws(() => normalizeUsage({ subscription_type: 'max', rate_limits_available: true, rate_limits: null }), /recognizes your subscription but returned no usage data/);
});

test('preserves server model limits when the SDK omits its model_scoped projection', () => {
  const limits = [{ kind: 'weekly_scoped', percent: 89, scope: { model: { display_name: 'Fable' } } }];
  const result = normalizeUsage({ ...usage, rate_limits: { ...usage.rate_limits, model_scoped: undefined, limits } });
  assert.equal(buckets(result.limits)[1].primary.usedPercent, 89);
  const duplicate = normalizeUsage({ ...usage, rate_limits: { ...usage.rate_limits, limits } });
  assert.equal(buckets(duplicate.limits).length, 2);
});

test('malformed reset remains unknown and separate legacy model limits are preserved', () => {
  const result = normalizeUsage({ ...usage, rate_limits: { seven_day: { utilization: 100, resets_at: 'invalid' }, seven_day_sonnet: { utilization: 20 } } });
  assert.equal(result.limits.rateLimits.secondary.resetsAt, null);
  assert.equal(summarize(result.limits, Date.now(), 'claude', 'Claude').text, 'Claude 0%');
  assert.equal(buckets(result.limits).length, 2);
});

function server(respond) {
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough();
  child.exitCode = null; child.signalCode = null;
  child.kill = signal => { child.signalCode = signal; queueMicrotask(() => child.emit('close')); };
  const requests = [];
  child.stdin.on('data', data => {
    for (const line of data.toString().trim().split('\n')) {
      const request = JSON.parse(line); requests.push(request);
      queueMicrotask(() => {
        const response = respond(request);
        if (response) child.stdout.write(JSON.stringify(response) + '\n');
      });
    }
  });
  return { child, requests, spawnProcess: (_binary, args, options) => {
    assert.ok(args.includes('--no-session-persistence'));
    assert.ok(args.includes('--strict-mcp-config'));
    assert.equal(args[args.indexOf('--tools') + 1], '');
    assert.equal(JSON.parse(args[args.indexOf('--settings') + 1]).disableAllHooks, true);
    assert.equal(options.shell, false);
    assert.equal(options.env.DISABLE_TELEMETRY, '1');
    assert.equal(options.env.DISABLE_ERROR_REPORTING, '1');
    assert.equal(options.env.DISABLE_AUTOUPDATER, '1');
    assert.equal(options.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC);
    return child;
  } };
}

test('Claude probe sends only initialization and usage control requests, no prompts', async () => {
  const mock = server(message => ({ type: 'control_response', response: {
    subtype: 'success', request_id: message.request_id,
    response: message.request.subtype === 'initialize' ? { account: { subscriptionType: 'Claude Max' } } : usage
  } }));
  const result = await readClaudeUsage('claude', { spawnProcess: mock.spawnProcess });
  assert.equal(result.account.planType, 'max');
  assert.deepEqual(mock.requests.map(r => r.type), ['control_request', 'control_request']);
  assert.deepEqual(mock.requests.map(r => r.request.subtype), ['initialize', 'get_usage']);
  assert.equal(mock.child.signalCode, 'SIGTERM');
});

test('Claude unsupported method fails without exposing upstream details', async () => {
  const mock = server(message => ({ type: 'control_response', response: { subtype: 'error', request_id: message.request_id, error: 'private detail' } }));
  await assert.rejects(readClaudeUsage('claude', { spawnProcess: mock.spawnProcess }), e => /experimental/.test(e.message) && !e.message.includes('private'));
});

test('Claude timeout and cancellation stop the child', async () => {
  const mock = server(() => null);
  await assert.rejects(readClaudeUsage('claude', { spawnProcess: mock.spawnProcess, timeoutMs: 10 }), /in time/);
  assert.equal(mock.child.signalCode, 'SIGTERM');
  const next = server(() => null);
  const controller = new AbortController();
  const result = readClaudeUsage('claude', { spawnProcess: next.spawnProcess, signal: controller.signal });
  controller.abort();
  await assert.rejects(result, /cancelled/);
  assert.equal(next.child.signalCode, 'SIGTERM');
});
