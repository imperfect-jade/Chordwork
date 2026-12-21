import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ChatClient, resolveLimit } from '@chordwork/client';
import { ChatApi } from '../apps/server/dist/chat-api.js';
import { createLocalServer } from '../apps/server/dist/server.js';
import { modelServer, setupModel } from './support/model.mjs';
import { liveShell, projectApi } from './support/project-api.mjs';
import { projectTemp } from './support/project-temp.mjs';

async function serve(path = ':memory:', initial) {
  const api = initial ? new ChatApi(path, initial) : projectApi(path);
  const server = createLocalServer(api);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const cli = new ChatClient(origin, api.cliToken);
  const token = await new ChatClient(origin).pair(await cli.pairingCode());
  const web = new ChatClient(origin, token);
  return {
    api,
    web,
    cli,
    origin,
    async close() {
      server.close();
      server.closeAllConnections();
      await api.close();
    },
  };
}

function setupSmallWindow(client, mock, previous) {
  const { model, contextWindow, maxTokens } = mock.config;
  return setupModel(client, mock, previous, [{ model, contextWindow, maxTokens }]);
}

function message(model, chatId = crypto.randomUUID(), version = 0) {
  return {
    chatId,
    version,
    id: crypto.randomUUID(),
    modelKey: model.key,
    input: version ? '继续' : '你好，测试多轮',
  };
}

async function collect(client, input, send) {
  const events = [];
  for await (const event of client.events(AbortSignal.timeout(10000))) {
    if (event.type === 'ready') await send();
    if (event.type === 'turn' && event.turn.id === input.id) {
      events.push(event.turn);
      if (event.turn.status !== 'running') return events;
    }
  }
}

test('event heartbeat stops when shutdown ends the response before close arrives', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const api = new ChatApi(':memory:');
  const writes = [];
  const stream = Object.assign(new EventEmitter(), {
    writeHead() {},
    write(line) {
      writes.push(line);
    },
    end() {
      this.writableEnded = true;
    },
  });
  api.handle(
    { method: 'GET', headers: { authorization: `Bearer ${api.cliToken}` } },
    stream,
    '/v1/events',
  );
  t.mock.timers.tick(15000);
  assert.deepEqual(writes, ['{"type":"ready"}\n', '\n']);
  await api.close();
  assert.equal(stream.writableEnded, true);
  t.mock.timers.tick(15000);
  stream.emit('close');
  assert.equal(writes.length, 2);
});

test('private endpoints need a token, pairing is one-use and endpoints are validated', async (t) => {
  const { web, cli, origin, close } = await serve();
  t.after(close);
  const guest = new ChatClient(origin);
  await assert.rejects(guest.index(), { status: 401 });
  await assert.rejects(web.pairingCode(), { status: 404 });
  const code = await cli.pairingCode();
  await guest.pair(code);
  await assert.rejects(guest.pair(code), { status: 403 });
  await assert.rejects(
    setupModel(web, {
      config: { baseUrl: 'http://example.invalid', model: 'test', apiKey: 'secret' },
    }),
    { status: 400 },
  );
  await assert.rejects(web.send({}), { status: 400 });
  assert.equal(
    (await fetch(`${origin}/v1/events`, { headers: { Origin: 'https://example.org' } })).status,
    403,
  );
});

test('C5 paired clients cannot register a temporary model through the retired route', async (t) => {
  const app = await serve();
  const mock = await modelServer(() => ({ parts: ['unexpected'] }));
  t.after(async () => {
    mock.close();
    await app.close();
  });
  const guest = new ChatClient(app.origin);
  const token = await guest.pair(await app.cli.pairingCode());
  const { baseUrl, model, apiKey } = mock.config;
  const payload = {
    label: 'fixture',
    baseUrl,
    models: [model],
    apiKey,
    billing: 'metered',
    tokenField: 'auto',
    remember: false,
  };
  await assert.rejects(guest.saveService(payload), { status: 401 });
  const response = await fetch(`${app.origin}/v1/models`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ baseUrl, model, apiKey }),
  });
  assert.equal(response.status, 404);
  assert.deepEqual(await app.web.services(), []);
  assert.deepEqual((await app.cli.index()).models, []);
  assert.equal(mock.requests.length, 0);
});

test('C5 startup connection resumes its own history but cannot adopt a temporary chat with the same key', async (t) => {
  const root = projectTemp('cw-startup-');
  const path = join(root, 'chat.sqlite');
  const mock = await modelServer(() => ({ parts: ['ok'] }));
  const { baseUrl, model, apiKey } = mock.config;
  const initial = { baseUrl, model, apiKey };
  let app = await serve(path, initial);
  t.after(async () => {
    await app.close();
    mock.close();
    rmSync(root, { recursive: true, force: true });
  });
  const startup = (await app.cli.index()).models.find((m) => m.name === model);
  const first = message(startup);
  await collect(app.web, first, () => app.cli.send(first));
  const original = await app.cli.history(first.chatId);
  await app.close();

  // The retired route used the same endpoint/model key as the startup environment.
  const { ChatStore } = await import('@chordwork/adapters');
  const store = new ChatStore(path);
  const chatId = crypto.randomUUID();
  try {
    store.save(
      {
        ...original.chat,
        id: chatId,
        model: { ...startup, label: '临时连接', service: crypto.randomUUID() },
      },
      { ...original.turns[0], id: crypto.randomUUID(), chatId },
    );
  } finally {
    store.close();
  }
  app = await serve(path, initial);
  const next = message(startup, first.chatId, 1);
  await collect(app.cli, next, () => app.web.send(next));
  await assert.rejects(app.cli.send(message(startup, chatId, 1)), { status: 409 });
  assert.equal((await app.web.history(chatId)).turns.length, 1);
  assert.equal(mock.requests.length, 2);
});

