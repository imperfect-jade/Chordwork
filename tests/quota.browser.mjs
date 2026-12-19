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
test('T340/T367 preview, reload and continue in Web with CLI history', async (t) => {
  const mock = await modelServer((_, n) =>
    n === 1
      ? { tool: 'ask_user', args: { questions: [{ id: 'q', title: 'test', choices: [] }] } }
      : { parts: ['已接续'] },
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

  await cli.send({
    chatId,
    id: crypto.randomUUID(),
    modelKey: key,
    input: '验证追加',
    version: 0,
    maxRequests: 1,
  });
  await page.getByText('验证追加', { exact: true }).first().click();
  const panel = page.locator('.quotaPanel');
  await panel.waitFor();
  await panel.getByText('本次不限').click();
  await panel.getByText(/额外费用/).waitFor();
  await panel.getByText('取消').click();
  await page.reload();
  await panel.getByText('预览调整').click();
  await panel.getByText(/上限 6次.*已用 1次.*可用 5次/).waitFor();
  assert.equal(mock.requests.length, 1);
  await panel.getByText('确认并继续').click();
  await page.getByText('已接续', { exact: true }).waitFor();
  assert.equal(mock.requests.length, 2);
  const { turns } = await cli.history(chatId);
  assert.equal(turns[1].maxRequests, 6);
  assert.equal(turns[1].requests, 2);
  assert.equal(turns[0].quota.log[0].decision.change.add, 5);
});
