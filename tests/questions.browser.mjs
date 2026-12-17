// Optional production-build browser regression. Resolve an external Playwright via NODE_PATH.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import test from 'node:test';
import { ChatClient } from '@chordwork/client';
import { createLocalServer } from '../apps/server/dist/server.js';
import { modelServer } from './support/model.mjs';
import { projectApi } from './support/project-api.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
test('Question card, independent chat drafts and read-only history', async (t) => {
  const questions = [
    {
      id: 'format',
      short: '封面',
      title: '格式',
      choices: [{ id: 'png', label: 'PNG', recommended: true }],
    },
    {
      id: 'files',
      short: '附件',
      title: '附件',
      multi: true,
      choices: [
        { id: 'log', label: '日志' },
        { id: 'fps', label: '帧率' },
      ],
    },
    { id: 'name', short: '署名', title: '署名', choices: [] },
  ];
  const mock = await modelServer((_, i) =>
    i < 3
      ? { parts: [i === 1 ? '确认要求' : '说明原因'], tool: 'ask_user', args: { questions } }
      : { parts: ['报告完成'] },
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

  const chatId = crypto.randomUUID();
  await cli.send({ id: crypto.randomUUID(), chatId, version: 0, modelKey: key, input: '生成报告' });
  const browser = await chromium.launch({ channel: process.env.CHORDWORK_BROWSER_CHANNEL });
  t.after(() => browser.close());

  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const button = (name) => page.getByRole('button', { name, exact: true });
  await page.addInitScript((id) => sessionStorage.setItem('conversation', id), chatId);
  await page.goto(`${origin}/#pair=${await cli.pairingCode()}`);

  const input = page.getByLabel('输入消息');
  const panel = page.locator('.questions');
  const note = panel.locator('textarea');
  await panel.waitFor();
  await page.reload();
  await panel.waitFor();
  await note.fill('不发送');
  await input.fill('为什么？');
  await input.press('Enter');
  await page.getByText('说明原因', { exact: true }).waitFor();
  await panel.waitFor();
  assert.equal(await note.inputValue(), '');
  assert.doesNotMatch(JSON.stringify(mock.requests[1].body), /不发送/);
  await input.fill('独立草稿');
  await button('折叠侧栏').click();
  await page.setViewportSize({ width: 375, height: 667 });
  await panel.getByText('PNG').click();
  await button('清除选择').click();
  await note.fill('TIFF');
  await button('下一题').click();
  await panel.getByText('日志').click();
  await panel.getByText('帧率').click();
  await note.fill('只要最后一关');
  await button('下一题').click();
  await note.fill('小张');
  await button('上一步').click();
  assert.equal(await note.inputValue(), '只要最后一关');
  assert.equal(await panel.locator('.progress').innerText(), '已答 3 / 3');
  assert(await panel.evaluate((el) => el.scrollWidth === el.clientWidth));
  await button('下一题').click();
  await button('核对答案').click();
  await button('提交答案').click();
  await page.getByText('报告完成', { exact: true }).waitFor();
  assert.equal(await input.inputValue(), '独立草稿');
  assert.match(
    await page.locator('.questionRecord').last().innerText(),
    /TIFF.*日志、帧率.*只要最后一关.*小张/s,
  );
  assert.doesNotMatch(JSON.stringify(mock.requests[2].body), /独立草稿/);
});