test('web and CLI stream the same turn, restart restores message roles without credentials or replays', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cw-api-'));
  const file = join(root, 'chat.sqlite');
  const mock = await modelServer(() => ({ parts: ['一', '二', '三'], delay: 95 }));
  let service = await serve(file);
  t.after(async () => {
    mock.close();
    await service.close();
    rmSync(root, { force: true, recursive: true });
  });
  const model = await setupModel(service.web, mock);
  const profile = (await service.cli.services()).find((s) => s.id === model.service);
  assert.equal(profile.source, 'session');
  const first = message(model);
  const events = await collect(service.cli, first, () => service.web.send(first));
  assert.ok(events.some((turn) => turn.answer.length > 0 && turn.answer.length < 3));
  assert.equal(events.at(-1).answer, '一二三');
  assert.equal(events.at(-1).usage.output, 4);
  assert.deepEqual(await service.web.send(first), events.at(-1));
  assert.equal(mock.requests.length, 1);
  await service.close();
  assert.ok(!readFileSync(file).includes(mock.config.apiKey));
  service = await serve(file);
  const next = message(model, first.chatId, 1);
  await assert.rejects(service.cli.send(next), { status: 409 });
  assert.equal((await service.cli.history(first.chatId)).turns.length, 1);
  const original = (await service.cli.services()).find((s) => s.id === profile.id);
  assert.deepEqual(original, { ...profile, hasKey: false });
  assert.equal(mock.requests.length, 1);
  const other = await setupModel(service.cli, {
    config: { ...mock.config, apiKey: 'another-key' },
  });
  assert.notEqual(other.key, model.key);
  await assert.rejects(service.cli.send(next), { status: 409 });
  await assert.rejects(service.cli.send({ ...next, modelKey: other.key }), { status: 409 });
  assert.equal(mock.requests.length, 1);
  const restored = await setupModel(service.cli, mock, original);
  assert.deepEqual(restored, model);
  await assert.rejects(setupModel(service.web, mock, original), { status: 409 });
  assert.doesNotMatch(JSON.stringify(await service.web.index()), /test-key/);
  await collect(service.web, next, () => service.cli.send(next));
  assert.equal(mock.requests.length, 2);
  assert.equal(mock.requests[1].authorization, `Bearer ${mock.config.apiKey}`);
  const messages = mock.requests[1].body.messages;
  assert.deepEqual(
    messages.slice(-3).map((m) => m.role),
    ['user', 'assistant', 'user'],
  );
  assert.match(JSON.stringify(messages), /你好，测试多轮.*一二三.*继续/);
});

test('T62 conversation usage preserves reported cache misses, hits and a missing counter', async (t) => {
  const mock = await modelServer((_, i) => ({
    parts: ['reply'],
    input: 100,
    cached: [0, 80, undefined][i - 1],
  }));
  const { web, cli, close } = await serve();
  t.after(async () => {
    mock.close();
    await close();
  });
  const model = await setupModel(web, mock);
  const chatId = crypto.randomUUID();
  for (const [version, read] of [0, 80, undefined].entries()) {
    const input = message(model, chatId, version);
    const events = await collect(cli, input, () => web.send(input));
    const turn = events.at(-1);
    assert.deepEqual(turn.contextUsage, { used: 104, capacity: 32768 });
    assert.deepEqual(turn.cacheUsage, read === undefined ? undefined : { input: 100, read });
    assert.equal(turn.usage.input + turn.usage.cacheRead, 100);
  }
  const { turns } = await web.history(chatId);
  assert.deepEqual(
    turns.map((turn) => turn.cacheUsage?.read),
    [0, 80, undefined],
  );
  assert.equal(mock.requests.length, 3);
});

test('T60 native compaction resumes with the private summary and recent turns after restart', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cw-compact-'));
  const file = join(root, 'chat.sqlite');
  const mock = await modelServer((_, i) =>
    i === 8
      ? { status: 503 }
      : {
          input: i === 4 || i === 7 ? 11000 : 400,
          parts: [i === 5 ? 'private-summary-marker' : `reply-${i}`],
        },
  );
  let service = await serve(file);
  t.after(async () => {
    mock.close();
    await service.close();
    rmSync(root, { force: true, recursive: true });
  });
  mock.config.contextWindow = 12000;
  const model = await setupSmallWindow(service.web, mock);
  const [profile] = await service.web.services();
  const first = message(model);
  const inputs = ['old-full-text', 'middle-one', 'middle-two', 'recent-full-text'].map(
    (marker, version) => ({
      ...message(model, first.chatId, version),
      input: `${marker}${' recent material'.repeat(380)}`,
    }),
  );
  for (const [version, input] of inputs.entries()) {
    const turns = await collect(service.web, input, () => service.cli.send(input));
    assert.equal(turns.at(-1).status, 'completed');
    if (version < 3) {
      assert.equal(mock.requests.length, version + 1);
      assert.equal(turns.at(-1).compaction, undefined);
    } else {
      assert.deepEqual(turns.at(-1).compaction, {
        state: 'completed',
        requests: 1,
        usage: { input: 400, output: 4, cacheRead: 0, cacheWrite: 0 },
      });
      assert.equal(turns.at(-1).requests, 2);
      assert.equal(turns.at(-1).usage.input, 11400);
      assert.ok(turns.at(-1).contextUsage.used < 6500);
      assert.equal(turns.at(-1).contextUsage.capacity, 12000);
    }
  }
  assert.equal(mock.requests.length, 5);
  assert.match(JSON.stringify(mock.requests[4].body.messages), /old-full-text/);
  await service.close();
  service = await serve(file);
  assert.equal((await setupSmallWindow(service.cli, mock, profile)).key, model.key);
  const next = message(model, first.chatId, 4);
  const turns = await collect(service.cli, next, () => service.web.send(next));
  assert.equal(turns.at(-1).status, 'completed');
  assert.equal(turns.at(-1).omitted, 0);
  assert.equal(mock.requests.length, 6);
  const context = JSON.stringify(mock.requests[5].body.messages);
  assert.match(context, /private-summary-marker.*recent-full-text.*reply-4.*继续/);
  assert.doesNotMatch(context, /old-full-text/);
  const history = await service.web.history(first.chatId);
  assert.equal(history.turns.length, 5);
  assert.equal(history.turns[0].input, inputs[0].input);
  assert.doesNotMatch(JSON.stringify(history), /private-summary-marker/);

  const long = {
    ...message(model, first.chatId, 5),
    input: `more${' recent material'.repeat(320)}`,
  };
  const failed = (await collect(service.cli, long, () => service.web.send(long))).at(-1);
  assert.equal(failed.status, 'completed');
  assert.equal(failed.answer, 'reply-7');
  assert.deepEqual(failed.compaction, { state: 'failed', requests: 1, usage: null });
  assert.equal(mock.requests.length, 8);
  const afterFailure = message(model, first.chatId, 6);
  await collect(service.cli, afterFailure, () => service.web.send(afterFailure));
  assert.equal(mock.requests.length, 9);
  assert.match(JSON.stringify(mock.requests[8].body.messages), /private-summary-marker.*reply-7/);
});

