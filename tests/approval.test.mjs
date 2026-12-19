import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import test from 'node:test';
import { ChatStore, reviewCommand } from '@chordwork/adapters';
import { Conversations, RequestBudget } from '@chordwork/core';
import { modelServer } from './support/model.mjs';

function elevated(command) {
  return { command, sandbox_permissions: 'require_escalated', justification: '需要访问宿主' };
}
const action = {
  goal: 'build',
  command: 'npm run build',
  shell: 'bash',
  cwd: '/fixture',
  justification: '需要访问宿主',
  timeout: 30,
};
test('T120 independent review sends no tools, runs once and charges the shared request limit', async (t) => {
  const mock = await modelServer(() => ({
    parts: [JSON.stringify({ risk: 'low', decision: 'allow', reason: '任务要求构建' })],
  }));
  t.after(() => mock.close());
  const usage = [];
  const budget = new RequestBudget(2);
  const review = () =>
    reviewCommand(mock.config, action, budget, AbortSignal.timeout(5000), (e) => usage.push(e));
  assert.deepEqual(await review(), { decision: 'allow', reason: '任务要求构建' });
  assert.equal(mock.requests[0].body.tools?.length ?? 0, 0);
  assert.equal(mock.requests[0].body.messages.filter((m) => m.role === 'user').length, 1);
  assert.equal(usage.filter((e) => e.type === 'usage').length, 1);
  assert.equal(budget.remaining, 1);
  assert.equal((await review()).decision, 'ask');
  assert.equal(mock.requests.length, 1);
});
test('T283 a command containing private home paths never reaches the independent reviewer', async (t) => {
  const mock = await modelServer(() => ({ parts: ['unexpected'] }));
  t.after(() => mock.close());
  const result = await reviewCommand(
    mock.config,
    { ...action, command: `echo ${homedir()}/private` },
    new RequestBudget(1),
    AbortSignal.timeout(5000),
    () => {},
  );
  assert.equal(result.decision, 'ask');
  assert.equal(mock.requests.length, 0);
});
test('T118 malformed reviews and credential-bearing materials never grant permission', async (t) => {
  const mock = await modelServer(() => ({ parts: ['allow'] }));
  t.after(() => mock.close());
  const review = (data) =>
    reviewCommand(mock.config, data, new RequestBudget(null), AbortSignal.timeout(5000), () => {});
  assert.equal((await review(action)).decision, 'ask');
  assert.equal(
    (await review({ ...action, goal: 'API_KEY=fixture-credential-only' })).decision,
    'ask',
  );
  assert.equal(mock.requests.length, 1);
});

import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ChatClient } from '@chordwork/client';
import { ChatApi } from '../apps/server/dist/chat-api.js';
import { createLocalServer } from '../apps/server/dist/server.js';
import { projectTemp } from './support/project-temp.mjs';

