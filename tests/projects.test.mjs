import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ChatClient } from '@chordwork/client';
import { ChatApi } from '../apps/server/dist/chat-api.js';
import { createLocalServer } from '../apps/server/dist/server.js';
import { modelServer } from './support/model.mjs';

const uuid = () => crypto.randomUUID();

test('T115 upgrading a pre-project database preserves prior chats and rolls back a failed transfer', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cw-upgrade-'));
  const file = join(home, 'chat.sqlite');
  const old = new DatabaseSync(file);
  const chat = {
    id: uuid(),
    title: '原会话',
    version: 1,
    updated: 1,
    running: false,
    model: { key: 'a'.repeat(32), name: 'test', endpoint: 'https://example.invalid' },
  };
  const turn = {
    id: uuid(),
    chatId: chat.id,
    input: '原问题',
    answer: '原回复',
    status: 'completed',
    created: 1,
    omitted: 0,
    error: null,
    usage: null,
  };
  old.exec(`CREATE TABLE chats(id TEXT PRIMARY KEY,updated INTEGER NOT NULL,data TEXT NOT NULL);
    CREATE TABLE turns(id TEXT PRIMARY KEY,chat TEXT NOT NULL REFERENCES chats(id),seq INTEGER NOT NULL,data TEXT NOT NULL, UNIQUE(chat,seq));
    CREATE TABLE model_services(id TEXT PRIMARY KEY,data TEXT NOT NULL);
    CREATE TRIGGER fail_transfer BEFORE UPDATE ON chats WHEN (SELECT COUNT(*) FROM projects)>0
    BEGIN SELECT RAISE(ABORT,'injected write failure'); END;`);
  old.prepare('INSERT INTO chats VALUES(?,?,?)').run(chat.id, 1, JSON.stringify(chat));
  old.prepare('INSERT INTO turns VALUES(?,?,?,?)').run(turn.id, chat.id, 1, JSON.stringify(turn));
  old.close();
  const api = new ChatApi(file);
  const server = createLocalServer(api);
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await api.close();
    rmSync(home, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = new ChatClient(`http://127.0.0.1:${server.address().port}`, api.cliToken);
  assert.deepEqual(await client.history(chat.id), { chat, turns: [turn] });
  await assert.rejects(
    client.createProject({
      id: uuid(),
      name: '转入',
      root: home,
      createFolder: false,
      chatId: chat.id,
    }),
    { status: 500 },
  );
  assert.deepEqual(await client.projects(), []);
  assert.deepEqual(await client.history(chat.id), { chat, turns: [turn] });
});

async function setup(t, reply = () => ({ parts: ['回答'] })) {
  const root = mkdtempSync(join(tmpdir(), 'cw-projects-'));
  const mock = await modelServer(reply);
  const { baseUrl, model, apiKey } = mock.config;
  let stop;
  t.after(async () => {
    await stop?.();
    mock.close();
    rmSync(root, { recursive: true, force: true });
  });
  async function start() {
    await stop?.();
    const api = new ChatApi(join(root, 'app.sqlite'), { baseUrl, model, apiKey });
    const server = createLocalServer(api);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    stop = async () => {
      server.close();
      server.closeAllConnections();
      await api.close();
    };
    const origin = `http://127.0.0.1:${server.address().port}`;
    const cli = new ChatClient(origin, api.cliToken);
    const guest = new ChatClient(origin);
    const web = new ChatClient(origin, await guest.pair(await cli.pairingCode()));
    return { web, cli, guest };
  }
  const clients = await start();
  const modelKey = (await clients.cli.index()).models[0].key;
  const message = (input = '你好') => ({ id: uuid(), chatId: uuid(), input, modelKey, version: 0 });
  const project = () => ({
    id: uuid(),
    name: '图形学',
    root: join(root, '游戏 项目'),
    createFolder: true,
  });
  return { ...clients, mock, root, project, message, modelKey, restart: start };
}
async function complete(client, input) {
  for await (const e of client.events(AbortSignal.timeout(10000))) {
    if (e.type === 'ready') await client.send(input);
    if (e.type === 'turn' && e.turn.id === input.id && e.turn.status === 'completed') return e.turn;
  }
  assert.fail('no completion');
}