test('T60 a split text turn uses one summary request and restores its complete text', async (t) => {
  const longReply = `reply-start ${'long answer '.repeat(1450)} reply-end`;
  const mock = await modelServer((_, i) => ({
    input: i === 2 ? 11000 : 400,
    parts: [i === 2 ? longReply : i === 3 ? 'split-summary' : 'reply'],
  }));
  const { web, close } = await serve();
  t.after(async () => {
    mock.close();
    await close();
  });
  mock.config.contextWindow = 12000;
  const model = await setupSmallWindow(web, mock);
  const first = { ...message(model), input: 'old-request-marker' };
  await collect(web, first, () => web.send(first));
  const second = { ...message(model, first.chatId, 1), input: 'retained-question-marker' };
  const [result] = (await collect(web, second, () => web.send(second))).slice(-1);
  assert.equal(result.status, 'completed');
  assert.equal(result.answer, longReply);
  assert.equal(result.compaction.state, 'completed');
  assert.equal(result.compaction.requests, 1);
  assert.equal(mock.requests.length, 3);
  assert.match(
    JSON.stringify(mock.requests[2].body.messages),
    /old-request-marker.*retained-question-marker/,
  );
  const next = message(model, first.chatId, 2);
  await collect(web, next, () => web.send(next));
  const context = JSON.stringify(mock.requests[3].body.messages);
  assert.match(context, /split-summary.*retained-question-marker.*reply-start.*reply-end/);
  assert.doesNotMatch(context, /old-request-marker/);
});

test('C0 C6 task and answer survive compaction, conflict and restart but not project replacement', async (t) => {
  const acceptance = ['only PNG', 'only JPEG'];
  const root = projectTemp('cw-current-task-');
  mkdirSync(join(root, 'data'));
  const path = join(root, 'data', 'chat.sqlite');
  const mock = await modelServer((body) => {
    const last = body.messages.at(-1);
    if (last.role === 'tool' && JSON.stringify(last.content).includes('answer-marker'))
      return { tool: 'update_task', args: { action: 'conflict', revision: 2, acceptance } };
    if (last.role === 'tool') return { parts: ['updated'] };
    const input =
      typeof last.content === 'string' ? last.content : last.content.map((p) => p.text).join('');
    if (input.startsWith('render-private'))
      return {
        tool: 'update_task',
        args: {
          action: 'create',
          revision: 0,
          goal: 'render-private',
          constraints: ['old-limit'],
          acceptance,
        },
      };
    if (input === 'ask-before-export')
      return {
        tool: 'ask_user',
        args: { questions: [{ id: 'name', title: '署名', choices: [] }] },
      };
    if (input === 'new-limit')
      return {
        tool: 'update_task',
        args: { action: 'amend', revision: 1, constraints: ['new-limit'], replace: 'old-limit' },
      };
    if (input.startsWith('compact-now')) return { input: 16000, parts: ['ok'] };
    if (input.includes('<conversation>')) return { parts: ['private-summary'] };
    return { parts: ['reply'] };
  });
  let app = await serve(path);
  t.after(async () => {
    mock.close();
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });
  mock.config.contextWindow = 18500;
  const model = await setupSmallWindow(app.web, mock);
  const project = await app.web.createProject({
    id: crypto.randomUUID(),
    name: 'task',
    root: join(root, 'src'),
    createFolder: true,
    defaultPermission: 'read-only',
  });
  const chatId = crypto.randomUUID();
  let version = 0;
  async function send(input, bindingVersion = 0) {
    const turn = {
      ...message(model, chatId, version++),
      input,
      projectId: project.id,
      permission: 'read-only',
      bindingVersion,
    };
    const last = (await collect(app.cli, turn, () => app.web.send(turn))).at(-1);
    assert.equal(last.status, 'completed', last.error);
    return last;
  }
  const initial = (await send('render-private old-limit only PNG, only JPEG')).taskUpdates.at(-1);
  const amended = (await send('new-limit')).taskUpdates.at(-1);
  assert.equal(amended.id, initial.id);
  assert.equal(amended.revision, 2);
  assert.deepEqual(
    amended.constraints.map((c) => c.text),
    ['new-limit'],
  );
  const filler = ' context'.repeat(950);
  await send(`first${filler}`);
  await send(`second${filler}`);
  const compacted = await send(`compact-now${filler}`);
  assert.equal(compacted.compaction?.state, 'completed');
  assert.equal(compacted.compaction.requests, 1);
  const ask = {
    ...message(model, chatId, version++),
    projectId: project.id,
    permission: 'read-only',
    input: 'ask-before-export',
  };
  let reply;
  for await (const event of app.cli.events(AbortSignal.timeout(10000))) {
    if (event.type === 'ready') await app.web.send(ask);
    if (event.type !== 'turn' || event.turn.id !== ask.id) continue;
    const question = event.turn.questions?.[0];
    if (question && !reply) {
      reply = {
        chatId,
        turnId: ask.id,
        id: question.id,
        response: { answers: [{ id: 'name', ids: [], text: 'answer-marker' }] },
      };
      await app.cli.replyQuestion(reply);
    }
    if (event.turn.status !== 'running') {
      assert.equal(event.turn.status, 'paused');
      assert.equal(event.turn.loop.state, 'conflict');
      break;
    }
  }
  assert.ok(reply);
  const amount = { currency: 'USD', nano: 2000000000 };
  await app.cli.setLimit({ scope: 'global', revision: 0, amount });
  await app.web.setLimit({ scope: 'project', id: project.id, revision: 0, seconds: 300 });
  await app.cli.setLimit({ scope: 'chat', id: chatId, revision: 0, requests: 4 });
  const limits = (await app.web.index()).limits;
  const before = await app.cli.history(chatId);
  const count = mock.requests.length;
  await app.close();
  app = await serve(path);
  assert.deepEqual(await app.web.history(chatId), before);
  for (const client of [app.web, app.cli]) {
    const book = (await client.index()).limits;
    assert.deepEqual(book, limits);
    for (const [field, source, value] of [
      ['requests', 'chat', 4],
      ['seconds', 'project', 300],
      ['amount', 'global', amount],
    ]) {
      assert.deepEqual(resolveLimit(book, field, project.id, chatId), { source, value });
    }
  }
  await app.web.setLimit({ scope: 'global', revision: 1, amount: null });
  const restored = await setupSmallWindow(app.cli, mock, (await app.cli.services())[0]);
  assert.equal(restored.key, model.key);
  assert.equal(mock.requests.length, count);
  await assert.rejects(app.web.replyQuestion(reply), { status: 409 });
  const guidance = { chatId, turnId: ask.id, input: 'use PNG' };
  for await (const event of app.web.events(AbortSignal.timeout(10000))) {
    if (event.type === 'ready') await app.cli.guide(guidance);
    if (event.type !== 'turn' || event.turn.continuedFrom !== ask.id || event.chat.running)
      continue;
    assert.equal(event.turn.status, 'completed');
    break;
  }
  await assert.rejects(app.web.guide(guidance), { status: 409 });
  assert.equal(mock.requests.length, count + 1);
  assert.match(JSON.stringify(mock.requests.at(-1).body.messages), /answer-marker/);
  version = (await app.cli.history(chatId)).chat.version;
  await send('continue');
  const resumed = JSON.stringify(mock.requests.at(-1).body.messages);
  assert.match(resumed, /private-summary/);
  assert.match(resumed, /render-private/);
  assert.match(resumed, /new-limit/);
  const taskMessage = mock.requests
    .at(-1)
    .body.messages.find((m) =>
      JSON.stringify(m.content).includes('Task state and unverified turns'),
    );
  assert.ok(taskMessage);
  const context = JSON.stringify(taskMessage.content);
  assert.match(context, /new-limit/);
  assert.doesNotMatch(context, /old-limit/);
  const replacement = { projectId: project.id, root: join(root, 'new'), bindingVersion: 0 };
  mkdirSync(replacement.root);
  const preview = await app.cli.previewRebind(replacement);
  assert.equal(preview.sameDirectory, false);
  await app.cli.rebindProject(replacement, preview.confirmation);
  assert.equal((await app.web.history(chatId)).chat.taskRevision, undefined);
  await app.web.setPermission({ chatId, mode: 'read-only', bindingVersion: 1 });
  await send('fresh project', 1);
  assert.doesNotMatch(
    JSON.stringify(mock.requests.at(-1).body.messages),
    /render-private|private-summary|old-limit|new-limit|answer-marker/,
  );
  assert.equal(mock.requests.length, count + 3);
});

