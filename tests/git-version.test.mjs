import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  localFolders,
  ProjectFiles,
  prepareGitOperation,
  prepareWindowsCommand,
} from '@chordwork/adapters';
import { gitPreviewRequest } from '@chordwork/contracts';
import { snapshot } from '../packages/adapters/dist/sandbox/git-version.js';
import { initGit } from './support/git.mjs';
import { projectTemp } from './support/project-temp.mjs';

function fixture(t) {
  const home = projectTemp('cw-version-');
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  const root = join(home, '项目');
  mkdirSync(root);
  const git = initGit(root);
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'test@example.invalid');
  const files = new ProjectFiles(localFolders.bind(root, false, []), ':memory:');
  const write = (path, text) => writeFileSync(join(root, path), text);
  const read = (path) => readFileSync(join(root, path), 'utf8');
  return { root, home, git, files, write, read };
}

test('T237 local Git actions accept structured values only', () => {
  const preview = (edit) =>
    gitPreviewRequest.safeParse({ projectId: crypto.randomUUID(), bindingVersion: 0, edit })
      .success;
  assert.equal(preview({ action: 'commit', message: '首次提交' }), true);
  for (const edit of [
    { action: 'commit', message: '   ' },
    { action: 'commit', message: 'test', args: ['--no-verify'] },
    { action: 'commit', message: 'test', all: true },
    { action: 'commit', message: 'a\0b' },
    { action: 'switch', branch: '--force' },
    { action: 'switch', branch: 'main', force: true },
    { action: 'switch', branch: '@{-1}' },
    { action: 'create', branch: 'refs/heads/../other' },
    { action: 'push', remote: 'origin' },
  ])
    assert.equal(preview(edit), false);
});

const skip = process.platform !== 'win32' || process.env.CHORDWORK_TEST_MXC !== '1';

test('T238 isolated preview reads actual staged tree and exact local branch without touching the repository', {
  skip,
}, async (t) => {
  const { files, root, git, write, read } = fixture(t);
  const signal = AbortSignal.timeout(90000);
  const commit = { action: 'commit', message: 'initial' };
  await assert.rejects(snapshot(files, commit, signal), { status: 409 });
  write('a.txt', 'staged');
  git('add', 'a.txt');
  write('a.txt', 'disk');
  write('extra', 'untracked');
  const index = readFileSync(join(root, '.git/index'));
  const preview = await snapshot(files, commit, signal);
  assert.equal(preview.head, null);
  assert.equal(preview.branch, 'main');
  assert.deepEqual(
    preview.entries.map((item) => item.path),
    ['a.txt'],
  );
  assert.deepEqual(readFileSync(join(root, '.git/index')), index);
  assert.equal(
    existsSync(join(root, '.git/objects', preview.tree.slice(0, 2), preview.tree.slice(2))),
    false,
  );
  git('commit', '-qm', 'initial');
  assert.equal(git('rev-parse', 'HEAD^{tree}').trim(), preview.tree);
  assert.equal(read('a.txt'), 'disk');
  git('branch', 'demo');
  git('add', 'a.txt');
  git('commit', '-qm', 'new');
  git('pack-refs', '--all');
  const plan = await snapshot(files, { action: 'switch', branch: 'demo' }, signal);
  assert.equal(plan.target, git('rev-parse', 'demo').trim());
  assert.deepEqual(
    plan.entries.map((item) => item.path),
    ['a.txt'],
  );
  assert.equal(git('branch', '--show-current').trim(), 'main');
  await assert.rejects(snapshot(files, { action: 'create', branch: 'demo' }, signal), {
    status: 409,
  });
});

function operations(t) {
  const repo = fixture(t);
  const { home, files } = repo;
  const settings = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, 'global') };
  for (const [key, value] of Object.entries(settings)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const signal = AbortSignal.timeout(120000);
  const preview = (edit) => prepareGitOperation(files, edit, signal);
  return { ...repo, signal, preview, apply: async (edit) => (await preview(edit)).apply(signal) };
}

