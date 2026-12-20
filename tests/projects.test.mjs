import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ChatClient } from '@chordwork/client';
import { ChatApi } from '../apps/server/dist/chat-api.js';
import { createLocalServer } from '../apps/server/dist/server.js';
import { modelServer } from './support/model.mjs';
import { projectTemp } from './support/project-temp.mjs';

const uuid = () => crypto.randomUUID();

test('T115 current database preserves prior chats and rolls back a failed transfer', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cw-upgrade-'));
  const file = join(home, 'chat.sqlite');
  await new ChatApi(file).close();
  const db = new DatabaseSync(file);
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
  db.exec(`CREATE TRIGGER fail_transfer BEFORE UPDATE ON chats WHEN (SELECT COUNT(*) FROM projects)>0
    BEGIN SELECT RAISE(ABORT,'injected write failure'); END;`);
  db.prepare('INSERT INTO chats VALUES(?,?,?)').run(chat.id, 1, JSON.stringify(chat));
  db.prepare('INSERT INTO turns VALUES(?,?,?,?)').run(turn.id, chat.id, 1, JSON.stringify(turn));
  db.close();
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

async function setup(t, reply = () => ({ parts: ['回答'] }), picker) {
  const root = mkdtempSync(join(tmpdir(), 'cw-projects-'));
  const mock = await modelServer(reply);
  const { baseUrl, model, apiKey } = mock.config;
  let stop;
  t.after(async () => {
    await stop?.();
    mock.close();
    rmSync(root, { recursive: true, force: true });
  });
  async function start(beforeOpen) {
    await stop?.();
    beforeOpen?.();
    const api = new ChatApi(
      join(root, 'app.sqlite'),
      { baseUrl, model, apiKey },
      false,
      undefined,
      picker,
    );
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

test('P10 T329/T332/T341/T364 answer and approve once, lose the final stream, restart and race to resume', async (t) => {
  const marker = `answer-${uuid()}`;
  const { web, cli, project, message, mock, restart } = await setup(t, (_, n) => {
    if (n === 1)
      return {
        tool: 'ask_user',
        args: { questions: [{ id: 'name', title: '署名', choices: [] }] },
      };
    if (n === 2) return { tool: 'delete', args: { path: 'draft.txt' } };
    if (n === 3) return { parts: ['unfinished-response'], cutStream: true };
    return { parts: ['resumed'] };
  });
  const root = projectTemp('cw-joint-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = await cli.createProject({
    ...project(),
    root,
    createFolder: false,
    defaultPermission: 'workspace-write',
  });
  const file = join(folder.root, 'draft.txt');
  writeFileSync(file, 'original');
  const input = {
    ...message('询问署名后删除草稿'),
    projectId: folder.id,
    permission: 'workspace-write',
    maxRequests: 3,
  };
  const ref = { chatId: input.chatId, turnId: input.id };
  let approval, answer, stopped;
  for await (const event of cli.events(AbortSignal.timeout(10000))) {
    if (event.type === 'ready') await web.send(input);
    if (event.type !== 'turn' || event.turn.id !== input.id) continue;
    const { turn } = event;
    if (turn.status !== 'running') {
      stopped = turn;
      break;
    }
    const question = turn.questions?.[0];
    if (question && !answer) {
      answer = {
        ...ref,
        id: question.id,
        response: { answers: [{ id: 'name', ids: [], text: marker }] },
      };
      await cli.replyQuestion(answer);
    }
    if (turn.fileApproval && !approval) {
      assert.equal(mock.requests.length, 2);
      assert.equal(readFileSync(file, 'utf8'), 'original');
      approval = { ...ref, id: turn.fileApproval.id, allow: true };
      await web.decideFile(approval);
    }
  }
  assert.ok(approval);
  assert.equal(stopped.status, 'failed');
  assert.match(stopped.answer, /unfinished-response/);
  assert.equal(stopped.requests, 3);
  assert.ok(stopped.handoff);
  assert.equal(mock.requests.length, 3);
  assert.equal(existsSync(file), false);
  const decision = { ...ref, offer: stopped.quota.offer, change: { kind: 'requests', add: 2 } };
  const fresh = await restart();
  const saved = (await fresh.web.history(input.chatId)).turns[0];
  assert.equal(saved.answer, stopped.answer);
  assert.deepEqual(saved.questions[0].response, answer.response);
  assert.equal(saved.quota.offer, decision.offer);
  assert.match(await fresh.cli.diffFile(input.id, 'draft.txt'), /-original/);
  await assert.rejects(fresh.cli.decideFile(approval), { status: 409 });
  await assert.rejects(fresh.web.replyQuestion(answer), { status: 409 });
  assert.equal(mock.requests.length, 3);
  writeFileSync(file, 'new user content');
  const race = await Promise.allSettled([
    fresh.web.decideQuota(decision),
    fresh.cli.decideQuota(decision),
  ]);
  assert.equal(race.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(race.find((r) => r.status === 'rejected').reason.status, 409);
  for await (const event of fresh.cli.events(AbortSignal.timeout(8000))) {
    if (event.type === 'ready' && !(await fresh.web.history(input.chatId)).chat.running) break;
    if (event.type === 'turn' && event.chat.id === input.chatId && !event.chat.running) break;
  }
  const { turns } = await fresh.web.history(input.chatId);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].quota.log.length, 1);
  assert.equal(turns[1].continuedFrom, input.id);
  assert.equal(turns[1].answer, 'resumed');
  assert.equal(turns[1].requests, 4);
  assert.equal(turns[1].maxRequests, 5);
  assert.equal(mock.requests.length, 4);
  assert.ok(JSON.stringify(mock.requests[3].body.messages).includes(marker));
  assert.equal(readFileSync(file, 'utf8'), 'new user content');
});

test('host folder selection requires pairing, preserves cancellation and only fills the project path', async (t) => {
  const opened = Promise.withResolvers();
  const dismiss = Promise.withResolvers();
  let next = null;
  let count = 0;
  const picker = {
    available: true,
    async pick() {
      count++;
      if (count === 1) {
        opened.resolve();
        await dismiss.promise;
      }
      return next;
    },
  };
  const { guest, web, cli, project, message, mock } = await setup(t, undefined, picker);
  assert.equal((await web.host()).folderPicker, true);
  await assert.rejects(guest.pickProjectFolder(), { status: 401 });
  assert.equal(count, 0);
  const pending = web.pickProjectFolder();
  await opened.promise;
  try {
    await assert.rejects(cli.pickProjectFolder(), { status: 409 });
  } finally {
    dismiss.resolve();
  }
  assert.equal(await pending, null);
  assert.deepEqual(await cli.projects(), []);

  const conversation = await complete(web, message());
  const target = project();
  mkdirSync(target.root);
  next = `${target.root}/.`;
  const selected = await web.pickProjectFolder();
  assert.deepEqual(await cli.projects(), []);
  assert.equal((await cli.history(conversation.chatId)).chat.projectId, undefined);
  assert.equal(mock.requests.length, 1);
  const saved = await web.createProject({
    ...target,
    root: selected,
    createFolder: false,
    chatId: conversation.chatId,
  });
  assert.equal((await cli.history(conversation.chatId)).chat.projectId, saved.id);
  assert.equal(saved.root, selected);
  assert.deepEqual(readdirSync(target.root), []);
});

test('closing the folder selection request releases the native picker', async (t) => {
  const started = Promise.withResolvers();
  const closed = Promise.withResolvers();
  let count = 0;
  const picker = {
    available: true,
    async pick(signal) {
      if (++count > 1) return null;
      started.resolve();
      await once(signal, 'abort');
      closed.resolve();
      return null;
    },
  };
  const { web } = await setup(t, undefined, picker);
  const abort = new AbortController();
  const selection = web.pickProjectFolder(abort.signal);
  await started.promise;
  abort.abort();
  await assert.rejects(selection, { name: 'AbortError' });
  await closed.promise;
  assert.equal(await web.pickProjectFolder(), null);
});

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

test('missing current project permission grants no file access', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cw-missing-permission-'));
  const file = join(root, 'db.sqlite');
  const id = uuid();
  await new ChatApi(file).close();
  const db = new DatabaseSync(file);
  db.prepare('INSERT INTO projects VALUES(?,?)').run(
    id,
    JSON.stringify({
      id,
      name: 'missing-permission',
      root,
      identity: 'old',
      host: 'old',
      created: 1,
      request: { id, name: 'missing-permission', root, createFolder: false },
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

test('T296 T303 task snapshots survive interruption and stay scoped to the authorized chat', async (t) => {
  const goal = 'unique-managed-goal';
  const { web, project, message, mock, restart, root } = await setup(t, (_, n) =>
    n === 1
      ? {
          tool: 'update_task',
          args: {
            action: 'create',
            revision: 0,
            goal,
            constraints: ['no schema change'],
            acceptance: ['suite green'],
          },
        }
      : { parts: ['ok'] },
  );
  const dir = projectTemp('cw-task-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const p = await web.createProject({
    ...project(),
    root: dir,
    createFolder: false,
    defaultPermission: 'read-only',
  });
  const first = {
    ...message(`${goal}, no schema change, suite green`),
    projectId: p.id,
    permission: 'read-only',
    maxRequests: 3,
  };
  const snapshot = (await complete(web, first)).taskUpdates.at(-1);
  assert.deepEqual(snapshot.goal, { text: goal, turn: 1 });
  assert.equal(snapshot.revision, 1);
  const { cli } = await restart(() => {
    const db = new DatabaseSync(join(root, 'app.sqlite'));
    db.prepare(
      "UPDATE turns SET data=json_set(data,'$.status','running','$.answer','') WHERE id=?",
    ).run(first.id);
    db.close();
  });
  assert.deepEqual((await cli.history(first.chatId)).turns[0].taskUpdates, [snapshot]);
  assert.equal((await cli.history(first.chatId)).turns[0].status, 'interrupted');
  assert.equal(mock.requests.length, 2);
  await complete(cli, { ...first, id: uuid(), version: 1, input: 'continue' });
  const context = mock.requests
    .at(-1)
    .body.messages.find((m) =>
      JSON.stringify(m.content).includes('Task state and unverified turns'),
    );
  assert.match(JSON.stringify(context.content), /unique-managed-goal/);
  assert.match(JSON.stringify(mock.requests.at(-1).body), /interrupted/);
  await complete(cli, { ...first, id: uuid(), chatId: uuid(), input: 'sibling' });
  assert.doesNotMatch(
    JSON.stringify(mock.requests.at(-1).body),
    /unique-managed-goal|no schema change/,
  );
  await cli.setPermission({ chatId: first.chatId, mode: 'none' });
  await complete(cli, {
    ...first,
    id: uuid(),
    version: 2,
    permission: 'none',
    input: 'without files',
  });
  assert.doesNotMatch(
    JSON.stringify(mock.requests.at(-1).body),
    /unique-managed-goal|unverified|no schema change/,
  );
  await cli.setPermission({ chatId: first.chatId, mode: 'read-only' });
  assert.deepEqual((await cli.history(first.chatId)).turns[0].taskUpdates, [snapshot]);
});

test('T297 T298 task revisions survive interruptions, temporary work and goal switches', async (t) => {
  let change;
  const { web, project, message, mock, restart } = await setup(t, () => {
    if (!change) return { parts: ['ok'] };
    const args = change;
    change = undefined;
    return { tool: 'update_task', args };
  });
  const dir = projectTemp('cw-managed-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const p = await web.createProject({
    ...project(),
    root: dir,
    createFolder: false,
    defaultPermission: 'read-only',
  });
  const first = { ...message(), projectId: p.id, permission: 'read-only', maxRequests: 3 };
  let version = 0,
    client = web;
  async function send(input, patch) {
    change = patch;
    return complete(client, { ...first, id: uuid(), version: version++, input });
  }
  const hello = await send('hello');
  assert.equal(hello.taskUpdates, undefined);
  assert.equal((await web.history(first.chatId)).chat.taskRevision, undefined);
  assert.equal(mock.requests.length, 1);
  await send('build renderer, keep API', {
    action: 'create',
    revision: 0,
    goal: 'build renderer',
    constraints: ['keep API'],
  });
  assert.equal((await web.history(first.chatId)).chat.taskRevision, 1);
  await send('fix README only');
  await send('keep ABI', {
    action: 'amend',
    revision: 1,
    constraints: ['keep ABI'],
    replace: 'keep API',
  });
  await send('continue', { action: 'amend', revision: 2, goal: 'made up' });
  await send('new project', { action: 'create', revision: 1, goal: 'new project' });
  assert.equal((await web.history(first.chatId)).chat.taskRevision, 2);
  await send('switch to audio', { action: 'create', revision: 2, goal: 'audio' });
  client = (await restart()).cli;
  await send('restore renderer', { action: 'restore', revision: 3, taskId: 1 });
  const last = (await client.history(first.chatId)).turns.at(-1).taskUpdates.at(-1);
  assert.equal(last.goal.text, 'build renderer');
  assert.deepEqual(last.constraints, [{ text: 'keep ABI', turn: 4 }]);
  assert.equal(last.id, 1);
});

test('C3 task saves roll back, revisions and operation references stay scoped', async () => {
  const { taskTools } = await import('../packages/core/dist/tasks.js');
  const chat = { version: 1 };
  const turn = { input: 'render audio', commands: [{ id: 'build' }] };
  let fail = true;
  const { tools } = taskTools(
    chat,
    turn,
    [],
    () => {},
    () => {
      if (fail) throw Error('save failed');
    },
    () => assert.fail(),
  );
  const create = { action: 'create', revision: 0, goal: 'render' };
  assert.throws(() => tools.update(create), /save failed/);
  assert.equal(chat.taskRevision, undefined);
  assert.equal(turn.taskUpdates, undefined);
  assert.deepEqual(tools.get({ field: 'list' }), []);
  fail = false;
  tools.update(create);
  assert.throws(() => tools.update(create), /Stale task revision/);
  const step = { action: 'step', revision: 1, step: 'verify', state: 'unverified' };
  assert.throws(() => tools.update({ ...step, operation: 'unknown' }), /No matching operation/);
  tools.update({ ...step, operation: 'build' });
  tools.update({ action: 'create', revision: 2, goal: 'audio' });
  assert.deepEqual(
    tools.get({ field: 'list' }).map((t) => [t.id, t.current]),
    [
      [1, false],
      [3, true],
    ],
  );
  assert.equal(tools.get({ taskId: 1, revision: 1 }).steps.length, 0);
  assert.equal(tools.get({ taskId: 1 }).steps[0].operation, 'build');
  assert.throws(() => tools.update({ action: 'restore', revision: 3, taskId: 0 }), /Unknown task/);
  fail = true;
  assert.throws(() => tools.update({ action: 'restore', revision: 3, taskId: 1 }), /save failed/);
  assert.equal(chat.taskRevision, 3);
  assert.equal(turn.taskUpdates.length, 3);
  assert.equal(tools.get({}).id, 3);
});

test('T300 T301 reconcile only verified operations and report stale command evidence', async () => {
  const { taskTools } = await import('../packages/core/dist/tasks.js');
  const old = {
    id: 'old',
    status: 'interrupted',
    permission: 'workspace-write',
    changes: [{ path: 'a', applied: { version: 'v1' } }],
    commands: [
      { id: 'test', state: 'completed', exitCode: 0, baseline: [{ path: 'a', version: 'v1' }] },
      { id: 'commit', state: 'interrupted' },
    ],
  };
  const turn = {};
  let current = 'v2',
    saves = 0;
  const { tools, reviews } = taskTools(
    {},
    turn,
    [old],
    () => {},
    () => saves++,
    () => current,
  );
  assert.deepEqual(reviews(), [{ turn: 1, status: 'interrupted', unknown: 3 }]);
  assert.equal(saves, 0);
  const query = { field: 'operations', turn: 1 };
  const historical = tools.get(query)[1];
  assert.equal(historical.exitCode, 0);
  assert.equal(historical.scope, 'historical only');
  assert.equal(historical.baselineMatches, false);
  assert.deepEqual(turn.reconciled, ['test']);
  current = 'v1';
  assert.equal(tools.get(query)[1].baselineMatches, true);
  assert.deepEqual(turn.reconciled, ['test', 'old/0']);
  assert.equal(reviews()[0].unknown, 1);
  tools.get(query);
  assert.equal(saves, 2);
  assert.throws(() =>
    taskTools(
      { contextStart: 1 },
      {},
      [old],
      () => {},
      () => {},
      () => current,
    ).tools.get(query),
  );
});

test('T302 optional context deduplicates and can shrink to zero', async () => {
  const { selectExtras } = await import('../packages/adapters/dist/pi/resources.js');
  const items = ['alpha', 'alpha', 'a'.repeat(500)].map((text, i) => ({ text, ref: String(i) }));
  for (const limit of [0, 10, 100]) {
    const report = { limit, used: 0, included: [], omitted: [] };
    assert.deepEqual(selectExtras(items, report), limit ? ['alpha'] : []);
    assert.ok(report.used <= limit);
    assert.equal(report.omitted[1 - (limit ? 1 : 0)], '1:duplicate');
  }
});

test('T52 project knowledge uses user evidence, exact revisions and scoped Chinese search', async (t) => {
  let call;
  const { web, project, message, mock } = await setup(t, () => {
    const reply = call;
    call = null;
    return reply ?? { parts: ['done'] };
  });
  const dir = projectTemp('cw-library-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const p = await web.createProject({
    ...project(),
    root: dir,
    createFolder: false,
    defaultPermission: 'read-only',
  });
  async function send(input, tool, args) {
    call = tool ? { tool, args } : null;
    await complete(web, { ...message(input), projectId: p.id, permission: 'read-only' });
    return mock.requests.at(-1).body.messages.at(-1).content;
  }
  const title = '贴图';
  await send('先试试贴图 2048', 'update_knowledge', { title, text: '本项目默认采用贴图 2048' });
  assert.deepEqual(JSON.parse(await send('查', 'search_knowledge', { query: title })).items, []);
  const text = '本项目默认采用贴图 2048';
  const { id, version } = JSON.parse(await send(text, 'update_knowledge', { title, text }));
  assert.equal(version, 1);
  const found = JSON.parse(await send('查', 'search_knowledge', { query: '贴图' }));
  assert.equal(found.items[0].id, id);
  assert.equal(JSON.parse(await send('详情', 'get_knowledge', { id, version })).text, text);
  await send(`@knowledge:${id}@1`);
  assert.match(JSON.stringify(mock.requests.at(-1).body.messages), /2048/);
  await send('撤销贴图', 'update_knowledge', { id, version, title, revoke: true });
  assert.deepEqual(JSON.parse(await send('查', 'search_knowledge', { query: title })).items, []);
  const n = mock.requests.length;
  const input = { ...message(`@knowledge:${id}@1`), projectId: p.id, permission: 'read-only' };
  for await (const event of web.events(AbortSignal.timeout(5000))) {
    if (event.type === 'ready') await web.send(input);
    if (event.type === 'turn' && event.turn.id === input.id && event.turn.status !== 'running') {
      assert.match(event.turn.error, /项目知识/);
      break;
    }
  }
  assert.equal(mock.requests.length, n);
});

test('T54 knowledge references recheck file versions and project identity', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const { knowledge, knowledgeTables } = await import(
    '../packages/adapters/dist/storage/knowledge.js'
  );
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(knowledgeTables);
  let version = 'one';
  const files = { read: () => ({ version, text: 'width=512' }) };
  const scope = (id, identity) =>
    knowledge(
      db,
      { id, identity },
      files,
      { id: 'turn', input: '发布贴图接口 spec.md 到项目知识' },
      () => {},
    );
  const a = scope('a', 'original');
  const receipt = await a.update({ title: '贴图接口', path: 'spec.md', text: 'width=512' });
  assert.equal(a.get(receipt.id, 1).text, 'width=512');
  assert.equal(scope('b', 'original').search('贴图').items.length, 0);
  assert.equal(scope('a', 'replacement').search('贴图').items.length, 0);
  version = 'two';
  assert.equal(a.valid(), false);
  assert.equal(a.search('贴图').items.length, 0);
  assert.throws(() => a.get(receipt.id, 1));
});

test('T304 T305 T307 independent memory controls, explicit corrections and persistence', async (t) => {
  const { web, cli, guest, restart, mock, message } = await setup(t);
  await assert.rejects(guest.memory(), { status: 401 });
  const initial = await cli.memory();
  assert.ok(initial.use && initial.learn);
  let s = await web.memory({ action: 'settings', revision: 0, instructions: 'handwritten-marker' });
  await assert.rejects(cli.memory({ action: 'clear', revision: 0, confirm: true }), {
    status: 409,
  });
  await complete(cli, message('记住以后用中文回答'));
  await complete(web, message('以后用英文回答'));
  await complete(web, message('这次用中文回答'));
  await complete(web, message('“记住以后用中文回答”'));
  s = await web.memory();
  assert.deepEqual(
    s.items.map((i) => i.text),
    ['用英文回答'],
  );
  const id = s.items[0].id;
  s = await cli.memory({ action: 'save', revision: s.revision, id, text: 'style-marker' });
  for (const use of [false, true])
    for (const learn of [false, true]) {
      s = await web.memory({ action: 'settings', revision: s.revision, use, learn });
      const input = message('记住以后回复使用短句');
      await complete(cli, input);
      const body = JSON.stringify(mock.requests.at(-1).body.messages);
      assert.match(body, /handwritten-marker/);
      assert.equal(body.includes('style-marker'), use);
      const after = await cli.memory();
      assert.equal(after.revision > s.revision, learn);
      s = await web.memory({
        action: 'override',
        revision: after.revision,
        chatId: input.chatId,
        use: !use,
        learn: !learn,
      });
      const result = await complete(cli, { ...message('你好'), chatId: input.chatId, version: 1 });
      assert.equal(!!result.memoryRefs?.some((ref) => ref.startsWith(`preference:${id}@`)), !use);
      assert.equal(
        JSON.stringify(mock.requests.at(-1).body.messages).includes('style-marker'),
        !use,
      );
      s = await web.memory({ action: 'override', revision: s.revision, chatId: input.chatId });
      assert.deepEqual(s.overrides, {});
    }
  s = await cli.memory({ action: 'delete', revision: s.revision, id });
  assert.ok(!s.items.some((i) => i.id === id));
  s = await web.memory({ action: 'undo', revision: s.revision });
  assert.ok(s.items.some((i) => i.id === id));
  assert.deepEqual(await (await restart()).cli.memory(), s);
});
test('T306 T308 learned preferences need three independent turns and two projects for global use', async (t) => {
  const { web, project, message, mock } = await setup(t);
  async function create(name) {
    const root = projectTemp('cw-mem-');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    return (
      await web.createProject({
        ...project(),
        name,
        root,
        createFolder: false,
        defaultPermission: 'read-only',
      })
    ).id;
  }
  const a = await create('A'),
    b = await create('B');
  async function ask(projectId, input) {
    await complete(web, { ...message(input), projectId, permission: 'read-only' });
    return JSON.stringify(mock.requests.at(-1).body.messages);
  }
  await ask(a, '请先给结论');
  await ask(a, '先说结论');
  assert.doesNotMatch(await ask(a), /先给结论/);
  await ask(a, '先给结论');
  assert.match(await ask(a), /先给结论/);
  assert.doesNotMatch(await ask(b), /先给结论/);
  await ask(b, '请先给结论');
  const body = await ask(b);
  assert.match(body, /先给结论/);
  assert.ok(!body.includes(a));
  const s = await web.memory();
  assert.equal(s.items.length, 1);
  assert.equal(s.items[0].sources.length, 4);
  assert.equal(s.items[0].projectId, undefined);
  const saved = await web.memory({ action: 'save', revision: s.revision, text: '保留明确偏好' });
  const cleared = await web.memory({ action: 'clear', confirm: true, revision: saved.revision });
  assert.deepEqual(
    cleared.items.map((i) => i.text),
    ['保留明确偏好'],
  );
  assert.doesNotMatch(await ask(a), /先给结论/);
  assert.equal(mock.requests.length, 9);
});

test('T307 clearing memory invalidates delayed learning and archived request references', async () => {
  const { Personalization } = await import('@chordwork/core');
  let state;
  const wait = Promise.withResolvers();
  const service = new Personalization({
    load: () => structuredClone(state),
    save: (s) => {
      state = structuredClone(s);
    },
    exists: () => true,
    sensitive: async (text) => (text === '先展示差异' ? wait.promise : false),
  });
  const chat = { id: uuid(), projectId: uuid(), version: 1 };
  const prepare = (input) =>
    service.prepare(chat, { id: uuid(), input, permission: 'read-only' }, () => true);
  const delayed = prepare('先展示差异');
  await service.change({ action: 'clear', revision: 0, confirm: true });
  wait.resolve(false);
  await delayed;
  assert.deepEqual(service.state().items, []);
  await prepare('记住以后用中文回答');
  await prepare('以后本项目用英文回答');
  const context = await prepare('你好');
  assert.deepEqual(
    context.read().optional.map((i) => i.text),
    ['本项目用英文回答'],
  );
  const scoped = service.state().items.find((i) => i.projectId);
  await service.change({ action: 'delete', id: scoped.id, revision: 3 });
  assert.equal(context.valid(), false);
  assert.deepEqual(
    context.read().optional.map((i) => i.text),
    ['用中文回答'],
  );
  await prepare('以后不用中文回答了');
  assert.deepEqual(service.state().items, []);
});
