'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseProcesses, parseLsof, portsOf, label, findServers, descendants, detectServers, detectGame, lastFirst, gameArgs, godotApp, runningFor, stopPlan, urlFor, serverKey, portOf, scan } = require('../src/servers/servers');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ai-status-'));
}

const PS = [
  '    1     0 /sbin/launchd',
  '  500     1 /bin/zsh -l',
  '  510   500 npm run dev',
  '  520   510 /usr/local/bin/node /git/game/site/node_modules/wrangler/bin/wrangler.js dev',
  '  530   520 /git/game/site/node_modules/@cloudflare/workerd-darwin-arm64/bin/workerd serve --binary',
  '  600     1 /git/game/.llm/llama-server --port 8080 -m model.gguf',
  '  700     1 /Applications/Godot.app/Contents/MacOS/Godot --headless --path /git/game -- --server',
  '  710     1 /Applications/Godot.app/Contents/MacOS/Godot --path /git/game',
  '  800     1 /Users/me/.local/bin/claude --resume',
  '  810     1 /Users/me/.gemini/bin/agy --hub --hub-port=57598 --add-dir=/git/game',
  '  820     1 adb -L tcp:5037 fork-server server --reply-fd 4',
  '  900     1 /Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin)',
  ' 1000     1 /usr/local/bin/node /git/other/node_modules/astro/bin/astro.mjs dev',
  ' 1100     1 /usr/local/bin/node /git/game-wt/site/node_modules/wrangler/bin/wrangler.js dev',
].join('\n');

function world() {
  const processes = parseProcesses(PS);
  const listening = new Map([[520, [9229, 8787]], [530, [58375]], [600, [8080]], [710, [6007]], [800, [40000]], [810, [57598]], [820, [5037]], [900, [20849]], [1000, [4321]], [1100, [8788]]]);
  const cwds = new Map([[520, '/git/game/site'], [530, '/git/game/site'], [600, '/'], [700, '/git/game'], [710, '/'], [800, '/git/game'], [810, '/git/game'], [820, '/git/game'], [900, '/'], [1000, '/git/other'], [1100, '/git/game-wt/site']]);
  return { processes, listening, cwds };
}

test('ps and lsof output parse into processes, ports and folders', () => {
  const processes = parseProcesses(PS);
  assert.equal(processes.get(520).ppid, 510);
  assert.match(processes.get(900).command, /Code Helper \(Plugin\)$/);
  assert.deepEqual([...parseLsof('p12\nf3\nn*:8787\nn[::1]:4321\np13\nfcwd\nn/git/game\n')], [[12, ['*:8787', '[::1]:4321']], [13, ['/git/game']]]);
});

test('servers get short names from the package or script they run', () => {
  assert.equal(label('/usr/local/bin/node /x/node_modules/wrangler/bin/wrangler.js dev'), 'wrangler dev');
  assert.equal(label('/usr/local/bin/node /x/node_modules/astro/bin/astro.mjs dev --json'), 'astro dev');
  assert.equal(label('/x/node_modules/@cloudflare/workerd-darwin-arm64/bin/workerd serve --binary'), '@cloudflare/workerd-darwin-arm64 serve');
  assert.equal(label('/x/.llm/llama-server --port 8080'), 'llama-server');
  assert.equal(label('/Applications/Godot.app/Contents/MacOS/Godot --headless -- --server'), 'Godot server');
  assert.equal(label('python3 -m http.server 8000'), 'python3');
  assert.equal(label('/usr/bin/python3 serve.py'), 'serve');
});

test('only this repo\'s servers are found, children grouped under them, never editors, assistants, adb or the game', () => {
  const found = findServers({ ...world(), roots: ['/git/game'] });
  assert.deepEqual(found.map(({ pid, name, ports }) => ({ pid, name, ports })), [
    { pid: 520, name: 'wrangler dev', ports: [8787, 9229, 58375] },
    { pid: 600, name: 'llama-server', ports: [8080] },
    { pid: 700, name: 'Godot server', ports: [] },
  ]);
});

test('another repo sees only its own server, and excluded processes are skipped', () => {
  assert.deepEqual(findServers({ ...world(), roots: ['/git/other'] }).map((server) => server.pid), [1000]);
  assert.deepEqual(findServers({ ...world(), roots: ['/git/game'], exclude: [520, 600] }).map((server) => server.pid), [530, 700]);
});