test('T26/T64 file compaction obeys the request limit and is isolated by access and directory identity', async (t) => {
  const root = projectTemp('cw-compact-files-');
  let summaries = 0;
  const mock = await modelServer((body) => {
    const last = body.messages.at(-1);
    if (last.role === 'tool') {
      if (JSON.stringify(last.content).includes('raw-file-private'))
        return {
          tool: 'update_task',
          args: { action: 'create', revision: 0, goal: 'fixture-goal-private' },
        };
      return { parts: ['file-answer-private'] };
    }
    const input =
      typeof last.content === 'string'
        ? last.content
        : last.content.map((part) => part.text).join('');
    if (input === 'read the fixture for fixture-goal-private')
      return { tool: 'read', args: { path: 'fixture.txt' } };
    if (input.startsWith('budget-exhausted') || input.startsWith('compact-now'))
      return { input: 16000, parts: ['finished-reply'] };
    if (input.includes('<conversation>'))
      return { parts: [++summaries === 1 ? 'file-summary-private' : 'rebuilt-summary'] };
    return { parts: ['reply'] };
  });
  mkdirSync(join(root, 'data'));
  const dbPath = join(root, 'data', 'chat.sqlite');
  let { web, cli, close } = await serve(dbPath);
  t.after(async () => {
    mock.close();
    await close();
    rmSync(root, { force: true, recursive: true });
  });
  // Leave room for the tool table and output while testing post-response compaction.
  mock.config.contextWindow = 18500;
  const model = await setupSmallWindow(web, mock);
  const dir = join(root, 'project');
  const project = await web.createProject({
    id: crypto.randomUUID(),
    name: 'project',
    root: dir,
    createFolder: true,
    defaultPermission: 'read-only',
  });
  writeFileSync(join(dir, 'AGENTS.md'), 'rules-before-change');
  writeFileSync(join(dir, 'fixture.txt'), 'raw-file-private');
  const chatId = crypto.randomUUID();
  let version = 0;
  async function send(input, permission = 'read-only', bindingVersion = 0, maxRequests) {
    const turn = {
      ...message(model, chatId, version++),
      input,
      projectId: project.id,
      permission,
      bindingVersion,
      maxRequests,
    };
    const events = await collect(cli, turn, () => web.send(turn));
    assert.equal(events.at(-1).status, 'completed', events.at(-1).error);
    return events.at(-1);
  }
  const first = await send('read the fixture for fixture-goal-private');
  assert.deepEqual(first.taskUpdates[0].goal, { text: 'fixture-goal-private', turn: 1 });
  assert.equal(first.requests, 3);
  assert.equal(mock.requests.length, 3);
  assert.equal(first.compaction, undefined);
  await close();
  ({ web, cli, close } = await serve(dbPath));
  await setupSmallWindow(cli, mock, (await cli.services())[0]);
  if (!liveShell) assert.equal(first.shellNotice, '测试环境未启用前台命令');
  assert.match(JSON.stringify(mock.requests[1].body.messages), /raw-file-private/);
  const filler = ' project context'.repeat(475);
  await send(`first${filler}`);
  await send(`second${filler}`);
  const blocked = await send(`budget-exhausted${filler}`, 'read-only', 0, 1);
  assert.deepEqual(blocked.compaction, { state: 'failed', requests: 0, usage: null });
  assert.equal(blocked.answer, 'finished-reply');
  assert.equal(mock.requests.length, 6);

  const compacted = await send(`compact-now${filler}`);
  assert.equal(compacted.compaction.state, 'completed');
  assert.equal(compacted.compaction.requests, 1);
  assert.equal(mock.requests.length, 8);
  const summaryRequest = JSON.stringify(mock.requests.at(-1).body.messages);
  assert.match(summaryRequest, /<conversation>/);
  assert.doesNotMatch(summaryRequest, /Task state and unverified turns/);
  await send('same directory');
  const resumed = mock.requests.at(-1).body.messages;
  assert.match(JSON.stringify(resumed), /file-summary-private/);
  const context = resumed.find((m) =>
    JSON.stringify(m.content).includes('Task state and unverified turns'),
  );
  assert.match(JSON.stringify(context.content), /fixture-goal-private/);
  assert.doesNotMatch(JSON.stringify(resumed), /raw-file-private/);

  await cli.setPermission({ chatId, mode: 'none' });
  await send('without file access', 'none');
  assert.doesNotMatch(
    JSON.stringify(mock.requests.at(-1).body),
    /raw-file-private|file-answer-private|file-summary-private|fixture-goal-private|rules-before-change/,
  );
  assert.deepEqual(
    mock.requests.at(-1).body.tools.map((t) => t.function.name),
    ['ask_user'],
  );

  const moved = join(root, 'moved-project');
  renameSync(dir, moved);
  const move = { projectId: project.id, root: moved, bindingVersion: 0 };
  const movePreview = await cli.previewRebind(move);
  assert.equal(movePreview.sameDirectory, true);
  await cli.rebindProject(move, movePreview.confirmation);
  await cli.setPermission({ chatId, mode: 'read-only', bindingVersion: 1 });
  await send('continued after moving', 'read-only', 1);
  assert.match(JSON.stringify(mock.requests.at(-1).body.messages), /file-summary-private/);

  writeFileSync(join(moved, 'AGENTS.md'), 'rules-after-change');
  await send('continue under updated rules', 'read-only', 1);
  const updated = JSON.stringify(mock.requests.at(-1).body.messages);
  assert.match(updated, /rules-after-change/);
  assert.doesNotMatch(updated, /file-summary-private|rules-before-change/);
  mkdirSync(dir);
  const replacement = { projectId: project.id, root: dir, bindingVersion: 1 };
  const preview = await web.previewRebind(replacement);
  assert.equal(preview.sameDirectory, false);
  await web.rebindProject(replacement, preview.confirmation);
  assert.equal((await web.history(chatId)).chat.taskRevision, undefined);
  await cli.setPermission({ chatId, mode: 'read-only', bindingVersion: 2 });
  await send('continued after replacement', 'read-only', 2);
  assert.doesNotMatch(
    JSON.stringify(mock.requests.at(-1).body.messages),
    /file-summary-private|continued after moving|fixture-goal-private/,
  );
  assert.equal((await web.history(chatId)).turns[0].answer, 'file-answer-private');
  assert.equal(mock.requests.filter(({ body }) => body.messages.at(-1).role === 'tool').length, 2);
});

