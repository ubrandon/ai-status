'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createReader, createOrder, parseTranscriptTail, sizeLabel, summarize, markSeen, groupByRepo, repoName, folderFor, writeAtomic, hideSession, endSession, unhideAll, requestOpen, claimOpenRequest } = require('../src/sessions/sessions');

const line = (entry) => JSON.stringify(entry);
const user = (content) => line({ type: 'user', isSidechain: false, message: { role: 'user', content } });
const assistant = line({ type: 'assistant', isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } });

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'claude-status-'));
}

test('custom title wins over the AI title, which wins over the last prompt', () => {
  const text = [line({ type: 'custom-title', customTitle: 'Mine' }), line({ type: 'ai-title', aiTitle: 'Generated' }), line({ type: 'last-prompt', lastPrompt: 'do it' })].join('\n');
  assert.equal(parseTranscriptTail(text).title, 'Mine');
  assert.equal(parseTranscriptTail(line({ type: 'ai-title', aiTitle: 'Generated' })).title, 'Generated');
  assert.equal(parseTranscriptTail(line({ type: 'last-prompt', lastPrompt: 'do it' })).lastPrompt, 'do it');
});

test('an interrupt is detected only when it is the latest message', () => {
  const interrupt = user([{ type: 'text', text: '[Request interrupted by user for tool use]' }]);
  assert.equal(parseTranscriptTail([assistant, interrupt, line({ type: 'attachment' })].join('\n')).interrupted, true);
  assert.equal(parseTranscriptTail([interrupt, user('next prompt')].join('\n')).interrupted, false);
  assert.equal(parseTranscriptTail([interrupt, assistant].join('\n')).interrupted, false);
});

test('interrupt text inside a tool result is not an interrupt', () => {
  const toolResult = user([{ type: 'tool_result', content: '[Request interrupted by user]' }]);
  assert.equal(parseTranscriptTail(toolResult).interrupted, false);
});

test('reader drops sessions whose Claude process exited and idles interrupted ones', () => {
  const dir = tempDir();
  const transcript = path.join(dir, 't.jsonl');
  fs.writeFileSync(transcript, [line({ type: 'ai-title', aiTitle: 'Fix bug' }), user([{ type: 'text', text: '[Request interrupted by user]' }])].join('\n'));
  fs.writeFileSync(path.join(dir, 'a.json'), line({ id: 'a', state: 'working', cwd: '/x/repo', transcript, pid: 111, at: 10 }));
  fs.writeFileSync(path.join(dir, 'b.json'), line({ id: 'b', state: 'working', cwd: '/x/other', pid: 222, at: 20 }));

  const sessions = createReader({ dir, projectsDir: path.join(dir, 'none'), hiddenFile: path.join(dir, 'none.json'), alive: (pid) => pid === 111, now: () => 1_000_000 })();

  assert.deepEqual(sessions.map(({ id, state, title, repo }) => ({ id, state, title, repo })), [{ id: 'a', state: 'idle', title: 'Fix bug', repo: 'repo' }]);
  assert.equal(fs.existsSync(path.join(dir, 'b.json')), false);
});

test('waiting sessions sort first and finished ones count until seen', () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'a.json'), line({ id: 'a', state: 'done', pid: 0, at: 30 }));
  fs.writeFileSync(path.join(dir, 'b.json'), line({ id: 'b', state: 'waiting', pid: 0, at: 10 }));
  fs.writeFileSync(path.join(dir, 'c.json'), line({ id: 'c', state: 'working', pid: 0, at: 20 }));
  const read = createReader({ dir, projectsDir: path.join(dir, 'none'), hiddenFile: path.join(dir, 'none.json'), now: () => 1_000_000 });

  assert.deepEqual(read().map((session) => session.id), ['b', 'c', 'a']);
  assert.deepEqual(summarize(read()), { working: 1, waiting: 1, unseen: 1 });

  markSeen('a', dir);
  assert.equal(summarize(read()).unseen, 0);
});