test('stopping a server takes its whole tree', () => {
  assert.deepEqual(descendants(500, parseProcesses(PS)), [510, 520, 530]);
});

test('a Ctrl+C server stops through its terminal, and leftovers outside that terminal get signals', () => {
  const processes = parseProcesses(PS);
  const app = { name: 'app', cwd: '/git/game', stop: 'interrupt' };
  const servers = [{ pid: 520, cwd: '/git/game/site' }, { pid: 600, cwd: '/git/game' }];

  assert.deepEqual(stopPlan(servers, [app], new Map([[app, 500]]), processes), { interrupted: [app], signalled: [servers[1]] });
  assert.deepEqual(stopPlan(servers, [app], new Map([[app, 999]]), processes), { interrupted: [], signalled: servers });
  assert.deepEqual(stopPlan(servers, [app], new Map(), processes), { interrupted: [], signalled: servers });
});

test('startable servers come from package.json dev scripts, or the repo\'s config', () => {
  const root = tempDir();
  fs.mkdirSync(path.join(root, 'site'));
  fs.mkdirSync(path.join(root, 'node_modules', 'x'), { recursive: true });
  fs.mkdirSync(path.join(root, 'tools'));
  fs.writeFileSync(path.join(root, 'site', 'package.json'), JSON.stringify({ scripts: { build: 'b', dev: 'wrangler dev', start: 's' } }));
  fs.writeFileSync(path.join(root, 'node_modules', 'x', 'package.json'), JSON.stringify({ scripts: { dev: 'x' } }));
  fs.writeFileSync(path.join(root, 'tools', 'package.json'), JSON.stringify({ scripts: { build: 'b' } }));

  assert.deepEqual(detectServers(root), [{ name: 'site', cwd: path.join(root, 'site'), command: 'npm run dev', modes: [], stop: 'signal' }]);
  assert.deepEqual(detectServers(root, { servers: [{ name: 'Web', cwd: 'site', command: 'npm run dev', url: 'http://localhost:8787' }] }),
    [{ name: 'Web', cwd: path.join(root, 'site'), command: 'npm run dev', url: 'http://localhost:8787', modes: [], stop: 'signal' }]);
});

test('a configured server\'s modes are picked on start, the first being its command, and it can stop by interrupt', () => {
  const root = tempDir();
  const [server] = detectServers(root, { servers: [{ name: 'app', stop: 'interrupt', modes: [
    { name: 'Dev', command: 'npm run dev:development', url: 'http://localhost:5173' },
    { name: 'Staging', command: 'npm run dev:staging', detail: 'staging backend' },
    { name: 'Broken' },
  ] }] });
  assert.equal(server.command, 'npm run dev:development');
  assert.equal(server.stop, 'interrupt');
  assert.deepEqual(server.modes.map((mode) => mode.name), ['Dev', 'Staging']);
  assert.equal(detectServers(root, { servers: [{ name: 'empty', modes: [{ name: 'Broken' }] }] }).length, 0);
  assert.equal(detectServers(root, { servers: [{ command: 'x', stop: 'nope' }] })[0].stop, 'signal');
});

test('the mode used last is listed first, the rest in their configured order', () => {
  const modes = [{ name: 'Dev' }, { name: 'Staging' }, { name: 'Prod' }];
  assert.deepEqual(lastFirst(modes, 'Prod').map((mode) => mode.name), ['Prod', 'Dev', 'Staging']);
  assert.deepEqual(lastFirst(modes, undefined).map((mode) => mode.name), ['Dev', 'Staging', 'Prod']);
});

test('a Godot project gets a game button with the config\'s arguments, unless turned off', () => {
  const root = tempDir();
  assert.equal(detectGame(root, {}), undefined);
  fs.writeFileSync(path.join(root, 'project.godot'), '');
  assert.deepEqual(detectGame(root, { game: { args: ['--', '--seed=1'] } }), { root, name: 'Game', args: ['--', '--seed=1'], app: undefined, modes: [] });
  assert.equal(detectGame(root, { game: { app: '../engine/bin/Engine.app' } }).app, path.resolve(root, '../engine/bin/Engine.app'));
  assert.equal(detectGame(root, { game: { app: '/Applications/Godot.app' } }).app, '/Applications/Godot.app');
  assert.equal(detectGame(root, { game: false }), undefined);

  const apps = tempDir();
  fs.mkdirSync(path.join(apps, 'Godot_v4.6.app'));
  assert.equal(godotApp(undefined, apps), path.join(apps, 'Godot_v4.6.app'));
  fs.mkdirSync(path.join(apps, 'Godot.app'));
  assert.equal(godotApp(undefined, apps), path.join(apps, 'Godot.app'));
});

