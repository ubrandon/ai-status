'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { summarize, buckets, windowLabel } = require('../src/usage/usage');

test('uses the most restrictive main allowance, not a separate model bucket', () => {
  const result = { rateLimitsByLimitId: {
    spark: { primary: { usedPercent: 99 } },
    codex: { primary: { usedPercent: 20 }, secondary: { usedPercent: 70 } }
  } };
  assert.equal(summarize(result).text, 'Codex (shared) 30%');
  assert.equal(buckets(result).length, 2);
});

test('missing main quota is unavailable, never a fabricated full allowance', () => {
  assert.equal(summarize({}).text, 'Codex (shared): unavailable');
  assert.equal(summarize({ rateLimits: { primary: { usedPercent: null } } }).text, 'Codex (shared): unavailable');
  assert.equal(summarize({ rateLimitsByLimitId: { spark: { primary: { usedPercent: 1 } } } }).text, 'Codex (shared): unavailable');
});

test('supports legacy single bucket, exhaustion, and actual window durations', () => {
  assert.equal(summarize({ rateLimits: { primary: { usedPercent: 100 } } }).text, 'Codex (shared) 0%');
  assert.equal(summarize({ rateLimits: { primary: { usedPercent: 120 } } }).text, 'Codex (shared) 0%');
  assert.equal(windowLabel(10080), 'Weekly');
  assert.equal(windowLabel(300), '5-hour');
  assert.equal(windowLabel(undefined), 'Allowance');
});

test('passed reset timestamp is stale rather than assumed replenished', () => {
  const result = { rateLimits: { primary: { usedPercent: 80, resetsAt: 100 } } };
  assert.equal(summarize(result, 99000).stale, false);
  assert.equal(summarize(result, 100000).stale, true);
  assert.equal(summarize(result, 100000).remaining, 20);
});

test('Astra appears beside shared Codex without including unrelated models', () => {
  const result = { rateLimitsByLimitId: {
    codex: { primary: { usedPercent: 80 } },
    spark: { primary: { usedPercent: 99 } },
    'gpt-6-astra': { primary: { usedPercent: 10 }, secondary: { usedPercent: 25 } }
  } };
  assert.equal(summarize(result).text, 'Codex (shared) 20% · Astra 75%');
});

test('model display names are matched without confusing partial names', () => {
  const result = { rateLimitsByLimitId: {
    codex: { primary: { usedPercent: 20 } },
    other: { limitName: 'Astral', primary: { usedPercent: 99 } },
    model_0: { limitName: 'GPT-6 Astra', primary: { usedPercent: 35 } }
  } };
  assert.equal(summarize(result).text, 'Codex (shared) 80% · Astra 65%');
  delete result.rateLimitsByLimitId.model_0;
  assert.equal(summarize(result).text, 'Codex (shared) 80%');
});

test('a reported model with missing numbers stays unavailable', () => {
  const result = { rateLimitsByLimitId: {
    codex: { primary: { usedPercent: 20 } },
    astra: { primary: { usedPercent: null } }
  } };
  assert.equal(summarize(result).text, 'Codex (shared) 80% · Astra: unavailable');
});

test('staleness tracks shared and separate model windows', () => {
  const result = { rateLimitsByLimitId: {
    codex: { primary: { usedPercent: 80, resetsAt: 1 } },
    astra: { primary: { usedPercent: 10, resetsAt: 100 } },
    weekly: { limitName: 'Astra', secondary: { usedPercent: 40, resetsAt: 200 } }
  } };
  assert.equal(summarize(result, 99000).stale, true);
  delete result.rateLimitsByLimitId.codex.primary.resetsAt;
  assert.equal(summarize(result, 99000).text, `Codex (shared) 20% · Astra 60%(${require('../src/usage/usage').resetsAtLabel(200, 99000)})`);
  assert.equal(summarize(result, 99000).stale, false);
  assert.equal(summarize(result, 100000).stale, true);
});

test('a model-only answer never doubles as the shared allowance', () => {
  const model = { limitId: 'gpt-6.3-astra', primary: { usedPercent: 32 } };
  assert.equal(summarize({ rateLimits: model }).text, 'Codex Astra 68%');
  const result = { rateLimits: model, rateLimitsByLimitId: { 'gpt-6.3-astra': model } };
  assert.equal(summarize(result).text, 'Codex Astra 68%');
  assert.equal(summarize({ rateLimits: { ...model, limitId: 'spark' } }).text, 'Codex (shared): unavailable');
});

test('the codex ID represents one shared allowance even with Astra in its name', () => {
  const main = { limitId: 'codex', limitName: 'Codex including Astra', primary: { usedPercent: 0, windowDurationMins: 10080 } };
  assert.equal(summarize({ rateLimits: main, rateLimitsByLimitId: { codex: main, other: null } }).text, 'Codex (shared) 100%');
});

