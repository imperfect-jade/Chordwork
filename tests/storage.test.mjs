import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import test from 'node:test';
import { ChatStore } from '@chordwork/adapters';
import { Conversations } from '@chordwork/core';

function database(t) {
  const root = mkdtempSync(join(tmpdir(), 'cw-format-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, 'chat.sqlite');
}

test('T310 refuse incompatible storage before any recovery or publication', (t) => {
  for (const version of [0, -1, 2]) {
    const file = database(t);
    const db = new DatabaseSync(file);
    db.exec(`CREATE TABLE chats(data TEXT);
      INSERT INTO chats VALUES('{"running":true}');
      PRAGMA user_version=${version}`);
    db.close();
    const bytes = readFileSync(file);
    for (let i = 0; i < 2; i++)
      assert.throws(() => new ChatStore(file), /格式不兼容.*CHORDWORK_HOME.*撤销/);
    if (version === 0) {
      const result = spawnSync(process.execPath, ['apps/server/dist/main.js'], {
        env: {
          ...process.env,
          CHORDWORK_HOME: dirname(file),
          CHORDWORK_PI_BASE_URL: '',
          CHORDWORK_PI_API_KEY: '',
          CHORDWORK_PI_MODEL: '',
        },
        encoding: 'utf8',
        timeout: 15000,
      });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /格式不兼容/);
      assert.deepEqual(readdirSync(dirname(file)), ['chat.sqlite']);
    }
    assert.deepEqual(readFileSync(file), bytes);
    const check = new DatabaseSync(file);
    check.exec('BEGIN EXCLUSIVE');
    assert.equal(check.prepare('PRAGMA user_version').get().user_version, version);
    assert.equal(check.prepare('SELECT data FROM chats').get().data, '{"running":true}');
    check.close();
  }
});

test('T310 initial schema and format roll back together before commit', (t) => {
  const file = database(t);
  const exec = DatabaseSync.prototype.exec;
  const fault = t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (sql === 'COMMIT') throw new Error('injected commit failure');
    return exec.call(this, sql);
  });
  assert.throws(() => new ChatStore(file), /injected commit failure/);
  fault.mock.restore();
  const db = new DatabaseSync(file);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 0);
  assert.deepEqual(db.prepare('SELECT name FROM sqlite_schema').all(), []);
  db.close();
  const store = new ChatStore(file);
  const id = store.deviceId();
  store.close();
  const reopened = new ChatStore(file);
  assert.equal(reopened.deviceId(), id);
  reopened.close();
});

test('corrupt file and broken current schema are not treated as empty databases', (t) => {
  const file = database(t);
  writeFileSync(file, 'not a sqlite database');
  assert.throws(() => new ChatStore(file), /not a database/);
  assert.equal(readFileSync(file, 'utf8'), 'not a sqlite database');
  const current = database(t);
  new ChatStore(current).close();
  const db = new DatabaseSync(current);
  db.exec('DROP TABLE turns');
  db.close();
  const before = readFileSync(current);
  assert.throws(() => new ChatStore(current), /no such table: turns/);
  assert.deepEqual(readFileSync(current), before);
});