test('T116–122/T281 real Pi and MXC route read-only, delegated, high-risk and full host commands', {
  skip: process.platform !== 'win32' || process.env.CHORDWORK_TEST_MXC !== '1',
}, async (t) => {
  const root = projectTemp('cw-review-');
  const project = join(root, 'project');
  mkdirSync(project);
  mkdirSync(join(root, 'state'));
  const api = new ChatApi(join(root, 'state', 'chat.sqlite'));
  const server = createLocalServer(api);
  let tool = 'bash';
  let calls = [];
  let decision = 'allow';
  let risk = 'low';
  const mock = await modelServer((body) => {
    if (!body.tools?.length)
      return { parts: [JSON.stringify({ risk, decision, reason: '模拟独立判断' })] };
    return body.messages.at(-1).role === 'tool'
      ? { parts: ['done'] }
      : { calls: calls.map((args) => ({ tool, args })) };
  });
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
  const web = new ChatClient(origin, await new ChatClient(origin).pair(await cli.pairingCode()));
  const { baseUrl, model, apiKey } = mock.config;
  await web.saveService({
    baseUrl,
    models: [model, 'review-only'],
    apiKey,
    label: 'fixture',
    billing: 'local',
    remember: false,
    contextWindow: 32768,
    maxTokens: 1024,
    tokenField: 'auto',
  });
  const { models } = await web.index();
  const { key } = models.find((m) => m.name === model);
  const dedicated = models.find((m) => m.name === 'review-only');
  const restricted = await web.createProject({
    id: crypto.randomUUID(),
    name: 'restricted',
    root: join(root, 'restricted'),
    createFolder: true,
    sandboxRequired: true,
    defaultPermission: 'workspace-write',
  });
  await assert.rejects(
    web.setApproval({
      projectId: restricted.id,
      bindingVersion: 0,
      mode: 'full',
      confirmFull: true,
    }),
    { status: 403 },
  );
  const projectId = crypto.randomUUID(),
    chatId = crypto.randomUUID();
  await web.createProject({
    id: projectId,
    name: 'test',
    root: project,
    createFolder: false,
    defaultPermission: 'workspace-write',
  });
  const change = { projectId, bindingVersion: 0 };
  await assert.rejects(cli.setApproval({ ...change, mode: 'full' }), { status: 400 });
  await cli.setApproval({ ...change, mode: 'review' });
  const message = {
    chatId,
    projectId,
    bindingVersion: 0,
    modelKey: key,
    input: 'Create requested build output',
    permission: 'workspace-write',
  };
  let version = 0;
  async function run(mode, commands, manual = false) {
    calls = commands;
    const id = crypto.randomUUID();
    let handled = false;
    for await (const event of web.events(AbortSignal.timeout(30000))) {
      if (event.type === 'ready')
        await cli.send({ ...message, id, version: version++, approvalMode: mode });
      if (event.type !== 'turn' || event.turn.id !== id) continue;
      const turn = event.turn;
      const waiting = turn.commands?.find((c) => c.state === 'waiting');
      if (waiting && !handled) {
        assert.ok(manual, JSON.stringify(waiting));
        handled = true;
        await assert.rejects(cli.setApproval({ chatId, mode: 'ask', bindingVersion: 0 }), {
          status: 409,
        });
        await web.decideCommand({ chatId, turnId: id, id: waiting.id, allow: false });
      }
      if (turn.status !== 'running') {
        assert.equal(turn.status, 'completed', turn.error);
        assert.equal(handled, manual);
        return turn;
      }
    }
  }
  const invalid = await run('review', [
    { command: 'echo no', sandbox_permissions: 'require_escalated' },
    { ...elevated('echo no'), justification: 'two\nlines' },
  ]);
  assert.equal(invalid.commands?.length ?? 0, 0);
  assert.equal(invalid.requests, 2);
  const first = await run('review', [
    { command: 'echo ok' },
    { command: 'mkdir -p dist && echo built > dist/test' },
  ]);
  assert.deepEqual(
    first.commands.map((c) => c.approval),
    ['policy', 'reviewer'],
  );
  assert.equal(first.requests, 3);
  assert.equal(first.usage.input, 36);
  assert.equal(readFileSync(join(project, 'dist/test'), 'utf8').trim(), 'built');
  const existing = await run('review', [{ command: 'echo changed > dist/test' }]);
  assert.equal(existing.commands[0].approval, 'reviewer');
  assert.equal(existing.commands[0].execution, 'workspace-write');
  const destructive = await run('review', [{ command: 'rm dist/test' }], true);
  assert.equal(destructive.commands[0].approval, 'user');
  assert.equal(destructive.commands[0].state, 'denied');
  assert.equal(destructive.commands[0].review, undefined);
  risk = 'high';
  const script = await run('review', [{ command: 'node project-task.cjs' }], true);
  assert.equal(script.commands[0].review.decision, 'ask');
  assert.equal(script.commands[0].execution, 'workspace-write');
  risk = 'low';
  assert.equal(readFileSync(join(project, 'dist/test'), 'utf8').trim(), 'changed');
  const low = await run('review', [elevated('echo low')]);
  assert.equal(low.commands[0].approval, 'reviewer');
  assert.equal(low.commands[0].execution, 'escalated');
  assert.equal(low.requests, 3);
  risk = 'high';
  const high = await run('review', [elevated('echo low')], true);
  assert.equal(high.commands[0].state, 'denied');
  assert.equal(high.commands[0].review.decision, 'ask');
  risk = 'low';
  const foreign = await modelServer(() => ({ parts: ['unexpected'] }));
  t.after(() => foreign.close());
  const external = await cli.configure({ baseUrl: foreign.config.baseUrl, model, apiKey });
  await web.setReviewer(external.key);
  const fallback = await run('review', [elevated('echo x')], true);
  assert.equal(fallback.commands[0].review.decision, 'ask');
  assert.equal(foreign.requests.length, 0);
  await cli.setReviewer(dedicated.key);
  assert.equal((await web.index()).reviewer, dedicated.key);
  decision = 'deny';
  const denied = await run('review', [elevated('echo rejected')]);
  assert.equal(denied.commands[0].state, 'denied');
  assert.equal(denied.commands[0].review.model.key, dedicated.key);
  assert.equal(mock.requests.at(-2).body.model, 'review-only');
  assert.equal(mock.requests.at(-1).body.model, model);
  await web.setReviewer(null);
  assert.equal(existsSync(join(project, 'out')), false);
  await web.setApproval({ chatId, mode: 'full', confirmFull: true, bindingVersion: 0 });
  await assert.rejects(
    cli.send({ ...message, id: crypto.randomUUID(), version, approvalMode: 'review' }),
    { status: 409 },
  );
  const full = await run('full', [{ command: 'echo host > ../host-marker' }]);
  assert.equal(full.commands[0].approval, 'full');
  assert.equal(full.commands[0].execution, 'full');
  assert.equal(readFileSync(join(root, 'host-marker'), 'utf8').trim(), 'host');
  tool = 'powershell';
  await cli.setShell({ chatId, mode: tool });
  const ps = await run('full', [{ command: "Write-Output 'host-powershell'" }]);
  assert.match(ps.commands[0].output, /host-powershell/);
  await cli.setApproval({ chatId, mode: 'inherit', bindingVersion: 0 });
  assert.equal((await web.history(chatId)).chat.approval, undefined);
});

