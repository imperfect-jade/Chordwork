import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { localFolders, ProjectFiles, queryGit } from '@chordwork/adapters';
import { gitQuerySchema } from '@chordwork/contracts';
import { inspectGit } from '../packages/adapters/dist/sandbox/git.js';
import { parseDiff, parseStatus } from '../packages/adapters/dist/sandbox/git-output.js';
import { initGit } from './support/git.mjs';
import { projectTemp } from './support/project-temp.mjs';

const skip = process.platform !== 'win32' || process.env.CHORDWORK_TEST_MXC !== '1';
const status = { action: 'status' };
const diff = (scope, path) => ({ action: 'diff', scope, path });
function fixture(t) {
  const home = projectTemp('cw-review-');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, '项目');
  mkdirSync(root);
  const files = new ProjectFiles(localFolders.bind(root, false, []), ':memory:');
  const write = (name, text) => writeFileSync(join(root, name), text);
  const signal = AbortSignal.timeout(90000);
  const live = (query) => queryGit(files, query, signal);
  return {
    root,
    write,
    files,
    live,
    init() {
      const git = initGit(root);
      const query = (q) => inspectGit(files, q, async (args) => git(...args), [], signal);
      return { git, query };
    },
  };
}

test('T222 native Git results keep staged, disk and untracked changes separate', async (t) => {
  const { write, init } = fixture(t);
  const { git, query } = init();
  const name = '中文 [a] b.txt';
  assert.equal((await query(status)).head, null);
  await assert.rejects(query(diff('head')), { status: 409 });
  write(name, '1\n2\n3\n');
  write('old', 'hello\n');
  write('.gitignore', 'ignored\n');
  write('oldsecret', 'API_KEY=private-test-marker\n');
  write('bin', Buffer.from([0, 20]));
  git('add', '.');
  assert.match((await query(diff('staged', name))).patch, /new file mode/);
  git('commit', '-qm', 'initial');
  git('mv', 'old', 'new');
  write(name, 'staged\n2\n3\n');
  git('add', name);
  write(name, 'staged\ndisk\n3\n');
  write('oldsecret', 'safe\n');
  write('bin', Buffer.from([0, 30]));
  write('ignored', 'local\n');
  write('extra', 'new text\n');
  const state = await query(status);
  assert.equal(state.branch, 'main');
  assert.equal(state.entries.find((e) => e.path === name).status, 'MM');
  assert.equal(state.entries.find((e) => e.path === 'new').from, 'old');
  const staged = await query(diff('staged', name));
  assert.match(staged.patch, /\+staged/);
  assert.doesNotMatch(staged.patch, /disk/);
  assert.match((await query(diff('staged', 'new'))).patch, /rename from old/);
  const unstaged = await query(diff('unstaged', name));
  assert.match(unstaged.patch, /\+disk/);
  assert.doesNotMatch(unstaged.patch, /\+staged/);
  assert.deepEqual((await query(diff('head', name))).entries[0].lines, { added: 2, removed: 2 });
  assert.equal((await query(diff('unstaged'))).entries.find((e) => e.path === 'bin').lines, null);
  await assert.rejects(query(diff('unstaged', 'bin')), { status: 415 });
  await assert.rejects(query(diff('unstaged', 'oldsecret')), { status: 403 });
  await assert.rejects(query(diff('untracked', '../oops')), { status: 403 });
  assert.deepEqual((await query(diff('untracked'))).entries, [{ path: 'extra', status: '??' }]);
  assert.match((await query(diff('untracked', 'extra'))).patch, /\+new text/);
  const first = await query({ ...diff('unstaged', name), limit: 2 });
  const next = { ...diff('unstaged', name), offset: first.nextOffset, version: first.version };
  assert.equal(first.patch + (await query(next)).patch, unstaged.patch);
  write(name, 'staged\nother\n3\n');
  await assert.rejects(query(next), { status: 409 });
  git('switch', '--detach', '-q');
  assert.equal((await query(status)).branch, null);
});

test('T223 conflicts, truncated records and arbitrary Git input cannot look clean', async (t) => {
  const { write, init } = fixture(t);
  const { git, query } = init();
  write('a', 'base\n');
  git('add', 'a');
  git('commit', '-qm', 'base');
  git('switch', '-qc', 'other');
  write('a', 'other\n');
  git('commit', '-qam', 'other');
  git('switch', '-q', 'main');
  write('a', 'main\n');
  git('commit', '-qam', 'main');
  assert.throws(() => git('merge', 'other'));
  assert.equal((await query(status)).entries[0].status, 'UU');
  assert.deepEqual(
    (await query(diff('unstaged'))).entries.map((e) => e.status),
    ['U'],
  );
  await assert.rejects(query(diff('unstaged', 'a')), { status: 415 });
  assert.throws(() => parseStatus(''), { status: 502 });
  assert.throws(() => parseDiff(':bad\0'), { status: 502 });
  assert.equal(gitQuerySchema.safeParse({ ...status, argv: ['add'] }).success, false);
  assert.equal(gitQuerySchema.safeParse({ action: 'commit' }).success, false);
});

