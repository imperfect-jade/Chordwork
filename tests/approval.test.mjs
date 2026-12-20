import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import test from 'node:test';
import { ChatStore, reviewCommand } from '@chordwork/adapters';
import { Conversations, RequestBudget } from '@chordwork/core';
import { modelServer, setupModel } from './support/model.mjs';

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
test('T121 review timeline separates unknown and estimated costs', () => {
  const entry = {
    execution: 'workspace-write',
    approval: 'reviewer',
    review: {
      usage: { input: 12, output: 4 },
      reason: '允许',
      sent: true,
      model: { billing: 'metered', name: 'audit', endpoint: 'fixture' },
    },
  };
  assert.match(commandApproval(entry), /费用未知/);
  entry.review.currency = 'USD';
  entry.review.estimateNano = 2500000;
  assert.match(commandApproval(entry), /估算 USD 0.0025/);
});

test('T283 a command containing private home paths never reaches the independent reviewer', async (t) => {
  const mock = await modelServer(() => ({ parts: ['unexpected'] }));
  t.after(() => mock.close());
  const result = await reviewCommand(
    mock.config,
    { ...action, command: `echo ${homedir()}/private` },
    new RequestBudget(2),
    AbortSignal.timeout(5000),
    () => {},
  );
  assert.equal(result.decision, 'ask');
  assert.match(result.reason, /身份/);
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
import { ChatClient, commandApproval } from '@chordwork/client';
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
  let intercept;
  const mock = await modelServer(async (body) => {
    if (body.messages.at(-1).role === 'tool') return { parts: ['done'] };
    if (!body.tools?.length && intercept) await intercept();
    if (!body.tools?.length)
      return { parts: [JSON.stringify({ risk, decision, reason: '模拟独立判断' })] };
    return { calls: calls.map((args) => ({ tool, args })) };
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
    limits: [model, 'review-only'].map((model) => ({
      model,
      contextWindow: 32768,
      maxTokens: 1024,
    })),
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
  async function run(mode, commands, manual = false, maxRequests) {
    calls = commands;
    const id = crypto.randomUUID();
    let handled = false;
    for await (const event of web.events(AbortSignal.timeout(30000))) {
      if (event.type === 'ready')
        await cli.send({ ...message, id, version: version++, approvalMode: mode, maxRequests });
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
  assert.equal(low.costs.filter((c) => c.purpose === 'review').length, 1);
  assert.match(commandApproval(low.commands[0]), /本地审查/);
  const before = mock.requests.length;
  const limited = await run('review', [elevated('echo limited')], true, 2);
  assert.equal(limited.requests, 2);
  assert.equal(mock.requests.length, before + 2);
  assert.match(limited.commands[0].review.reason, /额度/);
  assert.equal(limited.commands[0].approval, 'user');
  intercept = async () => {
    await cli.setReviewer(dedicated.key);
    await web.setReviewer(null);
  };
  const switched = await run('review', [elevated('echo switched')], true);
  assert.equal(switched.commands[0].approval, 'user');
  assert.match(switched.commands[0].review.reason, /切换/);
  let handover;
  intercept = async () => {
    const current = (await cli.history(chatId)).turns.at(-1);
    handover = { chatId, turnId: current.id, id: current.commands.at(-1).id };
    await web.takeOverReview(handover);
  };
  const taken = await run('review', [elevated('echo taken')], true);
  assert.equal(taken.requests, 3);
  assert.equal(taken.commands[0].state, 'denied');
  assert.match(taken.commands[0].review.reason, /本人接管/);
  assert.equal(taken.commands[0].review.sent, true);
  await assert.rejects(cli.takeOverReview(handover), { status: 409 });
  await assert.rejects(cli.decideCommand({ ...handover, allow: true }), { status: 409 });
  intercept = undefined;
  risk = 'high';
  const high = await run('review', [elevated('echo low')], true);
  assert.equal(high.commands[0].state, 'denied');
  assert.equal(high.commands[0].review.decision, 'ask');
  risk = 'low';
  const foreign = await modelServer(() => ({ parts: ['unexpected'] }));
  t.after(() => foreign.close());
  const external = await setupModel(cli, foreign);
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

for (const scenario of ['cancel', 'timeout', 'takeover', 'duration', 'cost'])
  test(`T117/T118/T121/T364 delegated command · ${scenario}`, async (t) => {
    const timer = new AbortController();
    if (scenario === 'timeout') t.mock.method(AbortSignal, 'timeout', () => timer.signal);
    if (scenario === 'duration') t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
    const done = Promise.withResolvers(),
      waiting = Promise.withResolvers();
    const mock = await modelServer(() => ({
      parts: [JSON.stringify({ risk: 'low', decision: 'allow', reason: '低风险' })],
    }));
    t.after(() => mock.close());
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
    if (scenario === 'duration') store.setLimit({ scope: 'global', revision: 0, seconds: 10 });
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
        async close() {
          done.resolve();
        },
      }),
      (event) => {
        if (event.turn?.commands?.[0]?.state === 'waiting') waiting.resolve();
      },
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
        model: { ...model, billing: 'metered' },
        run: async (input, budget, signal, emit) => {
          if (scenario === 'cost')
            return reviewCommand(
              {
                ...mock.config,
                billing: 'metered',
                price: { source: 'manual', version: 'test', currency: 'CNY', input: 2, output: 4 },
              },
              input,
              budget,
              signal,
              emit,
            );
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
    if (scenario === 'cost') {
      await done.promise;
      assert.equal(executions, 1);
      assert.equal(mock.requests.length, 1);
      assert.equal(turn.requests, 1);
      assert.equal(turn.costs.length, 1);
      assert.equal(turn.costs[0].purpose, 'review');
      assert.equal(turn.costs[0].estimateNano, 40000);
      assert.match(commandApproval(store.history(chatId).turns[0].commands[0]), /估算 CNY 0.00004/);
      await engine.close();
      return;
    }
    const signal = await ready.promise;
    assert.equal(turn.commands[0].state, 'reviewing');
    assert.throws(
      () => engine.decideCommand({ id: turn.commands[0].id, turnId: id, chatId, allow: true }),
      { status: 409 },
    );
    const ref = { id: turn.commands[0].id, turnId: id, chatId };
    if (scenario === 'takeover' || scenario === 'timeout') {
      if (scenario === 'timeout') timer.abort();
      else engine.takeOverReview(ref);
      assert.ok(signal.aborted);
      finish.resolve({ decision: 'allow', reason: 'too late' });
      await waiting.promise;
      assert.equal(executions, 0);
      assert.match(turn.commands[0].review.reason, scenario === 'timeout' ? /超时/ : /接管/);
      engine.decideCommand({ ...ref, allow: false });
      assert.throws(() => engine.decideCommand({ ...ref, allow: true }), { status: 409 });
      await done.promise;
      assert.equal(executions, 0);
      await engine.close();
      return;
    }
    if (scenario === 'duration') t.mock.timers.tick(10000);
    const cancelled = scenario === 'duration' ? done.promise : engine.cancel(chatId, id);
    assert.ok(signal.aborted);
    finish.resolve({ decision: 'allow', reason: 'too late' });
    await cancelled;
    if (scenario === 'duration') assert.match(turn.error, /执行时长/);
    assert.equal(turn.commands[0].state, 'cancelled');
    assert.equal(executions, 0);
    await engine.close();
  });
