import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ChatStore, localFolders, ProjectFiles } from '@chordwork/adapters';
import { summarizeChanges } from '@chordwork/client';
import { Projects } from '@chordwork/core';
import { FileRecoveryService } from '../apps/server/dist/file-recovery.js';
import {
  compareSamples,
  observeChanges,
  sampleGit,
} from '../packages/adapters/dist/sandbox/changes.js';
import { observeArtifact } from '../packages/adapters/dist/storage/command-changes.js';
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
      const finish = await observeChanges(files, 'build', AbortSignal.timeout(5000));
      operation();
      const entry = { outputDirectory: output, state: 'completed', startedAt: 1 };
      turn.commands.push(entry);
      recordCommand(entry, await finish());
      store.save(chat, turn);
      return entry.observation;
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
  const signal = AbortSignal.timeout(5000);
  const write = async (path, before, after) => {
    if (before) {
      item.workspace.open(path, 'read').confirmRead(1, 10);
      item.workspace.acceptReads();
    }
    assert.equal(
      await item.workspace.open(path, 'write').replace({ before, after }, signal),
      'applied',
    );
  };
  writeFileSync(file, 'first\r\nsecond\r\n');
  await write('build/old.txt', 'first\nsecond\n', 'middle\n');
  await item.workspace.mkdir('build/sub', signal);
  await write('build/sub/old.txt', '', 'intermediate');
  await write('build/empty', '', '');
  await write('build/old.txt', 'middle\n', 'first\n+++ literal\n--- literal');
  await write('build/sub/old.txt', 'intermediate', 'one\ntwo\n');
  const created = join(output, 'sub/old.txt');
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
  saved.commands.push({ outputDirectory: output, state: 'completed', startedAt: 1 });
  assert.ok(summarizeChanges(saved).incomplete);
});

test('C6 T212 reading a turn with missing line counts preserves unknown statistics without rewriting history', async (t) => {
  const { turn, store } = fixture(t);
  const item = turn();
  await item.workspace
    .open('build/file', 'write')
    .replace({ before: '', after: 'content' }, AbortSignal.timeout(5000));
  const { id, chatId, changes } = item.turn;
  delete changes[0].applied.lines;
  store.save(store.findChat(chatId), item.turn);
  const before = store.findTurn(id);
  const [loaded] = store.history(chatId).turns;
  assert.deepEqual(store.findTurn(id), before);
  assert.deepEqual(loaded, before);
  assert.equal(summarizeChanges(loaded).unknown, 1);
});