test('T239 approved native commits preserve disk and exact index, reject stale previews and missing identity', {
  skip,
}, async (t) => {
  const { write, git, preview, signal, apply, read } = operations(t);
  write('a.txt', 'initial');
  git('add', 'a.txt');
  write('a.txt', 'unstaged');
  const edit = { action: 'commit', message: '首次提交\n\n第二行' };
  const plan = await preview(edit);
  assert.deepEqual(
    plan.plan.entries.map((e) => e.path),
    ['a.txt'],
  );
  assert.match(plan.plan.warning, /网络/);
  const first = await plan.apply(signal);
  assert.equal(first.head, git('rev-parse', 'HEAD').trim());
  assert.equal(first.signed, false);
  assert.equal(git('show', 'HEAD:a.txt'), 'initial');
  assert.equal(read('a.txt'), 'unstaged');
  assert.equal(git('log', '-1', '--format=%B').trim(), edit.message);
  await assert.rejects(plan.apply(signal), { status: 409 });
  git('add', 'a.txt');
  const stale = await preview(edit);
  write('other', 'extra');
  git('add', 'other');
  await assert.rejects(stale.apply(signal), { status: 409 });
  assert.equal(git('rev-parse', 'HEAD').trim(), first.head);
  const all = await preview(edit);
  assert.equal(all.plan.entries.length, 2);
  git('switch', '-qc', 'concurrent');
  await assert.rejects(all.apply(signal), { status: 409 });
  git('config', '--unset', 'user.email');
  await assert.rejects(apply(edit), /身份/);
  assert.equal(git('rev-parse', 'HEAD').trim(), first.head);
});

test('T240 only approved Git runs hooks, rejects failed checks and missing signing keys', {
  skip,
}, async (t) => {
  const { write, git, preview, apply, signal, root } = operations(t);
  write('a', 'initial');
  git('add', 'a');
  const edit = { action: 'commit', message: 'review' };
  write(
    '.git/hooks/pre-commit',
    '#!/bin/sh\necho checked > marker\necho private-marker >&2\nexit 1\n',
  );
  const plan = await preview(edit);
  assert.ok(!existsSync(join(root, 'marker')));
  await assert.rejects(
    plan.apply(signal),
    (err) => /检查/.test(err.message) && !err.message.includes('private-marker'),
  );
  assert.ok(existsSync(join(root, 'marker')));
  assert.equal(git('branch', '--list'), '');
  rmSync(join(root, '.git/hooks/pre-commit'));
  git('config', 'commit.gpgsign', 'true');
  git('config', 'gpg.format', 'ssh');
  git('config', 'user.signingkey', join(root, 'missing'));
  await assert.rejects(apply(edit), /签名/);
  assert.equal(git('branch', '--list'), '');
});

test('T241 native create, switch, stale target and conflicting local changes', {
  skip,
}, async (t) => {
  const { git, write, read, preview, apply, signal } = operations(t);
  write('a', 'base');
  git('add', 'a');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD').trim();
  const feature = await apply({ action: 'create', branch: 'feature/demo' });
  assert.equal(feature.branch, 'feature/demo');
  assert.equal(feature.head, base);
  write('a', 'feature');
  git('add', 'a');
  git('commit', '-qm', 'feature');
  const main = { action: 'switch', branch: 'main' };
  const old = await preview(main);
  git('branch', '-f', 'main', 'HEAD');
  await assert.rejects(old.apply(signal), { status: 409 });
  git('branch', '-f', 'main', base);
  write('a', 'local');
  await assert.rejects(apply(main), /切换/);
  assert.equal(read('a'), 'local');
  assert.equal(git('branch', '--show-current').trim(), 'feature/demo');
  write('a', 'feature');
  const result = await apply(main);
  assert.equal(result.branch, 'main');
  assert.equal(result.head, base);
  assert.equal(read('a'), 'base');
});

