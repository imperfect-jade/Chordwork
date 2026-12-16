// Optional production-build browser regression. Resolve an external Playwright via NODE_PATH.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { ChatClient } from '@chordwork/client';
import { createLocalServer } from '../apps/server/dist/server.js';
import { modelServer } from './support/model.mjs';
import { projectApi } from './support/project-api.mjs';
import { projectTemp } from './support/project-temp.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const preference = 'chordwork.debug.token-distribution';

test('T258 T262 T266 optional chart stays local across failure, disable and remount', {
  timeout: 60000,
}, async (t) => {
  const root = projectTemp('cw-chart-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'sample.txt'), 'private-chart-marker');
  const mock = await modelServer((_, i) =>
    i === 1
      ? { tool: 'read', args: { path: 'sample.txt' }, input: 500 }
      : i === 3
        ? { tool: 'delete', args: { path: 'sample.txt' } }
        : { parts: ['done'], input: 1000, cached: 400 },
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
    name: 'chart',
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
  for (const mode of ['off', 'delayed', 'error', 'render', 'normal']) {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const button = (name) => page.getByRole('button', { name, exact: true });
    const toggle = page.getByLabel('显示 Token 分布图');
    const bars = page.locator('.debugBars');
    const gate = Promise.withResolvers();
    let offline = mode === 'error';
    let loads = 0,
      queries = 0;
    page.on('request', (req) => {
      if (req.url().endsWith('/v1/debug')) queries++;
    });
    if (mode === 'off')
      await page.route('**/v1/debug', async (route) => {
        const response = await route.fetch();
        const json = await response.json();
        for (const row of json.rows) {
          if (row.kind !== 'tool') continue;
          row.name = 'mcp__pi_web_access__source_check';
          row.mcp = {
            args: { queries: 1, fetchContent: true },
            responseId: 'mxq8jhkx9sp1qw',
            sha256: 'a'.repeat(64),
            evidence: {
              total: 3,
              read: 2,
              failed: 1,
              passages: 6,
              summary: true,
              errors: ['BLOCKED_ADDRESS'],
            },
          };
        }
        await route.fulfill({ response, json });
      });
    await page.route('**/TokenDistribution-*.js', async (route) => {
      loads++;
      if (mode === 'delayed') await gate.promise;
      if (offline) return route.abort();
      if (mode === 'render')
        return route.fulfill({
          contentType: 'text/javascript',
          body: 'export function Legend(){return null} export function Bars(){throw Error("synthetic")}',
        });
      await route.continue();
    });
    await page.addInitScript(
      ({ chatId, mode, preference }) => {
        sessionStorage.setItem('conversation', chatId);
        if (mode === 'off') localStorage.setItem(preference, 'false');
      },
      { chatId, mode, preference },
    );
    await page.goto(`${origin}/#pair=${await cli.pairingCode()}`);
    await page.locator('textarea').first().fill('draft');
    assert.equal(loads, 0);
    const start = performance.now();
    await button('调试').click();
    await button('R2 对话').waitFor();
    assert.equal(queries, 2);
    const numbers = await page.locator('.debugMetrics').innerText();
    assert.match(numbers, /1,508/);
    if (mode === 'off') {
      assert.equal(loads, 0);
      assert.equal(await toggle.isChecked(), false);
      await toggle.check();
    } else if (mode === 'delayed') {
      await toggle.uncheck();
      const loaded = page.waitForEvent(
        'requestfinished',
        (req) => req.url().includes('/TokenDistribution-') && req.url().endsWith('.js'),
      );
      gate.resolve();
      await loaded;
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      );
      assert.equal(await bars.count(), 0);
      await toggle.check();
    } else if (mode === 'error' || mode === 'render') {
      await button('重试图表').waitFor();
      assert.equal(await bars.count(), 0);
      assert.equal(await page.locator('.debugMetrics').innerText(), numbers);
      if (mode === 'error') {
        offline = false;
        await button('重试图表').click();
      } else {
        await toggle.uncheck();
      }
    }
    if (mode !== 'render') {
      await bars.first().waitFor();
      assert.equal(await bars.count(), 2);
      if (mode === 'normal')
        t.diagnostic(`open to chart ${Math.round(performance.now() - start)} ms`);
      assert.doesNotMatch(
        await bars.first().evaluate((el) => el.outerHTML),
        /private-chart-marker|sample.txt/,
      );
      await toggle.uncheck();
    }
    assert.equal(await page.locator('.debugMetrics').innerText(), numbers);
    assert.equal(queries, 2);
    assert.equal(mock.requests.length, 2);
    assert.equal((await cli.debugSettings()).enabled, true);
    if (mode === 'off') {
      await button('调用追踪').click();
      await page
        .locator('.debugTimeline button')
        .filter({ hasText: 'mcp__pi_web_access__source_check' })
        .click();
      const detail = page.locator('.debugInspector');
      assert.match(await detail.innerText(), /抓取正文 是/);
      assert.match(await detail.innerText(), /mxq8jhkx9sp1qw/);
      assert.match(await detail.innerText(), /已读 2.*失败 1.*BLOCKED_ADDRESS/);
      await detail.locator('summary').click();
      assert.ok((await detail.innerText()).includes('a'.repeat(64)));
    }
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('textarea').first().inputValue(), 'draft');
    await button('调试').click();
    assert.equal(await toggle.isChecked(), false);
    if (mode === 'normal') {
      await page.setViewportSize({ width: 375, height: 720 });
      const reopen = performance.now();
      await toggle.check();
      await bars.first().waitFor();
      t.diagnostic(`re-enable to chart ${Math.round(performance.now() - reopen)} ms`);
      await button('整个对话').click();
      await bars.first().waitFor();
      assert.equal(await bars.count(), 1);
      assert.equal(loads, 1);
      assert.equal(
        await page.locator('.debugBody').evaluate((el) => el.scrollWidth <= el.clientWidth),
        true,
      );
      await send(1);
      await button('返回处理').click();
      await button('拒绝').click();
      await done();
      assert.equal(mock.requests.length, 4);
      assert.equal((await cli.history(chatId)).turns.at(-1).status, 'completed');
    }
    await page.close();
    t.diagnostic(`${mode}: ${loads} chart script requests`);
  }
});