test('T101 project roots are explicit, checked for collisions and revalidated across restarts', async (t) => {
  const { guest, web, cli, project, restart, mock, root } = await setup(t);
  const p = project();
  await assert.rejects(guest.projects(), { status: 401 });
  await assert.rejects(guest.createProject(p), { status: 401 });
  await assert.rejects(web.createProject({ ...p, root: '.' }), { status: 400 });
  await assert.rejects(web.createProject({ ...p, createFolder: false }), { status: 400 });
  await assert.rejects(
    web.createProject({ ...p, root: join(root, 'app.sqlite'), createFolder: false }),
    { status: 400 },
  );
  const saved = await web.createProject(p);
  assert.equal(saved.status, 'ready');
  assert.deepEqual(readdirSync(p.root), []);
  assert.deepEqual(await cli.createProject(p), saved);
  await assert.rejects(
    cli.createProject({ ...p, id: uuid(), createFolder: false, root: `${p.root}/.` }),
    { status: 409 },
  );
  renameSync(p.root, `${p.root}-old`);
  assert.equal((await web.projects())[0].status, 'missing');
  await assert.rejects(web.createProject({ ...p, id: uuid() }), { status: 409 });
  mkdirSync(p.root);
  assert.equal((await (await restart()).cli.projects())[0].status, 'changed');
  assert.equal(mock.requests.length, 0);
});

test('T98/T99 project messages and named workflow discussions share no files or other transcripts', async (t) => {
  const { web, cli, project, message, modelKey, mock } = await setup(t);
  const p = await cli.createProject(project());
  writeFileSync(join(p.root, 'AGENTS.md'), 'private-instructions');
  const a = { id: uuid(), projectId: p.id, name: '游戏开发', modelKey };
  const b = { ...a, id: uuid(), name: '性能优化' };
  const first = await cli.discuss(a);
  assert.deepEqual(await web.discuss(a), first);
  const second = await web.discuss(b);
  assert.notEqual(first.workflow.id, second.workflow.id);
  assert.equal(first.workflow.stage, 'discussion');
  assert.equal(mock.requests.length, 0);
  const input = { ...message('private-ordinary'), projectId: p.id };
  await complete(web, input);
  await complete(cli, { ...message('讨论'), projectId: p.id, chatId: first.id });
  await complete(cli, message('独立'));
  const { chats } = await web.index();
  assert.equal(chats.filter((c) => c.projectId === p.id).length, 3);
  assert.equal(chats.filter((c) => !c.projectId).length, 1);
  assert.equal((await web.history(second.id)).turns.length, 0);
  assert.match(JSON.stringify(mock.requests[1].body.messages), /需求讨论/);
  assert.doesNotMatch(JSON.stringify(mock.requests[2].body.messages), /需求讨论/);
  for (const r of mock.requests.slice(1))
    assert.doesNotMatch(JSON.stringify(r.body), /游戏 项目|private-instructions|private-ordinary/);
  await assert.rejects(cli.send({ ...message(), projectId: uuid() }), { status: 404 });
  await assert.rejects(cli.send({ ...message(), chatId: input.chatId, version: 1 }), {
    status: 409,
  });
  await assert.rejects(cli.discuss({ ...a, id: uuid(), modelKey: 'f'.repeat(32) }), {
    status: 409,
  });
  assert.equal(mock.requests.length, 3);
});

test('T102/T115 create and transfer keeps identity, history, authorization and retries atomic', async (t) => {
  const { cli, web, project, message, restart, mock } = await setup(t);
  const input = message();
  const turn = await complete(web, input);
  const p = { ...project(), chatId: input.chatId };
  await assert.rejects(cli.createProject({ ...p, createFolder: false }), { status: 400 });
  assert.deepEqual(await web.projects(), []);
  assert.equal((await cli.history(input.chatId)).chat.projectId, undefined);
  await assert.rejects(cli.createProject({ ...p, chatId: uuid() }), { status: 404 });
  const original = await web.history(input.chatId);
  const saved = await web.createProject(p);
  assert.deepEqual(await cli.createProject(p), saved);
  const other = { ...project(), root: `${p.root}-other` };
  await assert.rejects(cli.createProject({ ...other, chatId: p.chatId }), { status: 409 });
  const fresh = await restart();
  assert.deepEqual(await fresh.cli.projects(), [saved]);
  const current = await fresh.web.history(p.chatId);
  assert.deepEqual(current, { ...original, chat: { ...original.chat, projectId: p.id } });
  assert.equal((await fresh.web.index()).chats.length, 1);
  assert.deepEqual(await fresh.cli.send(input), turn);
  assert.equal(mock.requests.length, 1);
  await complete(fresh.cli, { ...message('继续'), projectId: p.id, chatId: p.chatId, version: 1 });
  assert.match(JSON.stringify(mock.requests[1].body.messages), /你好.*回答.*继续/);
});

