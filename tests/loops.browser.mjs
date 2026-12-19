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

test('T345/T348 Edge restores a single warning and resumes only after guidance', async (t) => {
  const root = projectTemp('cw-loop-');
  const release = Promise.withResolvers();
  let runs = 0;
  const mock = await modelServer(async (_, n) => {
    if (n === 4) await release.promise;
    return n <= 3 ? { tool: 'bash', args: { command: 'npm test' } } : { parts: ['已核对新构建'] };
  });
  const api = projectApi(':memory:', async () => ({
    kind: 'bash',
    prepareCommand: () => ({
      host: false,
      cwd: root,
      shell: { kind: 'bash', path: '/bin/bash' },
      run: async ({ onData }) => {
        onData(`failure ${++runs}`);
        return { state: 'exited', exitCode: 1 };
      },
    }),
  }));
  const server = createLocalServer(api);
  t.after(async () => {
    release.resolve();
    mock.close();
    server.close();
    server.closeAllConnections();
    await api.close();
    rmSync(root, { recursive: true, force: true });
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

  const projectId = crypto.randomUUID();
  await cli.createProject({
    id: projectId,
    name: 'test',
    root,
    createFolder: false,
    defaultPermission: 'read-only',
  });
  await cli.send({
    chatId,
    projectId,
    id: crypto.randomUUID(),
    modelKey: key,
    permission: 'read-only',
    input: '循环核对',
    version: 0,
    maxRequests: 10,
  });
  await page.getByText('循环核对', { exact: true }).first().click();
  const intervene = page.getByRole('button', { name: '介入并暂停' });
  await intervene.waitFor();
  await page.reload();
  await intervene.waitFor();
  const recent = page.getByRole('region', { name: '近期工作' });
  await recent.getByText(/npm test/).waitFor();
  await recent.getByRole('button', { name: '展开操作证据' }).click();
  await recent.getByText(/failure 3/).waitFor();
  assert.equal(runs, 3);
  await intervene.click();
  const resume = page.getByRole('button', { name: '按指导继续' });
  await resume.waitFor();
  await cli.setPermission({ chatId, mode: 'none' });
  await recent.getByText(/近期工作不可见/).waitFor();
  assert.doesNotMatch(await recent.innerText(), /failure|npm test/);
  await cli.setPermission({ chatId, mode: 'read-only' });
  await recent.getByText(/npm test/).waitFor();
  release.resolve();
  await page.getByLabel('输入消息').fill('检查新构建');
  await resume.click();
  await page.getByText('已核对新构建', { exact: true }).waitFor();
  const { turns } = await cli.history(chatId);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].status, 'paused');
  assert.equal(turns[1].continuedFrom, turns[0].id);
  assert.equal(turns[1].requests, mock.requests.length);
  assert.equal(turns[1].maxRequests, 10);
  assert.equal(runs, 3);
});
