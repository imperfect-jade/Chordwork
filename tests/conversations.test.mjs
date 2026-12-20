import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ChatStore } from '@chordwork/adapters';
import { Conversations } from '@chordwork/core';

const model = { key: 'a'.repeat(32), name: 'test', endpoint: 'http://127.0.0.1' };
function message() {
  return {
    id: crypto.randomUUID(),
    chatId: crypto.randomUUID(),
    modelKey: model.key,
    input: '你好',
    version: 0,
  };
}

test('T343 compaction between reminder and fifth batch does not reset feedback', async (t) => {
  const store = new ChatStore(':memory:');
  t.after(() => store.close());
  const done = Promise.withResolvers();
  let stops = 0;
  let reminder, after;
  const engine = new Conversations(
    store,
    async (_key, _history, _discussion, _task, ctx) => ({
      async run(_input, emit) {
        const read = () =>
          ctx.feedback.observe({
            action: 'a',
            result: 'same',
            tools: ['read'],
            kind: 'observation',
          });
        read();
        read();
        read();
        reminder = ctx.feedback.notice();
        emit({ type: 'compaction', state: 'started' });
        emit({ type: 'request', purpose: 'compaction' });
        emit({ type: 'compaction', state: 'completed' });
        after = ctx.feedback.notice();
        emit({ type: 'request', purpose: 'chat' });
        read();
        read();
        return { status: 'cancelled' };
      },
      async cancel() {
        stops++;
      },
      async close() {
        done.resolve();
      },
    }),
    () => {},
  );
  const turn = engine.send(message(), model);
  await done.promise;
  assert.match(reminder, /连续 3/);
  assert.equal(after, reminder);
  assert.equal(stops, 1);
  assert.equal(turn.loop.state, 'stop');
  assert.equal(turn.status, 'paused');
  await engine.close();
});

test('T183 only inactivity times out, and waiting for approval suspends the clock', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = new ChatStore(':memory:');
  t.after(() => store.close());
  const body = { ...message(), projectId: crypto.randomUUID(), permission: 'read-only' };
  store.findProject = () => ({
    id: body.projectId,
    defaultPermission: 'read-only',
    bindingVersion: 0,
  });
  const ready = Promise.withResolvers();
  const done = Promise.withResolvers();
  let cancelled = 0;
  const engine = new Conversations(
    store,
    async (_key, _history, _discussion, task) => ({
      run(_input, emit) {
        ready.resolve({ workspace: task.workspace, emit });
        return done.promise;
      },
      async cancel() {
        cancelled++;
        done.resolve({ status: 'cancelled' });
      },
      async close() {},
    }),
    () => {},
    () => ({
      files: { checkAvailable: () => '/test' },
      selectShell: async () => ({
        kind: 'bash',
        prepareCommand: () => ({
          shell: { kind: 'bash', path: '/bin/bash' },
          cwd: '/test',
          host: true,
          run: async () => ({ state: 'exited', exitCode: 0 }),
        }),
      }),
    }),
  );
  const turn = engine.send(body, model);
  const { workspace, emit } = await ready.promise;
  t.mock.timers.tick(110000);
  emit({ type: 'thinking', start: true, delta: 'progress' });
  t.mock.timers.tick(110000);
  assert.equal(cancelled, 0);
  await assert.rejects(
    workspace.command(
      { command: 'echo test', sandbox_permissions: 'require_escalated' },
      { signal: new AbortController().signal, onData() {} },
    ),
    { status: 400 },
  );
  const pending = workspace.command(
    {
      command: 'Get-Location',
      sandbox_permissions: 'require_escalated',
      justification: '需要访问宿主',
    },
    { signal: new AbortController().signal, onData() {} },
  );
  t.mock.timers.tick(600000);
  assert.equal(cancelled, 0);
  engine.decideCommand({
    chatId: body.chatId,
    turnId: body.id,
    id: turn.commands[0].id,
    allow: true,
  });
  await pending;
  t.mock.timers.tick(119999);
  assert.equal(cancelled, 0);
  t.mock.timers.tick(1);
  assert.equal(cancelled, 1);
  await engine.close();
  assert.equal(turn.status, 'failed');
  assert.match(turn.error, /无进展/);
});

