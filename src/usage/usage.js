'use strict';

function windows(bucket) {
  return ['primary', 'secondary'].flatMap(key => {
    const value = bucket?.[key];
    return value && Number.isFinite(value.usedPercent)
      ? [{ ...value, remaining: Math.max(0, Math.min(100, 100 - value.usedPercent)) }]
      : [];
  });
}

function buckets(result) {
  const entries = Object.entries(result?.rateLimitsByLimitId || {});
  if (entries.length) return entries.map(([id, value]) => ({ ...value, limitId: value.limitId || id }));
  return result?.rateLimits ? [result.rateLimits] : [];
}

function windowLabel(minutes) {
  if (!Number.isFinite(minutes) || minutes <= 0) return 'Allowance';
  if (minutes === 10080) return 'Weekly';
  if (minutes % 1440 === 0) return `${minutes / 1440}-day`;
  if (minutes % 60 === 0) return `${minutes / 60}-hour`;
  return `${minutes}-minute`;
}

function summarize(result, now = Date.now(), providerId = 'codex', name = 'Codex') {
  const all = buckets(result);
  const main = all.find(bucket => bucket.limitId === providerId) || result?.rateLimits;
  const named = model => {
    const pattern = new RegExp(`(?:^|[^a-z0-9])${model}(?:$|[^a-z0-9])`, 'i');
    return all.filter(bucket => pattern.test(bucket.limitId || '') || pattern.test(bucket.limitName || ''));
  };
  if (providerId === 'claude') {
    const overall = limitingSummary([main], name, now);
    const fable = named('Fable');
    if (!fable.length) return overall;
    const own = limitingSummary(fable, 'Fable', now);
    return { ...overall, text: `${overall.text} · ${own.text}`, stale: overall.stale || own.stale };
  }
  if (providerId === 'antigravity') {
    const overall = limitingSummary([main], name, now);
    const argon = named('Argon');
    if (!argon.length) return overall;
    const own = limitingSummary(argon, 'Argon', now);
    return { ...overall, text: `${overall.text} · ${own.text}`, stale: overall.stale || own.stale };
  }
  const model = 'Astra';
  const scoped = named(model);
  return limitingSummary(scoped.length ? scoped : [main], scoped.length ? `${name} ${model}` : `${name} (shared)`, now);
}

function shortLabel(minutes) {
  if (!Number.isFinite(minutes) || minutes <= 0) return '';
  if (minutes === 10080) return 'wk';
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

// One figure per window length (5h, weekly…), shortest first; the lowest wins when buckets overlap.
function limitingSummary(selected, label, now) {
  const available = selected.flatMap(windows);
  if (!available.length) return { text: `${label}: unavailable`, stale: false };
  const byLength = new Map();
  for (const value of available) {
    const key = shortLabel(value.windowDurationMins);
    if (!byLength.has(key) || value.remaining < byLength.get(key).remaining) byLength.set(key, value);
  }
  const shown = [...byLength.values()].sort((a, b) => (a.windowDurationMins || Infinity) - (b.windowDurationMins || Infinity));
  const parts = shown.map(value => `${Math.floor(value.remaining)}%${Number.isFinite(value.resetsAt) ? `(${resetsAtLabel(value.resetsAt, now)})` : ''}`);
  const limiting = available.reduce((a, b) => a.remaining <= b.remaining ? a : b);
  const stale = available.some(value => Number.isFinite(value.resetsAt) && value.resetsAt * 1000 <= now);
  return { text: `${label} ${parts.join(' ')}`, remaining: limiting.remaining, stale };
}

// When a window resets, in local time: the hour if within a day (9pm, 9:30pm), otherwise the weekday (Sat).
function resetsAtLabel(resetsAt, now = Date.now()) {
  const date = new Date(resetsAt * 1000);
  if (resetsAt * 1000 - now >= 86400000) return date.toLocaleDateString('en-US', { weekday: 'short' });
  const hours = date.getHours(), minutes = date.getMinutes();
  return `${hours % 12 || 12}${minutes ? `:${String(minutes).padStart(2, '0')}` : ''}${hours < 12 ? 'am' : 'pm'}`;
}

function resetsIn(resetsAt, now = Date.now()) {
  const minutes = Math.round((resetsAt * 1000 - now) / 60000);
  if (!Number.isFinite(minutes) || minutes <= 0) return 'now';
  const days = Math.floor(minutes / 1440), hours = Math.floor(minutes % 1440 / 60), mins = minutes % 60;
  return days ? `${days}d ${hours}h` : hours ? `${hours}h ${mins}m` : `${mins}m`;
}

module.exports = { windows, buckets, windowLabel, summarize, resetsIn, resetsAtLabel };
