// Optional production-build browser regression. Resolve an external Playwright via NODE_PATH.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { ChatClient } from '@chordwork/client';
import { createLocalServer } from '../apps/server/dist/server.js';
import { modelServer } from './support/model.mjs';
import { projectApi } from './support/project-api.mjs';
import { projectTemp } from './support/project-temp.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
test('Plugin settings, MCP preview and single-turn Skill selection', async (t) => {
  const home = projectTemp('cw-picker-');
  const root = join(home, 'project');
  const agent = join(home, '.pi', 'agent');
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agent;
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(root, '.pi', 'skills', 'sample');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    '---\nname: sample\ndescription: Example\n---\npicker-marker',
  );
  const mock = await modelServer((_, i) =>
    i === 3
      ? { tool: 'mcp__pi_web_access__web_search', args: { query: 'public-docs' } }
      : { parts: ['done'] },
  );
  const api = projectApi(':memory:');
  const server = createLocalServer(api);
  t.after(async () => {
    mock.close();
    server.close();
    server.closeAllConnections();
    await api.close();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const cli = new ChatClient(origin, api.cliToken);
  const { model, baseUrl, apiKey } = mock.config;
  const { key } = await cli.configure({ model, baseUrl, apiKey });
  const project = await cli.createProject({
    id: crypto.randomUUID(),
    name: 'picker',
    root,
    createFolder: false,
    defaultPermission: 'workspace-write',
  });
  const chatId = crypto.randomUUID();
  const send = (version) =>
    cli.send({
      id: crypto.randomUUID(),
      chatId,
      version,
      modelKey: key,
      projectId: project.id,
      input: 'test',
      permission: 'workspace-write',
      maxRequests: 2,
    });
  const done = async () => {
    for await (const event of cli.events(AbortSignal.timeout(10000))) {
      if (event.type === 'ready' && !(await cli.history(chatId)).chat.running) return;
      if (event.type === 'turn' && event.chat.id === chatId && !event.chat.running) return;
    }
  };
  await send(0);
  await done();
  const browser = await chromium.launch({ channel: process.env.CHORDWORK_BROWSER_CHANNEL });
  t.after(() => browser.close());

  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const button = (name) => page.getByRole('button', { name, exact: true });
  await page.addInitScript((id) => sessionStorage.setItem('conversation', id), chatId);
  await page.goto(`${origin}/#pair=${await cli.pairingCode()}`);
  const input = page.getByLabel('输入消息');
  await input.fill('draft ');
  const settings = async () => {
    await button('设置').click();
    await button('插件').click();
  };
  await settings();
  const center = page.getByRole('region', { name: '插件管理' });
  await center.getByText('请求调试', { exact: true }).waitFor();
  const toggle = page.getByLabel('显示 Token 分布图');
  await toggle.uncheck();
  const trace = page.getByLabel('记录明细');
  const enabled = (await cli.debugSettings()).enabled;
  const saved = page.waitForResponse(
    (r) => r.url().endsWith('/debug/settings') && r.request().postData()?.includes('enabled'),
  );
  await trace.setChecked(!enabled);
  await saved;
  assert.equal((await cli.debugSettings()).enabled, !enabled);
  await trace.setChecked(enabled);
  await button('MCP').click();
  await button('全局启用').click();
  await button('全局停用').waitFor();
  assert.equal((await cli.index()).webEnabled, true);
  await page
    .getByRole('dialog', { name: '设置' })
    .getByRole('button', { name: '关闭', exact: true })
    .click();
  await button('管理 MCP').click();
  await button('测试连接').click();
  await center.getByText(/握手成功.*fetch_content/).waitFor();
  await button('全局停用').click();
  await button('全局启用').waitFor();
  await center.getByText('未发现 MCP 服务声明').waitFor();
  writeFileSync(
    join(root, '.pi', 'mcp.json'),
    JSON.stringify({ mcpServers: { example: { command: 'private-marker' } } }),
  );
  await center.getByRole('button', { name: '刷新' }).click();
  await center.getByText('example', { exact: true }).waitFor();
  assert.doesNotMatch(await center.innerText(), /private-marker/);
  await button('第三方资源').click();
  await page.getByLabel('资源范围').selectOption('project');
  await page.getByLabel('资源类型').selectOption('skills');
  await page.getByLabel('搜索插件').fill('absent');
  await center.getByText('没有匹配项').waitFor();
  await page.getByLabel('搜索插件').fill('sam');
  await page.setViewportSize({ width: 375, height: 740 });
  await button('本轮使用').waitFor();
  assert.ok(await center.evaluate((el) => el.scrollWidth <= el.clientWidth));
  await button('本轮使用').click();
  await page.getByTitle('移除本轮 Skill').click();
  await page.setViewportSize({ width: 1280, height: 840 });
  await button('展开侧栏').click();
  await settings();
  await toggle.waitFor();
  assert.equal(await toggle.isChecked(), false);
  await toggle.check();
  await page
    .getByRole('dialog', { name: '设置' })
    .getByRole('button', { name: '关闭', exact: true })
    .click();
  assert.equal(await input.inputValue(), 'draft ');
  await button('更多操作').click();
  await button('选择 Skill').click();
  const sample = page.locator('.skillPicker button').filter({ hasText: 'sample' });
  await sample.click();
  const chip = page.getByTitle('移除本轮 Skill');
  await chip.click();
  await input.fill('draft $');
  await input.pressSequentially('sam');
  await sample.waitFor();
  assert.equal(await page.getByPlaceholder('搜索名称或来源').inputValue(), 'sam');
  await input.press('ArrowDown');
  await page.keyboard.press('Enter');
  await chip.waitFor();
  assert.equal(await input.inputValue(), 'draft ');
  await input.press('Enter');
  await chip.waitFor({ state: 'detached' });
  await done();
  assert.match(JSON.stringify(mock.requests[1].body), /picker-marker/);
  await button('管理 MCP').click();
  await button('全局启用').click();
  await button('全局停用').waitFor();
  await page
    .getByRole('dialog', { name: '设置' })
    .getByRole('button', { name: '关闭', exact: true })
    .click();
  await input.fill('lookup');
  await input.press('Enter');
  await page
    .getByText(/public-docs/)
    .first()
    .waitFor();
  await button('拒绝').click();
  await done();
  assert.match(mock.requests[3].body.messages.at(-1).content, /拒绝/);
});