test('atomic chat turns deduplicate, enforce revisions and ignore a stale cancellation', async (t) => {
  const store = new ChatStore(':memory:');
  t.after(() => store.close());
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let count = 0;
  const engine = new Conversations(
    store,
    async () => ({
      async run() {
        count++;
        started.resolve();
        return release.promise;
      },
      async cancel() {
        release.resolve({ status: 'cancelled' });
      },
      async close() {},
    }),
    () => {},
  );
  const body = message();
  engine.send(body, model);
  await started.promise;
  engine.send(body, model);
  assert.throws(() => engine.send({ ...body, input: 'different' }, model), /编号/);
  assert.throws(() => engine.send({ ...body, id: crypto.randomUUID() }, model), /生成/);
  assert.equal((await engine.cancel(body.chatId, body.id)).status, 'cancelled');
  assert.throws(() => engine.send({ ...body, id: crypto.randomUUID() }, model), /更新/);
  const next = { ...body, id: crypto.randomUUID(), version: 1 };
  engine.send(next, model);
  await engine.cancel(body.chatId, body.id);
  assert.equal(count, 2);
  await engine.close();
  assert.equal(store.history(body.chatId).turns.length, 2);
});

test('database excludes another writer, preserves partial text and never replays interrupted messages', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cw-'));
  const file = join(root, 'chat.sqlite');
  const store = new ChatStore(file);
  const { id, chatId, input } = message();
  store.save(
    { id: chatId, title: input, updated: 1, version: 1, model, running: true },
    {
      id,
      chatId,
      input,
      commands: [
        { state: 'completed' },
        { state: 'waiting', shell: { kind: 'bash', path: 'fixture/bash.exe' } },
      ],
      answer: 'partial',
      created: 1,
      omitted: 0,
      status: 'running',
      error: null,
      usage: null,
    },
  );
  assert.throws(() => new ChatStore(file), /locked/);
  store.close();
  const first = new ChatStore(file);
  const recovered = first.history(chatId);
  first.close();
  const restarted = new ChatStore(file);
  assert.deepEqual(restarted.history(chatId), recovered);
  t.after(() => restarted.close());
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(restarted.list()[0].running, false);
  assert.equal(restarted.findTurn(id).status, 'interrupted');
  assert.equal(restarted.findTurn(id).answer, 'partial');
  const [completed, pending] = restarted.findTurn(id).commands;
  assert.equal(completed.shell, undefined);
  assert.equal(pending.state, 'interrupted');
  assert.deepEqual(pending.shell, { kind: 'bash', path: 'fixture/bash.exe' });
  let seen;
  const engine = new Conversations(
    restarted,
    async (_, history) => {
      seen = history;
      throw new Error('sensitive');
    },
    () => {},
  );
  const next = { ...message(), chatId, version: 1 };
  engine.send(next, model);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(seen, []);
  assert.equal(restarted.findTurn(next.id).status, 'failed');
  assert.doesNotMatch(JSON.stringify(restarted.history(chatId)), /sensitive/);
});

test('a service restart preserves a stopped recovery and flags its outstanding files for review', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cw-recovery-'));
  const file = join(root, 'chat.sqlite');
  const { id, chatId, input } = message();
  const recovery = {
    id: crypto.randomUUID(),
    mode: 'checkpoint',
    state: 'running',
    completed: ['first.txt'],
    pending: ['second.txt'],
  };
  const store = new ChatStore(file);
  store.save(
    { id: chatId, title: input, updated: 1, version: 1, model, running: false },
    {
      id,
      chatId,
      input,
      answer: 'conversation stays',
      created: 1,
      omitted: 0,
      status: 'completed',
      error: null,
      usage: null,
    },
  );
  store.saveRecovery(id, recovery);
  store.close();
  const restarted = new ChatStore(file);
  t.after(() => {
    restarted.close();
    rmSync(root, { recursive: true, force: true });
  });
  const [turn] = restarted.history(chatId).turns;
  assert.equal(turn.answer, 'conversation stays');
  assert.equal(turn.status, 'completed');
  const [{ state, completed, pending, error }] = turn.recoveries;
  assert.equal(state, 'interrupted');
  assert.deepEqual(completed, ['first.txt']);
  assert.deepEqual(pending, ['second.txt']);
  assert.match(error, /核对/);
});

