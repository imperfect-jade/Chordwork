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
  await cli.saveService({
    label: 'Demo',
    baseUrl: 'https://api.deepseek.com',
    apiKey: 'fake-demo-key',
    billing: 'metered',
    remember: false,
    tokenField: 'auto',
    models: ['deepseek-flash', 'other'],
    limits: [{ model: 'other', maxTokens: 1024 }],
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
  const card = page.locator('.limitEditor').first();
  await card.locator(':scope > summary').click();
  await card.getByText(/Pi 目录/).waitFor();
  await card.getByLabel('上下文窗口').fill('65536');
  await card.getByLabel('单次输出上限').fill('65535');
  await card.getByText(/仅剩 1 Token/).waitFor();
  await card.getByRole('button', { name: '恢复自动配置' }).click();
  await button('保存服务 · 2 个模型').click();
  await button('编辑服务').waitFor();
  const [saved] = await cli.services();
  assert.equal(saved.revision, 2);
  assert.deepEqual(saved.limits, [{ model: 'other', maxTokens: 1024 }]);
  assert.equal(saved.effective[0].contextWindow, 1000000);
});
