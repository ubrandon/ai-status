'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { executable, fromExtensions } = require('../src/usage/locate');

async function tree(files) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-status-'));
  for (const file of files) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), '', { mode: 0o755 });
  }
  return root;
}

const claude = folder => [path.join(folder, 'resources', 'native-binary', 'claude')];

test('picks the newest extension version for this platform', async () => {
  const root = await tree([
    'anthropic.claude-code-2.1.99-darwin-arm64/resources/native-binary/claude',
    'anthropic.claude-code-2.1.314-darwin-arm64/resources/native-binary/claude',
    'anthropic.claude-code-2.2.0-linux-x64/resources/native-binary/claude',
    'anthropic.claude-code-extra-9.0.0/resources/native-binary/claude'
  ]);
  const found = await fromExtensions('anthropic.claude-code', claude, [root], 'darwin-arm64');
  assert.equal(found, path.join(root, 'anthropic.claude-code-2.1.314-darwin-arm64', 'resources', 'native-binary', 'claude'));
});

test('skips a newer extension that lacks the executable', async () => {
  const root = await tree(['openai.chatgpt-26.1.0-darwin-arm64/bin/macos-aarch64/codex']);
  await fs.mkdir(path.join(root, 'openai.chatgpt-27.0.0-darwin-arm64'));
  const inside = async folder => (await fs.readdir(path.join(folder, 'bin')).catch(() => [])).map(dir => path.join(folder, 'bin', dir, 'codex'));
  const found = await fromExtensions('openai.chatgpt', inside, [root], 'darwin-arm64');
  assert.equal(found, path.join(root, 'openai.chatgpt-26.1.0-darwin-arm64', 'bin', 'macos-aarch64', 'codex'));
});

test('returns null when no extension is installed', async () => {
  assert.equal(await fromExtensions('anthropic.claude-code', claude, [path.join(os.tmpdir(), 'ai-status-missing')], 'darwin-arm64'), null);
});

test('executable rejects directories even when executable bit is set', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-status-exec-'));
  await fs.chmod(dir, 0o755);
  assert.equal(await executable(dir), null);
});
