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
async function openWorkspace(t, mock) {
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
  const browser = await chromium.launch({ channel: process.env.CHORDWORK_BROWSER_CHANNEL });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  await page.goto(`${origin}/#pair=${await cli.pairingCode()}`);

  return { page, cli };
}
test('T340/T367 preview, reload and continue in Web with CLI history', async (t) => {
  const mock = await modelServer((_, n) =>
    n === 1
      ? { tool: 'ask_user', args: { questions: [{ id: 'q', title: 'test', choices: [] }] } }
      : { parts: ['已接续'] },
  );
  const { page, cli } = await openWorkspace(t, mock);
  const { model, baseUrl, apiKey } = mock.config;
  const { key } = await cli.configure({ model, baseUrl, apiKey });

  const chatId = crypto.randomUUID();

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

test('P10 T333 Edge shows billing-specific usage for the selected conversation', async (t) => {
  const mock = await modelServer(() => ({ parts: ['usage-ok'] }));
  const { page, cli } = await openWorkspace(t, mock);
  for (const [billing, expected] of [
    ['metered', /费用未知/],
    ['plan', /套餐余量未知/],
    ['local', /执行 \d+ 秒/],
  ]) {
    const name = `test-${billing}`;
    await cli.saveService({
      baseUrl: mock.config.baseUrl,
      models: [name],
      label: name,
      billing,
      remember: false,
      apiKey: billing === 'local' ? undefined : mock.config.apiKey,
      contextWindow: 32768,
      maxTokens: 2048,
      tokenField: 'max_tokens',
    });
    const model = (await cli.index()).models.find((m) => m.name === name);
    await cli.send({
      chatId: crypto.randomUUID(),
      id: crypto.randomUUID(),
      input: `验证${billing}`,
      modelKey: model.key,
      version: 0,
      maxRequests: 3,
    });
    await page.getByText(`验证${billing}`, { exact: true }).first().click();
    const strip = page.getByRole('group', { name: '对话用量' });
    await strip.getByText(expected).waitFor();
    assert.match(await strip.innerText(), /本轮请求\s*1 \/ 3/);
    assert.doesNotMatch(await strip.innerText(), /免费|估算/);
  }
  assert.equal(mock.requests.length, 3);
});