test('hook script records states, filters idle notifications, and removes ended sessions', () => {
  const home = tempDir();
  const hook = path.join(__dirname, '..', 'hooks', 'session-status.sh');
  const run = (state, input) => execFileSync('bash', [hook, state], { input: JSON.stringify(input), env: { ...process.env, HOME: home } }).toString();
  const file = path.join(home, '.claude', 'session-status', 's1.json');
  const base = { session_id: 's1', cwd: '/x/repo', transcript_path: '/x/t.jsonl' };

  assert.equal(run('working', { ...base, hook_event_name: 'UserPromptSubmit' }), '');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).state, 'working');

  run('waiting', { ...base, notification_type: 'idle_prompt' });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).state, 'working');

  run('waiting', { ...base, notification_type: 'permission_prompt' });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).state, 'waiting');

  run('working', { ...base, hook_event_name: 'PostToolUse' });
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(record.state, 'working');
  assert.ok(record.pid > 1);

  run('done', { ...base, hook_event_name: 'Stop' });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).state, 'done');

  run('ended', base);
  assert.equal(fs.existsSync(file), false);
});

test('finished and idle chats hide after a day, but working and waiting ones never do', () => {
  const dir = tempDir();
  const dayAgo = 25 * 60 * 60;
  fs.writeFileSync(path.join(dir, 'a.json'), line({ id: 'a', state: 'done', pid: 0, at: 100_000 - dayAgo }));
  fs.writeFileSync(path.join(dir, 'b.json'), line({ id: 'b', state: 'done', pid: 0, at: 100_000 - 60 }));
  fs.writeFileSync(path.join(dir, 'c.json'), line({ id: 'c', state: 'working', pid: 0, at: 100_000 - dayAgo }));
  fs.writeFileSync(path.join(dir, 'd.json'), line({ id: 'd', state: 'waiting', pid: 0, at: 100_000 - dayAgo }));

  const sessions = createReader({ dir, projectsDir: path.join(dir, 'none'), hiddenFile: path.join(dir, 'none.json'), alive: () => true, now: () => 100_000 * 1000 })();

  assert.deepEqual(sessions.map((session) => session.id).sort(), ['b', 'c', 'd']);
});

test('sessions group by repo with this window\'s repo first, including subfolder sessions', () => {
  const sessions = [
    { id: 'a', state: 'waiting', cwd: '/git/other' },
    { id: 'b', state: 'working', cwd: '/git/mine/packages/app' },
    { id: 'c', state: 'done', cwd: '/git/third' },
    { id: 'd', state: 'idle', cwd: '/git/mine' },
    { id: 'e', state: 'idle', cwd: '/git/mine-two' },
  ];

  const groups = groupByRepo(sessions, ['/git/mine']);

  assert.deepEqual(groups.map(({ name, current, sessions: list }) => [name, current, list.map((session) => session.id)]), [
    ['mine', true, ['b', 'd']],
    ['other', false, ['a']],
    ['third', false, ['c']],
    ['mine-two', false, ['e']],
  ]);
});

