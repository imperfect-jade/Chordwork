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
  const restarted = new ChatStore(file);
  t.after(() => restarted.close());
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(restarted.list()[0].running, false);
  assert.equal(restarted.findTurn(id).status, 'interrupted');
  assert.equal(restarted.findTurn(id).answer, 'partial');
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
