import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ChatStore, localFolders, ProjectFiles } from '@chordwork/adapters';
import { summarizeChanges } from '@chordwork/client';
import { Projects } from '@chordwork/core';
import { FileRecoveryService } from '../apps/server/dist/file-recovery.js';
import { trackOutput } from '../packages/adapters/dist/storage/command-changes.js';
import { prepareFiles } from '../packages/core/dist/files.js';
import { projectTemp } from './support/project-temp.mjs';

function fixture(t) {
  const base = projectTemp('cw-output-');
  const root = join(base, 'project');
  const output = join(root, 'build');
  const db = join(base, 'private', 'history.sqlite');
  mkdirSync(join(base, 'private'));
  mkdirSync(output, { recursive: true });
  let store = new ChatStore(db);
  t.after(() => {
    store.close();
    rmSync(base, { recursive: true, force: true });
  });
  const projectId = crypto.randomUUID();
  new Projects(store, localFolders, () => {}).create({
    id: projectId,
    name: 'test',
    root,
    createFolder: false,
  });
  const files = new ProjectFiles(store.findProject(projectId), db);
  const chat = {
    id: crypto.randomUUID(),
    projectId,
    version: 0,
    running: false,
    updated: Date.now(),
  };
  function turn() {
    chat.version++;
    const turn = {
      id: crypto.randomUUID(),
      chatId: chat.id,
      status: 'completed',
      changes: [],
      commands: [],
    };
    const { recordCommand, workspace } = prepareFiles(
      files,
      true,
      turn.id,
      (changes, edits) => {
        turn.changes = changes;
        store.save(chat, turn, edits);
      },
      async () => {},
      (version, bytes) => store.capture(chat.id, version, bytes),
    );
    async function run(operation) {
      const tracker = trackOutput(files, 'build', output);
      try {
        operation();
        const entry = { outputDirectory: output, state: 'completed' };
        turn.commands.push(entry);
        recordCommand(entry, await tracker.finish());
        return entry.tracking;
      } finally {
        tracker.close();
      }
    }
    return {
      turn,
      workspace,
      run,
      target: { chatId: chat.id, turnId: turn.id, mode: 'turn', bindingVersion: 0 },
    };
  }
  return {
    files,
    output,
    turn,
    db,
    store,
    restart() {
      store.close();
      store = new ChatStore(db);
      return new FileRecoveryService(store, () => files);
    },
  };
}

test('T212 per-turn line totals follow original snapshots, undo and later disk changes', async (t) => {
  const { turn, output, store } = fixture(t);
  const item = turn();
  const file = join(output, 'old.txt');
  const created = join(output, 'sub/old.txt');
  writeFileSync(file, 'first\r\nsecond\r\n');
  await item.run(() => {
    writeFileSync(file, 'middle');
    mkdirSync(join(output, 'sub'));
    writeFileSync(created, 'intermediate');
    writeFileSync(join(output, 'empty'), '');
  });
  await item.run(() => {
    writeFileSync(file, 'first\r\n+++ literal\r\n--- literal');
    writeFileSync(created, 'one\ntwo\n');
  });
  const { changes, chatId, id } = item.turn;
  const expected = {
    files: 3,
    directories: 1,
    added: 4,
    removed: 1,
    unknown: 0,
    incomplete: false,
  };
  assert.deepEqual(summarizeChanges(item.turn), expected);
  assert.deepEqual(changes.find((c) => c.path === 'build/empty').applied.lines, {
    added: 0,
    removed: 0,
  });
  assert.deepEqual(summarizeChanges(store.findTurn(id)), expected);
  writeFileSync(created, 'outside edit');
  assert.deepEqual(summarizeChanges(store.history(chatId).turns[0]), expected);
  store.saveRecovery(id, undefined, {
    path: 'build/sub/old.txt',
    turns: [id],
    afterTurn: 1,
    action: 'delete',
  });
  const saved = store.findTurn(id);
  assert.deepEqual(summarizeChanges(saved), { ...expected, files: 2, added: 2 });
  assert.deepEqual(saved.changes.find((c) => c.applied.undone).applied.lines, {
    added: 2,
    removed: 0,
  });
  saved.commands[0].tracking.state = 'partial';
  assert.ok(summarizeChanges(saved).incomplete);
});