test('T102 moving a running conversation survives delayed stream writes and competing transfers', async (t) => {
  const gate = Promise.withResolvers();
  const { web, cli, project, message, mock } = await setup(t, async () => {
    await gate.promise;
    return { parts: ['结束'] };
  });
  const p = project();
  const q = project();
  await web.createProject(p);
  await web.createProject({ ...q, root: `${p.root}-other` });
  const input = message();
  try {
    for await (const event of cli.events(AbortSignal.timeout(10000))) {
      if (event.type === 'ready') {
        await web.send(input);
        await web.transfer(input.chatId, p.id);
      }
      if (event.type === 'projects') {
        await cli.transfer(input.chatId, p.id);
        await assert.rejects(cli.transfer(input.chatId, q.id), { status: 409 });
        gate.resolve();
      }
      if (event.type === 'turn' && event.turn.status === 'completed') {
        assert.equal(event.chat.projectId, p.id);
        break;
      }
    }
  } finally {
    gate.resolve();
  }
  assert.equal((await web.history(input.chatId)).chat.projectId, p.id);
  assert.equal(mock.requests.length, 1);
});

test('project defaults and chat overrides survive restart without changing sibling chats', async (t) => {
  const { web, cli, project, message, modelKey, restart } = await setup(t);
  const p = await web.createProject({ ...project(), defaultPermission: 'read-only' });
  assert.equal(p.defaultPermission, 'read-only');
  const a = await complete(web, { ...message(), projectId: p.id });
  const b = await complete(web, { ...message(), projectId: p.id });
  const session = { chatId: a.chatId, mode: 'read-only' };
  await web.setPermission(session);
  await cli.setPermission({ projectId: p.id, mode: 'workspace-write' });
  const { cli: again } = await restart();
  assert.equal((await again.projects())[0].defaultPermission, 'workspace-write');
  assert.equal((await again.history(a.chatId)).chat.permission, 'read-only');
  assert.equal((await again.history(b.chatId)).chat.permission, undefined);
  await again.setPermission({ ...session, mode: 'inherit' });
  assert.equal((await again.history(a.chatId)).chat.permission, undefined);
  const discussion = await again.discuss({ id: uuid(), projectId: p.id, name: '需求', modelKey });
  const solo = await complete(again, message());
  for (const chatId of [discussion.id, solo.chatId])
    await assert.rejects(again.setPermission({ chatId, mode: 'workspace-write' }), { status: 400 });
  await assert.rejects(again.setPermission({ projectId: p.id, mode: 'inherit' }), { status: 400 });
  await assert.rejects(again.setPermission({ projectId: p.id, mode: 'anything' }), { status: 400 });
});

test('legacy project rows gain no ongoing file permission on upgrade', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cw-legacy-'));
  const file = join(root, 'db.sqlite');
  const id = uuid();
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE projects(id TEXT PRIMARY KEY,data TEXT NOT NULL)');
  db.prepare('INSERT INTO projects VALUES(?,?)').run(
    id,
    JSON.stringify({
      id,
      name: 'legacy',
      root,
      identity: 'old',
      host: 'old',
      created: 1,
      request: { id, name: 'legacy', root, createFolder: false },
    }),
  );
  db.close();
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
  const client = new ChatClient(`http://127.0.0.1:${server.address().port}`, api.cliToken);
  assert.equal((await client.projects())[0].defaultPermission, 'none');
  await client.setPermission({ projectId: id, mode: 'read-only' });
  assert.equal((await client.projects())[0].defaultPermission, 'read-only');
});
