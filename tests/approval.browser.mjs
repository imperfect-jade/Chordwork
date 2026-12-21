// Optional production-build browser regression. Resolve an external Playwright via NODE_PATH.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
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
    .getByText(/未设进程时限/)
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
            outputDirectory: root,
            execution: 'workspace-write',
            observation: { source: 'git', paths: ['src/edited.ts'], partial: false },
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
  const observed = page
    .locator('details')
    .filter({ has: page.locator('summary', { hasText: '命令期间变化' }) });
  await observed.locator('summary').click();
  await observed.getByText('src/edited.ts').waitFor();
  await observed.locator('summary').click();
  assert.ok(printed.includes('src/edited.ts'));
  for (const title of await page.locator('summary .commandTitle').all()) await title.click();
  for (const text of [
    'Agent 指定 12 秒',
    '未设进程时限',
    '退出码 7',
    '命令修改不纳入撤销',
    '进程状态未知',
    '已省略较早的输出',
    'last lines',
  ]) {
    assert.ok(printed.includes(text), text);
    await page
      .locator('.commandHistory')
      .filter({ hasText: '命令记录' })
      .getByText(text)
      .first()
      .waitFor();
  }
  assert.deepEqual(await cli.history(chatId), history);
});

for (const waiting of [false, true])
  test(`B4 T375 T399 Edge retains MXC through ${waiting ? 'composer stop' : 'normal completion'}`, {
    timeout: 50000,
    skip: process.env.CHORDWORK_TEST_MXC !== '1' || process.platform !== 'win32',
  }, async (t) => {
    const root = projectTemp('cw-handoff-browser-');
    mkdirSync(join(root, 'state'));
    const mock = await modelServer((body, n) =>
      n === 1
        ? { tool: 'powershell', args: { command: 'Write-Output handoff; Start-Sleep -Seconds 30' } }
        : waiting
          ? {
              tool: 'wait_commands',
              args: {
                ids: [JSON.stringify(body.messages).match(/Command ([a-f0-9-]+) is running/)?.[1]],
              },
            }
          : { parts: ['独立步骤已返回'] },
    );
    const api = new ChatApi(join(root, 'state', 'chats.sqlite'));
    const server = createLocalServer(api);
    t.after(async () => {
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
      defaultPermission: 'read-only',
    });

    const turnId = crypto.randomUUID();
    await cli.send({
      id: turnId,
      chatId,
      projectId,
      version: 0,
      initialShell: 'powershell',
      permission: 'read-only',
      modelKey: key,
      input: '后台任务验收',
    });
    await page.getByText('后台任务验收', { exact: true }).first().click();
    async function expand() {
      await page.locator('.commandHistory > summary').click();
      await page.locator('.commandHistory > details > summary').click();
    }
    await expand();
    await page.getByRole('button', { name: '转入后台', exact: true }).click();
    await page
      .getByText(/后台运行中/)
      .first()
      .waitFor();
    const [turn] = (await cli.history(chatId)).turns;
    const [command] = turn.commands;
    const port = String(server.address().port);
    writeFileSync(join(root, 'state', `cli-${port}.token`), api.cliToken);
    const processAction = async (action) =>
      JSON.parse(
        (
          await promisify(execFile)(
            process.execPath,
            ['apps/cli/dist/main.js', 'process', chatId, turnId, command.id, action, '--json'],
            {
              env: { ...process.env, CHORDWORK_HOME: join(root, 'state'), CHORDWORK_PORT: port },
              windowsHide: true,
            },
          )
        ).stdout,
      );
    await page.reload();
    await expand();
    await page.getByRole('button', { name: '停止命令', exact: true }).waitFor();
    const snapshot = await processAction('read');
    assert.equal(snapshot.command.backgroundAt, command.backgroundAt);
    assert.deepEqual(snapshot.actions, ['stop', 'retain']);
    await page.getByRole('button', { name: '本轮结束后保留' }).click();
    await page.getByText('本轮结束后继续运行', { exact: true }).waitFor();
    if (waiting) {
      assert.equal((await cli.history(chatId)).chat.running, true);
      await page.getByRole('button', { name: '停止生成', exact: true }).click();
      await page.getByText(/已暂停本轮，选定/).waitFor();
    }
    const history = await cli.history(chatId);
    assert.equal(history.chat.running, false);
    assert.equal(history.turns[0].status, waiting ? 'paused' : 'completed');
    assert.equal(history.turns[0].commands[0].state, 'running');
    await processAction('stop');
    await page
      .locator('.commandHistory .commandTitle')
      .getByText(/取消|停止/)
      .waitFor();
    assert.equal((await processAction('read')).command.state, 'cancelled');
    assert.equal(mock.requests.length, 2);
  });