test('cancel from a second client preserves partial text and does not retry', async (t) => {
  const mock = await modelServer(() => ({ parts: ['开头', '结尾'], delay: 250 }));
  const { web, cli, close } = await serve();
  t.after(async () => {
    mock.close();
    await close();
  });
  const input = message(await setupModel(cli, mock));
  for await (const event of web.events(AbortSignal.timeout(10000))) {
    if (event.type === 'ready') await web.send(input);
    if (event.type === 'turn' && event.turn.answer) {
      assert.equal(event.turn.answer, '开头');
      // Simulate Windows process cleanup outlasting the ordinary request deadline.
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      const deadline = t.mock.method(AbortSignal, 'timeout', (ms) =>
        ms <= 15000
          ? AbortSignal.abort(new DOMException('cleanup pending', 'TimeoutError'))
          : timeout(ms),
      );
      const stopped = await cli.cancel(input.chatId, input.id);
      deadline.mock.restore();
      assert.equal(stopped.status, 'cancelled');
      assert.equal(stopped.answer, '开头');
      break;
    }
  }
  assert.equal(mock.requests.length, 1);
});

test('terminal sends and resumes an authenticated browser conversation with JSON or plain output', async (t) => {
  const service = await serve();
  const mock = await modelServer(() => ({ parts: ['你好', '\x1b[31m终端\x1b[0m'] }));
  const root = mkdtempSync(join(tmpdir(), 'cw-cli-'));
  t.after(async () => {
    await service.close();
    mock.close();
    rmSync(root, { recursive: true, force: true });
  });
  const port = new URL(service.origin).port;
  writeFileSync(join(root, `cli-${port}.token`), service.api.cliToken, { mode: 0o600 });
  const cli = fileURLToPath(new URL('../apps/cli/dist/main.js', import.meta.url));
  const run = (...args) =>
    promisify(execFile)(process.execPath, [cli, ...args], {
      timeout: 15000,
      env: { ...process.env, CHORDWORK_PORT: port, CHORDWORK_HOME: root },
    });
  const selected = await setupModel(service.web, mock);
  const resources = JSON.parse((await run('services', '--json')).stdout);
  assert.deepEqual(resources.host, await service.web.host());
  assert.deepEqual(resources.services, await service.web.services());
  assert.equal(resources.host.checkedAt, null);
  await assert.rejects(run('services', 'test', selected.service, mock.config.model), {
    code: 1,
  });
  assert.equal(mock.requests.length, 0);
  const first = await run('send', 'new', '第一回合', '--json');
  assert.equal(first.stderr, '');
  const { chatId } = JSON.parse(first.stdout);
  assert.equal((await service.web.history(chatId)).turns[0].input, '第一回合');
  const second = await run('send', chatId, '第二回合');
  assert.equal(second.stdout.trim(), 'Pi  你好终端');
  assert.equal(JSON.parse((await run('history', chatId, '--json')).stdout).turns.length, 2);
  assert.equal(mock.requests.length, 2);
  const script = async (...args) => JSON.parse((await run(...args, '--json')).stdout);
  const project = await script(
    'projects',
    'add',
    '图形学',
    join(root, '新 项目'),
    '--create',
    '--move',
    chatId,
  );
  assert.equal((await service.web.history(chatId)).chat.projectId, project.id);
  assert.deepEqual(await script('projects'), [project]);
  const { key } = selected;
  const discussion = await script('projects', 'discuss', project.id, '游戏开发', '--model', key);
  assert.equal((await service.web.history(discussion.id)).chat.workflow.stage, 'discussion');
  assert.equal(mock.requests.length, 2);
  const next = await script('send', 'new', '普通对话', '--project', project.id, '--model', key);
  const other = await script('send', 'new', '独立');
  assert.equal((await service.web.history(other.chatId)).chat.projectId, undefined);
  await script('projects', 'move', other.chatId, project.id);
  const group = await script('projects', 'show', project.id);
  assert.equal(group.chats.length, 4);
  assert.ok(group.chats.some((c) => c.id === next.chatId && c.projectId === project.id));
  await script('send', discussion.id, '讨论');
  assert.match(JSON.stringify(mock.requests.at(-1).body.messages), /需求讨论/);
  await assert.rejects(run('send', 'new', '误发', '--project'), { stdout: '' });
  assert.equal(mock.requests.length, 5);
});