test('T224 Windows MXC Git queries ignore executable configuration, leave repository intact and enforce binding', {
  skip,
}, async (t) => {
  const { root, files, write, live, init } = fixture(t);
  const searchPath = process.env.PATH;
  try {
    process.env.PATH = '';
    await assert.rejects(live(status), { status: 503, message: /Git for Windows/ });
  } finally {
    process.env.PATH = searchPath;
  }
  for (const query of [status, { action: 'branches' }]) {
    await assert.rejects(live(query), {
      status: 404,
      message: /未检测到 Git 仓库.*初始化.*仓库根目录/,
    });
    assert.equal(existsSync(join(root, '.git')), false);
  }
  write('.git', 'gitdir: ../external\n');
  await assert.rejects(live(status), { status: 403 });
  rmSync(join(root, '.git'));
  const { git } = init();
  assert.equal((await live(status)).head, null);
  const path = '中文 [x] & y.txt';
  write(path, 'base\n');
  git('add', path);
  git('commit', '-qm', 'base');
  git('pack-refs', '--all');
  write(path, 'staged\n');
  git('add', path);
  write(path, 'disk\n');
  write('.gitattributes', '*.txt filter=probe diff=probe\n');
  const stop = 'echo forbidden >&2; exit 1';
  for (const key of [
    'filter.probe.clean',
    'diff.probe.textconv',
    'diff.external',
    'core.fsmonitor',
  ])
    git('config', key, stop);
  git('config', 'filter.probe.required', 'true');
  git('config', 'core.hooksPath', 'hooks');
  mkdirSync(join(root, 'hooks'));
  write('hooks/post-index-change', '#!/bin/sh\nexit 1\n');
  const snapshot = () =>
    readdirSync(root, { recursive: true })
      .sort()
      .map((name) => {
        const full = join(root, name);
        const st = statSync(full, { bigint: true });
        return [name, st.mtimeNs, st.isFile() ? readFileSync(full) : null];
      });
  const before = snapshot();
  const state = await live(status);
  assert.equal(state.entries.find((e) => e.path === path).status, 'MM');
  assert.ok(state.warnings.length);
  const result = await live(diff('unstaged', path));
  assert.match(result.patch, /-staged\r?\n\+disk/);
  assert.match((await live(diff('staged', path))).patch, /\+staged/);
  assert.deepEqual(snapshot(), before);
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(queryGit(files, status, abort.signal), { name: 'AbortError' });
  await assert.rejects(queryGit(files, status, AbortSignal.timeout(1)), { name: 'TimeoutError' });
  write('.git/objects/info/alternates', '../external');
  await assert.rejects(live(status), { status: 403 });
  assert.equal(existsSync(join(root, '.git/index.lock')), false);
});

for (const real of [false, true])
  test('T228 Git history, merge parent and branch comparisons ' +
    (real ? 'on Windows MXC' : 'from native Git'), { skip: real && skip }, async (t) => {
    const { write, init, live } = fixture(t);
    const { git, query } = init();
    const inspect = real ? live : query;
    const log = { action: 'log' };
    const path = '文件 [a].txt';
    const head = () => git('rev-parse', 'HEAD').trim();
    assert.deepEqual((await inspect(log)).commits, []);
    write(path, 'initial\n');
    write('token.txt', 'API_KEY=private-git-marker\n');
    git('add', '.');
    git('commit', '-qm', 'first');
    const first = head();
    git('branch', 'team/base');
    git('pack-refs', '--all');
    git('switch', '-qc', 'feature/ui');
    write(path, 'feature\n');
    git('rm', '-q', 'token.txt');
    git('commit', '-qam', 'feature title', '-m', 'API_KEY=private-message-marker');
    const feature = head();
    git('switch', '-q', 'main');
    write('main.txt', 'main\n');
    git('add', 'main.txt');
    git('commit', '-qm', 'on main');
    git('merge', '--no-ff', '-qm', 'merged', 'feature/ui');
    const merge = head();
    write(path, 'dirty\n');
    const index = await inspect({ action: 'branches' });
    assert.deepEqual(
      index.branches.map((b) => b.name),
      ['feature/ui', 'main', 'team/base'],
    );
    const one = await inspect({ ...log, limit: 1 });
    assert.equal(one.commits[0].id, merge);
    assert.equal(one.commits[0].parents[1], feature);
    const two = await inspect({ ...log, offset: one.nextOffset, version: one.version });
    assert.equal(two.commits.find((c) => c.id === feature).title, null);
    assert.doesNotMatch(JSON.stringify(two), /private-message-marker|feature title/);
    assert.equal((await inspect({ ...log, path })).commits[0].id, feature);
    const show = { action: 'show', commit: merge };
    assert.deepEqual(
      (await inspect({ ...show, parent: 2 })).entries.map((e) => e.path),
      ['main.txt'],
    );
    const created = await inspect({ ...show, commit: first, path });
    assert.equal(created.comparison.from, null);
    assert.match(created.patch, /new file mode/);
    const selected = await inspect({ ...show, path });
    assert.match(selected.patch, /\+feature/);
    assert.doesNotMatch(selected.patch, /dirty/);
    await assert.rejects(inspect({ ...show, path: 'token.txt' }), { status: 403 });
    const branch = { ...diff('branch'), base: 'team/base' };
    const comparison = await inspect(branch);
    assert.deepEqual(comparison.comparison, { from: first, to: merge, base: first });
    const detail = await inspect({ ...branch, path, snapshot: comparison.snapshot });
    assert.match(detail.patch, /\+feature/);
    assert.doesNotMatch(detail.patch, /dirty/);
    await assert.rejects(inspect({ ...branch, base: 'HEAD~1' }), { status: 404 });
    git('branch', '-f', 'team/base', feature);
    await assert.rejects(inspect({ ...branch, path, snapshot: comparison.snapshot }), {
      status: 409,
    });
    git('commit', '-qam', 'later');
    await assert.rejects(inspect({ ...log, offset: 1, version: one.version }), { status: 409 });
    assert.equal(gitQuerySchema.safeParse({ ...show, commit: 'HEAD~1' }).success, false);
  });
