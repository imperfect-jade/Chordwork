// Optional production-build browser regression. Resolve an external Playwright via NODE_PATH.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import test from 'node:test';
import { ChatClient, effectiveLimit } from '@chordwork/client';
import { createLocalServer } from '../apps/server/dist/server.js';
import { modelServer, setupModel } from './support/model.mjs';
import { projectApi } from './support/project-api.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');

import { rmSync } from 'node:fs';
import { projectTemp } from './support/project-temp.mjs';

test('T326 T338 browsers ignore local limits and share versioned server settings', async (t) => {
  const root = projectTemp('cw-limits-');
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
  const { key } = await setupModel(cli, mock);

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
  const posts = [];
  async function open(value) {
    const page = await browser.newPage();
    page.setDefaultTimeout(9000);
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().endsWith('/v1/limits'))
        posts.push(request.postDataJSON());
    });
    await page.addInitScript(
      ({ chatId, id, value }) => {
        sessionStorage.setItem('conversation', chatId);
        const key = `requestLimit:${id}`;
        if (!sessionStorage.getItem('seeded')) {
          localStorage.setItem(key, value);
          sessionStorage.setItem('seeded', '1');
        }
        const read = Storage.prototype.getItem;
        const access = [];
        window.limitProbe = () => ({ value: read.call(localStorage, key), access });
        for (const method of ['getItem', 'setItem', 'removeItem', 'clear']) {
          const original = Storage.prototype[method];
          Storage.prototype[method] = function (...args) {
            if (this === localStorage && (args[0] === key || method === 'clear'))
              access.push(method);
            return original.apply(this, args);
          };
        }
      },
      { chatId, id, value },
    );
    await page.goto(`${origin}/#pair=${await cli.pairingCode()}`);
    await page.getByText('ok', { exact: true }).first().waitFor();
    assert.deepEqual(await page.evaluate(() => window.limitProbe()), { value, access: [] });
    return page;
  }
  const first = await open('3');
  const second = await open('0');
  const invalid = await open('invalid');
  for (const page of [first, second, invalid])
    await page.getByText(/额度 · 不限（全局）/).waitFor();
  assert.equal((await cli.index()).limits[`project:${id}`], undefined);
  assert.equal(posts.length, 0);
  await invalid.close();

  const project = { scope: 'project', id, revision: 0, requests: 7 };
  await cli.setLimit(project);
  for (const page of [first, second]) await page.getByText(/额度 · 7 次（项目）/).waitFor();
  await second.reload();
  await second.getByText(/额度 · 7 次（项目）/).waitFor();
  assert.deepEqual(await second.evaluate(() => window.limitProbe()), { value: '0', access: [] });
  assert.equal(posts.length, 0);
  assert.deepEqual((await cli.index()).limits[`project:${id}`], { revision: 1, requests: 7 });
  await second.locator('.limitSettings > summary').click();
  await second.getByLabel('项目每轮请求上限').selectOption('3');
  await first.getByText(/额度 · 3 次（项目）/).waitFor();
  await assert.rejects(cli.setLimit({ ...project, revision: 1, requests: 6 }), { status: 409 });
  await second.locator('.limitSettings > summary').click();
  const input = second.getByLabel('输入消息');
  await input.fill('second');
  await input.press('Enter');
  await second.getByText('ok', { exact: true }).nth(1).waitFor();
  const sent = (await cli.history(chatId)).turns.at(-1);
  assert.equal(sent.maxRequests, 3);
  assert.equal(sent.limitSource, 'project');
  assert.equal(mock.requests.length, 2);

  await first.locator('.limitSettings > summary').click();
  await first.getByLabel('会话每轮请求上限').selectOption('0');
  await second.getByText(/额度 · 不限（会话）/).waitFor();
  const book = (await cli.index()).limits;
  assert.equal(book[`chat:${chatId}`].requests, null);
  assert.deepEqual(effectiveLimit(book, id, crypto.randomUUID()), { source: 'project', value: 3 });
  await cli.setLimit({
    scope: 'chat',
    id: chatId,
    revision: book[`chat:${chatId}`].revision,
    requests: 'inherit',
  });
  for (const page of [first, second]) await page.getByText(/额度 · 3 次（项目）/).waitFor();
  await first.getByText(/执行时长 ·/).click();
  const duration = first
    .locator('.limitSettings form')
    .filter({ has: first.getByLabel('项目执行秒数') });
  await duration.locator('input').fill('300');
  await duration.getByText('保存').click();
  await first.getByText(/执行时长 · 300 秒/).waitFor();
  await first.getByText(/单条命令时限 ·/).click();
  const shell = first
    .locator('.limitSettings form')
    .filter({ has: first.getByLabel('项目命令秒数') });
  await shell.locator('input').fill('480');
  await shell.getByText('保存').click();
  await first.getByText(/单条命令时限 · 480 秒/).waitFor();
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
  assert.equal(saved.commandSeconds, 480);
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
  assert.equal(mock.requests.length, 2);
  assert.equal(posts.length, 7);
  assert.deepEqual(await first.evaluate(() => window.limitProbe()), { value: '3', access: [] });
  assert.deepEqual(await second.evaluate(() => window.limitProbe()), { value: '0', access: [] });
});