test('C6 T212 reading a turn with missing line counts preserves unknown statistics without rewriting history', async (t) => {
  const { turn, output, store } = fixture(t);
  const item = turn();
  await item.run(() => writeFileSync(join(output, 'file'), 'content'));
  const { id, chatId, changes } = item.turn;
  delete changes[0].applied.lines;
  store.save(store.findChat(chatId), item.turn);
  const before = store.findTurn(id);
  const [loaded] = store.history(chatId).turns;
  assert.deepEqual(store.findTurn(id), before);
  assert.deepEqual(loaded, before);
  assert.equal(summarizeChanges(loaded).unknown, 1);
});

test('C6 mixed Pi and command writes undo once after restart and reject external changes', async (t) => {
  const { turn, output, store, restart } = fixture(t);
  const item = turn();
  const file = join(output, 'file');
  const sibling = join(output, 'sibling');
  const bytes = Buffer.from([0, 255, 3]);
  writeFileSync(sibling, bytes);
  writeFileSync(file, 'original');
  const path = 'build/file';
  item.workspace.open(path, 'read').confirmRead(1, 1);
  item.workspace.acceptReads();
  await item.workspace
    .open(path, 'write')
    .replace({ before: 'original', after: 'pi' }, AbortSignal.timeout(3000));
  await item.run(() => writeFileSync(file, 'command'));
  const { id, chatId } = item.turn;
  const { applied } = store.findTurn(id).changes[0];
  assert.equal(applied.command, true);
  assert.deepEqual(store.edit(id, path), { before: 'original', after: 'command' });
  const recovery = restart();
  const undo = () => recovery.undo(chatId, id, path, applied.version, 0);
  writeFileSync(file, 'external');
  assert.throws(undo, { status: 409 });
  assert.equal(readFileSync(file, 'utf8'), 'external');
  writeFileSync(file, 'command');
  undo();
  assert.equal(readFileSync(file, 'utf8'), 'original');
  assert.throws(undo, { status: 409 });
  assert.deepEqual(readFileSync(sibling), bytes);
});

test('T203 binary backups expire at restart but deleted text remains recoverable', async (t) => {
  const { turn, output, store, db, restart } = fixture(t);
  const first = turn();
  const binary = Buffer.from('private-fixture-marker\0\xff');
  const text = '\uFEFFhello\r\n';
  const signal = new AbortController().signal;
  const binPath = join(output, 'a.bin');
  const txtPath = join(output, 'b.txt');
  writeFileSync(binPath, binary);
  writeFileSync(txtPath, text);
  await first.workspace.remove('build/a.bin', signal);
  await first.workspace.remove('build/b.txt', signal);
  assert.deepEqual(summarizeChanges(first.turn), {
    files: 2,
    directories: 0,
    added: 0,
    removed: 1,
    unknown: 1,
    incomplete: false,
  });
  const hash = first.turn.changes[0].version;
  assert.deepEqual(Buffer.from(store.captured(first.turn.chatId, hash)), binary);
  assert.equal(store.captured(crypto.randomUUID(), hash), undefined);
  const recovery = restart();
  const preview = recovery.preview(first.target);
  assert.match(preview.entries[0].reason, /已失效/);
  assert.equal(preview.confirmation, null);
  assert.equal(readFileSync(db).includes('private-fixture-marker'), false);
  const target = { ...first.target, paths: ['build/b.txt'] };
  recovery.apply(target, recovery.preview(target).confirmation);
  assert.equal(readFileSync(txtPath, 'utf8'), text);
  assert.equal(existsSync(binPath), false);
});

test('T205 command directory deltas restore nested text and empty directories after restart', async (t) => {
  const { turn, output, restart } = fixture(t);
  mkdirSync(join(output, 'old/empty'), { recursive: true });
  writeFileSync(join(output, 'old/x'), 'original');
  const item = turn();
  const summary = await item.run(() => {
    renameSync(join(output, 'old'), join(output, 'new'));
  });
  assert.deepEqual(summary, { state: 'tracked', files: 2, directories: 4 });
  const service = restart();
  const preview = service.preview(item.target);
  assert.ok(preview.confirmation, JSON.stringify(preview.entries));
  assert.equal(service.apply(item.target, preview.confirmation).state, 'completed');
  assert.ok(existsSync(join(output, 'old/empty')));
  assert.equal(readFileSync(join(output, 'old/x'), 'utf8'), 'original');
  assert.ok(!existsSync(join(output, 'new')));
});