test('today\'s chats come from transcripts by last message time, with live state layered on top', () => {
  const dir = tempDir();
  const project = path.join(dir, 'projects', '-git-repo');
  fs.mkdirSync(project, { recursive: true });
  const message = (iso) => line({ type: 'user', cwd: '/git/repo', timestamp: iso, message: { role: 'user', content: 'go' } });
  const now = Date.parse('2026-10-12T20:00:00Z');
  fs.writeFileSync(path.join(project, 'closed.jsonl'), [line({ type: 'ai-title', aiTitle: 'Closed today' }), message('2026-10-12T10:00:00Z')].join('\n'));
  fs.writeFileSync(path.join(project, 'live.jsonl'), [line({ type: 'ai-title', aiTitle: 'Live' }), message('2026-10-12T19:59:00Z')].join('\n'));
  fs.writeFileSync(path.join(project, 'touched.jsonl'), [line({ type: 'ai-title', aiTitle: 'Old but rewritten' }), message('2026-10-10T10:00:00Z'), line({ type: 'cost-state' })].join('\n'));
  fs.writeFileSync(path.join(project, 'empty.jsonl'), line({ type: 'cost-state' }));
  fs.writeFileSync(path.join(dir, 'live.json'), line({ id: 'live', state: 'working', cwd: '/git/repo', pid: 0, at: now / 1000 - 30 }));
  fs.writeFileSync(path.join(dir, 'blank.json'), line({ id: 'blank', state: 'idle', cwd: '/git/repo', pid: 0, at: now / 1000 - 30 }));

  const sessions = createReader({ dir, projectsDir: path.join(dir, 'projects'), hiddenFile: path.join(dir, 'none.json'), now: () => now })();

  assert.deepEqual(sessions.map(({ id, state, title, cwd }) => ({ id, state, title, cwd })), [
    { id: 'live', state: 'working', title: 'Live', cwd: '/git/repo' },
    { id: 'closed', state: 'closed', title: 'Closed today', cwd: '/git/repo' },
  ]);
});

test('chats from another window\'s repo subfolder share the repo\'s group', () => {
  const root = tempDir();
  fs.mkdirSync(path.join(root, '.git'));
  fs.mkdirSync(path.join(root, 'site'));

  const groups = groupByRepo([{ id: 'a', cwd: path.join(root, 'site') }, { id: 'b', cwd: root }], ['/somewhere/else']);

  assert.deepEqual(groups.map(({ key, sessions }) => [key, sessions.map((session) => session.id)]), [[fs.realpathSync(root), ['a', 'b']]]);
});

test('a chat in a repo\'s subfolder is named after the repo, not the folder', () => {
  const root = tempDir();
  fs.mkdirSync(path.join(root, '.git'));
  fs.mkdirSync(path.join(root, 'site'));
  assert.equal(repoName(path.join(root, 'site')), path.basename(root));
  assert.equal(repoName(root), path.basename(root));
  assert.equal(repoName(''), '');

  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'a.json'), line({ id: 'a', state: 'working', cwd: path.join(root, 'site'), pid: 0, at: 990 }));
  const [session] = createReader({ dir, projectsDir: path.join(dir, 'none'), hiddenFile: path.join(dir, 'none.json'), now: () => 1_000_000 })();
  assert.equal(session.repo, path.basename(root));
});

test('hidden chats stay hidden until they have newer activity, and can all be shown again', () => {
  const dir = tempDir();
  const hiddenFile = path.join(dir, 'hidden', 'list.json');
  fs.mkdirSync(path.dirname(hiddenFile));
  fs.writeFileSync(path.join(dir, 'a.json'), line({ id: 'a', state: 'done', pid: 0, at: 900 }));
  fs.writeFileSync(path.join(dir, 'b.json'), line({ id: 'b', state: 'done', pid: 0, at: 900 }));
  const read = createReader({ dir, projectsDir: path.join(dir, 'none'), hiddenFile, now: () => 1_000_000 });

  hideSession('a', hiddenFile, 950_000);
  assert.deepEqual(read().map((session) => session.id), ['b']);

  fs.writeFileSync(path.join(dir, 'a.json'), line({ id: 'a', state: 'working', pid: 0, at: 990 }));
  assert.deepEqual(read().map((session) => session.id).sort(), ['a', 'b']);

  hideSession('b', hiddenFile, 995_000);
  unhideAll(hiddenFile);
  assert.deepEqual(read().map((session) => session.id).sort(), ['a', 'b']);
});

