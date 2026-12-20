// Optional production-build browser regression. Resolve an external Playwright via NODE_PATH.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { ChatStore } from '@chordwork/adapters';
import { ChatClient } from '@chordwork/client';
import { printHistory } from '../apps/cli/dist/terminal.js';
import { ChatApi } from '../apps/server/dist/chat-api.js';
import { createLocalServer } from '../apps/server/dist/server.js';
import { modelServer, setupModel } from './support/model.mjs';
import { projectTemp } from './support/project-temp.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');

test('T117 owner takes over a live Pi review and denies it in the browser', {
  timeout: 45000,
}, async (t) => {
  const root = projectTemp('cw-approval-browser-');
  mkdirSync(join(root, 'state'));
  const reviewing = Promise.withResolvers(),
    release = Promise.withResolvers();
  const mock = await modelServer(async (_, n) => {
    if (n === 1)
      return {
        tool: 'bash',
        args: {
          command: 'echo fixture',
          sandbox_permissions: 'require_escalated',
          justification: '审批测试',
        },
      };
    if (n === 2) {
      reviewing.resolve();
      await release.promise;
      return { parts: [JSON.stringify({ decision: 'allow', risk: 'low', reason: '迟到' })] };
    }
    return { parts: ['审批已完成'] };
  });
  const api = new ChatApi(join(root, 'state', 'chats.sqlite'));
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
  const { key } = await setupModel(cli, mock);

  const chatId = crypto.randomUUID();

  const browser = await chromium.launch({ channel: process.env.CHORDWORK_BROWSER_CHANNEL });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(12000);
  await page.goto(`${origin}/#pair=${await cli.pairingCode()}`);

  const projectId = crypto.randomUUID();
  await cli.createProject({
    id: projectId,
    name: 'approval',
    root: join(root, 'project'),
    createFolder: true,
    defaultPermission: 'workspace-write',
  });
  await cli.setApproval({ projectId, bindingVersion: 0, mode: 'review' });
  await cli.send({
    chatId,
    projectId,
    bindingVersion: 0,
    id: crypto.randomUUID(),
    permission: 'workspace-write',
    approvalMode: 'review',
    modelKey: key,
    input: '测试代审',
    version: 0,
  });
  await page.getByText('测试代审', { exact: true }).first().click();
  const takeover = page.getByRole('button', { name: '转本人审批' });
  await takeover.waitFor();
  await reviewing.promise;
  await takeover.click();
  await page
    .locator('.approvalBody .commandScope')
    .getByText(/默认 30 秒/)
    .waitFor();
  await page.getByRole('button', { name: '拒绝', exact: true }).click();
  release.resolve();
  await page.getByText('审批已完成', { exact: true }).waitFor();
  const [turn] = (await cli.history(chatId)).turns;
  assert.equal(turn.commands[0].state, 'denied');
  assert.equal(turn.commands[0].approval, 'user');
  assert.equal(turn.requests, 3);
  assert.equal(mock.requests.length, 3);
});

test('B1 T409 browser and terminal read the same interrupted and exited commands after restart', async (t) => {
  const root = projectTemp('cw-command-history-');
  const file = join(root, 'db.sqlite');
  const chatId = crypto.randomUUID();
  const store = new ChatStore(file);
  const base = {
    cwd: root,
    command: 'echo fixture',
    output: 'last lines',
    outputStart: 44,
    dispatchedAt: 2,
    shell: { kind: 'bash', path: 'fixture/bash' },
    execution: 'read-only',
    approval: 'policy',
  };
  try {
    store.save(
      {
        id: chatId,
        version: 1,
        title: '命令恢复核对',
        running: true,
        updated: 1,
        model: { name: 'fixture', key: 'a'.repeat(32), endpoint: 'localhost' },
      },
      {
        id: crypto.randomUUID(),
        chatId,
        input: '命令恢复核对',
        answer: '',
        created: 1,
        omitted: 0,
        status: 'running',
        usage: null,
        error: null,
        commands: [
          {
            ...base,
            id: crypto.randomUUID(),
            state: 'failed',
            timeout: 12,
            timeoutSource: 'agent',
            exitCode: 7,
            exitedAt: 3,
          },
          { ...base, id: crypto.randomUUID(), state: 'running' },
        ],
      },
    );
  } finally {
    store.close();
  }
  const api = new ChatApi(file);
  const server = createLocalServer(api);
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await api.close();
    rmSync(root, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const cli = new ChatClient(origin, api.cliToken);
  const history = await cli.history(chatId);
  const log = t.mock.method(console, 'log', () => {});
  try {
    printHistory(history);
  } finally {
    log.mock.restore();
  }
  const printed = log.mock.calls.map((c) => c.arguments[0]).join('\n');
  const browser = await chromium.launch({ channel: process.env.CHORDWORK_BROWSER_CHANNEL });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(7000);
  await page.goto(`${origin}/#pair=${await cli.pairingCode()}`);
  await page.getByText('命令恢复核对', { exact: true }).first().click();
  await page
    .locator('summary')
    .filter({ hasText: /命令记录/ })
    .click();
  for (const title of await page.locator('summary .commandTitle').all()) await title.click();
  for (const text of [
    'Agent 指定 12 秒',
    '未设进程时限',
    '退出码 7',
    '进程状态未知',
    '已省略较早的输出',
    'last lines',
  ]) {
    assert.ok(printed.includes(text), text);
    await page.getByText(text).first().waitFor();
  }
  assert.deepEqual(await cli.history(chatId), history);
});