test('a legacy shared window omitted from the model map is also in the hover details', () => {
  const result = { rateLimits: { limitId: 'codex', primary: { usedPercent: 10 } },
    rateLimitsByLimitId: { astra: { primary: { usedPercent: 30 } } } };
  assert.equal(summarize(result).text, 'Codex (shared) 90% · Astra 70%');
  assert.deepEqual(buckets(result).map(b => b.limitId), ['codex', 'astra']);
});

test('shows each window by length, shortest first, with its own label', () => {
  const result = { rateLimitsByLimitId: { codex: {
    primary: { usedPercent: 77, windowDurationMins: 300 },
    secondary: { usedPercent: 23, windowDurationMins: 10080 }
  } } };
  assert.equal(summarize(result).text, 'Codex (shared) 23% 77%');
  assert.equal(summarize(result).remaining, 23);
  assert.equal(summarize({ rateLimits: { primary: { usedPercent: 21, windowDurationMins: 10080 } } }).text, 'Codex (shared) 79%');
});

test('shows when each window resets: a time within a day, otherwise the weekday', () => {
  const { resetsAtLabel } = require('../src/usage/usage');
  const now = new Date(2026, 8, 26, 14, 0).getTime();
  const at = (...args) => new Date(...args).getTime() / 1000;
  assert.equal(resetsAtLabel(at(2026, 8, 26, 21, 0), now), '9pm');
  assert.equal(resetsAtLabel(at(2026, 8, 27, 0, 30), now), '12:30am');
  assert.equal(resetsAtLabel(at(2026, 8, 27, 12, 0), now), '12pm');
  assert.equal(resetsAtLabel(at(2026, 9, 3, 9, 0), now), 'Sat');
  const result = { rateLimitsByLimitId: { claude: {
    primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: at(2026, 8, 26, 21, 0) },
    secondary: { usedPercent: 21, windowDurationMins: 10080, resetsAt: at(2026, 9, 3, 9, 0) }
  } } };
  assert.equal(summarize(result, now, 'claude', 'Claude').text, 'Claude 95%(9pm) 79%(Sat)');
});

test('Claude shows Fable beside the all-models allowance when it is reported', () => {
  const now = new Date(2026, 8, 26, 14, 0).getTime();
  const resetsAt = new Date(2026, 9, 3, 9, 0).getTime() / 1000;
  const claude = { limitId: 'claude', limitName: 'Claude (all models)', secondary: { usedPercent: 14, windowDurationMins: 10080, resetsAt } };
  const fable = { limitId: 'model_0', limitName: 'Fable', primary: { usedPercent: 40, windowDurationMins: 10080, resetsAt } };
  assert.equal(summarize({ rateLimitsByLimitId: { claude, model_0: fable } }, now, 'claude', 'Claude').text, 'Claude 86%(Sat) · Fable 60%(Sat)');
  assert.equal(summarize({ rateLimitsByLimitId: { claude } }, now, 'claude', 'Claude').text, 'Claude 86%(Sat)');
  const passed = { ...fable, primary: { ...fable.primary, resetsAt: now / 1000 - 60 } };
  assert.equal(summarize({ rateLimitsByLimitId: { claude, model_0: passed } }, now, 'claude', 'Claude').stale, true);
});

test('Antigravity shows Gemini Models allowance and adds Argon when reported', () => {
  const now = new Date(2026, 8, 26, 14, 0).getTime();
  const fiveHour = new Date(2026, 8, 26, 21, 0).getTime() / 1000;
  const weekly = new Date(2026, 9, 3, 9, 0).getTime() / 1000;
  const antigravity = {
    limitId: 'antigravity',
    limitName: 'Gemini Models',
    primary: { usedPercent: 10.01, windowDurationMins: 300, resetsAt: fiveHour },
    secondary: { usedPercent: 4.4, windowDurationMins: 10080, resetsAt: weekly },
  };
  const argon = { limitId: 'group_2', limitName: 'Gemini 4 Argon', primary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: weekly } };
  assert.equal(summarize({ rateLimitsByLimitId: { antigravity, group_2: argon } }, now, 'antigravity', 'Antigravity').text, 'Antigravity 89%(9pm) 95%(Sat) · Argon 100%(Sat)');
  assert.equal(summarize({ rateLimitsByLimitId: { antigravity } }, now, 'antigravity', 'Antigravity').text, 'Antigravity 89%(9pm) 95%(Sat)');
  const passed = { ...argon, primary: { ...argon.primary, resetsAt: now / 1000 - 10 } };
  assert.equal(summarize({ rateLimitsByLimitId: { antigravity, group_2: passed } }, now, 'antigravity', 'Antigravity').stale, true);
});

test('reset countdown reads in days, hours or minutes', () => {
  const { resetsIn } = require('../src/usage/usage');
  assert.equal(resetsIn(3 * 86400 + 7200, 0), '3d 2h');
  assert.equal(resetsIn(2 * 3600 + 600, 0), '2h 10m');
  assert.equal(resetsIn(300, 0), '5m');
  assert.equal(resetsIn(0, 1000), 'now');
});