test('ending a chat stops its process if it runs and takes it off the list until newer activity', () => {
  const dir = tempDir();
  const hiddenFile = path.join(dir, 'ended.json');
  const killed = [];
  const kill = (pid, signal) => killed.push([pid, signal]);
  const running = new Set([4242]);
  const alive = (pid) => running.has(pid);
  fs.writeFileSync(path.join(dir, 'a.json'), line({ id: 'a', state: 'done', pid: 4242, at: 900 }));
  fs.writeFileSync(path.join(dir, 'b.json'), line({ id: 'b', state: 'done', pid: 5151, at: 900 }));
  const read = createReader({ dir, projectsDir: path.join(dir, 'none'), hiddenFile, alive: () => true, now: () => 1_000_000 });
  const [a, b] = ['a', 'b'].map((id) => read().find((session) => session.id === id));

  assert.equal(a.pid, 4242);
  assert.equal(endSession(a, { file: hiddenFile, kill, alive, now: 950_000 }), true);
  assert.deepEqual(killed, [[4242, 'SIGTERM']]);
  assert.equal(endSession(b, { file: hiddenFile, kill, alive, now: 950_000 }), false);  // no longer running: only taken off the list
  assert.deepEqual(killed, [[4242, 'SIGTERM']]);
  assert.deepEqual(read().map((session) => session.id), []);

  fs.writeFileSync(path.join(dir, 'a.json'), line({ id: 'a', state: 'working', pid: 4242, at: 990 }));
  assert.deepEqual(read().map((session) => session.id), ['a']);
});

test('an open request is claimed once, only by a window with the chat\'s folder, and expires', () => {
  const file = path.join(tempDir(), 'open.json');
  requestOpen({ id: 'a', cwd: '/git/other/app' }, file, 1_000);

  assert.equal(claimOpenRequest(['/git/mine'], file, 2_000), undefined);
  assert.equal(claimOpenRequest(['/git/other'], file, 2_000).id, 'a');
  assert.equal(claimOpenRequest(['/git/other'], file, 2_000), undefined);

  requestOpen({ id: 'b', cwd: '/git/other' }, file, 1_000);
  assert.equal(claimOpenRequest(['/git/other'], file, 1_000 + 60_000), undefined);
  assert.equal(fs.existsSync(file), false);
});

test('each chat carries its transcript size, shown in MB', () => {
  const dir = tempDir();
  const project = path.join(dir, 'projects', '-git-repo');
  fs.mkdirSync(project, { recursive: true });
  const now = Date.parse('2026-10-12T20:00:00Z');
  const chat = [line({ type: 'ai-title', aiTitle: 'Big' }), line({ type: 'user', cwd: '/git/repo', timestamp: '2026-10-12T19:00:00Z', message: { role: 'user', content: 'go' } })];
  // Old history first, as in a real transcript; the reader reads only the tail for the title.
  fs.writeFileSync(path.join(project, 'big.jsonl'), [line({ type: 'attachment', data: 'x'.repeat(2_000_000) }), ...chat].join('\n'));

  const [session] = createReader({ dir, projectsDir: path.join(dir, 'projects'), hiddenFile: path.join(dir, 'none.json'), now: () => now })();

  assert.equal(session.size, 2_000_000, 'rounded to 100 kB');
  assert.equal(sizeLabel(0), '');
  assert.equal(sizeLabel(1_300_000), '1.3 MB');
  assert.equal(sizeLabel(33_000_000), '🔸 33 MB');
  assert.equal(sizeLabel(327_300_000), '🔺 327 MB');
});

test('chats keep their places while they work, with unseen first, seen next and working last', () => {
  const order = createOrder();
  const chat = (id, state, updatedAt, seenAt = 0) => ({ id, state, updatedAt, seenAt });
  const ids = (list) => order(list).map((session) => session.id);

  assert.deepEqual(ids([chat('a', 'working', 30), chat('b', 'waiting', 20), chat('c', 'working', 10)]), ['a', 'b', 'c']);
  // New activity and waiting for input move nothing.
  assert.deepEqual(ids([chat('a', 'waiting', 40), chat('b', 'working', 50), chat('c', 'working', 60)]), ['a', 'b', 'c']);
  // Finishing moves a chat to the top until it is seen, then into the middle group.
  assert.deepEqual(ids([chat('a', 'working', 70), chat('b', 'working', 50), chat('c', 'done', 80)]), ['c', 'a', 'b']);
  assert.deepEqual(ids([chat('a', 'working', 70), chat('b', 'done', 90, 95), chat('c', 'done', 80, 85)]), ['b', 'c', 'a']);
  // Restarting moves a seen chat into the working group below completed chats.
  assert.deepEqual(ids([chat('a', 'working', 70), chat('b', 'working', 100), chat('c', 'done', 80, 85)]), ['c', 'b', 'a']);
});