test('C1a recovery is selective, atomic and stable across two restarts', async (t) => {
  const file = database(t);
  const path = join(dirname(file), 'original.txt');
  const bytes = Buffer.from('unchanged\r\n');
  writeFileSync(path, bytes);
  const store = new ChatStore(file);
  function seed(extra, running = false) {
    const chatId = crypto.randomUUID();
    const turn = {
      id: crypto.randomUUID(),
      chatId,
      input: 'test',
      answer: 'partial',
      created: 1,
      omitted: 0,
      status: running ? 'running' : 'completed',
      error: null,
      usage: null,
      ...extra,
    };
    store.save(
      {
        id: chatId,
        running,
        updated: 1,
        version: 1,
        title: 'test',
        ...(running && { awaitingReply: true }),
      },
      turn,
    );
    return turn;
  }
  const command = (state) => ({
    id: crypto.randomUUID(),
    state,
    command: 'echo test',
    cwd: dirname(file),
    output: 'kept',
    outputStart: 0,
    timeout: 1,
  });
  const pending = { decision: 'pending', reason: '', usage: null };
  const expired = { ...pending, decision: 'ask', reason: '服务中断，代审已失效' };
  const terminal = ['completed', 'failed', 'denied', 'cancelled', 'timed-out', 'interrupted'].map(
    command,
  );
  terminal[0].exitCode = 0;
  terminal[1].exitCode = 7;
  terminal[2].review = { ...pending, decision: 'deny', reason: 'blocked' };
  const untouched = seed({ commands: terminal });
  const orphan = seed({ commands: [{ ...terminal[1], review: pending }] });
  const recovery = seed({ recoveries: [{ state: 'running' }, { state: 'completed' }] });
  const backup = seed({ changes: [{ path, applied: { capture: 'temporary' } }] });
  const active = [
    command('waiting'),
    { ...command('reviewing'), review: pending },
    command('running'),
  ];
  const isolated = active.map(({ state }) => seed({ commands: [command(state)] }));
  const mixed = seed(
    {
      commands: [...terminal, ...active],
      fileApproval: { id: crypto.randomUUID() },
      webApproval: { id: crypto.randomUUID() },
      compaction: { state: 'started' },
    },
    true,
  );
  store.close();

  const db = new DatabaseSync(file);
  db.exec(`CREATE TRIGGER fail_repair BEFORE UPDATE ON turns
    WHEN json_extract(NEW.data,'$.changes[0].applied.capture')='expired'
    BEGIN SELECT RAISE(ABORT,'injected recovery failure'); END`);
  const snapshot = () =>
    db.prepare('SELECT data FROM chats UNION ALL SELECT data FROM turns').all();
  const before = snapshot();
  db.close();
  assert.throws(() => new ChatStore(file), /injected recovery failure/);
  db.open();
  assert.deepEqual(snapshot(), before);
  db.exec('DROP TRIGGER fail_repair');
  db.close();

  const hits = [];
  const all = StatementSync.prototype.all;
  t.mock.method(StatementSync.prototype, 'all', function (...args) {
    const rows = all.apply(this, args);
    if (this.sourceSQL.includes('json_each(turns.data')) hits.push(rows.length);
    return rows;
  });
  const open = t.mock.fn();
  let recovered;
  for (let i = 0; i < 2; i++) {
    const current = new ChatStore(file);
    try {
      assert.deepEqual(current.findTurn(untouched.id), untouched);
      assert.deepEqual(current.findTurn(orphan.id), {
        ...orphan,
        commands: [{ ...terminal[1], review: expired }],
      });
      assert.deepEqual(current.findTurn(recovery.id).recoveries, [
        { state: 'interrupted', error: '服务在恢复过程中中断，请核对剩余文件的实际状态' },
        { state: 'completed' },
      ]);
      assert.equal(current.findTurn(backup.id).changes[0].applied.capture, 'expired');
      for (const turn of isolated) {
        assert.deepEqual(current.findTurn(turn.id), {
          ...turn,
          commands: [{ ...turn.commands[0], state: 'interrupted' }],
        });
      }
      const restored = current.findTurn(mixed.id);
      assert.equal(restored.status, 'interrupted');
      assert.equal(restored.compaction.state, 'failed');
      assert.equal(restored.fileApproval, undefined);
      assert.equal(restored.webApproval, undefined);
      assert.equal(current.findChat(mixed.chatId).awaitingReply, undefined);
      assert.deepEqual(restored.commands, [
        ...terminal,
        ...active.map((c) => ({
          ...c,
          state: 'interrupted',
          ...(c.review && { review: expired }),
        })),
      ]);
      const engine = new Conversations(current, open, () => {});
      const request = { chatId: mixed.chatId, turnId: mixed.id, allow: true };
      assert.throws(() => engine.decideCommand({ ...request, id: active[0].id }), /失效/);
      assert.throws(() => engine.takeOverReview({ ...request, id: active[1].id }), /失效/);
      assert.throws(() => engine.decideFile({ ...request, id: mixed.fileApproval.id }), /失效/);
      assert.throws(() => engine.decideWeb({ ...request, id: mixed.webApproval.id }), /失效/);
      await engine.close();
    } finally {
      current.close();
    }
    db.open();
    if (i === 0) recovered = snapshot();
    else assert.deepEqual(snapshot(), recovered);
    db.close();
  }
  assert.equal(open.mock.callCount(), 0);
  assert.deepEqual(hits, [7, 0]);
  assert.deepEqual(readFileSync(path), bytes);
});

