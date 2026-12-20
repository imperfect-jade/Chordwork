import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import test from 'node:test';
import { ChatClient } from '@chordwork/client';
import { createLocalServer } from '../apps/server/dist/server.js';
import { projectApi } from './support/project-api.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');

test('T309 T312 model limit previews, errors and restoring one model', async (t) => {
  const api = projectApi(':memory:');
  const server = createLocalServer(api);
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await api.close();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const cli = new ChatClient(origin, api.cliToken);
  const price = { currency: 'USD', input: 2 };
  const input = {
    label: 'Demo',
    baseUrl: 'https://api.deepseek.com',
    apiKey: 'fake-demo-key',
    billing: 'metered',
    remember: false,
    tokenField: 'auto',
    models: ['deepseek-flash', 'other'],
    limits: [
      { model: 'other', contextWindow: 32768, maxTokens: 1024 },
      { model: 'deepseek-flash', contextWindow: 131072, maxTokens: 4096, price },
    ],
  };
  const [{ id, revision }] = await cli.saveService(input);
  await cli.saveService({
    ...input,
    previous: { id, revision },
    models: ['other', 'deepseek-flash'],
    limits: undefined,
  });
  const browser = await chromium.launch({ channel: process.env.CHORDWORK_BROWSER_CHANNEL });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  const button = (name) => page.getByRole('button', { name, exact: true });
  await page.goto(`${origin}/#pair=${await cli.pairingCode()}`);
  await button('设置').click();
  await button('模型服务').click();
  await button('编辑服务').click();
  const cards = page.locator('.limitEditor');
  for (const [index, limit] of input.limits.entries()) {
    const entry = cards.nth(index);
    assert.equal(await entry.locator(':scope > summary strong').innerText(), limit.model);
    assert.equal(await entry.getByLabel('上下文窗口').inputValue(), String(limit.contextWindow));
    assert.equal(await entry.getByLabel('单次输出上限').inputValue(), String(limit.maxTokens));
  }
  const card = cards.nth(1);
  await card.locator(':scope > summary').click();
  await card.getByText(/Pi 目录/).waitFor();
  await card.getByLabel('上下文窗口').fill('65536');
  await card.getByLabel('单次输出上限').fill('65535');
  await card.getByText(/仅剩 1 Token/).waitFor();
  await card.getByRole('button', { name: '恢复自动配置' }).click();
  await button('保存服务 · 2 个模型').click();
  await button('编辑服务').waitFor();
  const [saved] = await cli.services();
  assert.equal(saved.revision, 3);
  assert.deepEqual(saved.limits, [input.limits[0], { model: 'deepseek-flash', price }]);
  assert.equal(saved.effective[1].contextWindow, 1000000);
});
