import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ChatClient } from '@chordwork/client';
import { ChatApi } from '../apps/server/dist/chat-api.js';
import { createLocalServer } from '../apps/server/dist/server.js';
import { modelServer } from './support/model.mjs';

async function serve(path = ':memory:') {
  const api = new ChatApi(path);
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

async function setupModel(client, mock) {
  const { baseUrl, model, apiKey } = mock.config;
  return client.configure({ baseUrl, model, apiKey });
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
    web.configure({ baseUrl: 'http://example.invalid', model: 'test', apiKey: 'secret' }),
    { status: 400 },
  );
  await assert.rejects(web.send({}), { status: 400 });
  assert.equal(
    (await fetch(`${origin}/v1/events`, { headers: { Origin: 'https://example.org' } })).status,
    403,
  );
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
  await setupModel(service.cli, mock);
  assert.doesNotMatch(JSON.stringify(await service.web.index()), /test-key/);
  await collect(service.web, next, () => service.cli.send(next));
  assert.equal(mock.requests.length, 2);
  const messages = mock.requests[1].body.messages;
  assert.deepEqual(
    messages.slice(-3).map((m) => m.role),
    ['user', 'assistant', 'user'],
  );
  assert.match(JSON.stringify(messages), /你好，测试多轮.*一二三.*继续/);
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
      const stopped = await cli.cancel(input.chatId, input.id);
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
  await setupModel(service.web, mock);
  const resources = JSON.parse((await run('services', '--json')).stdout);
  assert.deepEqual(resources.host, await service.web.host());
  assert.deepEqual(resources.services, await service.web.services());
  assert.equal(resources.host.checkedAt, null);
  await assert.rejects(run('services', 'test', resources.services[0].id, mock.config.model), {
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
  const key = (await service.web.index()).models[0].key;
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
