import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ChatStore } from '@chordwork/adapters';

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