test('T219 T220 debug rows survive restart separately, expire and never replay a failed write', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cw-trace-'));
  const path = join(dir, 'chat.db');
  const mock = await modelServer(() => ({
    parts: ['secret-marker'],
    reasoning: ['thought-marker'],
    cached: 0,
  }));
  t.after(() => {
    mock.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { api, cli, web, close } = await serve(path);
  const model = await setupModel(web, mock);
  const chat = crypto.randomUUID();
  const db = api.store.db;
  const traces = api.store.traces;
  const run = async (version) => {
    const input = { ...message(model, chat, version), input: 'prompt-marker' };
    const events = await collect(cli, input, () => web.send(input));
    const turn = events.at(-1);
    assert.equal(turn.status, 'completed');
    assert.equal(turn.usage.input, 12);
    assert.doesNotMatch(JSON.stringify(events), /cacheReported|definitions/);
    return turn.id;
  };
  let first, broken, active;
  try {
    first = await run(0);
    await web.debugSettings({ enabled: false });
    assert.equal((await cli.debugSettings()).enabled, false);
    const disabled = await run(1);
    await cli.debugSettings({ enabled: true });
    assert.equal(db.prepare('select * from traces where turn=?').get(disabled), undefined);
    const rows = db.prepare('select * from trace_rows').all();
    assert.equal(rows.length, 1);
    assert.doesNotMatch(JSON.stringify(rows), /marker|test-key|explicit-model/);
    assert.equal(JSON.parse(rows[0].data).cacheReported, true);
    db.exec(
      "CREATE TEMP TRIGGER fail_write BEFORE INSERT ON trace_rows BEGIN SELECT RAISE(FAIL,'fixture'); END",
    );
    broken = await run(2);
    assert.equal(
      db.prepare('select incomplete from traces where turn=?').get(broken).incomplete,
      1,
    );
    assert.equal(mock.requests.length, 3);
    active = disabled;
    traces.begin(active);
  } finally {
    await close();
  }
  const { ChatStore } = await import('@chordwork/adapters');
  const store = new ChatStore(path);
  try {
    const get = (id) => store.db.prepare('select * from traces where turn=?').get(id);
    assert.equal(get(active).incomplete, 1);
    assert.equal(get(first).incomplete, 0);
    const expiry = get(first).ended + 7 * 86400000;
    store.traces.prune(expiry - 1);
    assert.ok(get(first));
    store.traces.prune(expiry);
    assert.equal(get(first), undefined);
    assert.equal(store.db.prepare('select count(*) as n from trace_rows').get().n, 0);
    const running = store.traces.begin(first);
    store.traces.clear();
    assert.equal(get(active), undefined);
    assert.equal(get(broken), undefined);
    assert.equal(get(first).ended, null);
    running.finish(Date.now());
    assert.equal(store.history(chat).turns.length, 3);
  } finally {
    store.close();
  }
});

test('T218 T219 paired debug pages enforce ownership, project safe fields and retain summaries', async (t) => {
  const { cli, web, origin, close } = await serve();
  const mock = await modelServer(() => ({ parts: ['private-response'], cached: 0 }));
  t.after(async () => {
    mock.close();
    await close();
  });
  const guest = new ChatClient(origin);
  const model = await setupModel(web, mock);
  const a = message(model),
    b = message(model);
  for (const input of [a, b]) await collect(web, input, () => cli.send(input));
  const query = { chatId: a.chatId, turnId: a.id };
  await assert.rejects(guest.debugPage(query), { status: 401 });
  await assert.rejects(guest.debugSettings({ clear: true }), { status: 401 });
  await assert.rejects(web.debugPage({ ...query, turnId: b.id }), { status: 404 });
  await assert.rejects(cli.debugPage({ ...query, offset: -1 }), { status: 400 });
  assert.equal((await web.debugSettings()).recent, b.chatId);
  const { rows } = await web.debugPage(query);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].cacheReported, true);
  assert.deepEqual((await cli.debugPage({ ...query, offset: 1 })).rows, []);
  const read = async () => (await web.debugPage({ chatId: a.chatId })).turns[0];
  const turn = await read();
  assert.equal(turn.detail, 'complete');
  assert.equal(turn.requests, 1);
  assert.equal(turn.calls, 0);
  assert.equal(turn.cached, 1);
  assert.doesNotMatch(
    JSON.stringify({ turn, rows }),
    /private-response|你好|test-key|explicit-model/,
  );
  await cli.debugSettings({ clear: true });
  assert.deepEqual((await web.debugPage(query)).rows, []);
  const cleared = await read();
  assert.equal(cleared.detail, 'none');
  assert.equal(cleared.calls, undefined);
  assert.deepEqual(cleared.usage, turn.usage);
  assert.equal(mock.requests.length, 2);
});