test('T269 a partial workspace snapshot never invents changes as the entry limit shifts', async (t) => {
  const { files } = fixture(t);
  const cwd = files.checkAvailable();
  const deps = join(cwd, 'node_modules');
  mkdirSync(deps);
  for (let i = 0; i < 515; i++) writeFileSync(join(deps, String(i)), 'old');
  writeFileSync(join(cwd, 'source'), 'before');
  const tracker = trackOutput(files, '', cwd);
  try {
    writeFileSync(join(cwd, 'source'), 'after');
    writeFileSync(join(cwd, 'new'), 'created');
    const batch = await tracker.finish();
    assert.equal(batch.partial, true);
    assert.deepEqual(batch.files.map((f) => f.path).sort(), ['new', 'source']);
  } finally {
    tracker.close();
  }
});

test('T195 records a new workspace directory only on first creation', async (t) => {
  const { files } = fixture(t);
  for (const expected of [true, false]) {
    const cwd = files.checkAvailable();
    const tracker = trackOutput(files, '', cwd);
    if (expected) mkdirSync(join(cwd, '_out'));
    try {
      assert.deepEqual(await tracker.finish(), {
        partial: false,
        files: [],
        ...(expected && {
          directories: [{ path: '_out', before: null, after: files.directoryVersion('_out') }],
        }),
      });
    } finally {
      tracker.close();
    }
  }
});

test('T170 renamed, deleted, empty and ignored text survive restart and checkpoint restore', async (t) => {
  const { turn, output, restart } = fixture(t);
  const old = join(output, 'ignored.txt');
  const renamed = join(output, 'renamed.txt');
  const source = '\uFEFF原样保留\r\n';
  writeFileSync(join(output, '.ignore'), 'ignored.txt');
  writeFileSync(old, source);
  writeFileSync(join(output, 'empty'), '');
  const first = turn();
  await first.run(() => {
    renameSync(old, renamed);
    rmSync(join(output, 'empty'));
  });
  const second = turn();
  await second.run(() => writeFileSync(renamed, 'updated'));
  const service = restart();
  assert.equal(service.preview(first.target).confirmation, null);
  const target = { ...first.target, mode: 'checkpoint' };
  const preview = service.preview(target);
  assert.deepEqual(
    preview.entries.map((e) => e.action),
    ['restore', 'restore', 'delete'],
  );
  assert.equal(service.apply(target, preview.confirmation).state, 'completed');
  assert.equal(readFileSync(old, 'utf8'), source);
  assert.equal(readFileSync(join(output, 'empty'), 'utf8'), '');
  assert.ok(!existsSync(renamed));
  assert.equal(readFileSync(join(output, '.ignore'), 'utf8'), 'ignored.txt');
});

test('C2 undo restores a deleted empty file and removes only the created empty file', async (t) => {
  const { turn, output, restart } = fixture(t);
  const old = join(output, '旧 file.txt');
  const added = join(output, '新 file.txt');
  writeFileSync(old, '');
  const item = turn();
  await item.run(() => {
    rmSync(old);
    writeFileSync(added, '');
  });
  const created = item.turn.changes.find((c) => c.path === 'build/新 file.txt');
  const removed = item.turn.changes.find((c) => c.path === 'build/旧 file.txt');
  assert.equal(created.version, null);
  assert.equal(removed.applied.version, null);
  assert.match(created.applied.version, /^[a-f0-9]{64}$/);
  assert.equal(created.applied.version, removed.version);
  const service = restart();
  const { confirmation } = service.preview(item.target);
  assert.ok(confirmation);
  const result = service.apply(item.target, confirmation);
  assert.equal(result.state, 'completed', JSON.stringify(result));
  assert.equal(readFileSync(old).length, 0);
  assert.equal(existsSync(added), false);
});

test('T171 command and Pi edits preserve the first baseline, invalidate reads and coalesce net zero', async (t) => {
  const { turn, output, store } = fixture(t);
  const item = turn();
  const name = 'build/file';
  const file = join(output, 'file');
  writeFileSync(file, 'initial');
  const { workspace } = item;
  workspace.open(name, 'read').confirmRead(1, 1);
  workspace.acceptReads();
  await workspace
    .open(name, 'write')
    .replace({ before: 'initial', after: 'pi' }, AbortSignal.timeout(3000));
  await item.run(() => writeFileSync(file, 'command'));
  assert.throws(() => workspace.open(name, 'edit'), { status: 403 });
  assert.deepEqual(store.edit(item.turn.id, name), { before: 'initial', after: 'command' });
  assert.equal(item.turn.changes[0].applied.command, true);
  await item.run(() => rmSync(file));
  assert.equal(item.turn.changes[0].applied.version, null);
  await workspace
    .open(name, 'write')
    .replace({ before: '', after: 'initial' }, AbortSignal.timeout(3000));
  assert.deepEqual(item.turn.changes, []);
  assert.equal(store.edit(item.turn.id, name), undefined);
});