test('T369 simultaneous limits stay stopped across partial approval and reject stale offers', async (t) => {
  const store = new ChatStore(':memory:');
  t.after(() => store.close());
  const input = message();
  const chat = { id: input.chatId, version: 1, title: 'test', model, updated: 1, running: false };
  const turn = {
    ...input,
    answer: '',
    created: 1,
    omitted: 0,
    usage: null,
    status: 'failed',
    error: '额度不足',
    handoff: '待验证',
    requests: 20,
    maxRequests: 20,
    executedMs: 5000,
    seconds: 5,
    quota: {
      offer: crypto.randomUUID(),
      log: [],
      lines: [
        { kind: 'requests', limit: 20, used: 20, reserved: 0, required: 1 },
        { kind: 'seconds', limit: 5000, used: 5000, reserved: 0, required: 1 },
        {
          kind: 'amount',
          currency: 'USD',
          limit: 2000000000,
          used: 1900000000,
          reserved: 100000000,
          required: 1,
        },
      ],
    },
  };
  store.save(chat, turn);
  let calls = 0;
  const engine = new Conversations(
    store,
    async () => {
      calls++;
      return {
        async run() {
          return { status: 'completed', text: 'done' };
        },
        async close() {},
        async cancel() {},
      };
    },
    () => {},
  );
  const data = {
    chatId: chat.id,
    turnId: turn.id,
    offer: turn.quota.offer,
    change: { kind: 'amount', add: 1000000000 },
  };
  const first = engine.decideQuota(data, model);
  assert.equal(first.quota.lines[2].limit, 3000000000);
  assert.equal(first.quota.lines[2].reserved, 100000000);
  assert.throws(() => engine.decideQuota(data, model), /失效/);
  const second = engine.decideQuota(
    { ...data, offer: first.quota.offer, change: { kind: 'seconds', add: null } },
    model,
  );
  assert.equal(calls, 0);
  const last = { ...data, offer: second.quota.offer, change: { kind: 'requests', add: 5 } };
  assert.throws(() => engine.decideQuota(last, model), /上界/);
  assert.equal(calls, 0);
  const ended = engine.decideQuota({ ...last, change: 'end' });
  assert.equal(ended.quota.log.length, 3);
  assert.equal(ended.quota.offer, undefined);
  await engine.close();
});

test('T359/T365 execution time excludes user wait and prevents later dispatch', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const store = new ChatStore(':memory:');
  t.after(() => store.close());
  store.setLimit({ scope: 'global', revision: 0, replyMinutes: 15 });
  store.setLimit({ scope: 'global', revision: 1, seconds: 10 });
  const ready = Promise.withResolvers(),
    end = Promise.withResolvers(),
    finished = Promise.withResolvers();
  let cancellations = 0;
  const engine = new Conversations(
    store,
    async (_key, _history, _discussion, _task, ctx) => ({
      async run() {
        ready.resolve(ctx);
        return end.promise;
      },
      async cancel() {
        cancellations++;
        end.resolve({ status: 'cancelled' });
      },
      async close() {
        finished.resolve();
      },
    }),
    () => {},
  );
  const input = message();
  const turn = engine.send(input, model);
  const ctx = await ready.promise;
  t.mock.timers.tick(4000);
  const reply = ctx.ask(
    [{ id: 'name', title: '署名', choices: [] }],
    new AbortController().signal,
    async () => {},
  );
  t.mock.timers.tick(600000);
  assert.equal(cancellations, 0);
  assert.equal(turn.executedMs, 4000);
  await engine.replyQuestion({
    chatId: input.chatId,
    turnId: input.id,
    id: turn.questions[0].id,
    response: { message: '小张' },
  });
  await reply;
  t.mock.timers.tick(5999);
  assert.equal(cancellations, 0);
  t.mock.timers.tick(1);
  await finished.promise;
  assert.equal(cancellations, 1);
  assert.equal(ctx.budget.reserve(), false);
  assert.equal(turn.executedMs, 10000);
  assert.equal(turn.requests, 0);
  assert.match(turn.error, /执行时长/);
  const decision = {
    chatId: turn.chatId,
    turnId: turn.id,
    offer: turn.quota.offer,
    change: { kind: 'seconds', add: 15000 },
  };
  t.mock.timers.tick(600000);
  const next = engine.decideQuota(decision, model);
  assert.equal(next.executedMs, 10000);
  assert.equal(next.seconds, 25);
  assert.equal(next.requests, 0);
  assert.throws(() => engine.decideQuota(decision, model), /失效/);
  await engine.close();
});

