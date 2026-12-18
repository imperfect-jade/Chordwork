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
test('T361/T366 real one minute timeout closes Pi and restores the question next turn', {
  timeout: 95000,
}, async (t) => {
  const mock = await modelServer((_, i) =>
    i === 1
      ? {
          parts: ['提纲已经整理。'],
          tool: 'ask_user',
          args: {
            questions: [
              {
                id: 'texture',
                title: '选择贴图',
                choices: [
                  { id: 'leaf', label: '树叶' },
                  { id: 'stone', label: '石头' },
                ],
              },
            ],
          },
        }
      : { parts: ['继续完成'] },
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

  const browser = await chromium.launch({ channel: process.env.CHORDWORK_BROWSER_CHANNEL });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  await page.goto(`${origin}/#pair=${await cli.pairingCode()}`);
  await page.locator('.limitSettings > summary').click();
  await page.locator('[name=minutes]').fill('1');
  await page.locator('.limitSettings form').first().getByText('保存').click();
  await page.waitForFunction(() => document.querySelector('[name=minutes]')?.defaultValue === '1');
  assert.equal((await cli.index()).limits.global.replyMinutes, 1);
  const id = crypto.randomUUID();
  await cli.send({ id, chatId, version: 0, modelKey: key, input: '完成实验报告' });
  await page.getByText('完成实验报告', { exact: true }).first().click();
  await page.locator('.questions').waitFor();
  const card = (await cli.history(chatId)).turns[0].questions[0];
  await page.reload();
  await page.locator('.questions').waitFor();
  await page.getByLabel('输入消息').fill('用树叶');
  await page.locator('.handoff').waitFor({ timeout: 71000 });
  assert.equal(mock.requests.length, 1);
  const history = await cli.history(chatId);
  assert.equal(history.turns[0].status, 'paused');
  assert.equal(history.chat.running, false);
  assert.equal(history.turns[0].questions[0].response, undefined);
  assert.match(history.turns[0].handoff, /选择贴图/);
  await assert.rejects(
    cli.replyQuestion({ chatId, turnId: id, id: card.id, response: { message: '过期' } }),
    { status: 409 },
  );
  const input = page.getByLabel('输入消息');
  assert.equal(await input.inputValue(), '用树叶');
  await input.press('Enter');
  await page.getByText('继续完成', { exact: true }).waitFor();
  assert.equal(mock.requests.length, 2);
  assert.match(
    JSON.stringify(mock.requests[1].body.messages),
    /提纲已经整理.*选择贴图.*石头.*用树叶/s,
  );
});
