import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { LoginAgent, loginAgent } from '../../src/daemon/autostart.js';
import { resolveAppPaths } from '../../src/core/paths.js';

let home: string;
let file: string;
let agent: LoginAgent;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'lca-login-'));
  file = join(home, 'Library/LaunchAgents/com.lark-coding-assistant.daemon.plist');
  agent = new LoginAgent(resolveAppPaths(join(home, 'data')), '/a & b/lib/node_modules/lark-coding-assistant', home);
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

it('configures a single login launch, escapes paths and notifies only once', async () => {
  await agent.install();
  const content = await readFile(file, 'utf8');
  expect(content).toContain('/a &amp; b/lib/node_modules/lark-coding-assistant/dist/daemon-entry.js');
  expect(content).toContain('<key>RunAtLoad</key><true/>');
  expect(content).toContain('<key>LANG</key><string>en_US.UTF-8</string>');
  expect(content).not.toContain('KeepAlive');
  expect(content).not.toContain('node_modules/.bin');
  expect(await agent.takeNotice()).toContain('自动启动');
  await agent.install();
  expect(await agent.takeNotice()).toBe('');
  expect(await agent.configure('status')).toContain('已配置');
});

it('repairs stale installations and remembers disable across updates', async () => {
  await agent.install();
  expect(await agent.updateNotice()).toContain('已配置');
  expect(await agent.takeNotice()).toBe('');
  await writeFile(file, 'broken');
  expect(await agent.updateNotice()).toContain('已配置');
  await agent.configure('disable');
  await agent.install();
  expect(await agent.updateNotice()).toBe('');
  expect(await agent.configure('status')).toContain('未配置');
  expect(await agent.configure('enable')).toContain('已配置');
  expect(await agent.updateNotice()).toBe('');
});

it('reports configuration failures without failing an update', async () => {
  await writeFile(join(home, 'Library'), 'unwritable directory');
  await agent.install();
  expect(await agent.takeNotice()).toContain('配置失败');
  expect(await agent.updateNotice()).toContain('配置失败');
});

it('ignores source builds and non-default data directories', () => {
  expect(loginAgent(resolveAppPaths(), '/src/lark-coding-assistant')).toBeUndefined();
  expect(loginAgent(resolveAppPaths(home), '/usr/local/lib/node_modules/lark-coding-assistant')).toBeUndefined();
});