for (const minutes of [5, 8]) {
  test(`T359/T361/T366 wait ${minutes} minutes, retain handoff and start a fresh Pi session`, async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
    const store = new ChatStore(':memory:');
    t.after(() => store.close());
    if (minutes !== 5) store.setLimit({ scope: 'global', revision: 0, replyMinutes: minutes });
    const ready = Promise.withResolvers(),
      closed = Promise.withResolvers();
    let opens = 0,
      stops = 0;
    const engine = new Conversations(
      store,
      async (_key, history, _discussion, _task, ctx) => {
        opens++;
        return {
          async run(input, emit) {
            if (opens > 1) {
              ready.resolve({ input, history });
              return { status: 'completed', text: 'ok' };
            }
            emit({ type: 'text', delta: '进展标记' });
            emit({ type: 'request', purpose: 'chat' });
            await ctx.ask(
              [{ id: 'texture', title: '贴图问题', choices: [{ id: 'a', label: '纹理甲' }] }],
              new AbortController().signal,
              async () => {},
            );
            throw new Error('must not manufacture an answer');
          },
          async cancel() {
            stops++;
          },
          async close() {
            closed.resolve();
          },
        };
      },
      () => {},
    );
    const body = message();
    const turn = engine.send(body, model);
    await new Promise((resolve) => setImmediate(resolve));
    const question = turn.questions[0];
    assert.equal(question.deadline - question.askedAt, minutes * 60000);
    store.setLimit({ scope: 'global', revision: minutes === 5 ? 0 : 1, replyMinutes: 2 });
    t.mock.timers.tick(120000);
    assert.equal(stops, 0);
    t.mock.timers.tick(minutes * 60000 - 121000);
    assert.equal(store.history(body.chatId).chat.awaitingReply, true);
    t.mock.timers.tick(1000);
    await closed.promise;
    t.mock.timers.tick(1000);
    assert.equal(stops, 1);
    assert.equal(turn.status, 'paused');
    assert.equal(turn.requests, 1);
    assert.equal(turn.executedMs, 0);
    assert.equal(question.waitedMs, minutes * 60000);
    assert.equal(question.response, undefined);
    assert.match(turn.handoff, /贴图问题/);
    assert.equal(store.history(body.chatId).chat.running, false);
    await assert.rejects(
      engine.replyQuestion({
        chatId: body.chatId,
        turnId: body.id,
        id: question.id,
        response: { message: '旧答案' },
      }),
      { status: 409 },
    );
    engine.send({ ...body, version: 1, id: crypto.randomUUID(), input: '纹理甲' }, model);
    const next = await ready.promise;
    assert.equal(next.input, '纹理甲');
    assert.match(JSON.stringify(next.history), /进展标记.*贴图问题.*纹理甲/);
    assert.equal(opens, 2);
    await engine.close();
  });
}