test('B1 T377 T384 T409 command attempts retain log offsets and reconcile a single exit across restarts', (t) => {
  let store;
  t.after(() => store?.close());
  const file = database(t);
  store = new ChatStore(file);
  const chatId = crypto.randomUUID();
  const projectId = crypto.randomUUID();
  const make = () => ({
    id: crypto.randomUUID(),
    projectId,
    taskRevision: 2,
    command: 'build',
    cwd: dirname(file),
    state: 'running',
    dispatchedAt: 10,
    backgroundAt: 11,
    outputStart: 4,
    output: 'abcd',
  });
  function seed(command, version) {
    const turnId = crypto.randomUUID();
    store.save(
      { id: chatId, projectId, running: false, updated: version, version },
      { id: turnId, chatId, bindingVersion: 3, status: 'completed', commands: [command] },
    );
    return { chatId, turnId, id: command.id };
  }
  const first = seed({ ...make(), timeout: 15, timeoutSource: 'agent' }, 1);
  const next = seed(make(), 2);
  const stale = store.findTurn(first.turnId);
  const stopped = seed({ ...make(), state: 'cancelled' }, 3);
  const record = (event, ref = first) => store.recordCommandEvent(ref, event);
  const output = { kind: 'output', offset: 6, text: 'cdef' };
  assert.equal(record(output), true);
  assert.equal(record(output), false);
  assert.equal(store.findCommand(chatId, first.id).command.output, 'abcdef');
  assert.equal(record({ kind: 'output', offset: 14, text: 'tail' }), true);
  const exit = { kind: 'exit', at: 20, exitCode: 7 };
  assert.equal(record(exit, { ...first, chatId: crypto.randomUUID() }), false);
  assert.equal(record(exit, { ...first, turnId: next.turnId }), false);
  assert.equal(record(exit, stopped), true);
  assert.equal(record({ kind: 'claim' }, stopped), false);
  assert.equal(store.findCommand(chatId, stopped.id).command.state, 'cancelled');
  assert.equal(record(exit), true);
  assert.equal(record({ ...exit, exitCode: 0 }), false);
  assert.equal(record({ kind: 'ack' }), false);
  assert.equal(record({ kind: 'claim' }), true);
  // A continuation may save a quota decision from a snapshot read before exit.
  stale.quota = { log: [], lines: [] };
  store.save(store.findChat(chatId), store.findTurn(stopped.turnId), undefined, undefined, stale);
  assert.deepEqual(store.findTurn(first.turnId).quota, stale.quota);
  assert.equal(store.findCommand(chatId, first.id).command.delivery, 'sending');
  store.close();
  store = new ChatStore(file);
  const found = store.findCommand(chatId, first.id);
  assert.equal(found.turnId, first.turnId);
  assert.equal(found.bindingVersion, 3);
  assert.equal(found.command.projectId, projectId);
  assert.equal(found.command.taskRevision, 2);
  assert.equal(found.command.delivery, 'sending');
  assert.equal(found.command.exitCode, 7);
  assert.equal(found.command.exitedAt, 20);
  assert.equal(found.command.timeoutSource, 'agent');
  assert.equal(found.command.timeout, 15);
  assert.equal(found.command.outputStart, 14);
  assert.equal(found.command.output, 'tail');
  assert.equal(store.findCommand(crypto.randomUUID(), first.id), undefined);
  assert.equal(record(output), false);
  assert.equal(store.findCommand(chatId, first.id).command.output, 'tail');
  assert.equal(record(exit), false);
  assert.equal(record({ kind: 'claim' }), false);
  assert.equal(record({ kind: 'ack' }), true);
  assert.equal(record({ kind: 'ack' }), false);
  const unknown = store.findCommand(chatId, next.id).command;
  assert.equal(unknown.timeout, undefined);
  assert.equal(unknown.exitCode, undefined);
  assert.equal(unknown.state, 'interrupted');
  assert.equal(unknown.delivery, undefined);
  assert.equal(store.findTurn(next.turnId).status, 'completed');
  assert.equal(record({ ...exit, exitCode: 0 }, next), true);
  store.close();
  store = new ChatStore(file);
  assert.equal(store.findCommand(chatId, first.id).command.delivery, 'delivered');
  const reconciled = store.findCommand(chatId, next.id).command;
  assert.equal(reconciled.state, 'interrupted');
  assert.equal(reconciled.exitCode, 0);
  assert.equal(reconciled.delivery, undefined);
});