test('closed chats go below running ones, and a repo with only closed chats below every repo with a running one', () => {
  const order = createOrder();
  const sessions = [
    { id: 'a', state: 'closed', updatedAt: 90, cwd: '/git/old' },
    { id: 'b', state: 'working', updatedAt: 10, cwd: '/git/busy' },
    { id: 'c', state: 'closed', updatedAt: 80, cwd: '/git/mine' },
    { id: 'd', state: 'working', updatedAt: 20, cwd: '/git/mine' },
    { id: 'e', state: 'done', updatedAt: 30, seenAt: 40, cwd: '/git/mine' },
  ];
  const ordered = order(sessions);
  assert.deepEqual(ordered.map((session) => session.id), ['e', 'd', 'b', 'a', 'c']);
  assert.deepEqual(groupByRepo(ordered, ['/somewhere/else']).map(({ name, sessions: list }) => [name, list.map((session) => session.id)]), [
    ['mine', ['e', 'd', 'c']],
    ['busy', ['b']],
    ['old', ['a']],
  ]);
});

test('finished and seen chats do not reorder on timestamp, title, size or input-order changes', () => {
  const order = createOrder();
  const a = { id: 'a', kind: 'claude', state: 'done', updatedAt: 20, completedAt: 20, seenAt: 0 };
  const b = { id: 'b', kind: 'claude', state: 'done', updatedAt: 10, completedAt: 10, seenAt: 0 };
  const ids = (list) => order(list).map((s) => s.id);
  assert.deepEqual(ids([a, b]), ['a', 'b']);
  b.updatedAt = 100; b.title = 'Renamed'; b.size = 100000;
  assert.deepEqual(ids([b, a]), ['a', 'b']);
  a.seenAt = 200; b.seenAt = 150;
  assert.deepEqual(ids([b, a]), ['a', 'b']);
  b.updatedAt = 120; b.seenAt = 250;
  assert.deepEqual(ids([a, b]), ['a', 'b']);
});

test('only group changes reposition a chat: unseen done, seen and inactive, then working or waiting', () => {
  const order = createOrder();
  const chats = [
    { id: 'seen', state: 'done', updatedAt: 100, seenAt: 101 },
    { id: 'work', state: 'working', updatedAt: 50 },
    { id: 'done', state: 'done', updatedAt: 40, seenAt: 0 },
    { id: 'idle', state: 'idle', updatedAt: 30 },
  ];
  const ids = () => order([...chats].reverse()).map((s) => s.id);
  assert.deepEqual(ids(), ['done', 'seen', 'idle', 'work']);
  chats[0].state = 'working'; chats[0].updatedAt = 200;
  assert.deepEqual(ids(), ['done', 'idle', 'seen', 'work']);
  chats[1].state = 'waiting'; chats[1].updatedAt = 300;
  assert.deepEqual(ids(), ['done', 'idle', 'seen', 'work']);
  chats[1].state = 'done'; chats[1].seenAt = 0;
  assert.deepEqual(ids(), ['work', 'done', 'idle', 'seen']);
  chats[1].seenAt = 301;
  assert.deepEqual(ids(), ['done', 'work', 'idle', 'seen']);
});

test('a completed chat remains seen after unrelated transcript activity', () => {
  assert.equal(summarize([{ state: 'done', completedAt: 20, updatedAt: 100, seenAt: 30 }]).unseen, 0);
});