test('T130/T315/T322–325 Pi question replies are atomic, scoped and ordered', async (t) => {
  const items = [
    {
      id: 'format',
      title: '格式',
      choices: [
        { id: 'png', label: 'PNG' },
        { id: 'jpg', label: 'JPEG' },
      ],
    },
    {
      id: 'files',
      title: '附件',
      multi: true,
      choices: [
        { id: 'a', label: 'A' },
        { id: 'b', label: 'B' },
      ],
    },
  ];
  const ask = { tool: 'ask_user', args: { questions: items } };
  const mock = await modelServer((_, n) =>
    n === 1
      ? { parts: ['先问'], calls: [ask, ask] }
      : n === 2
        ? { parts: ['解释'], ...ask }
        : { parts: ['完成'] },
  );
  const app = await serve();
  t.after(async () => {
    await app.close();
    await mock.close();
  });
  const { web, cli } = app;
  const model = await setupModel(cli, mock);
  const input = message(model);
  const answers = [
    { id: 'format', ids: [], text: 'TIFF' },
    { id: 'files', ids: ['a', 'b'], text: '保留说明' },
  ];
  let first;
  const handled = new Set();
  for await (const e of web.events(AbortSignal.timeout(15000))) {
    if (e.type === 'ready') await cli.send(input);
    if (e.type !== 'turn') continue;
    const turn = e.turn;
    if (turn.status !== 'running') {
      assert.equal(turn.status, 'completed', turn.error);
      assert.equal(turn.requests, 3);
      assert.equal(turn.questions.length, 2);
      assert.deepEqual(turn.questions[1].response.answers, answers);
      assert.equal(turn.answer.slice(0, turn.questions[1].offset), '先问解释');
      break;
    }
    const q = turn.questions?.at(-1);
    if (!q || q.response || handled.has(q.id)) continue;
    handled.add(q.id);
    const ref = { chatId: turn.chatId, turnId: turn.id, id: q.id };
    if (!first) {
      assert.equal(mock.requests.length, 1);
      first = ref;
      await cli.replyQuestion({ ...ref, response: { message: '为什么推荐？' } });
    } else {
      assert.equal(mock.requests.length, 2);
      await assert.rejects(cli.replyQuestion({ ...first, response: { answers } }));
      for (const ids of [['a'], ['png', 'jpg'], ['png', 'png']]) {
        await assert.rejects(
          web.replyQuestion({
            ...ref,
            response: { answers: [{ ...answers[0], ids }, answers[1]] },
          }),
        );
      }
      const results = await Promise.allSettled(
        [web, cli].map((c) => c.replyQuestion({ ...ref, response: { answers } })),
      );
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    }
  }
  assert.equal(mock.requests.length, 3);
  assert.equal(JSON.stringify(mock.requests[1].body.messages).split('为什么推荐？').length, 2);
  assert.match(JSON.stringify(mock.requests[2].body.messages), /保留说明/);
  const next = message(model, input.chatId, 1);
  await collect(cli, next, () => cli.send(next));
  assert.match(JSON.stringify(mock.requests.at(-1).body.messages), /为什么推荐？.*解释.*保留说明/);
});

test('T314 stopping a pending question invalidates the request without another model call', async (t) => {
  const app = await serve();
  const mock = await modelServer(() => ({
    tool: 'ask_user',
    args: { questions: [{ id: 'text', title: '署名', choices: [] }] },
  }));
  t.after(async () => {
    await app.close();
    await mock.close();
  });
  const { cli, web } = app;
  const input = message(await setupModel(cli, mock));
  for await (const e of web.events(AbortSignal.timeout(10000))) {
    if (e.type === 'ready') await cli.send(input);
    if (e.type !== 'turn' || !e.chat.awaitingReply) continue;
    const { chat, turns } = await cli.history(input.chatId);
    assert.ok(chat.awaitingReply);
    const id = turns[0].questions[0].id;
    const reply = { chatId: chat.id, turnId: input.id, id, response: { message: '取消后作答' } };
    assert.equal((await web.cancel(chat.id, input.id)).status, 'cancelled');
    await assert.rejects(cli.replyQuestion(reply));
    assert.ok(!(await cli.history(chat.id)).chat.awaitingReply);
    assert.equal(mock.requests.length, 1);
    return;
  }
  assert.fail('no pending question');
});

test('CLI attaches to a pending Web question and resumes without creating another turn', async (t) => {
  const { exchange } = await import('../apps/cli/dist/terminal.js');
  const app = await serve();
  const mock = await modelServer((_, i) =>
    i === 1
      ? { tool: 'ask_user', args: { questions: [{ id: 'name', title: '署名', choices: [] }] } }
      : { parts: ['完成'] },
  );
  t.after(async () => {
    await app.close();
    await mock.close();
  });
  const { cli, web } = app;
  const input = message(await setupModel(cli, mock));
  const lines = ['/text 小张', '/submit'];
  for await (const e of web.events(AbortSignal.timeout(10000))) {
    if (e.type === 'ready') await web.send(input);
    if (e.type !== 'turn' || !e.chat.awaitingReply) continue;
    const turn = await exchange(cli, input.chatId, '', input.modelKey, true, {
      resume: e.turn,
      read: async () => lines.shift(),
      signal: AbortSignal.timeout(8000),
    });
    assert.equal(turn.status, 'completed');
    assert.equal(turn.questions[0].response.answers[0].text, '小张');
    assert.equal((await web.history(input.chatId)).turns.length, 1);
    return;
  }
  assert.fail('no pending question');
});

test('T326 standalone request limit persists across restarts, explicit limits cannot raise it', async (t) => {
  const root = projectTemp('cw-limit-');
  const path = join(root, 'limits.db');
  let app = await serve(path);
  const mock = await modelServer(() => ({ parts: ['ok'] }));
  t.after(async () => {
    await app.close();
    await mock.close();
    rmSync(root, { recursive: true, force: true });
  });
  await app.web.setLimit({ scope: 'global', revision: 0, requests: 1 });
  await app.close();
  app = await serve(path);
  const model = await setupModel(app.cli, mock);
  const first = message(model);
  await assert.rejects(app.web.send({ ...first, maxRequests: 2 }), { status: 409 });
  assert.equal(mock.requests.length, 0);
  const result = (await collect(app.web, first, () => app.cli.send(first))).at(-1);
  assert.equal(result.limitSource, 'global');
  assert.equal(result.maxRequests, 1);
  assert.equal(result.status, 'completed');
  await app.cli.setLimit({ scope: 'global', revision: 1, requests: null });
  await app.web.send(first);
  assert.equal(mock.requests.length, 1);
  const second = { ...message(model), maxRequests: 2 };
  const last = (await collect(app.cli, second, () => app.web.send(second))).at(-1);
  assert.equal(last.limitSource, 'turn');
  assert.equal(last.maxRequests, 2);
});