test('T268 enforced sandbox rejects escalation before preparing the host command', async (t) => {
  const store = new ChatStore(':memory:');
  t.after(() => store.close());
  const projectId = crypto.randomUUID();
  const model = { key: 'a'.repeat(32), name: 'test', endpoint: 'http://127.0.0.1' };
  store.findProject = () => ({
    id: projectId,
    defaultPermission: 'workspace-write',
    sandboxRequired: true,
  });
  const ready = Promise.withResolvers();
  const done = Promise.withResolvers();
  const engine = new Conversations(
    store,
    async (_key, _history, _discussion, task) => ({
      run() {
        ready.resolve(task.workspace);
        return done.promise;
      },
      async cancel() {
        done.resolve({ status: 'cancelled' });
      },
      async close() {},
    }),
    () => {},
    () => ({
      files: { checkAvailable: () => '/fixture' },
      selectShell: async () => ({
        kind: 'bash',
        prepareCommand: () => assert.fail('unexpected host preparation'),
      }),
    }),
  );
  t.after(() => engine.close());
  const turn = engine.send(
    {
      id: crypto.randomUUID(),
      chatId: crypto.randomUUID(),
      projectId,
      input: 'test',
      permission: 'workspace-write',
      modelKey: model.key,
      version: 0,
    },
    model,
  );
  const workspace = await ready.promise;
  assert.equal(workspace.sandboxRequired, true);
  await assert.rejects(
    workspace.command(elevated('echo test'), { signal: new AbortController().signal, onData() {} }),
    { status: 403 },
  );
  assert.equal(turn.commands?.length ?? 0, 0);
  done.resolve({ status: 'completed', text: 'done' });
});

test('T117 cancelling a delegated request discards a late allow and cannot create a new approval', async (t) => {
  const store = new ChatStore(':memory:');
  t.after(() => store.close());
  const projectId = crypto.randomUUID(),
    chatId = crypto.randomUUID(),
    id = crypto.randomUUID();
  const model = { key: 'a'.repeat(32), name: 'test', endpoint: 'http://127.0.0.1' };
  store.findProject = () => ({
    id: projectId,
    defaultPermission: 'workspace-write',
    defaultApproval: 'review',
  });
  const ready = Promise.withResolvers(),
    finish = Promise.withResolvers();
  let executions = 0;
  const engine = new Conversations(
    store,
    async (_key, _history, _discussion, task) => ({
      async run() {
        await task.workspace.command(elevated('build'), {
          signal: new AbortController().signal,
          onData() {},
        });
        return { status: 'completed', text: 'done' };
      },
      async cancel() {},
      async close() {},
    }),
    () => {},
    () => ({
      files: { checkAvailable: () => '/fixture' },
      selectShell: async () => ({
        kind: 'bash',
        prepareCommand: () => ({
          shell: { kind: 'bash', path: '/bin/bash' },
          cwd: '/fixture',
          outputDirectory: '/fixture/dist',
          host: true,
          run: async () => {
            executions++;
            return { state: 'exited', exitCode: 0 };
          },
        }),
      }),
    }),
    () => ({
      model,
      run: async (_action, _budget, signal) => {
        ready.resolve(signal);
        return finish.promise;
      },
    }),
  );
  const turn = engine.send(
    {
      id,
      chatId,
      projectId,
      input: 'build',
      permission: 'workspace-write',
      approvalMode: 'review',
      modelKey: model.key,
      version: 0,
    },
    model,
  );
  const signal = await ready.promise;
  assert.equal(turn.commands[0].state, 'reviewing');
  assert.throws(
    () => engine.decideCommand({ id: turn.commands[0].id, turnId: id, chatId, allow: true }),
    { status: 409 },
  );
  const cancelled = engine.cancel(chatId, id);
  assert.ok(signal.aborted);
  finish.resolve({ decision: 'allow', reason: 'too late' });
  await cancelled;
  assert.equal(turn.commands[0].state, 'cancelled');
  assert.equal(executions, 0);
  await engine.close();
});