test('Claude stays working after Stop while background agents remain, then completes after the last one', () => {
  const home = tempDir();
  const hook = path.join(__dirname, '..', 'hooks', 'session-status.sh');
  const base = { session_id: 's1', cwd: '/git/repo', transcript_path: '/test/s1.jsonl' };
  const run = (state, input) => execFileSync('bash', [hook, state], { input: JSON.stringify({ ...base, ...input }), env: { ...process.env, HOME: home } }).toString();
  const read = () => JSON.parse(fs.readFileSync(path.join(home, '.claude/session-status/s1.json'), 'utf8'));
  run('working', { hook_event_name: 'UserPromptSubmit' });
  run('agent-start', { hook_event_name: 'SubagentStart', agent_id: 'a' });
  run('agent-start', { hook_event_name: 'SubagentStart', agent_id: 'b' });
  run('done', { hook_event_name: 'Stop', background_tasks: [{ id: 'a', type: 'subagent', status: 'running' }, { id: 'b', type: 'subagent', status: 'running' }] });
  assert.equal(read().state, 'working');
  run('agent-stop', { hook_event_name: 'SubagentStop', agent_id: 'a', background_tasks: [{ id: 'b', type: 'subagent', status: 'running' }] });
  assert.equal(read().state, 'working');
  run('agent-stop', { hook_event_name: 'SubagentStop', agent_id: 'b', background_tasks: [] });
  assert.equal(read().state, 'done');
  assert.ok(read().completedAt > 0);
});

test('this window\'s repo stays on top only while one of its chats is running', () => {
  const groups = (state) => groupByRepo([{ id: 'a', state: 'working', cwd: '/git/busy' }, { id: 'b', state, cwd: '/git/mine' }], ['/git/mine'])
    .map(({ name, current }) => [name, current]);
  assert.deepEqual(groups('closed'), [['busy', false], ['mine', true]]);
  assert.deepEqual(groups('idle'), [['mine', true], ['busy', false]]);
});

test('a repo reached through a link and its real folder are one group, and the link\'s window counts as this window', () => {
  const root = fs.realpathSync(tempDir());
  const repo = path.join(root, 'real');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  const link = path.join(root, 'link');
  fs.symlinkSync(repo, link);

  assert.equal(folderFor(repo, [link]), link);
  assert.equal(folderFor(path.join(link, 'site'), [repo]), repo);
  assert.equal(repoName(link), 'real');
  const mine = groupByRepo([{ id: 'a', state: 'idle', cwd: repo }, { id: 'b', state: 'idle', cwd: link }], [link]);
  assert.deepEqual(mine.map(({ name, current, sessions }) => [name, current, sessions.map((session) => session.id)]), [['real', true, ['a', 'b']]]);
  const elsewhere = groupByRepo([{ id: 'a', cwd: repo }, { id: 'b', cwd: path.join(link, 'gone') }], ['/somewhere/else']);
  assert.deepEqual(elsewhere.map(({ key, sessions }) => [key, sessions.map((session) => session.id)]), [[repo, ['a', 'b']]]);
});

test('a title and message before a turn bigger than the tail are still found, and kept as the chat grows', () => {
  const dir = tempDir();
  const project = path.join(dir, 'projects', '-git-repo');
  fs.mkdirSync(project, { recursive: true });
  const now = Date.parse('2026-10-12T20:00:00Z');
  const file = path.join(project, 'shot.jsonl');
  // The last message is one long line, as a screenshot is.
  fs.writeFileSync(file, [
    line({ type: 'ai-title', aiTitle: 'Screenshot chat' }),
    line({ type: 'assistant', cwd: '/git/repo', timestamp: '2026-10-12T19:00:00Z', message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(3_000_000) }] } }),
  ].join('\n') + '\n');
  const read = createReader({ dir, projectsDir: path.join(dir, 'projects'), hiddenFile: path.join(dir, 'none.json'), now: () => now });

  const [first] = read();
  assert.deepEqual([first?.title, first?.updatedAt, first?.cwd], ['Screenshot chat', Date.parse('2026-10-12T19:00:00Z'), '/git/repo']);
  fs.appendFileSync(file, line({ type: 'attachment', data: 'y'.repeat(1_000_000) }) + '\n');
  const [later] = read();
  assert.deepEqual([later?.title, later?.updatedAt], ['Screenshot chat', Date.parse('2026-10-12T19:00:00Z')]);
});