test('T242 native SSH signing creates a signed commit using a disposable test identity', {
  skip,
}, async (t) => {
  const { write, home, git, apply } = operations(t);
  const key = join(home, 'fixture');
  execFileSync(
    'ssh-keygen',
    ['-q', '-t', 'ed25519', '-N', '', '-C', 'test@example.invalid', '-f', key],
    { windowsHide: true, stdio: 'pipe' },
  );
  git('config', 'commit.gpgSign', 'true');
  git('config', 'gpg.format', 'ssh');
  git('config', 'user.signingkey', key);
  write('signed.txt', 'sample');
  git('add', 'signed.txt');
  const result = await apply({ action: 'commit', message: 'signed fixture' });
  assert.equal(result.signed, true);
  assert.match(git('cat-file', 'commit', result.head), /^gpgsig -----BEGIN SSH SIGNATURE-----/m);
});

test('T245 native switch refuses to overwrite an ignored local file', { skip }, async (t) => {
  const { git, write, read, apply } = operations(t);
  write('.gitignore', 'cache.txt\n');
  git('add', '.gitignore');
  git('commit', '-qm', 'base');
  git('switch', '-qc', 'feature');
  write('cache.txt', 'target');
  git('add', '-f', 'cache.txt');
  git('commit', '-qm', 'target');
  git('switch', '-q', 'main');
  write('cache.txt', 'local');
  await assert.rejects(apply({ action: 'switch', branch: 'feature' }), /切换/);
  assert.equal(git('branch', '--show-current').trim(), 'main');
  assert.equal(read('cache.txt'), 'local');
});

test('T246 a hook changing the staged tree is reported with the actual commit and affected paths', {
  skip,
}, async (t) => {
  const { write, git, apply } = operations(t);
  write('a', 'initial');
  git('add', 'a');
  write('formatted', 'formatted');
  write('.git/hooks/pre-commit', '#!/bin/sh\ngit add formatted\n');
  const receipt = await apply({ action: 'commit', message: 'check' });
  assert.equal(receipt.head, git('rev-parse', 'HEAD').trim());
  assert.equal(git('rev-list', '--count', 'HEAD').trim(), '1');
  assert.match(receipt.warning, /已提交.*formatted/);
});

test('B6c T408 retained preview preserves index review and invalidates branch approval', {
  skip,
}, async (t) => {
  const { files, git, write, read, preview, signal } = operations(t);
  write('source.txt', 'first');
  git('add', 'source.txt');
  git('commit', '-m', 'initial');
  git('branch', 'other');
  write('source.txt', 'second');
  git('add', 'source.txt');
  git('commit', '-m', 'second');
  const change = { action: 'switch', branch: 'other' };
  const old = await preview(change);
  const started = Promise.withResolvers();
  const stop = new AbortController();
  const running = prepareWindowsCommand(files, {
    purpose: 'preview',
    command: 'Set-Content (Join-Path $env:TEMP cache.txt) ok; Start-Sleep -Seconds 100',
  }).run({ signal: stop.signal, onStarted: started.resolve, onData() {} });
  try {
    await Promise.race([started.promise, running.then(() => assert.fail('preview exited'))]);
    await assert.rejects(old.apply(signal), { status: 409 });
    const cancelled = await preview(change);
    assert.match(cancelled.plan.warning, /预览服务/);
    assert.equal(git('branch', '--show-current').trim(), 'main');
    assert.equal(read('source.txt'), 'second');
    write('source.txt', 'staged');
    git('add', 'source.txt');
    write('source.txt', 'third');
    const commit = { action: 'commit', message: 'only staged' };
    const reviewed = await preview(commit);
    await reviewed.apply(signal);
    assert.equal(git('show', 'HEAD:source.txt'), 'staged');
    assert.equal(read('source.txt'), 'third');
    git('add', 'source.txt');
    const stale = await preview(commit);
    write('source.txt', 'fourth');
    git('add', 'source.txt');
    await assert.rejects(stale.apply(signal), { status: 409 });
  } finally {
    stop.abort();
    assert.equal((await running).state, 'cancelled');
  }
  assert.doesNotMatch((await preview(change)).plan.warning, /预览服务/);
});