test('T331 a one-request chat answers directly with no tools or extra summary', async (t) => {
  const app = await serve();
  const mock = await modelServer(() => ({ parts: ['直接答复'] }));
  t.after(async () => {
    await app.close();
    await mock.close();
  });
  const input = { ...message(await setupModel(app.web, mock)), maxRequests: 1 };
  const turn = (await collect(app.cli, input, () => app.web.send(input))).at(-1);
  assert.equal(turn.status, 'completed');
  assert.equal(turn.answer, '直接答复');
  assert.equal(turn.handoff, undefined);
  assert.equal(mock.requests.length, 1);
  assert.equal(mock.requests[0].body.tools?.length ?? 0, 0);
  assert.match(JSON.stringify(mock.requests[0].body.messages), /剩余 1 次请求/);
});

test('T329 standalone compaction respects the last request limit', async (t) => {
  const { openDirectSession } = await import('../apps/server/dist/direct.js');
  const mock = await modelServer((_, n) =>
    n === 1 ? { input: 11000, parts: ['report '.repeat(2600)] } : { parts: ['summary'] },
  );
  t.after(() => mock.close());
  const session = await openDirectSession({
    connection: { ...mock.config, contextWindow: 12000 },
    maxRequests: 1,
    history: [{ input: 'previous', answer: 'ok', sequence: 1 }],
    continuity: { sequence: 2 },
  });
  t.after(() => session.close());
  const sent = [];
  const result = await session.run('summarize', (event) => {
    if (event.type === 'request') sent.push(event.purpose);
  });
  assert.equal(result.status, 'completed');
  assert.deepEqual(sent, ['chat']);
  assert.equal(mock.requests.length, 1);
});

test('T329 a dropped connection still costs one request, never a fabricated token total', async (t) => {
  const app = await serve();
  const mock = await modelServer(() => ({ disconnect: true }));
  t.after(async () => {
    await app.close();
    await mock.close();
  });
  const input = { ...message(await setupModel(app.web, mock)), maxRequests: 1 };
  const turn = (await collect(app.cli, input, () => app.web.send(input))).at(-1);
  assert.equal(turn.status, 'failed');
  assert.equal(mock.requests.length, 1);
  assert.equal(turn.requests, 1);
  assert.equal(turn.usage, null);
  assert.match(turn.handoff, /额度不足/);
  assert.equal((await app.web.history(input.chatId)).turns[0].requests, 1);
});

test('T335/T336 manual prices are scoped, historical and never fill missing cache rates with zero', async (t) => {
  const app = await serve();
  const mock = await modelServer((_, i) => ({ parts: ['ok'], cached: i === 2 ? 4 : 0 }));
  t.after(async () => {
    await app.close();
    await mock.close();
  });
  const { web, cli } = app;
  const profile = {
    baseUrl: mock.config.baseUrl,
    models: ['gpt-4o'],
    billing: 'metered',
    tokenField: 'auto',
    label: '代理',
    apiKey: 'fixture-key',
    remember: false,
  };
  const price = { currency: 'CNY', input: 2, output: 4 };
  let [saved] = await cli.saveService({ ...profile, limits: [{ model: 'gpt-4o', price }] });
  assert.equal(saved.effective[0].price.source, 'manual');
  assert.equal(mock.requests.length, 0);
  const model = (await cli.index()).models[0];
  const first = message(model);
  const a = (await collect(web, first, () => cli.send(first))).at(-1);
  assert.equal(a.costs[0].price.currency, 'CNY');
  assert.equal(a.costs[0].estimateNano, 40000);
  const second = message(model, first.chatId, 1);
  const b = (await collect(cli, second, () => web.send(second))).at(-1);
  assert.equal(b.costs[0].estimateNano, undefined);
  const previous = () => ({ id: saved.id, revision: saved.revision });
  [saved] = await web.saveService({ ...profile, previous: previous(), limits: [] });
  assert.equal(saved.effective[0].price, undefined);
  assert.equal(
    (await cli.history(first.chatId)).turns[0].costs[0].estimateNano,
    a.costs[0].estimateNano,
  );
  [saved] = await cli.saveService({
    ...profile,
    previous: previous(),
    protocol: 'responses',
    baseUrl: 'https://api.openai.com/v1',
  });
  assert.equal(saved.effective[0].price.source, 'pi');
  [saved] = await web.saveService({
    ...profile,
    previous: previous(),
    protocol: 'responses',
    baseUrl: 'https://proxy.invalid/v1',
    limits: [{ model: 'gpt-4o', price }],
  });
  assert.equal(saved.effective[0].price, undefined);
  assert.equal(mock.requests.length, 2);
});

test('T334 metered estimates never authorize a strict spending cap', async (t) => {
  const app = await serve();
  const mock = await modelServer(() => ({ parts: ['ok'] }));
  t.after(async () => {
    await app.close();
    await mock.close();
  });
  const { web, cli } = app;
  const model = await setupModel(cli, mock);
  await web.setLimit({
    scope: 'global',
    amount: { currency: 'USD', nano: 2000000000 },
    revision: 0,
  });
  await cli.setLimit({ scope: 'global', requests: 3, revision: 1 });
  const first = message(model);
  await assert.rejects(web.send(first), /无法保证消费封顶/);
  assert.equal(mock.requests.length, 0);
  await cli.setLimit({ scope: 'global', amount: null, revision: 2 });
  const result = (await collect(web, first, () => cli.send(first))).at(-1);
  assert.equal(result.maxRequests, 3);
  assert.equal(mock.requests.length, 1);
});