test('a running server belongs to the most specific folder, and its URL skips the inspector port', () => {
  const definitions = [{ name: 'game', cwd: '/git/game' }, { name: 'site', cwd: '/git/game/site' }];
  const running = findServers({ ...world(), roots: ['/git/game'] });
  assert.deepEqual(runningFor(definitions[1], definitions, running).map((server) => server.pid), [520]);
  assert.deepEqual(runningFor(definitions[0], definitions, running).map((server) => server.pid), [600, 700]);
  assert.equal(urlFor(definitions[1], runningFor(definitions[1], definitions, running)), 'http://localhost:8787');
  assert.equal(urlFor({ url: 'http://localhost:1' }, []), 'http://localhost:1');
  assert.equal(urlFor({}, []), undefined);
});

test('a game\'s modes are picked on launch, each adding its arguments after the game\'s own', () => {
  const root = tempDir();
  fs.writeFileSync(path.join(root, 'project.godot'), '');
  const game = detectGame(root, { game: { args: ['--', '--seed=1'], modes: [{ name: 'Survival', args: ['--survival'] }, { name: 'Plain' }, { args: ['--x'] }] } });
  assert.deepEqual(game.modes, [{ name: 'Survival', args: ['--survival'], detail: undefined }, { name: 'Plain', args: [], detail: undefined }]);
  assert.deepEqual(gameArgs(game, game.modes[0]), ['--', '--seed=1', '--survival']);
  assert.deepEqual(gameArgs(game, null), ['--', '--seed=1']);
});

test('two servers in one folder each keep their own button, a running one going to the server on its address', () => {
  const definitions = [{ name: 'web', cwd: '/git/app', url: 'http://localhost:5173' }, { name: 'api', cwd: '/git/app', url: 'localhost:8787' }];
  assert.notEqual(serverKey(definitions[0]), serverKey(definitions[1]));
  const running = [{ pid: 1, cwd: '/git/app', ports: [5173] }, { pid: 2, cwd: '/git/app/worker', ports: [8787] }, { pid: 3, cwd: '/git/app', ports: [9000] }];
  assert.deepEqual(runningFor(definitions[0], definitions, running).map((server) => server.pid), [1, 3]);
  assert.deepEqual(runningFor(definitions[1], definitions, running).map((server) => server.pid), [2]);
  assert.equal(urlFor(definitions[1], []), 'http://localhost:8787');
});

test('a server\'s port is its address\'s, or its scheme\'s own when the address names none', () => {
  assert.equal(portOf('http://localhost:5173'), 5173);
  assert.equal(portOf('https://example.com'), 443);
  assert.equal(portOf('http://localhost'), 80);
  assert.equal(portOf('localhost:3000'), 3000);
  assert.equal(portOf('http://'), undefined);
});

test('symlinked repo roots match real cwds, malformed lsof names skip port 0, ppid cycles terminate, and empty roots skip scan', async () => {
  const base = fs.realpathSync(tempDir());
  const realRepo = path.join(base, 'real-repo');
  const linkRepo = path.join(base, 'link-repo');
  fs.mkdirSync(path.join(realRepo, 'site'), { recursive: true });
  fs.symlinkSync(realRepo, linkRepo);

  const processes = parseProcesses(`  10 20 node dev\n  20 10 node parent\n  30 1 /usr/local/bin/node ${realRepo}/site/server.js\n`);
  const listening = new Map([[10, [3000]], [30, [4000]]]);
  const cwds = new Map([[10, path.join(realRepo, 'site')], [30, path.join(realRepo, 'site')]]);
  const found = findServers({ processes, listening, cwds, roots: [linkRepo] });
  assert.equal(found.length, 2);
  const definitions = [{ name: 'root', cwd: linkRepo }, { name: 'site', cwd: path.join(linkRepo, 'site') }];
  assert.equal(runningFor(definitions[1], definitions, found).length, 2);
  assert.deepEqual(portsOf(['no-colon', '*:0', '*:8080', '[::1]:4321']), [8080, 4321]);
  assert.deepEqual(await scan([]), { processes: new Map(), servers: [] });
});