test('T172 skipped, sensitive and concurrently saved files do not enter command history', async (t) => {
  const { turn, output, files, db, store } = fixture(t);
  const item = turn();
  const secret = 'API_KEY=fixture-sensitive-content';
  writeFileSync(join(output, 'old'), secret);
  const summary = await item.run(() => {
    files.save('build/manual', 'user edit', null);
    writeFileSync(join(output, 'old'), 'safe');
    writeFileSync(join(output, 'new'), secret);
    writeFileSync(join(output, 'binary'), Buffer.from([0, 1]));
    writeFileSync(join(output, 'large'), 'x'.repeat(1024 * 1024 + 1));
    writeFileSync(join(output, 'mixed'), 'a\r\nb\n');
    writeFileSync(join(output, 'ok'), 'tracked');
  });
  assert.deepEqual(summary, { state: 'partial', files: 1 });
  assert.deepEqual(
    item.turn.changes.map((c) => c.path),
    ['build/ok'],
  );
  for (const name of ['manual', 'old', 'new', 'binary', 'large', 'mixed'])
    assert.equal(store.edit(item.turn.id, `build/${name}`), undefined);
  assert.ok(!readFileSync(db).includes(Buffer.from(secret)));
});

test('T173 replacing the output root or exceeding the walk limit cannot imply deletions', async (t) => {
  const { files, output } = fixture(t);
  writeFileSync(join(output, 'old'), 'original');
  const tracker = trackOutput(files, 'build', output);
  try {
    renameSync(output, `${output}-old`);
    mkdirSync(output);
    assert.equal(await tracker.finish(), undefined);
  } finally {
    tracker.close();
  }
  writeFileSync(join(output, 'original'), 'keep');
  const growing = trackOutput(files, 'build', output);
  try {
    rmSync(join(output, 'original'));
    for (let i = 0; i < 513; i++) writeFileSync(join(output, String(i)), '');
    assert.equal(await growing.finish(), undefined);
  } finally {
    growing.close();
  }
  const oversized = trackOutput(files, 'build', output);
  try {
    assert.equal(await oversized.finish(), undefined);
  } finally {
    oversized.close();
  }
});

test('T176 output snapshots bound the total bytes and never treat skipped paths as absent', (t) => {
  const { files, output } = fixture(t);
  const text = Buffer.alloc(1024 * 1024, 65);
  for (let i = 0; i < 9; i++) writeFileSync(join(output, String(i)), text);
  const { entries } = files.outputSnapshot('build');
  assert.equal(entries.size, 9);
  assert.equal([...entries.values()].filter((item) => item === null).length, 1);
});

test('T174 undo of a deletion requires an explicit absent version and an unused path', async (t) => {
  const { turn, output, restart } = fixture(t);
  const deleted = join(output, 'deleted');
  writeFileSync(deleted, 'original');
  const item = turn();
  assert.deepEqual(await item.run(() => rmSync(deleted)), { state: 'tracked', files: 1 });
  const service = restart();
  const undo = (version) =>
    service.undo(item.target.chatId, item.target.turnId, 'build/deleted', version, 0);
  assert.throws(() => undo(undefined), { status: 409 });
  writeFileSync(deleted, 'manual');
  assert.throws(() => undo(null), { status: 409 });
  assert.equal(readFileSync(deleted, 'utf8'), 'manual');
  rmSync(deleted);
  undo(null);
  assert.equal(readFileSync(deleted, 'utf8'), 'original');
  assert.throws(() => undo(null), { status: 409 });
});

test('T175 replacing a nested output directory or overlapping command scopes prevents attribution', async (t) => {
  const { files, output } = fixture(t);
  const nested = join(output, 'nested');
  mkdirSync(nested);
  writeFileSync(join(nested, 'old'), 'original');
  const tracker = trackOutput(files, 'build', output);
  try {
    renameSync(nested, join(output, 'moved'));
    mkdirSync(nested);
    assert.equal(await tracker.finish(), undefined);
  } finally {
    tracker.close();
  }
  const outer = trackOutput(files, 'build', output);
  const inner = trackOutput(files, 'build/nested', nested);
  try {
    writeFileSync(join(nested, 'shared'), 'unknown author');
    assert.equal(await inner.finish(), undefined);
    inner.close();
    assert.equal(await outer.finish(), undefined);
  } finally {
    outer.close();
    inner.close();
  }
});
