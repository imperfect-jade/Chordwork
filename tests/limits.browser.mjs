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

import { rmSync } from 'node:fs';
import { projectTemp } from './support/project-temp.mjs';

test('T338 browser migration preserves explicit settings and blocks stale overrides', async (t) => {
  const root = projectTemp('cw-migration-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const mock = await modelServer(() => ({ parts: ['ok'] }));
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

  const { id } = await cli.createProject({
    id: crypto.randomUUID(),
    name: 'fixture',
    root,
    createFolder: false,
    defaultPermission: 'none',
  });
  await cli.send({
    id: crypto.randomUUID(),
    projectId: id,
    permission: 'none',
    chatId,
    version: 0,
    modelKey: key,
    input: 'first',
  });
  const browser = await chromium.launch({ channel: process.env.CHORDWORK_BROWSER_CHANNEL });
  t.after(() => browser.close());
  async function open(value) {
    const page = await browser.newPage();
    page.setDefaultTimeout(6000);
    await page.addInitScript(
      ({ chatId, id, value }) => {
        sessionStorage.setItem('conversation', chatId);
        localStorage.setItem(`requestLimit:${id}`, value);
      },
      { chatId, id, value },
    );
    await page.goto(`${origin}/#pair=${await cli.pairingCode()}`);
    return page;
  }
  const first = await open('7');
  await first.getByText(/额度 · 7 次/).waitFor();
  const second = await open('3');
  await second.getByText(/本浏览器旧上限/).waitFor();
  const input = second.getByLabel('输入消息');
  await input.fill('second');
  await input.press('Enter');
  assert.equal(await input.inputValue(), 'second');
  assert.equal(mock.requests.length, 1);
  await second.getByText('采用旧上限').click();
  await first.getByText(/额度 · 3 次/).waitFor();
  await first.locator('.limitSettings > summary').click();
  await first.getByLabel('会话每轮请求上限').selectOption('0');
  await second.getByText(/额度 · 不限（会话）/).waitFor();
  assert.equal((await cli.index()).limits[`chat:${chatId}`].requests, null);
  await first.getByText(/执行时长 ·/).click();
  const duration = first
    .locator('.limitSettings form')
    .filter({ has: first.getByLabel('项目执行秒数') });
  await duration.locator('input').fill('300');
  await duration.getByText('保存').click();
  await first.getByText(/执行时长 · 300 秒/).waitFor();
  await first.getByText(/消费上限 ·/).click();
  const money = first
    .locator('.limitSettings form')
    .filter({ has: first.getByLabel('项目消费金额') });
  await money.locator('select').selectOption('CNY');
  await money.locator('input').fill('1.25');
  await money.getByText('保存').click();
  await first.getByText(/消费上限 · CNY 1.25/).waitFor();
  const saved = (await cli.index()).limits[`project:${id}`];
  assert.equal(saved.requests, 3);
  assert.equal(saved.seconds, 300);
  assert.deepEqual(saved.amount, { currency: 'CNY', nano: 1250000000 });

  // Hold both writes until each browser has constructed a request from the same revision.
  await second.locator('.limitSettings > summary').click();
  await second.getByText(/消费上限 · CNY 1.25/).waitFor();
  const ready = Promise.withResolvers();
  const writes = [];
  const results = await Promise.all(
    [first, second].map(async (page, i) => {
      await page.route('**/v1/limits', async (route) => {
        writes.push(route.request().postDataJSON());
        if (writes.length === 2) ready.resolve();
        await ready.promise;
        await route.continue();
      });
      const response = page.waitForResponse(
        (r) => r.url().endsWith('/v1/limits') && r.request().method() === 'POST',
      );
      await page.getByLabel('项目每轮请求上限').selectOption(String(8 + i));
      return (await response).status();
    }),
  );
  assert.deepEqual(results.toSorted(), [200, 409]);
  assert.deepEqual(
    writes.map((w) => w.revision),
    [saved.revision, saved.revision],
  );
  const winner = 8 + results.indexOf(200);
  assert.deepEqual((await cli.index()).limits[`project:${id}`], {
    ...saved,
    revision: saved.revision + 1,
    requests: winner,
  });
  assert.equal(mock.requests.length, 1);
});
