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
test('Pi Skill picker supports menu and dollar search for one turn', async (t) => {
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
  const mock = await modelServer(() => ({ parts: ['done'] }));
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
});