test('files written for every window leave no temporary behind, even when the write fails', () => {
  const dir = tempDir();
  markSeen('chat', dir, 5);
  hideSession('chat', path.join(dir, 'hidden.json'), 5);
  requestOpen({ id: 'chat', kind: 'claude', cwd: '/git/repo' }, path.join(dir, 'open.json'), 5);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['chat.seen', 'hidden.json', 'open.json']);
  assert.throws(() => writeAtomic(path.join(dir, 'missing', 'x.json'), '{}'));
  fs.mkdirSync(path.join(dir, 'taken.json'));
  assert.throws(() => writeAtomic(path.join(dir, 'taken.json'), '{}'));
  assert.deepEqual(fs.readdirSync(dir).sort(), ['chat.seen', 'hidden.json', 'open.json', 'taken.json']);
});

test('a repo at work sits above repos whose chats are only finished or closed', () => {
  const sessions = createOrder()([
    { id: 'icons', state: 'done', updatedAt: 50, completedAt: 50, seenAt: 60, cwd: '/git/web' },
    { id: 'loader', state: 'closed', updatedAt: 40, cwd: '/git/web' },
    { id: 'client', state: 'done', updatedAt: 30, completedAt: 30, seenAt: 35, cwd: '/git/api' },
    { id: 'engine', state: 'working', updatedAt: 20, cwd: '/git/game' },
    { id: 'fresh', state: 'done', updatedAt: 10, completedAt: 10, seenAt: 0, cwd: '/git/other' },
    { id: 'analytics', state: 'done', updatedAt: 5, completedAt: 5, seenAt: 6, cwd: '/git/mine' },
  ]);
  assert.deepEqual(groupByRepo(sessions, ['/git/mine']).map(({ name }) => name), ['mine', 'other', 'game', 'web', 'api']);
});

test('hideSession and requestOpen create missing parent directories, and folderFor handles root path', () => {
  const dir = tempDir();
  const hiddenFile = path.join(dir, 'nested', 'hidden.json');
  const openFile = path.join(dir, 'deep', 'open.json');
  hideSession('chat', hiddenFile, 5);
  requestOpen({ id: 'chat', kind: 'claude', cwd: '/git/repo' }, openFile, 5);
  assert.equal(JSON.parse(fs.readFileSync(hiddenFile, 'utf8')).chat, 5);
  assert.equal(JSON.parse(fs.readFileSync(openFile, 'utf8')).id, 'chat');
  assert.equal(folderFor('/git/repo', ['/']), '/');
});

test('parseTranscriptTail pre-filtering handles customTitle, aiTitle, lastPrompt, and sidechains', () => {
  const text = [
    line({ type: 'ai-title', aiTitle: 'AI Title' }),
    line({ type: 'last-prompt', lastPrompt: 'do work' }),
    line({ type: 'progress', data: 'ignored' }),
    user('real user prompt'),
    line({ type: 'assistant', isSidechain: true, timestamp: '2026-10-12T20:00:00Z', message: { role: 'assistant', content: 'side' } }),
    line({ type: 'custom-title', customTitle: 'Custom Title' }),
  ].join('\n');
  const parsed = parseTranscriptTail(text);
  assert.equal(parsed.title, 'Custom Title');
  assert.equal(parsed.lastPrompt, 'do work');
  assert.equal(parsed.interrupted, false);
});