test('H2 shell edits never overwrite Pi undo evidence after restart', async (t) => {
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
  assert.deepEqual(store.edit(id, path), { before: 'original', after: 'pi' });
  assert.deepEqual(store.findTurn(id).commands[0].observation.paths, [path]);
  const recovery = restart();
  const undo = () => recovery.undo(chatId, id, path, applied.version, 0);
  assert.throws(undo, { status: 409 });
  assert.equal(readFileSync(file, 'utf8'), 'command');
  writeFileSync(file, 'pi');
  undo();
  assert.equal(readFileSync(file, 'utf8'), 'original');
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

test('T174 undo of a deletion requires an explicit absent version and an unused path', async (t) => {
  const { turn, output, restart } = fixture(t);
  const deleted = join(output, 'deleted');
  writeFileSync(deleted, 'original');
  const item = turn();
  await item.workspace.remove('build/deleted', AbortSignal.timeout(5000));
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

test('H2 metadata tracks paths without copying shell bytes or inventing undo records', async (t) => {
  const { turn, output, store, restart } = fixture(t);
  const item = turn();
  const path = join(output, 'old');
  writeFileSync(path, 'before');
  item.workspace.open('build/old', 'read').confirmRead(1, 1);
  item.workspace.acceptReads();
  const tracking = await item.run(() => {
    renameSync(path, join(output, 'new'));
    writeFileSync(join(output, 'binary'), Buffer.from([0, 1, 2]));
    writeFileSync(join(output, 'other'), 'private-fixture-content');
  });
  assert.deepEqual(tracking.paths.sort(), [
    'build/binary',
    'build/new',
    'build/old',
    'build/other',
  ]);
  assert.equal(tracking.partial, true);
  assert.throws(() => item.workspace.open('build/old', 'edit'), { status: 403 });
  assert.deepEqual(item.turn.changes, []);
  assert.doesNotMatch(JSON.stringify(store.findTurn(item.turn.id)), /private-fixture-content/);
  const preview = restart().preview(item.target);
  assert.equal(preview.confirmation, null);
  assert.match(preview.warning, /Shell/);
});

test('H2 excessive metadata walk does not imply deletion', async (t) => {
  const { files, output } = fixture(t);
  const finish = await observeChanges(files, 'build', AbortSignal.timeout(5000));
  for (let i = 0; i < 513; i++) writeFileSync(join(output, String(i)), '');
  assert.equal(await finish(), undefined);
});

test('H2 artifact verification keeps concurrent write and nested scope checks', (t) => {
  const { files, output } = fixture(t);
  const outer = observeArtifact('build', output);
  try {
    files.save('build/file', 'edit', null);
    assert.ok(outer.touched('build/file'));
    assert.equal(outer.touched('build/other'), false);
    const inner = observeArtifact('build/sub', join(output, 'sub'));
    assert.ok(outer.touched('build/other'));
    assert.ok(inner.touched('build/sub/result'));
    inner.close();
  } finally {
    outer.close();
  }
});

test('H2 Git distinguishes dirty edits, restaging, deletion, untracked and ignored files', async (t) => {
  const { files, output } = fixture(t);
  const cwd = join(output, '..');
  const git = (...args) =>
    execFileSync('git', ['-c', 'core.longpaths=true', '-c', 'core.autocrlf=false', ...args], {
      cwd,
      encoding: 'utf8',
    });
  git('init', '-q');
  const write = (name, text) => writeFileSync(join(output, name), text);
  write('same', 'unchanged');
  write('dirty', 'base');
  write('index', 'original');
  write('gone', 'delete');
  write('.gitignore', 'hidden\n');
  git('add', 'build');
  write('index', 'staged');
  git('add', 'build/index');
  write('index', 'worktree');
  write('dirty', 'first');
  write('untracked', 'one');
  const sample = () => sampleGit(files, async (args) => git(...args), AbortSignal.timeout(5000));
  const before = await sample();
  write('dirty', 'other');
  write('index', 'second');
  git('add', 'build/index');
  write('index', 'worktree');
  write('hidden', 'ignored');
  write('untracked', 'two');
  write('new', 'new');
  rmSync(join(output, 'gone'));
  const after = await sample();
  const result = await compareSamples(files, before, after, '');
  assert.deepEqual(result.paths.sort(), [
    'build/dirty',
    'build/gone',
    'build/index',
    'build/new',
    'build/untracked',
  ]);
  assert.equal(result.partial, false);
  assert.equal(
    await compareSamples(files, before, { ...after, branch: 'different' }, ''),
    undefined,
  );
  assert.ok((await compareSamples(files, before, { ...after, head: 'changed' }, '')).partial);
});

test('H2 T172 T269 metadata omits sensitive names and skips dependency trees', async (t) => {
  const { files, output } = fixture(t);
  const deps = join(output, 'node_modules');
  mkdirSync(deps);
  const finish = await observeChanges(files, 'build', AbortSignal.timeout(5000));
  writeFileSync(join(output, 'API_KEY=private-fixture'), 'test');
  writeFileSync(join(deps, 'library.js'), 'test');
  writeFileSync(join(output, 'safe.txt'), 'test');
  const result = await finish();
  assert.deepEqual(result.paths, ['build/safe.txt']);
  assert.equal(result.partial, true);
});

test('H2 T176 fingerprint and path limits report partial coverage', async (t) => {
  const { files, output } = fixture(t);
  const names = Array.from({ length: 9 }, (_, i) => `build/file-${i}`);
  for (let i = 0; i < 9; i++) writeFileSync(join(output, `file-${i}`), Buffer.alloc(1024 * 1024));
  const response = [
    '# branch.oid (initial)',
    '# branch.head main',
    ...names.map((n) => `? ${n}`),
    '',
  ].join('\0');
  const before = await sampleGit(files, async () => response, AbortSignal.timeout(5000));
  assert.equal(before.partial, true);
  const after = { ...before, entries: new Map(before.entries) };
  for (let i = 0; i < 150; i++) after.entries.set(`build/new-${i}`, 'new');
  const result = await compareSamples(files, before, after, 'build');
  assert.equal(result.paths.length, 128);
  assert.equal(result.partial, true);
  assert.ok(result.paths.every((p) => p.startsWith('build/new-')));
});

test('H2 T195 T205 empty directories are outside shell observation and undo', async (t) => {
  const { output, turn } = fixture(t);
  const item = turn();
  const result = await item.run(() => mkdirSync(join(output, 'empty')));
  assert.deepEqual(result.paths, []);
  assert.deepEqual(item.turn.changes, []);
});