for (const [name, user, agent, task, expected, source] of [
  ['silent', undefined, undefined, undefined, undefined, undefined],
  ['user', 480, undefined, 720, 480, 'project'],
  ['shorter', 480, 180, 720, 180, 'agent'],
  ['longer', 480, 1200, 720, 480, 'project'],
  ['task first', 480, undefined, 120, 480, 'project'],
])
  test(`B3 T365 T385–387 silent command and independent deadlines: ${name}`, async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
    const store = new ChatStore(':memory:');
    t.after(() => store.close());
    const projectId = crypto.randomUUID();
    const permission = name === 'user' ? 'workspace-write' : 'read-only';
    store.findProject = () => ({ id: projectId, defaultPermission: permission });
    if (user)
      store.setLimit({ scope: 'project', id: projectId, revision: 0, commandSeconds: user });
    if (task) store.setLimit({ scope: 'global', revision: 0, seconds: task });
    const start = Promise.withResolvers(),
      end = Promise.withResolvers(),
      closed = Promise.withResolvers();
    let cancelled = 0,
      launches = 0;
    const engine = new Conversations(
      store,
      async (_key, _history, _discussion, work) => ({
        async run() {
          await work.workspace.command(
            { command: 'build', timeout: agent },
            { signal: new AbortController().signal, onData() {} },
          );
          return { status: 'completed', text: 'done' };
        },
        async cancel() {
          cancelled++;
          end.resolve({ state: 'cancelled' });
        },
        async close() {
          closed.resolve();
        },
      }),
      () => {},
      () => ({
        files: { checkAvailable: () => '/fixture' },
        selectShell: async () => ({
          kind: 'bash',
          prepareCommand: (request) => ({
            cwd: '/fixture',
            shell: { kind: 'bash', path: '/bin/bash' },
            async run({ onStarted, signal }) {
              launches++;
              onStarted?.();
              start.resolve({ request, signal });
              return end.promise;
            },
          }),
        }),
      }),
    );
    const turn = engine.send({ ...message(), projectId, permission }, model);
    if (name === 'user') {
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(900000);
      assert.equal(launches, 0);
      assert.equal(cancelled, 0);
      engine.decideCommand({
        chatId: turn.chatId,
        turnId: turn.id,
        id: turn.commands[0].id,
        allow: true,
      });
    }
    const { request, signal } = await start.promise;
    const [cmd] = turn.commands;
    assert.equal(request.timeout, expected);
    assert.equal(cmd.timeout, expected);
    assert.equal(cmd.timeoutSource, source);
    t.mock.timers.tick(119999);
    assert.equal(cancelled, 0);
    if (name === 'task first') {
      t.mock.timers.tick(1);
      assert.equal(cancelled, 1);
      assert.ok(signal.aborted);
    } else {
      t.mock.timers.tick(name === 'shorter' ? 60001 : 10001);
      assert.equal(cancelled, 0);
      end.resolve(name === 'shorter' ? { state: 'timed-out' } : { state: 'exited', exitCode: 0 });
    }
    await closed.promise;
    assert.equal(launches, 1);
    assert.equal(
      turn.executedMs,
      name === 'task first' ? 120000 : name === 'shorter' ? 180000 : 130000,
    );
    assert.equal(turn.status, name === 'task first' ? 'failed' : 'completed');
    if (name === 'shorter') assert.equal(cmd.state, 'timed-out');
  });

test('B4 T363 T393 simultaneous read-only jobs count once and stop independently while asking', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const store = new ChatStore(':memory:');
  t.after(() => store.close());
  const projectId = crypto.randomUUID();
  store.findProject = () => ({ id: projectId, defaultPermission: 'read-only' });
  store.setLimit({ scope: 'global', revision: 0, seconds: 30 });
  const live = [],
    ready = Promise.withResolvers(),
    closed = Promise.withResolvers();
  const engine = new Conversations(
    store,
    async (_key, _history, _discussion, work, ctx) => ({
      async run() {
        for (let i = 0; i < 2; i++)
          await work.workspace.command(
            { command: 'test', background: true },
            { signal: new AbortController().signal, onData() {} },
          );
        ready.resolve();
        await ctx.ask(
          [{ id: 'name', title: 'name', choices: [] }],
          new AbortController().signal,
          async () => {},
        );
        return { status: 'completed', text: 'done' };
      },
      async cancel() {},
      async close() {
        closed.resolve();
      },
    }),
    () => {},
    () => ({
      files: { checkAvailable: () => '/fixture' },
      selectShell: async () => ({
        kind: 'bash',
        backgroundCommands: true,
        prepareCommand: () => ({
          cwd: '/fixture',
          shell: { kind: 'bash', path: '/bin/bash' },
          async run({ signal, onStarted }) {
            const done = Promise.withResolvers();
            live.push({ done, signal });
            onStarted();
            return done.promise;
          },
        }),
      }),
    }),
  );
  const turn = engine.send({ ...message(), projectId, permission: 'read-only' }, model);
  await ready.promise;
  assert.equal(live.length, 2);
  t.mock.timers.tick(5000);
  const ref = { chatId: turn.chatId, turnId: turn.id };
  engine.controlCommand({ ...ref, id: turn.commands[0].id, action: 'stop' });
  assert.ok(live[0].signal.aborted);
  assert.ok(!live[1].signal.aborted);
  live[0].done.resolve({ state: 'cancelled', exitCode: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(7000);
  live[1].done.resolve({ state: 'exited', exitCode: 0 });
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(60000);
  assert.equal(turn.executedMs, 12000);
  assert.equal(turn.commands[1].state, 'completed');
  await engine.replyQuestion({ ...ref, id: turn.questions[0].id, response: { message: 'ok' } });
  await closed.promise;
  assert.equal(turn.executedMs, 12000);
  assert.equal(turn.status, 'completed');
});
