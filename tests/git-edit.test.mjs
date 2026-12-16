import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  editGitIndex,
  localFolders,
  ProjectFiles,
  prepareGitInit,
  queryGit,
} from '@chordwork/adapters';
import { gitEditSchema } from '@chordwork/contracts';
import { initGit } from './support/git.mjs';
import { projectTemp } from './support/project-temp.mjs';

const skip = process.platform !== 'win32' || process.env.CHORDWORK_TEST_MXC !== '1';
function repo(t) {
  const home = projectTemp('cw-index-');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, '项目');
  mkdirSync(root);
  const files = new ProjectFiles(localFolders.bind(root, false, []), ':memory:');
  const signal = AbortSignal.timeout(160000);
  const apply = (action, path, hunk, version) =>
    editGitIndex(files, { action, path, hunk, version }, signal);
  const diff = (path) => queryGit(files, { action: 'diff', scope: 'unstaged', path }, signal);
  return {
    root,
    init: () => prepareGitInit(files, signal),
    diff,
    apply,
    signal,
    write: (path, text) => writeFileSync(join(root, path), text),
    read: (path) => readFileSync(join(root, path)),
  };
}
test('T231 MXC init, unborn index, staged creation, deletion and binary', { skip }, async (t) => {
  const { root, init: preview, apply, signal, write, read } = repo(t);
  const init = await preview();
  assert.equal(existsSync(join(root, '.git')), false);
  await init.apply(signal);
  await assert.rejects(init.apply(signal), { status: 409 });
  assert.equal(read('.git/HEAD').toString().trim(), 'ref: refs/heads/main');
  await assert.rejects(preview(), { status: 409 });
  const name = '文件 [x].txt';
  write(name, 'initial\n');
  await apply('stage', name);
  await apply('unstage', name);
  assert.equal(read(name).toString(), 'initial\n');
  const git = initGit(root, false);
  assert.equal(git('diff', '--cached'), '');
  write('binary', Buffer.from([0, 25]));
  await apply('stage', 'binary');
  assert.equal(git('show', ':binary'), '\0\x19');
  git('commit', '-qm', 'binary');
  rmSync(join(root, 'binary'));
  await apply('stage', 'binary');
  assert.match(git('diff', '--cached', '--name-status'), /^D/);
  await apply('unstage', 'binary');
  assert.equal(git('diff', '--cached'), '');
  assert.equal(existsSync(join(root, 'binary')), false);
});
test('T232 MXC stages and unstages one native hunk, preserves other edits, rejects stale and locked index', {
  skip,
}, async (t) => {
  const { root, diff, apply, write, read } = repo(t);
  const git = initGit(root);
  const path = 'a.txt';
  const lines = Array.from({ length: 30 }, (_, i) => String(i + 1));
  const save = () => write(path, lines.join('\n'));
  save();
  git('add', path);
  git('commit', '-qm', 'base');
  lines[0] = 'existing staged';
  save();
  git('add', path);
  lines[9] = 'user disk';
  lines[25] = 'agent';
  save();
  const disk = read(path),
    index = read('.git/index');
  const selection = await diff(path);
  write('b', 'other');
  git('add', 'b');
  const externalIndex = read('.git/index');
  assert.match(selection.patch, /\+agent/);
  assert.notDeepEqual(externalIndex, index);
  await apply('stage', path, 2, selection.version);
  assert.equal(git('show', ':b'), 'other');
  await assert.rejects(apply('stage', path, 2, selection.version), { status: 409 });
  assert.match(git('show', ':a.txt'), /existing staged[\s\S]*agent/);
  assert.doesNotMatch(git('show', ':a.txt'), /user disk/);
  await apply('unstage', path, 2);
  assert.deepEqual(read(path), disk);
  assert.doesNotMatch(git('show', ':a.txt'), /user disk|agent/);
  assert.match(git('show', ':a.txt'), /existing staged/);
  const stale = await diff(path);
  lines[25] = 'different';
  save();
  const external = read('.git/index');
  await assert.rejects(apply('stage', path, 2, stale.version), { status: 409 });
  assert.deepEqual(read('.git/index'), external);
  const adjacent = await diff(path);
  lines[24] = 'concurrent';
  save();
  await assert.rejects(apply('stage', path, 2, adjacent.version), { status: 409 });
  assert.deepEqual(read('.git/index'), external);
  const changed = await diff(path);
  git('add', path);
  const updated = read('.git/index');
  await assert.rejects(apply('stage', path, 2, changed.version), { status: 409 });
  assert.deepEqual(read('.git/index'), updated);
  write('.git/index.lock', 'other');
  await assert.rejects(apply('stage', path), { status: 409 });
  assert.equal(read('.git/index.lock').toString(), 'other');
});

test('T234 adjacent unstaged content prevents applying an isolated turn patch to the index', (t) => {
  const { root, write, read } = repo(t);
  const git = initGit(root);
  write('a.txt', 'seed\n');
  git('add', 'a.txt');
  git('commit', '-qm', 'base');
  // Generate just the turn delta against a disk baseline containing the user's line.
  write('a.txt', 'seed\nuser disk\n');
  git('add', 'a.txt');
  write('a.txt', 'seed\nuser disk\nagent\n');
  const patch = git('diff', '--', 'a.txt');
  assert.match(patch, / user disk\n\+agent/);
  write('part.patch', patch);
  git('restore', '--staged', '--', 'a.txt');
  const index = read('.git/index');
  assert.throws(() => git('apply', '--cached', '--check', 'part.patch'), /does not apply/);
  assert.deepEqual(read('.git/index'), index);
  assert.equal(read('a.txt').toString(), 'seed\nuser disk\nagent\n');
  assert.equal(gitEditSchema.safeParse({ action: 'stage', path: 'a.txt', patch }).success, false);
});

test('T236 MXC rejects a single-path stage that implicitly removes a tracked ancestor', {
  skip,
}, async (t) => {
  const { root, apply, write, read } = repo(t);
  const git = initGit(root);
  write('item', 'original');
  git('add', 'item');
  git('commit', '-qm', 'base');
  rmSync(join(root, 'item'));
  mkdirSync(join(root, 'item'));
  write('item/new', 'child');
  const index = read('.git/index');
  await assert.rejects(apply('stage', 'item/new'), { status: 409, message: /其他路径/ });
  assert.deepEqual(read('.git/index'), index);
  assert.equal(git('show', ':item'), 'original');
  assert.equal(read('item/new').toString(), 'child');
});
