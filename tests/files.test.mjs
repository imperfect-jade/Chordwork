import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { ProjectFiles, recordedPatch, windowsForegroundAvailable } from '@chordwork/adapters';
import { ChatClient, fileApprovalDetail } from '@chordwork/client';
import { fileChangeSchema } from '@chordwork/contracts';
import { ChatApi } from '../apps/server/dist/chat-api.js';
import { createLocalServer } from '../apps/server/dist/server.js';
import { inspectSandbox } from '../packages/adapters/dist/sandbox/verify.js';
import { initGit } from './support/git.mjs';
import { modelServer } from './support/model.mjs';
import { liveShell, projectApi } from './support/project-api.mjs';
import { projectTemp } from './support/project-temp.mjs';

// Live acceptance must fail if the requested backend is missing. Ordinary
// development on unsupported hosts can still exercise the other file tools.
const skipSearch =
  process.env.CHORDWORK_TEST_MXC !== '1' &&
  ((process.platform === 'win32' && !windowsForegroundAvailable()) ||
    ['unsupported-platform', 'backend-unavailable', 'policy-unavailable'].includes(
      (await inspectSandbox()).status,
    ));

const readOnlyTools = [
  'ask_user',
  'diff',
  'file_history',
  'find',
  'get_knowledge',
  'get_task',
  ...(windowsForegroundAvailable() ? ['git'] : []),
  'grep',
  'ls',
  ...(liveShell ? ['powershell'] : []),
  'read',
  'search_knowledge',
  'update_knowledge',
  'update_task',
];

async function setup(t, selectShell) {
  const home = projectTemp('cw-disk-');
  const root = join(home, '游戏');
  mkdirSync(root);
  const dir = join(root, 'src');
  mkdirSync(dir);
  const data = join(root, 'private');
  mkdirSync(data);
  const api = projectApi(join(data, 'chat.sqlite'), selectShell);
  const server = createLocalServer(api);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await api.close();
    rmSync(home, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const cli = new ChatClient(origin, api.cliToken);
  const guest = new ChatClient(origin);
  const web = new ChatClient(origin, await guest.pair(await cli.pairingCode()));
  const { id } = await cli.createProject({
    id: crypto.randomUUID(),
    name: '游戏',
    root,
    createFolder: false,
  });
  const port = String(server.address().port);
  writeFileSync(join(data, `cli-${port}.token`), api.cliToken);
  function command(args, input = '') {
    return new Promise((resolve, reject) => {
      const child = execFile(
        process.execPath,
        ['apps/cli/dist/main.js', ...args, '--json'],
        {
          env: { ...process.env, CHORDWORK_HOME: data, CHORDWORK_PORT: port },
          windowsHide: true,
        },
        (error, out, err) => (error ? reject(new Error(err)) : resolve(JSON.parse(out))),
      );
      child.stdin.end(input);
    });
  }
  return { web, cli, guest, id, root, dir, home, command, api };
}
test('T274 editor links bind to an existing local project and encode filenames without reading contents', async (t) => {
  const { web, guest, id, root, dir, home } = await setup(t);
  const name = '示例 #1% &+.bin';
  const path = `src/${name}`;
  writeFileSync(join(dir, name), Buffer.alloc(1024 * 1024 + 1));
  const folder = await web.editorUri(id, 0);
  assert.equal(folder, `vscode://file${pathToFileURL(root).pathname}/`);
  const uri = await web.editorUri(id, 0, path);
  assert.equal(uri, `vscode://file${pathToFileURL(join(dir, name)).pathname}`);
  assert.ok(uri.includes('%23') && uri.includes('%25'));
  await assert.rejects(guest.editorUri(id, 0, path), { status: 401 });
  await assert.rejects(web.editorUri(id, 1, path), { status: 409 });
  await assert.rejects(web.editorUri(id, 0, 'src/missing.txt'), { status: 404 });
  writeFileSync(join(home, 'outside.txt'), 'fixture');
  linkSync(join(home, 'outside.txt'), join(dir, 'alias'));
  for (const unsafe of [
    '../outside.txt',
    'src/alias',
    'private/chat.sqlite',
    'src',
    join(dir, name),
    'vscode://file/x',
  ]) {
    await assert.rejects(web.editorUri(id, 0, unsafe), (e) => [400, 403].includes(e.status));
  }
});

test('T225 Git client and CLI share read-only status and reject missing pairing, unsafe inputs or stale binding', {
  skip: process.platform !== 'win32' || process.env.CHORDWORK_TEST_MXC !== '1',
}, async (t) => {
  const { web, guest, root, id, command } = await setup(t);
  const status = { action: 'status' };
  await assert.rejects(guest.git(id, 0, status), { status: 401 });
  await assert.rejects(web.git(id, 1, status), { status: 409 });
  await assert.rejects(web.git(id, 0, { ...status, argv: ['add'] }), { status: 400 });
  initGit(root);
  writeFileSync(join(root, '.gitignore'), 'private/\n');
  writeFileSync(join(root, 'a.txt'), 'hello\n');
  const [one, two] = await Promise.all([web.git(id, 0, status), web.git(id, 0, status)]);
  assert.equal(one, two);
  assert.deepEqual(await command(['git', 'status', id]), one);
  assert.deepEqual(
    one.entries.map((e) => e.path),
    ['.gitignore', 'a.txt'],
  );
  assert.match((await command(['git', 'diff', id, 'untracked', 'a.txt'])).patch, /\+hello/);
});

test('T162 file tools, search and commands share project boundaries and reserved paths', async (t) => {
  const { web, cli, id, root, home, api } = await setup(t);
  const files = api.files(id, { bindingVersion: 0 });
  const signal = AbortSignal.timeout(10000);
  mkdirSync(join(root, '.git'));
  mkdirSync(join(home, 'other'));
  symlinkSync(join(home, 'other'), join(root, 'link'), 'junction');
  writeFileSync(join(home, 'outside'), 'outside');
  linkSync(join(home, 'outside'), join(root, 'alias'));
  writeFileSync(join(root, 'src/.cw-write-pending'), 'unfinished');
  writeFileSync(join(root, '.git/config'), 'metadata');
  writeFileSync(join(root, 'src/plain.txt'), 'plain');
  await web.setPermission({ projectId: id, mode: 'none' });
  assert.equal((await cli.readFile(id, 'src/plain.txt')).text, 'plain');
  const meta = await web.readFile(id, '.git/config');
  assert.equal(meta.readOnly, true);
  await assert.rejects(cli.saveFile(id, '.git/config', 'changed', meta.version), { status: 403 });
  assert.ok(files.commandScope().metadata.some((path) => path.endsWith('.git')));
  await assert.rejects(files.prepareDeletion('.git/config'), { status: 403 });
  await assert.rejects(files.prepareDeletion('src'), { status: 400 });
  const target = files.searchTarget('', false);
  assert.ok(target.allows('.git/config', false));
  const search = await target.prepare(signal);
  const command = await files.commandScope().deniedPaths(signal);
  assert.deepEqual(new Set(search.deniedPaths), new Set(command));
  for (const [path, blocked] of [
    ['private/chat.sqlite', 'private'],
    ['link/data', 'link'],
    ['alias', 'alias'],
    ['src/.cw-write-pending', 'src/.cw-write-pending'],
  ]) {
    await assert.rejects(web.readFile(id, path), { status: 403 });
    await assert.rejects(cli.saveFile(id, path, 'changed', null), { status: 403 });
    assert.throws(() => files.searchTarget(path, true), { status: 403 });
    await assert.rejects(files.prepareDeletion(path), { status: 403 });
    assert.equal(target.allows(path, false), false);
    assert.ok(command.includes(join(root, blocked)), blocked);
  }
  assert.ok(!command.includes(join(root, 'src/plain.txt')));
  assert.deepEqual(
    (await web.listFiles(id, 'src')).entries.map((e) => e.path),
    ['src/plain.txt'],
  );
});

test('T244 a preview cannot survive service restart or publish changes without approval', {
  skip: process.platform !== 'win32' || process.env.CHORDWORK_TEST_MXC !== '1',
}, async (t) => {
  const home = projectTemp('cw-git-restart-');
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  const root = join(home, 'repo');
  mkdirSync(root);
  mkdirSync(join(home, 'private'));
  const git = initGit(root);
  writeFileSync(join(root, 'a'), 'base');
  git('add', 'a');
  git('commit', '-qm', 'base');
  const database = join(home, 'private', 'state.sqlite');
  async function open() {
    const api = new ChatApi(database);
    const server = createLocalServer(api);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const client = new ChatClient(`http://127.0.0.1:${server.address().port}`, api.cliToken);
    return {
      client,
      close: async () => {
        server.close();
        server.closeAllConnections();
        await api.close();
      },
    };
  }
  const first = await open();
  let id, confirmation;
  try {
    id = (
      await first.client.createProject({
        id: crypto.randomUUID(),
        name: 'restart',
        root,
        createFolder: false,
      })
    ).id;
    confirmation = (await first.client.previewGit(id, 0, { action: 'create', branch: 'pending' }))
      .confirmation;
  } finally {
    await first.close();
  }
  const second = await open();
  try {
    await assert.rejects(second.client.applyGit(id, 0, confirmation), { status: 409 });
    assert.equal((await second.client.git(id, 0, { action: 'status' })).branch, 'main');
    assert.equal(git('branch', '--list', 'pending'), '');
  } finally {
    await second.close();
  }
});

test('T243 Web, CLI and Pi share one-time local Git approvals, disclose other staged paths, retain turn history', {
  skip: process.platform !== 'win32' || process.env.CHORDWORK_TEST_MXC !== '1',
}, async (t) => {
  const path = 'src/change.txt';
  const steps = [
    { tool: 'write', args: { path, content: 'agent\n' } },
    { tool: 'git', args: { action: 'stage', path } },
    { tool: 'git', args: { action: 'commit', message: '合并两项已暂存改动' } },
    { tool: 'git', args: { action: 'create', branch: 'rejected' } },
    { parts: ['done'] },
  ];
  const { web, cli, guest, command, root, id, input, requests, home } = await directoryTurn(
    t,
    (_, n) => steps[n - 1],
    true,
  );
  const git = initGit(root);
  git('config', 'user.name', 'Local Fixture');
  git('config', 'user.email', 'private-fixture@example.invalid');
  git('config', 'core.hooksPath', '.git/hooks');
  git('config', 'commit.gpgSign', 'false');
  for (const [name, value] of Object.entries({
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(home, 'empty'),
  })) {
    const old = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (old === undefined) delete process.env[name];
      else process.env[name] = old;
    });
  }
  writeFileSync(join(root, '.gitignore'), 'private/\n');
  writeFileSync(join(root, 'prior'), 'user\n');
  git('add', 'prior');
  const confirmed = [];
  const turn = await runTurn(web, input, (request) => {
    const plan = request.git;
    confirmed.push(plan.edit.action);
    if (plan.edit.action !== 'commit') return false;
    assert.deepEqual(plan.outside, ['prior']);
    assert.equal(plan.entries.length, 2);
    assert.match(fileApprovalDetail(request).rows.join('\n'), /本轮未记录.*prior/);
    return true;
  });
  assert.deepEqual(confirmed, ['commit', 'create']);
  assert.deepEqual(
    turn.tools.map((e) => e.state),
    ['completed', 'completed', 'completed', 'denied'],
  );
  assert.equal(git('show', 'HEAD:prior'), 'user\n');
  assert.equal(git('show', 'HEAD:src/change.txt'), 'agent\n');
  assert.equal(git('branch', '--show-current').trim(), 'main');
  assert.equal((await web.history(turn.chatId)).turns[0].changes[0].path, path);
  assert.doesNotMatch(JSON.stringify(requests), /private-fixture|Local Fixture/);
  assert.ok(requests[3].body.messages.at(-1).content.includes(git('rev-parse', 'HEAD').trim()));
  const edit = { action: 'create', branch: 'feature/checked' };
  await assert.rejects(guest.previewGit(id, 0, edit), { status: 401 });
  const plan = await web.previewGit(id, 0, edit);
  await assert.rejects(cli.applyGit(id, 1, plan.confirmation), { status: 409 });
  assert.equal((await command(['git', 'apply', id, plan.confirmation])).branch, edit.branch);
  await assert.rejects(web.applyGit(id, 0, plan.confirmation), { status: 409 });
  const back = await command(['git', 'switch', id, 'main']);
  assert.equal((await web.applyGit(id, 0, back.confirmation)).branch, 'main');
});

test('T233 Web, CLI and writable Pi directly stage and unstage, only init needs approval', {
  skip: process.platform !== 'win32' || process.env.CHORDWORK_TEST_MXC !== '1',
}, async (t) => {
  const path = 'src/sample.txt';
  const steps = [
    { tool: 'git', args: { action: 'init' } },
    { tool: 'write', args: { path, content: 'created\n' } },
    { tool: 'git', args: { action: 'stage', path } },
    { tool: 'git', args: { action: 'diff', scope: 'staged', path } },
    { tool: 'git', args: { action: 'unstage', path } },
    { parts: ['done'] },
    { parts: ['readonly'] },
  ];
  const { web, cli, guest, input, requests, root, id, command } = await directoryTurn(
    t,
    (_, n) => steps[n - 1],
    true,
  );
  const before = { action: 'stage', path: 'ready.txt' };
  await assert.rejects(guest.editGitIndex(id, 0, before), { status: 401 });
  await assert.rejects(web.editGitIndex(id, 1, before), { status: 409 });
  await assert.rejects(web.editGitIndex(id, 0, { ...before, patch: 'fake' }), { status: 400 });
  await assert.rejects(web.editGitIndex(id, 0, { action: 'init' }), { status: 400 });
  await assert.rejects(web.previewGit(id, 0, before), { status: 400 });
  writeFileSync(join(root, '.gitignore'), 'private/\n');
  const approvals = [];
  const turn = await runTurn(web, input, (request) => {
    approvals.push(request.git.edit.action);
    return request.git.edit.action === 'init';
  });
  assert.deepEqual(approvals, ['init']);
  assert.match(requests[4].body.messages.at(-1).content, /\+created/);
  assert.deepEqual(
    turn.tools.map((e) => e.state),
    ['completed', 'completed', 'completed', 'completed', 'completed'],
  );
  const git = initGit(root, false);
  assert.equal(git('diff', '--cached'), '');
  assert.equal(readFileSync(join(root, path), 'utf8'), 'created\n');
  writeFileSync(join(root, 'ready.txt'), 'manual\n');
  await web.editGitIndex(id, 0, before);
  assert.equal(git('show', ':ready.txt'), 'manual\n');
  assert.deepEqual(await command(['git', 'unstage', id, 'ready.txt']), { ok: true });
  assert.equal(git('diff', '--cached'), '');
  assert.deepEqual(await command(['git', 'stage', id, path]), { ok: true });
  assert.equal(git('show', ':src/sample.txt'), 'created\n');
  const preview = await web.previewRecovery({
    chatId: input.chatId,
    turnId: input.id,
    mode: 'turn',
    bindingVersion: 0,
  });
  assert.match(preview.warning, /src\/sample\.txt/);
  await web.editGitIndex(id, 0, { action: 'unstage', path });
  assert.equal(git('diff', '--cached'), '');
  await web.setPermission({ chatId: input.chatId, mode: 'read-only' });
  await runTurn(cli, { ...input, version: 1, id: crypto.randomUUID(), permission: 'read-only' });
  const spec = requests.at(-1).body.tools.find((t) => t.function.name === 'git').function;
  for (const action of ['init', 'stage', 'unstage', 'commit', 'create', 'switch'])
    assert.ok(!spec.parameters.properties.action.enum.includes(action));
});

test('T163 rebinding invalidates file, search and command handles even if the old folder still exists', async (t) => {
  const { api, id, root, home, web, cli } = await setup(t);
  const old = api.files(id, { bindingVersion: 0 });
  writeFileSync(join(root, 'old.txt'), 'old');
  const target = old.searchTarget('', false);
  const search = await target.prepare(AbortSignal.timeout(5000));
  const command = old.commandScope();
  const replacement = join(home, 'replacement');
  mkdirSync(replacement);
  const request = { projectId: id, root: replacement, bindingVersion: 0 };
  const preview = await web.previewRebind(request);
  await cli.rebindProject(request, preview.confirmation);
  assert.throws(() => search.verify(), { status: 409 });
  assert.throws(() => command.verify(), { status: 409 });
  assert.throws(() => old.read('old.txt'), { status: 409 });
  assert.throws(() => old.save('new.txt', 'stale', null), { status: 409 });
  await assert.rejects(web.listFiles(id, '', 0), { status: 409 });
  assert.ok(!existsSync(join(root, 'build')) && !existsSync(join(root, 'new.txt')));
});
test('T169 disconnecting a file search cancels server work without revoking other clients', {
  timeout: 8000,
}, async (t) => {
  const { web, cli, id } = await setup(t);
  const entered = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  const execute = ProjectFiles.prototype.execute;
  t.mock.method(ProjectFiles.prototype, 'execute', async function (input, signal) {
    if (input.action !== 'search') return execute.call(this, input, signal);
    entered.resolve();
    await once(signal, 'abort');
    stopped.resolve();
    signal.throwIfAborted();
  });
  const controller = new AbortController();
  const result = assert.rejects(web.searchFiles(id, 'fixture', 'text', controller.signal));
  await entered.promise;
  controller.abort();
  await Promise.all([result, stopped.promise]);
  assert.ok((await cli.listFiles(id)).entries.some((entry) => entry.path === 'src'));
});

test('project files require pairing, a bound directory and portable relative paths', async (t) => {
  const { web, guest, id, root, home } = await setup(t);
  writeFileSync(join(home, 'outside'), 'secret');
  mkdirSync(join(root, '.git'));
  writeFileSync(join(root, '.env.local'), 'secret');
  symlinkSync(home, join(root, 'external'), 'junction');
  linkSync(join(home, 'outside'), join(root, 'alias'));
  await assert.rejects(guest.listFiles(id), { status: 401 });
  await assert.rejects(web.listFiles(crypto.randomUUID()), { status: 404 });
  for (const path of [
    '../outside',
    '/outside',
    'C:/outside',
    'src/../outside',
    'a//file',
    'src\\file',
    'file:ads',
    'con.txt',
    'file.',
    './a',
    'bad\u0000name',
  ]) {
    await assert.rejects(web.readFile(id, path), { status: 400 }, path);
    await assert.rejects(web.saveFile(id, path, 'bad', null), { status: 400 }, path);
  }
  for (const path of ['external/outside', 'private/chat.sqlite', 'alias']) {
    await assert.rejects(web.readFile(id, path), { status: 403 }, path);
    await assert.rejects(web.saveFile(id, path, 'bad', null), { status: 403 }, path);
  }
  assert.equal(readFileSync(join(home, 'outside'), 'utf8'), 'secret');
  const list = await web.listFiles(id);
  assert.ok(list.entries.some((e) => e.path === 'src' && e.directory));
  assert.ok(!list.entries.some((e) => ['private', 'external'].includes(e.path)));
  assert.ok(list.entries.some((e) => e.path === '.env.local'));
  assert.equal((await web.readFile(id, '.env.local')).text, 'secret');
  renameSync(join(root, 'src'), join(root, 'old'));
  symlinkSync(home, join(root, 'src'), 'junction');
  await assert.rejects(web.createDirectory(id, 'src/bad'), { status: 403 });
  assert.ok(!existsSync(join(home, 'bad')));
});
test('UTF-8 edits compare raw versions, preserve BOM, CRLF and mode, and never clobber new files', async (t) => {
  const { web, cli, id, dir } = await setup(t);
  const path = 'src/音量.ts';
  const file = join(dir, '音量.ts');
  writeFileSync(file, '\uFEFF// 音乐\r\nvolume=80\r\n');
  chmodSync(file, 0o755);
  const mode = statSync(file).mode;
  const snapshot = await cli.readFile(id, path);
  assert.equal(snapshot.text, '// 音乐\nvolume=80\n');
  assert.equal(snapshot.eol, 'CRLF');
  assert.equal(snapshot.bom, true);
  const saved = await web.saveFile(id, path, snapshot.text.replace('80', '60'), snapshot.version);
  assert.notEqual(saved.version, snapshot.version);
  assert.equal(readFileSync(file, 'utf8'), '\uFEFF// 音乐\r\nvolume=60\r\n');
  assert.equal(statSync(file).mode, mode);
  await assert.rejects(cli.saveFile(id, path, 'stale', snapshot.version), { status: 409 });
  await assert.rejects(web.saveFile(id, path, 'oops', null), { status: 409 });
  assert.deepEqual(readdirSync(dir), ['音量.ts']);
  await web.createDirectory(id, 'src/docs');
  await assert.rejects(web.createDirectory(id, 'src/docs'), { status: 409 });
  await web.saveFile(id, 'src/docs/empty.md', '', null);
  assert.equal((await cli.readFile(id, 'src/docs/empty.md')).text, '');
  const writes = await Promise.allSettled(
    ['a', 'b'].map((value) => web.saveFile(id, path, value, saved.version)),
  );
  assert.equal(writes.filter((w) => w.status === 'fulfilled').length, 1);
  assert.equal(writes.find((w) => w.status === 'rejected').reason.status, 409);
});
test('Pi powers literal project search and omits app data and links', async (t) => {
  if (skipSearch) return t.skip('MXC search backend unavailable');
  const { web, id, dir, root, home } = await setup(t);
  writeFileSync(join(root, 'index.ts'), 'header\nfoo[1] bar\n');
  writeFileSync(join(dir, 'index.ts'), 'FoO[1] baz\n');
  writeFileSync(join(dir, 'invalid'), Buffer.from([0xff]));
  writeFileSync(join(dir, 'binary'), Buffer.from([0, 1]));
  writeFileSync(join(dir, 'large'), 'x'.repeat(1024 * 1024 + 1));
  symlinkSync(home, join(dir, 'loop'), 'junction');
  writeFileSync(join(root, '.env'), 'foo[1]');
  writeFileSync(join(root, '.ignore'), '.env\n');
  writeFileSync(join(root, 'private/internal.txt'), 'foo[1]');
  writeFileSync(join(home, 'outside.txt'), 'foo[1]');
  linkSync(join(home, 'outside.txt'), join(root, 'alias.txt'));
  assert.deepEqual((await web.searchFiles(id, 'INDEX', 'path')).hits.map((h) => h.path).sort(), [
    'index.ts',
    'src/index.ts',
  ]);
  const result = await web.searchFiles(id, 'foo[1]', 'text');
  assert.deepEqual(result.hits.map((h) => [h.path, h.line]).sort(), [
    ['index.ts', 2],
    ['src/index.ts', 1],
  ]);
  assert.equal(result.incomplete, true);
  assert.equal(result.truncated, false);
  assert.ok(result.skipped >= 2);
  assert.deepEqual((await web.searchFiles(id, 'internal.txt', 'path')).hits, []);
  const named = 'src/场景-1- demo[2].ts';
  writeFileSync(join(root, named), 'header\npriority:42: ok');
  assert.deepEqual((await web.searchFiles(id, '[2]', 'path')).hits, [{ path: named }]);
  assert.deepEqual((await web.searchFiles(id, 'priority', 'text')).hits, [
    { path: named, line: 2, excerpt: 'priority:42: ok' },
  ]);
  for (const path of ['src/binary', 'src/invalid', 'src/large'])
    await assert.rejects(web.readFile(id, path), (e) => e.status === 413 || e.status === 415);
  assert.deepEqual((await web.index()).chats, []);
});
test('offline searches report missing Pi binaries without falling back to a host scan', async (t) => {
  if (process.platform !== 'linux' && !windowsForegroundAvailable())
    return t.skip('Host cannot reach binary discovery');
  const { root, home, dir } = await setup(t);
  writeFileSync(join(dir, 'sample.ts'), 'fixture');
  // Executables supplied by the project must not be selected even on PATH.
  for (const name of ['fd', 'fdfind', 'rg'])
    writeFileSync(join(root, process.platform === 'win32' ? `${name}.exe` : name), '', {
      mode: 0o755,
    });
  // A separate process keeps PATH and Pi discovery isolated from other test cases.
  const probe = `
    import assert from 'node:assert/strict';
    import { localFolders, ProjectFiles } from '@chordwork/adapters';
    process.env.PATH = process.argv[1];
    const files = new ProjectFiles(localFolders.bind(process.argv[1], false, []), ':memory:');
    for (const [kind, binary] of [['path', 'fd'], ['text', 'rg']]) {
      const request = { action: 'search', kind, query: kind === 'path' ? 'sample' : 'fixture' };
      await assert.rejects(files.execute(request, new AbortController().signal),
        error => error.status === 503 && error.message.includes(binary));
    }
  `;
  const child = execFile(process.execPath, ['--input-type=module', '-e', probe, root], {
    env: { ...process.env, PI_CODING_AGENT_DIR: home, PI_OFFLINE: '1' },
    windowsHide: true,
  });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
});

test('a replaced project root suspends file access even when an identical name reappears', async (t) => {
  const { web, id, root } = await setup(t);
  const nested = join(root, 'src');
  const p = await web.createProject({
    id: crypto.randomUUID(),
    root: nested,
    name: '子工程',
    createFolder: false,
  });
  renameSync(nested, join(root, 'archived'));
  await assert.rejects(web.listFiles(p.id), { status: 409 });
  mkdirSync(nested);
  await assert.rejects(web.saveFile(p.id, 'demo.txt', 'oops', null), { status: 409 });
  assert.deepEqual(readdirSync(nested), []);
  assert.equal((await web.listFiles(id)).entries.length, 2);
});

async function runTurn(client, input, confirm = () => true) {
  const handled = new Set();
  for await (const e of client.events(AbortSignal.timeout(45000))) {
    if (e.type === 'ready') await client.send(input);
    if (e.type === 'turn' && e.turn.id === input.id && e.turn.fileApproval) {
      const request = e.turn.fileApproval;
      if (handled.has(request.id)) continue;
      handled.add(request.id);
      const decision = { chatId: input.chatId, turnId: input.id, id: request.id };
      const allow = await confirm(request, decision);
      if (allow !== undefined) await client.decideFile({ ...decision, allow });
    }
    if (e.type === 'turn' && e.turn.id === input.id && e.turn.status !== 'running') return e.turn;
  }
}

test('T202 delete captures binary bytes up to 2 MiB, shows oversized warnings and leaves denied files intact', async (t) => {
  const paths = ['src/texture.bin', 'src/large.bin', 'src/keep.bin', 'src/file.txt'];
  const calls = paths.map((path) => ({ tool: 'delete', args: { path } }));
  const steps = [
    ...calls,
    { tool: 'file_history', args: {} },
    { tool: 'diff', args: {} },
    { tool: 'diff', args: { turn: 1, path: paths[0], compare: 'after_to_disk' } },
    { tool: 'diff', args: { turn: 1, path: paths[0], compare: 'before_to_disk' } },
    { parts: ['done'] },
  ];
  const { web, cli, dir, input, requests } = await directoryTurn(t, (_, n) => steps[n - 1], true);
  const binary = Buffer.alloc(2 * 1024 * 1024);
  binary.write('private-binary-fixture');
  const original = [
    binary,
    Buffer.alloc(binary.length + 1),
    binary,
    Buffer.from('ordinary text\n'),
  ];
  const files = paths.map((p) => join(dir, p.slice(4)));
  for (const [i, file] of files.entries()) writeFileSync(file, original[i]);
  const approvals = [];
  const turn = await runTurn(web, input, (request) => {
    approvals.push(request.backup);
    if (request.backup === 'oversized')
      assert.match(fileApprovalDetail(request).warning, /超过 2 MiB.*无法.*恢复/);
    assert.ok(existsSync(files[paths.indexOf(request.path)]));
    return request.path !== paths[2];
  });
  assert.deepEqual(approvals, ['temporary', 'oversized', 'temporary', 'text']);
  const { rows } = await cli.debugPage({ chatId: input.chatId, turnId: input.id });
  const tools = rows.filter((r) => r.kind === 'tool' && r.approval);
  assert.deepEqual(
    tools.map((t) => t.approval.decision),
    ['approved', 'approved', 'denied', 'approved'],
  );
  assert.equal(tools[2].state, 'denied');
  assert.ok(tools.every((t) => t.approval.end >= t.approval.start));
  assert.doesNotMatch(JSON.stringify(rows), /private-binary-fixture|keep.bin|ordinary text/);
  assert.deepEqual(
    files.map((file) => existsSync(file)),
    [false, false, true, false],
  );
  assert.doesNotMatch(JSON.stringify(requests), /private-binary-fixture/);
  assert.match(requests[5].body.messages.at(-1).content, /oversized/);
  assert.match(requests[5].body.messages.at(-1).content, /"complete":false/);
  assert.match(requests[6].body.messages.at(-1).content, /temporary/);
  assert.match(requests[6].body.messages.at(-1).content, /-ordinary text/);
  assert.match(requests[7].body.messages.at(-1).content, /both_absent/);
  assert.match(requests[8].body.messages.at(-1).content, /无法比对原件/);
  assert.match(await cli.diffFile(turn.id, paths[1]), /无法恢复/);
  await assert.rejects(cli.undoFile(turn.id, paths[1], null), { status: 409 });
  await cli.undoFile(turn.id, paths[0], null);
  await web.undoFile(turn.id, paths[3], null);
  assert.deepEqual(readFileSync(files[0]), binary);
  assert.deepEqual(readFileSync(files[3]), original[3]);
});

test('T204 deletion checks target identity, redacts sensitive data and expires on cancellation', async (t) => {
  const paths = ['src/replaced', 'src/secret', 'src/new', 'src/keep'];
  const steps = paths.map((path) => ({ tool: 'delete', args: { path } }));
  steps.splice(2, 0, { tool: 'write', args: { path: paths[2], content: 'new' } });
  const { web, cli, dir, input, requests } = await directoryTurn(t, (_, n) => steps[n - 1], true);
  const files = paths.map((p) => join(dir, p.slice(4)));
  writeFileSync(files[0], 'before');
  writeFileSync(files[1], 'API_KEY=synthetic-sensitive-fixture');
  writeFileSync(files[3], 'keep');
  let last;
  const turn = await runTurn(web, input, async (request, decision) => {
    if (request.path === paths[0]) {
      renameSync(files[0], join(dir, 'old'));
      writeFileSync(files[0], 'before');
    }
    if (request.path === paths[1]) assert.equal(request.backup, 'sensitive');
    if (request.path === paths[2]) assert.match(fileApprovalDetail(request).warning, /本轮新建/);
    if (request.path === paths[3]) {
      last = decision;
      await cli.cancel(input.chatId, input.id);
      return;
    }
    return true;
  });
  assert.equal(turn.tools[0].state, 'conflict');
  assert.deepEqual(
    files.map((p) => existsSync(p)),
    [true, false, false, true],
  );
  assert.deepEqual(
    turn.changes.map((c) => c.path),
    [paths[1]],
  );
  assert.match(await cli.diffFile(turn.id, paths[1]), /疑似包含凭据/);
  assert.doesNotMatch(JSON.stringify([requests, turn]), /synthetic-sensitive-fixture/);
  await assert.rejects(web.decideFile({ ...last, allow: true }), { status: 409 });
});

test('T206 mkdir and Pi write record created parents and undo only the selected tree', async (t) => {
  const steps = [
    { tool: 'mkdir', args: { path: 'src/a/empty' } },
    { tool: 'write', args: { path: 'src/a/b/c.txt', content: 'ok' } },
    { tool: 'file_history', args: {} },
    { tool: 'diff', args: {} },
    { parts: ['done'] },
  ];
  const { web, cli, dir, run, requests } = await directoryTurn(t, (_, n) => steps[n - 1], true);
  const turn = await run();
  assert.deepEqual(
    turn.changes.map((c) => c.path),
    ['src/a', 'src/a/empty', 'src/a/b', 'src/a/b/c.txt'],
  );
  assert.match(requests[3].body.messages.at(-1).content, /"recordedDirectories":3/);
  assert.match(requests[4].body.messages.at(-1).content, /"directory":true/);
  assert.match(await cli.diffFile(turn.id, 'src/a'), /目录/);
  const target = { chatId: turn.chatId, turnId: turn.id, mode: 'turn', bindingVersion: 0 };
  const preview = await web.previewRecovery(target);
  assert.ok(preview.confirmation);
  writeFileSync(join(dir, 'a/user'), 'keep');
  await assert.rejects(cli.applyRecovery(target, preview.confirmation), { status: 409 });
  assert.equal((await cli.previewRecovery(target)).confirmation, null);
  assert.equal(readFileSync(join(dir, 'a/b/c.txt'), 'utf8'), 'ok');
  renameSync(join(dir, 'a/user'), join(dir, 'user'));
  assert.equal(
    (await cli.applyRecovery(target, (await web.previewRecovery(target)).confirmation)).state,
    'completed',
  );
  assert.equal(existsSync(join(dir, 'a')), false);
});

test('T207 copy and move preserve original bytes, associations and prior targets on undo', async (t) => {
  const steps = [
    { tool: 'copy', args: { source: 'src/raw.bin', destination: 'src/out/a.bin' } },
    { tool: 'move', args: { source: 'src/raw.bin', destination: 'src/b.bin' } },
    { tool: 'copy', args: { source: 'src/t', destination: 'src/replace' } },
    { tool: 'move', args: { source: 'src/t', destination: 'src/deny' } },
    { tool: 'file_history', args: {} },
    { tool: 'diff', args: {} },
    { parts: ['done'] },
  ];
  const { web, cli, dir, requests, input } = await directoryTurn(t, (_, n) => steps[n - 1], true);
  const binary = Buffer.from([255, 0, 42]);
  writeFileSync(join(dir, 'raw.bin'), binary);
  writeFileSync(join(dir, 't'), '\uFEFFhello\r\n');
  writeFileSync(join(dir, 'replace'), 'old');
  writeFileSync(join(dir, 'deny'), 'keep');
  const approvals = [];
  const turn = await runTurn(web, input, (r) => {
    approvals.push([r.source, r.path]);
    return r.path !== 'src/deny';
  });
  assert.deepEqual(approvals, [
    ['src/t', 'src/replace'],
    ['src/t', 'src/deny'],
  ]);
  assert.deepEqual(readFileSync(join(dir, 'out/a.bin')), binary);
  assert.deepEqual(readFileSync(join(dir, 'b.bin')), binary);
  assert.ok(!existsSync(join(dir, 'raw.bin')));
  assert.equal(readFileSync(join(dir, 'deny'), 'utf8'), 'keep');
  assert.equal(readFileSync(join(dir, 'replace'), 'utf8'), '\uFEFFhello\r\n');
  assert.match(requests[5].body.messages.at(-1).content, /movedTo/);
  assert.match(requests[6].body.messages.at(-1).content, /-old/);
  const target = { chatId: turn.chatId, turnId: turn.id, mode: 'turn', bindingVersion: 0 };
  const preview = await cli.previewRecovery(target);
  assert.ok(preview.confirmation, JSON.stringify(preview.entries));
  assert.equal((await web.applyRecovery(target, preview.confirmation)).state, 'completed');
  assert.deepEqual(readFileSync(join(dir, 'raw.bin')), binary);
  assert.equal(readFileSync(join(dir, 'replace'), 'utf8'), 'old');
  assert.ok(!existsSync(join(dir, 'out')));
  assert.ok(!existsSync(join(dir, 'b.bin')));
});

test('T208 moves restore large files from an unchanged destination and stale transfers do not execute', async (t) => {
  const steps = [
    { tool: 'move', args: { source: 'src/large', destination: 'src/new' } },
    { tool: 'move', args: { source: 'src/old', destination: 'src/target' } },
    { tool: 'copy', args: { source: 'src/old', destination: 'src/target' } },
    { tool: 'copy', args: { source: 'src/old', destination: 'src/../bad' } },
    { parts: ['done'] },
  ];
  const { web, cli, dir, input } = await directoryTurn(t, (_, n) => steps[n - 1], true);
  const bytes = Buffer.alloc(2 * 1024 * 1024 + 1, 42);
  writeFileSync(join(dir, 'large'), bytes);
  writeFileSync(join(dir, 'old'), 'source');
  writeFileSync(join(dir, 'target'), 'target');
  const turn = await runTurn(web, input, (r) => {
    writeFileSync(join(dir, r.operation === 'move' ? 'old' : 'target'), 'external');
    return true;
  });
  assert.deepEqual(
    turn.tools.map((e) => e.state),
    ['completed', 'conflict', 'conflict', 'denied'],
  );
  assert.equal(readFileSync(join(dir, 'old'), 'utf8'), 'external');
  assert.equal(readFileSync(join(dir, 'target'), 'utf8'), 'external');
  await assert.rejects(web.undoFile(turn.id, 'src/new', turn.changes[0].applied.version), {
    status: 409,
  });
  const target = { chatId: turn.chatId, turnId: turn.id, mode: 'turn', bindingVersion: 0 };
  const preview = await cli.previewRecovery(target);
  assert.ok(preview.confirmation, JSON.stringify(preview.entries));
  assert.equal((await web.applyRecovery(target, preview.confirmation)).state, 'completed');
  assert.deepEqual(readFileSync(join(dir, 'large')), bytes);
  assert.equal(existsSync(join(dir, 'new')), false);
});

test('T209 deleting a tree requires one complete approval and restores selected nested items', async (t) => {
  const steps = [
    { tool: 'delete', args: { path: 'src/tree' } },
    { tool: 'file_history', args: {} },
    { parts: ['done'] },
  ];
  const { web, cli, dir, requests, input } = await directoryTurn(t, (_, n) => steps[n - 1], true);
  const tree = join(dir, 'tree');
  mkdirSync(join(tree, 'd/empty'), { recursive: true });
  const binary = Buffer.from([255, 0, 65]);
  writeFileSync(join(tree, 'd/file'), 'hello');
  writeFileSync(join(tree, 'd/bin'), binary);
  writeFileSync(join(tree, 'large'), Buffer.alloc(2097153));
  let count = 0;
  const turn = await runTurn(web, input, (r) => {
    count++;
    assert.equal(r.path, 'src/tree');
    assert.equal(r.bytes, 2097161);
    assert.equal(r.tree.filter((e) => !e.directory).length, 3);
    assert.equal(r.tree.find((e) => e.backup === 'oversized').path, 'src/tree/large');
    assert.match(fileApprovalDetail(r).warning, /1 .*无法恢复/);
    assert.ok(existsSync(join(tree, 'd/file')));
    return true;
  });
  assert.equal(count, 1);
  assert.equal(existsSync(tree), false);
  assert.equal(turn.changes.length, 6);
  assert.match(requests[2].body.messages.at(-1).content, /"recordedDirectories":3/);
  const target = { chatId: turn.chatId, turnId: turn.id, mode: 'turn', bindingVersion: 0 };
  assert.equal((await web.previewRecovery(target)).confirmation, null);
  target.paths = turn.changes.map((c) => c.path).filter((p) => !p.endsWith('/large'));
  const preview = await cli.previewRecovery(target);
  assert.ok(preview.confirmation, JSON.stringify(preview.entries));
  assert.equal((await web.applyRecovery(target, preview.confirmation)).state, 'completed');
  assert.deepEqual(readFileSync(join(tree, 'd/bin')), binary);
  assert.equal(readFileSync(join(tree, 'd/file'), 'utf8'), 'hello');
  assert.ok(existsSync(join(tree, 'd/empty')));
  assert.ok(!existsSync(join(tree, 'large')));
});

test('T210 directory approval rejects changed trees, skipped links and denial without deleting children', async (t) => {
  const paths = ['src/change', 'src/deny', 'src/link', 'src/empty'];
  const steps = paths.map((path) => ({ tool: 'delete', args: { path } }));
  steps.push({ parts: ['done'] });
  const { web, dir, input } = await directoryTurn(t, (_, n) => steps[n - 1], true);
  for (const p of paths) mkdirSync(join(dir, p.slice(4)));
  writeFileSync(join(dir, 'change/a'), 'old');
  writeFileSync(join(dir, 'deny/a'), 'old');
  symlinkSync(join(dir, 'deny'), join(dir, 'link/junction'), 'junction');
  const approvals = [];
  const turn = await runTurn(web, input, (r) => {
    approvals.push(r.path);
    if (r.path === paths[0]) writeFileSync(join(dir, 'change/z'), 'user');
    return r.path !== paths[1];
  });
  assert.deepEqual(approvals, [paths[0], paths[1], paths[3]]);
  assert.deepEqual(
    turn.tools.map((t) => t.state),
    ['conflict', 'denied', 'denied', 'completed'],
  );
  assert.equal(readFileSync(join(dir, 'change/a'), 'utf8'), 'old');
  assert.equal(readFileSync(join(dir, 'deny/a'), 'utf8'), 'old');
  assert.ok(!existsSync(join(dir, 'empty')));
  await web.undoFile(turn.id, 'src/empty', null);
  assert.ok(existsSync(join(dir, 'empty')));
});

test('T211 chained moves follow the surviving original and never substitute an overwritten target', async (t) => {
  const steps = [
    { tool: 'move', args: { source: 'src/a', destination: 'src/b' } },
    { tool: 'move', args: { source: 'src/b', destination: 'src/c' } },
    { tool: 'move', args: { source: 'src/c', destination: 'src/end' } },
    { parts: ['done'] },
  ];
  const { web, dir, run } = await directoryTurn(t, (_, n) => steps[n - 1], true);
  const original = Buffer.alloc(2097153, 1);
  writeFileSync(join(dir, 'a'), original);
  writeFileSync(join(dir, 'b'), Buffer.alloc(2097153, 2));
  const turn = await run();
  const target = { chatId: turn.chatId, turnId: turn.id, mode: 'turn', bindingVersion: 0 };
  const preview = await web.previewRecovery(target);
  assert.equal(preview.entries.find((e) => e.path === 'src/b').action, 'conflict');
  assert.equal(preview.entries.find((e) => e.path === 'src/a').action, 'restore');
  target.paths = ['src/a', 'src/end'];
  const selected = await web.previewRecovery(target);
  assert.ok(selected.confirmation, JSON.stringify(selected.entries));
  assert.equal((await web.applyRecovery(target, selected.confirmation)).state, 'completed');
  assert.deepEqual(readFileSync(join(dir, 'a')), original);
  assert.deepEqual(readdirSync(dir), ['a']);
});

test('T200 a file replacement approval cannot overwrite a changed target', async (t) => {
  const path = 'src/version.txt';
  const steps = [
    { tool: 'read', args: { path } },
    { tool: 'write', args: { path, content: 'agent' } },
    { parts: ['done'] },
  ];
  const { web, dir, input } = await directoryTurn(t, (_, n) => steps[n - 1], true);
  const file = join(dir, 'version.txt');
  writeFileSync(file, 'original');
  const turn = await runTurn(web, input, () => {
    renameSync(file, join(dir, 'old.txt'));
    writeFileSync(file, 'original');
    return true;
  });
  assert.equal(turn.tools.at(-1).state, 'conflict');
  assert.equal(readFileSync(file, 'utf8'), 'original');
  assert.deepEqual(turn.changes, []);
});

test('T201 local edits run directly but full replacements require a fresh human decision', async (t) => {
  const path = 'src/edit.txt';
  const edit = (...pairs) => ({
    tool: 'edit',
    args: { path, edits: pairs.map(([oldText, newText]) => ({ oldText, newText })) },
  });
  const steps = [
    { tool: 'read', args: { path } },
    edit(['abc', 'q']),
    edit(['q', '1'], ['xyz', '2']),
    edit(['qxyz', '']),
    { tool: 'read', args: { path } },
    { tool: 'write', args: { path, content: 'approved' } },
    { parts: ['done'] },
  ];
  const { cli, web, dir, input } = await directoryTurn(t, (_, n) => steps[n - 1], true);
  const file = join(dir, 'edit.txt');
  writeFileSync(file, 'abcxyz');
  const seen = [];
  const turn = await runTurn(web, input, async (request, decision) => {
    assert.equal(readFileSync(file, 'utf8'), 'qxyz');
    seen.push(request.action);
    assert.equal(request.path, path);
    await assert.rejects(cli.decideCommand({ ...decision, allow: true }), { status: 409 });
    await cli.decideFile({ ...decision, allow: seen.length === 3 });
    await assert.rejects(web.decideFile({ ...decision, allow: true }), { status: 409 });
  });
  assert.deepEqual(seen, ['replace', 'replace', 'replace']);
  assert.equal(turn.fileApproval, undefined);
  assert.equal(readFileSync(file, 'utf8'), 'approved');
});

test('T101 moving the original directory keeps conversation ownership, context and file history', async (t) => {
  const { web, cli, root, dir, command } = await setup(t);
  const project = await web.createProject({
    id: crypto.randomUUID(),
    name: '移动项目',
    root: dir,
    createFolder: false,
  });
  const responses = [
    { tool: 'write', args: { path: 'fixture.txt', content: 'tracked' } },
    { parts: ['文件已保存'] },
    { parts: ['同一对话'] },
  ];
  const mock = await modelServer((_, n) => responses[n - 1]);
  t.after(() => mock.close());
  const { baseUrl, model, apiKey } = mock.config;
  const { key } = await web.configure({ baseUrl, model, apiKey });
  const input = {
    id: crypto.randomUUID(),
    chatId: crypto.randomUUID(),
    projectId: project.id,
    bindingVersion: project.bindingVersion,
    version: 0,
    modelKey: key,
    input: '保留原工程的验证规则',
    permission: 'workspace-write',
    initialPermission: 'workspace-write',
  };
  const turn = await runTurn(web, input);
  const oldRecovery = { chatId: turn.chatId, turnId: turn.id, mode: 'turn', bindingVersion: 0 };
  const oldPreview = await cli.previewRecovery(oldRecovery);
  const moved = join(root, '已移动的 项目 & 资料');
  renameSync(dir, moved);
  assert.equal((await cli.projects()).find((p) => p.id === project.id).status, 'missing');
  await assert.rejects(web.readFile(project.id, 'fixture.txt'), { status: 409 });
  const target = { projectId: project.id, root: moved, bindingVersion: 0 };
  const preview = await web.previewRebind(target);
  assert.equal(preview.sameDirectory, true);
  assert.equal(preview.previousRoot, project.root);
  assert.equal((await cli.projects()).find((p) => p.id === project.id).root, project.root);
  const args = ['projects', 'rebind', project.id, moved];
  assert.deepEqual(await command(args), preview);
  const rebound = await command([...args, '--confirm', preview.confirmation]);
  assert.equal(rebound.id, project.id);
  assert.equal(rebound.root, moved);
  assert.equal(rebound.bindingVersion, 1);
  assert.equal(rebound.fileHistoryFrom, 0);
  const { chat, turns } = await web.history(turn.chatId);
  assert.equal(chat.projectId, project.id);
  assert.equal(chat.permission, 'workspace-write');
  assert.equal(chat.contextStart, undefined);
  assert.equal(turns[0].id, turn.id);
  const next = {
    ...input,
    id: crypto.randomUUID(),
    version: 1,
    initialPermission: undefined,
    input: '继续',
  };
  await assert.rejects(web.send(next), { status: 409 });
  await assert.rejects(web.saveFile(project.id, 'wrong.txt', 'old editor', null), { status: 409 });
  await assert.rejects(
    cli.applyRecovery({ ...oldRecovery, bindingVersion: 1 }, oldPreview.confirmation),
    { status: 409 },
  );
  assert.equal(mock.requests.length, 2);
  await runTurn(cli, { ...next, bindingVersion: 1 });
  assert.equal(promptCwd(mock.requests[0]), project.root.replaceAll('\\', '/'));
  assert.equal(promptCwd(mock.requests[2]), moved.replaceAll('\\', '/').replaceAll('&', '&amp;'));
  assert.match(JSON.stringify(mock.requests[2].body.messages), /保留原工程的验证规则/);
  const recovery = { ...oldRecovery, bindingVersion: 1 };
  const recoveryPreview = await web.previewRecovery(recovery);
  assert.equal(
    (await cli.applyRecovery(recovery, recoveryPreview.confirmation)).state,
    'completed',
  );
  assert.equal(existsSync(join(moved, 'fixture.txt')), false);
  assert.match(await web.diffFile(turn.id, 'fixture.txt'), /tracked/);
});

test('T101 replacing a directory closes inherited and overridden file access and starts fresh model context', async (t) => {
  const { web, cli, dir, root } = await setup(t);
  const project = await web.createProject({
    id: crypto.randomUUID(),
    name: '换绑项目',
    root: dir,
    createFolder: false,
  });
  const responses = [
    {
      calls: [
        { tool: 'write', args: { path: 'fixture.txt', content: 'identical bytes' } },
        { tool: 'write', args: { path: 'previous-undo.txt', content: 'old' } },
      ],
    },
    { parts: ['回答引用旧目录资料'] },
    { parts: ['兄弟会话'] },
    { parts: ['不读取文件'] },
    {
      calls: [
        { tool: 'file_history', args: {} },
        { tool: 'diff', args: { turn: 1 } },
        { tool: 'diff', args: { turn: 1, path: 'fixture.txt', compare: 'after_to_disk' } },
        { tool: 'read', args: { path: 'fixture.txt' } },
      ],
    },
    { parts: ['已核对新文件'] },
    { parts: ['独立讨论已记录'] },
    { parts: ['转入后延续原讨论'] },
  ];
  const mock = await modelServer((_, n) => responses[n - 1]);
  t.after(() => mock.close());
  const { baseUrl, model, apiKey } = mock.config;
  const { key } = await web.configure({ baseUrl, model, apiKey });
  const input = {
    id: crypto.randomUUID(),
    chatId: crypto.randomUUID(),
    projectId: project.id,
    bindingVersion: 0,
    version: 0,
    modelKey: key,
    input: '旧目录专用约束',
    permission: 'workspace-write',
    initialPermission: 'workspace-write',
  };
  const turn = await runTurn(web, input);
  await web.undoFile(turn.id, 'previous-undo.txt', turn.changes[1].applied.version, 0);
  const sibling = await runTurn(cli, {
    ...input,
    chatId: crypto.randomUUID(),
    id: crypto.randomUUID(),
    initialPermission: undefined,
  });
  const replacement = join(root, '备份目录');
  mkdirSync(replacement);
  writeFileSync(join(replacement, 'fixture.txt'), 'identical bytes');
  const other = await cli.createProject({
    id: crypto.randomUUID(),
    name: '其他项目',
    root: replacement,
    createFolder: false,
  });
  await assert.rejects(
    web.previewRebind({ projectId: project.id, root: other.root, bindingVersion: 0 }),
    { status: 409 },
  );
  const copy = join(root, '待采用 目录');
  mkdirSync(copy);
  writeFileSync(join(copy, 'fixture.txt'), 'identical bytes');
  const target = { projectId: project.id, root: copy, bindingVersion: 0 };
  const preview = await web.previewRebind(target);
  assert.equal(preview.sameDirectory, false);
  renameSync(copy, join(root, '上一次预览'));
  mkdirSync(copy);
  writeFileSync(join(copy, 'fixture.txt'), 'identical bytes');
  await assert.rejects(cli.rebindProject(target, preview.confirmation), { status: 409 });
  const reviewed = await web.previewRebind(target);
  const rebound = await cli.rebindProject(target, reviewed.confirmation);
  assert.equal(rebound.defaultPermission, 'none');
  assert.equal(rebound.fileHistoryFrom, 1);
  for (const id of [turn.chatId, sibling.chatId]) {
    const { chat, turns } = await web.history(id);
    assert.equal(chat.id, id);
    assert.equal(chat.projectId, project.id);
    assert.equal(chat.permission, undefined);
    assert.equal(chat.contextStart, 1);
    assert.equal(turns.length, 1);
  }
  assert.match(await web.diffFile(turn.id, 'fixture.txt'), /identical bytes/);
  await assert.rejects(cli.undoFile(turn.id, 'fixture.txt', turn.changes[0].applied.version, 1), {
    status: 409,
  });
  await assert.rejects(
    cli.previewRecovery({
      chatId: turn.chatId,
      turnId: turn.id,
      mode: 'checkpoint',
      bindingVersion: 1,
    }),
    { status: 409 },
  );
  await assert.rejects(web.setPermission({ chatId: turn.chatId, mode: 'workspace-write' }), {
    status: 409,
  });
  assert.equal(mock.requests.length, 3);
  const followUp = {
    ...input,
    id: crypto.randomUUID(),
    bindingVersion: 1,
    version: 1,
    input: '讨论新目录',
    initialPermission: undefined,
  };
  await assert.rejects(web.send(followUp), { status: 409 });
  await runTurn(web, { ...followUp, permission: 'none' });
  assert.doesNotMatch(
    JSON.stringify(mock.requests[3].body.messages),
    /旧目录专用约束|回答引用旧目录资料/,
  );
  assert.deepEqual(
    mock.requests[3].body.tools.map((t) => t.function.name),
    ['ask_user'],
  );
  assert.equal(promptCwd(mock.requests[3]), undefined);
  await cli.setPermission({ chatId: turn.chatId, mode: 'read-only', bindingVersion: 1 });
  await runTurn(cli, { ...followUp, id: crypto.randomUUID(), version: 2, permission: 'read-only' });
  assert.equal(mock.requests[5].body.messages.at(-1).content, 'identical bytes');
  const [listed, patch, live] = mock.requests[5].body.messages.filter((m) => m.role === 'tool');
  assert.match(listed.content, /No recorded changes/);
  assert.match(patch.content, /No recorded changes/);
  assert.match(live.content, /Disk not compared/);
  assert.equal(fileHistory(mock.requests[4]), undefined);
  assert.equal(promptCwd(mock.requests[5]), rebound.root.replaceAll('\\', '/'));
  assert.equal(readFileSync(join(copy, 'fixture.txt'), 'utf8'), 'identical bytes');
  const independent = await runTurn(web, {
    id: crypto.randomUUID(),
    chatId: crypto.randomUUID(),
    version: 0,
    modelKey: key,
    input: '独立会话原始约束',
  });
  const transferred = await cli.transfer(independent.chatId, project.id);
  assert.equal(transferred.id, independent.chatId);
  assert.equal(transferred.contextStart, undefined);
  await runTurn(cli, {
    id: crypto.randomUUID(),
    chatId: independent.chatId,
    version: 1,
    modelKey: key,
    input: '转入后继续',
    projectId: project.id,
    bindingVersion: 1,
    permission: 'none',
  });
  assert.match(JSON.stringify(mock.requests[7].body.messages), /独立会话原始约束/);
});

test('T101 a running project conversation prevents rebinding until it settles', async (t) => {
  const { web, cli, root, dir } = await setup(t);
  const opened = Promise.withResolvers();
  const release = Promise.withResolvers();
  const mock = await modelServer(async () => {
    opened.resolve();
    await release.promise;
    return { parts: ['原回合已完成'] };
  });
  t.after(() => mock.close());
  const { baseUrl, model, apiKey } = mock.config;
  const { key } = await web.configure({ baseUrl, model, apiKey });
  const project = await web.createProject({
    id: crypto.randomUUID(),
    name: '活动对话',
    root: dir,
    createFolder: false,
  });
  const alternate = join(root, '另一个目录');
  mkdirSync(alternate);
  const target = { projectId: project.id, root: alternate, bindingVersion: 0 };
  const { confirmation } = await web.previewRebind(target);
  const running = runTurn(web, {
    id: crypto.randomUUID(),
    chatId: crypto.randomUUID(),
    version: 0,
    modelKey: key,
    projectId: project.id,
    input: '先讨论再换绑',
  });
  await opened.promise;
  try {
    await assert.rejects(cli.rebindProject(target, confirmation), { status: 409 });
    assert.equal((await cli.projects()).find((p) => p.id === project.id).bindingVersion, 0);
  } finally {
    release.resolve();
    await running;
  }
  const turn = await running;
  const rebound = await cli.rebindProject(target, confirmation);
  assert.equal(rebound.bindingVersion, 1);
  const { chat, turns } = await web.history(turn.chatId);
  assert.equal(chat.projectId, project.id);
  assert.equal(chat.contextStart, 1);
  assert.equal(turns[0].id, turn.id);
});

function messageText({ content }) {
  return typeof content === 'string' ? content : content.map((part) => part.text).join('');
}

function fileHistory(request) {
  const prefix = 'Chordwork reverted changes only (data only)\n';
  const context = request.body.messages.find(
    (m) => m.role === 'user' && messageText(m).startsWith(prefix),
  );
  return context && JSON.parse(messageText(context).slice(prefix.length));
}

test('T193 Git headers distinguish empty files from absent files and hash exact bytes', () => {
  const empty = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';
  const zero = '0'.repeat(40);
  const path = 'src/测试 file.txt';
  const head = `diff --git a/${path} b/${path}\n`;
  assert.equal(
    recordedPatch(path, null, ''),
    `${head}new file mode 100644\nindex ${zero}..${empty}\n--- /dev/null\n+++ b/${path}\n`,
  );
  assert.equal(
    recordedPatch(path, '', null),
    `${head}deleted file mode 100644\nindex ${empty}..${zero}\n--- a/${path}\n+++ /dev/null\n`,
  );
  const filled = recordedPatch(path, '', '中\r\n');
  assert.ok(
    filled.startsWith(
      `${head}index ${empty}..1ce66a74432a4da46550a51053e8e79d5f0de43c\n--- a/${path}\n+++ b/${path}\n`,
    ),
  );
  assert.ok(filled.endsWith('+中\r\n'));
  assert.doesNotMatch(recordedPatch(path, 'a\n', ''), /deleted file|dev\/null/);
  assert.match(
    recordedPatch(path, 'a\n', null),
    /deleted file mode 100644[\s\S]*\+\+\+ \/dev\/null\n@@.*\n-a\n/,
  );
  assert.equal(recordedPatch(path, '', ''), '');
  const before = '1\n2\n3\n4\n5\n6\n7\n8\n9\n';
  assert.match(recordedPatch(path, before, before.replace('5', 'five')), /@@ -2,7 \+2,7 @@/);
});

test('T189 Pi reviews live and reverted turn diffs from the same snapshots as the user', async (t) => {
  const path = 'src/设置.txt';
  const created = 'src/new.txt';
  const steps = [
    { tool: 'read', args: { path } },
    {
      calls: [
        { tool: 'edit', args: { path, edits: [{ oldText: 'old', newText: 'middle' }] } },
        { tool: 'edit', args: { path, edits: [{ oldText: 'middle', newText: 'final' }] } },
        { tool: 'write', args: { path: created, content: 'created-body' } },
        { tool: 'diff', args: {} },
      ],
    },
    { parts: ['done'] },
    { tool: 'file_history', args: { limit: 1 } },
    { tool: 'file_history', args: { offset: 1 } },
    { tool: 'diff', args: { turn: 1, path } },
    { tool: 'diff', args: { turn: 1, path: created } },
    { tool: 'diff', args: {} },
    { parts: ['reviewed'] },
  ];
  const { run, web, cli, dir, requests, input } = await directoryTurn(
    t,
    (_, n) => steps[n - 1],
    true,
  );
  writeFileSync(join(dir, '设置.txt'), 'old\n');
  const first = await run();
  assert.equal(first.status, 'completed');
  const result = (i) => requests[i].body.messages.at(-1).content;
  const patch = await cli.diffFile(first.id, path);
  const added = await cli.diffFile(first.id, created);
  assert.match(
    patch,
    /^diff --git a\/src\/设置.txt b\/src\/设置.txt\nindex [0-9a-f]{40}\.\.[0-9a-f]{40}\n--- a\/src\/设置.txt\n\+\+\+ b\/src\/设置.txt\n/,
  );
  assert.match(
    added,
    /^diff --git a\/src\/new.txt b\/src\/new.txt\nnew file mode 100644\nindex 0{40}\.\.[0-9a-f]{40}\n--- \/dev\/null\n\+\+\+ b\/src\/new.txt\n/,
  );
  assert.ok(result(2).includes(patch), result(2));
  assert.ok(result(2).includes(added));
  assert.doesNotMatch(result(2), /middle/);
  await web.undoFile(
    first.id,
    created,
    first.changes.find((c) => c.path === created).applied.version,
  );
  writeFileSync(join(dir, '设置.txt'), 'external-body');
  await web.setPermission({ chatId: first.chatId, mode: 'read-only' });
  const second = await runTurn(cli, {
    ...input,
    version: 1,
    id: crypto.randomUUID(),
    permission: 'read-only',
  });
  assert.equal(second.status, 'completed');
  assert.match(result(4), /offset=1/);
  assert.match(result(4) + result(5), /设置\.txt/);
  assert.match(result(4) + result(5), /new\.txt/);
  assert.doesNotMatch(result(4) + result(5), /created-body|external-body|final/);
  assert.ok(result(6).includes(patch));
  assert.ok(result(7).includes(added));
  assert.match(result(7), /undone/);
  assert.doesNotMatch(result(8), /created-body|external-body|final/);
  assert.match(result(8), /No recorded changes/);
  assert.deepEqual(
    second.tools.map((t) => t.action),
    ['history', 'history', 'diff', 'diff', 'diff'],
  );
  assert.equal(existsSync(join(dir, 'new.txt')), false);
  assert.equal(readFileSync(join(dir, '设置.txt'), 'utf8'), 'external-body');
});

test('T190 history is scoped to this chat and cannot grant write coverage', async (t) => {
  const path = 'src/history.txt';
  const steps = [
    { tool: 'write', args: { path, content: 'history-marker' } },
    { parts: ['ok'] },
    { tool: 'file_history', args: {} },
    { tool: 'diff', args: { turn: 1, path } },
    { parts: ['ok'] },
    { tool: 'diff', args: { turn: 1, path } },
    { tool: 'write', args: { path, content: 'wrong' } },
    { parts: ['ok'] },
  ];
  const { run, cli, input, requests, dir } = await directoryTurn(t, (_, n) => steps[n - 1], true);
  await run();
  await runTurn(cli, { ...input, id: crypto.randomUUID(), chatId: crypto.randomUUID() });
  assert.doesNotMatch(JSON.stringify(requests[3].body.messages), /history\.txt/);
  assert.doesNotMatch(JSON.stringify(requests[4].body.messages), /history-marker/);
  const next = await runTurn(cli, { ...input, version: 1, id: crypto.randomUUID() });
  assert.match(requests[6].body.messages.at(-1).content, /history-marker/);
  assert.notEqual(next.tools.at(-1).state, 'completed');
  assert.equal(readFileSync(join(dir, 'history.txt'), 'utf8'), 'history-marker');
});

test('T196 disk diffs compare both historical sides, including undone creations and empty files', async (t) => {
  const path = 'src/live.txt';
  const compare = (mode) => ({ tool: 'diff', args: { turn: 1, path, compare: mode } });
  const steps = [
    { tool: 'write', args: { path, content: 'first\n' } },
    compare('after_to_disk'),
    { parts: ['done'] },
    compare('before_to_disk'),
    compare('after_to_disk'),
    { tool: 'diff', args: { turn: 1, path } },
    { parts: ['done'] },
    compare('after_to_disk'),
    compare('before_to_disk'),
    { parts: ['done'] },
  ];
  const { run, web, cli, dir, input, requests } = await directoryTurn(
    t,
    (_, n) => steps[n - 1],
    true,
  );
  const first = await run();
  const response = (n) => requests[n].body.messages.at(-1).content;
  assert.match(response(2), /"diskChange":"unchanged"/);
  await web.undoFile(first.id, path, first.changes[0].applied.version);
  await web.setPermission({ chatId: first.chatId, mode: 'read-only' });
  const next = (version) =>
    runTurn(cli, { ...input, version, id: crypto.randomUUID(), permission: 'read-only' });
  await next(1);
  assert.match(response(4), /"diskChange":"both_absent"/);
  assert.doesNotMatch(response(4), /diff --git/);
  assert.match(response(5), /"diskChange":"deleted"/);
  assert.match(response(5), /"undone":true[\s\S]*deleted file mode 100644[\s\S]*-first/);
  assert.match(response(6), /new file mode 100644[\s\S]*\+first/);
  writeFileSync(join(dir, 'live.txt'), '');
  await next(2);
  assert.match(response(8), /"diskChange":"modified"[\s\S]*-first/);
  assert.doesNotMatch(response(8), /deleted file mode/);
  assert.match(response(9), /"diskChange":"created"[\s\S]*new file mode/);
  assert.equal(readFileSync(join(dir, 'live.txt'), 'utf8'), '');
});

test('T197 live comparison preserves bytes, binds pagination to the result and grants no edit coverage', async (t) => {
  const path = 'src/版本.txt';
  const original = '\uFEFFold\r\n';
  const saved = '\uFEFFsaved\r\n';
  const external = '\uFEFFexternal\r\nsecond\nthird\n';
  const args = { turn: 1, path, compare: 'after_to_disk' };
  const diff = (overrides) => ({ tool: 'diff', args: { ...args, ...overrides } });
  let continuation;
  const { dir, run, cli, input, requests } = await directoryTurn(
    t,
    (body, n) => {
      if (n === 1) return { tool: 'read', args: { path } };
      if (n === 2) return { tool: 'write', args: { path, content: 'saved\n' } };
      if (n === 4) return diff({ compare: 'before_to_disk' });
      if (n === 5) return diff({ limit: 4 });
      if (n === 6) {
        const match = body.messages.at(-1).content.match(/offset=(\d+) version=([a-f0-9]+)/);
        continuation = { offset: Number(match?.[1] ?? 5), version: match?.[2] };
        return diff(continuation);
      }
      if (n === 7) return diff({ offset: 5 });
      if (n === 8) {
        writeFileSync(join(dir, '版本.txt'), 'new-live-marker\n');
        return diff(continuation);
      }
      if (n === 9) return diff();
      if (n === 10)
        return {
          tool: 'edit',
          args: { path, edits: [{ oldText: 'new-live-marker', newText: 'wrong' }] },
        };
      if (n === 11) return { tool: 'write', args: { path, content: 'wrong' } };
      return { parts: ['done'] };
    },
    true,
  );
  const file = join(dir, '版本.txt');
  writeFileSync(file, original);
  const first = await run();
  assert.equal(readFileSync(file, 'utf8'), saved);
  writeFileSync(file, external);
  const next = await runTurn(cli, { ...input, id: crypto.randomUUID(), version: 1 });
  const page = (n) => requests[n].body.messages.at(-1).content;
  assert.ok(page(4).includes(recordedPatch(path, original, external)), page(4));
  assert.match(page(5), /offset=5 version=/);
  const body = (n) => page(n).slice(page(n).indexOf('\n') + 1);
  assert.ok(`${body(5)}\n${body(6)}`.endsWith(recordedPatch(path, saved, external)));
  assert.match(page(7), /version/);
  assert.match(page(8), /版本已变化/);
  assert.doesNotMatch(page(8), /new-live-marker/);
  assert.match(page(9), /new-live-marker/);
  assert.deepEqual(next.changes, []);
  assert.ok(next.tools.slice(-2).every((tool) => tool.state !== 'completed'));
  assert.equal(readFileSync(file, 'utf8'), 'new-live-marker\n');
  assert.equal(await cli.diffFile(first.id, path), recordedPatch(path, original, saved));
});

test('T198 live diff checks the full file and never labels restricted, binary or oversized paths as deleted', async (t) => {
  const path = 'src/review.txt';
  const compare = 'after_to_disk';
  const diff = (args) => ({ tool: 'diff', args });
  const { run, dir, requests } = await directoryTurn(
    t,
    (_, n) => {
      const file = join(dir, 'review.txt');
      if (n === 1) return { tool: 'write', args: { path, content: 'original' } };
      if (n === 2) return diff({ compare, turn: 1 });
      if (n === 3) return diff({ compare, path });
      if (n === 4) return diff({ compare, turn: 1, path: 'src/unrecorded.txt' });
      if (n === 5) writeFileSync(file, `${'line\n'.repeat(400)}API_KEY=private-disk-marker`);
      if (n === 6) writeFileSync(file, Buffer.from([0, 1]));
      if (n === 7) writeFileSync(file, 'a'.repeat(1024 * 1024 + 1));
      if (n === 8) {
        writeFileSync(file, 'link-contents');
        linkSync(file, join(dir, 'linked.txt'));
      }
      if (n === 9) {
        rmSync(file);
        mkdirSync(file);
      }
      if (n === 10) return diff({ turn: 1, path, compare: 'recorded' });
      if (n === 11) return { parts: ['done'] };
      return diff({ turn: 1, path, compare, limit: 1 });
    },
    true,
  );
  writeFileSync(join(dir, 'unrecorded.txt'), 'not-in-this-history');
  await run();
  const page = (n) => requests[n].body.messages.at(-1).content;
  assert.match(page(2), /turn.*path/);
  assert.match(page(3), /turn.*path/);
  assert.match(page(4), /Disk not compared/);
  assert.match(page(5), /疑似凭据/);
  assert.match(page(6), /二进制/);
  assert.match(page(7), /1 MiB/);
  assert.match(page(8), /链接/);
  assert.match(page(9), /类型不匹配/);
  assert.match(page(10), /new file mode 100644/);
  assert.doesNotMatch(
    JSON.stringify(requests),
    /private-disk-marker|not-in-this-history|link-contents|deleted file mode/,
  );
});

test('T191 diff pages reconstruct the exact historical patch with explicit EOF', async (t) => {
  const path = 'src/page.txt';
  const content = '中文\n'.repeat(310);
  const steps = [
    { tool: 'write', args: { path, content } },
    { tool: 'diff', args: { path } },
    { tool: 'diff', args: { path, offset: 301 } },
    { tool: 'diff', args: { path, offset: 9000 } },
    { parts: ['ok'] },
  ];
  const { run, web, requests } = await directoryTurn(t, (_, n) => steps[n - 1], true);
  const turn = await run();
  const page = (i) => requests[i].body.messages.at(-1).content;
  assert.match(page(2), /offset=301/);
  const body = (i) => page(i).slice(page(i).indexOf('\n') + 1);
  const combined = `${body(2)}\n${body(3)}`;
  assert.equal(combined.slice(combined.indexOf('\n') + 1), await web.diffFile(turn.id, path));
  assert.match(page(4), /End of diff/);
});

test('T187 Pi sees host file capabilities and a single undo without replaying files or granting tools', async (t) => {
  const path = 'src/undo-me.txt';
  const { web, cli, run, input, requests } = await directoryTurn(
    t,
    (_, n) =>
      n === 1
        ? { tool: 'write', args: { path, content: 'private-body-marker' } }
        : { parts: ['ok'] },
    true,
  );
  const first = await run();
  const prompt = requests[0].body.messages.find((m) => m.role === 'system').content;
  assert.match(prompt, /independent of Git/);
  for (const label of ['查看差异', '撤销本次修改', '撤销本轮', '将文件恢复到本轮之前'])
    assert.ok(prompt.includes(label));
  assert.match(requests[1].body.messages.at(-1).content, /recorded in Chordwork file history/i);
  const next = (version, permission = 'workspace-write') =>
    runTurn(cli, {
      ...input,
      version,
      id: crypto.randomUUID(),
      permission,
      input: 'check the workspace',
      maxRequests: permission === 'none' ? undefined : 12,
    });
  await next(1);
  assert.equal(fileHistory(requests[2]), undefined);
  assert.doesNotMatch(JSON.stringify(requests[2].body), /undo-me|private-body-marker/);
  await cli.undoFile(first.id, path, first.changes[0].applied.version);
  await web.setPermission({ chatId: input.chatId, mode: 'read-only' });
  await next(2, 'read-only');
  const request = requests[3];
  const summary = fileHistory(request);
  assert.equal(summary.scope, 'reverted_changes_only');
  assert.equal(summary.omittedRevertedChanges, 0);
  assert.equal('omitted' in summary, false);
  assert.deepEqual(summary.changes, [
    {
      turn: 1,
      path,
      change: 'created',
      undone: true,
      recovery: { mode: 'file', action: 'delete', afterTurn: 2 },
    },
  ]);
  assert.equal(messageText(request.body.messages.at(-1)), 'check the workspace');
  assert.deepEqual(
    request.body.tools.map((tool) => tool.function.name).sort(),
    [...readOnlyTools].sort(),
  );
  assert.doesNotMatch(JSON.stringify(request.body), /private-body-marker|[a-f0-9]{64}/);
  assert.equal((await cli.history(input.chatId)).turns[0].answer, 'ok');
  await web.setPermission({ chatId: input.chatId, mode: 'none' });
  await next(3, 'none');
  await runTurn(web, { ...input, id: crypto.randomUUID(), chatId: crypto.randomUUID() });
  for (const r of requests.slice(4))
    assert.doesNotMatch(JSON.stringify(r.body), /undo-me|private-body-marker/);
});

for (const mode of ['turn', 'checkpoint']) {
  test(`T126 ${mode} recovers only its own scope and preserves the cross-client conversation`, async (t) => {
    const file = 'src/画质设置.txt';
    const generated = 'src/result.txt';
    const responses = [
      { tool: 'read', args: { path: file } },
      { tool: 'edit', args: { path: file, edits: [{ oldText: 'low', newText: 'high' }] } },
      { parts: ['第一轮完成'] },
      { tool: 'write', args: { path: generated, content: 'texture' } },
      { parts: ['第二轮完成'] },
      { tool: 'read', args: { path: file } },
      { parts: ['已读取恢复后的设置'] },
    ];
    const { web, cli, dir, input, command, requests, run } = await directoryTurn(
      t,
      (_, n) => responses[n - 1],
      true,
    );
    const original = '\uFEFFquality=low\r\nrenderer=software\r\n';
    writeFileSync(join(dir, '画质设置.txt'), original);
    const first = await run();
    const second = await runTurn(cli, { ...input, id: crypto.randomUUID(), version: 1 });
    assert.equal(second.status, 'completed');
    const diff = await web.diffFile(first.id, file);
    assert.match(diff, /-.*quality=low/);
    const target = { chatId: first.chatId, turnId: first.id, mode };
    const preview = await web.previewRecovery(target);
    const entries = [{ path: file, action: 'restore' }];
    if (mode === 'checkpoint') entries.unshift({ path: generated, action: 'delete' });
    assert.deepEqual(preview.entries, entries);
    assert.equal(readFileSync(join(dir, 'result.txt'), 'utf8'), 'texture');
    assert.match(readFileSync(join(dir, '画质设置.txt'), 'utf8'), /high/);

    const subcommand = mode === 'turn' ? 'undo-turn' : 'restore';
    const args = ['files', subcommand, first.chatId, first.id];
    assert.deepEqual(await command(args), preview);
    const restored = await command([...args, '--confirm', preview.confirmation]);
    assert.equal(restored.state, 'completed');
    assert.deepEqual(
      restored.completed,
      entries.map((entry) => entry.path),
    );
    assert.equal(readFileSync(join(dir, '画质设置.txt'), 'utf8'), original);
    assert.equal(existsSync(join(dir, 'result.txt')), mode === 'turn');
    assert.equal(requests.length, 5);
    await assert.rejects(web.applyRecovery(target, preview.confirmation), { status: 409 });
    const history = await web.history(first.chatId);
    assert.equal(history.chat.id, first.chatId);
    assert.deepEqual(
      history.turns.map(({ id, answer }) => ({ id, answer })),
      [
        { id: first.id, answer: first.answer },
        { id: second.id, answer: second.answer },
      ],
    );
    assert.deepEqual(history.turns[0].recoveries, [restored]);
    assert.ok(history.turns[0].changes[0].applied.undone);
    assert.equal(!!history.turns[1].changes[0].applied.undone, mode === 'checkpoint');
    assert.equal(await cli.diffFile(first.id, file), diff);
    await runTurn(cli, { ...input, id: crypto.randomUUID(), version: 2 });
    const snapshot = fileHistory(requests[5]);
    const settings = snapshot.changes.find((c) => c.path === file);
    assert.deepEqual(settings.recovery, { mode, action: 'restore', afterTurn: 2 });
    const output = snapshot.changes.find((c) => c.path === generated);
    assert.equal(output?.undone === true, mode === 'checkpoint');
    if (mode === 'turn') assert.doesNotMatch(JSON.stringify(requests[5].body), /result\.txt/);
    assert.equal(output?.recovery?.action, mode === 'checkpoint' ? 'delete' : undefined);
    assert.doesNotMatch(JSON.stringify(snapshot), /texture|renderer|quality/);
    assert.match(requests[6].body.messages.at(-1).content, /quality=low/);
  });
}

test('recovery rejects a stale preview before touching any file and can narrow its scope', async (t) => {
  const responses = [
    { tool: 'write', args: { path: 'src/a.txt', content: 'agent a' } },
    { tool: 'write', args: { path: 'src/b.txt', content: 'agent b' } },
    { parts: ['完成'] },
  ];
  const { web, cli, dir, run } = await directoryTurn(t, (_, n) => responses[n - 1], true);
  const turn = await run();
  const target = { chatId: turn.chatId, turnId: turn.id, mode: 'turn' };
  const original = await web.previewRecovery(target);
  writeFileSync(join(dir, 'b.txt'), 'user edit');
  await assert.rejects(cli.applyRecovery(target, original.confirmation), { status: 409 });
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'agent a');
  const conflict = await cli.previewRecovery(target);
  assert.equal(conflict.confirmation, null);
  assert.deepEqual(
    conflict.entries.map((entry) => entry.action),
    ['delete', 'conflict'],
  );
  const selected = { ...target, paths: ['src/a.txt'] };
  const preview = await web.previewRecovery(selected);
  assert.equal((await cli.applyRecovery(selected, preview.confirmation)).state, 'completed');
  assert.equal(existsSync(join(dir, 'a.txt')), false);
  assert.equal(readFileSync(join(dir, 'b.txt'), 'utf8'), 'user edit');
});

test('history checks intervening same-path writes even when disk content matches an older edit', async (t) => {
  const path = 'src/a.txt';
  const responses = [
    { tool: 'write', args: { path, content: 'first' } },
    { parts: ['新建'] },
    { tool: 'read', args: { path } },
    { tool: 'write', args: { path, content: 'second' } },
    { parts: ['续改'] },
    { tool: 'read', args: { path } },
    { tool: 'write', args: { path, content: 'first' } },
    { parts: ['另一个会话恢复了同样的文本'] },
  ];
  const { web, dir, input, run } = await directoryTurn(t, (_, n) => responses[n - 1], true);
  const first = await run();
  const second = await runTurn(web, { ...input, id: crypto.randomUUID(), version: 1 });
  const other = await runTurn(web, {
    ...input,
    chatId: crypto.randomUUID(),
    id: crypto.randomUUID(),
  });
  const target = { chatId: first.chatId, turnId: first.id, mode: 'turn' };
  assert.equal((await web.previewRecovery(target)).confirmation, null);
  await assert.rejects(web.undoFile(first.id, path, first.changes[0].applied.version), {
    status: 409,
  });
  const checkpoint = { ...target, mode: 'checkpoint' };
  assert.equal((await web.previewRecovery(checkpoint)).confirmation, null);
  await web.undoFile(other.id, path, other.changes[0].applied.version);
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'second');
  const preview = await web.previewRecovery(checkpoint);
  assert.deepEqual(preview.entries, [{ path, action: 'delete' }]);
  assert.deepEqual((await web.applyRecovery(checkpoint, preview.confirmation)).completed, [path]);
  const { turns } = await web.history(first.chatId);
  assert.equal(turns[1].id, second.id);
  assert.ok(turns.every((turn) => turn.changes[0].applied.undone));
  assert.equal(existsSync(join(dir, 'a.txt')), false);
});

test('a recovery interrupted by a filesystem error records its completed paths and can resume the rest', async (t) => {
  const responses = [
    { tool: 'write', args: { path: 'src/a.txt', content: 'agent a' } },
    { tool: 'write', args: { path: 'src/b.txt', content: 'agent b' } },
    { parts: ['完成'] },
  ];
  const { web, cli, dir, run, input, requests } = await directoryTurn(
    t,
    (_, n) => responses[n - 1] ?? { parts: ['ok'] },
    true,
  );
  const turn = await run();
  const target = { chatId: turn.chatId, turnId: turn.id, mode: 'turn' };
  const { confirmation } = await web.previewRecovery(target);
  const original = ProjectFiles.prototype.undo;
  const mocked = t.mock.method(ProjectFiles.prototype, 'undo', function (path, ...args) {
    if (path === 'src/b.txt') throw new Error('injected filesystem error');
    return original.call(this, path, ...args);
  });
  const result = await cli.applyRecovery(target, confirmation);
  mocked.mock.restore();
  assert.equal(result.state, 'partial');
  assert.deepEqual(result.completed, ['src/a.txt']);
  assert.deepEqual(result.pending, ['src/b.txt']);
  assert.equal(existsSync(join(dir, 'a.txt')), false);
  assert.equal(existsSync(join(dir, 'b.txt')), true);
  assert.deepEqual((await cli.history(turn.chatId)).turns[0].recoveries, [result]);
  await runTurn(web, { ...input, id: crypto.randomUUID(), version: 1 });
  const { changes } = fileHistory(requests[3]);
  assert.equal(changes.find((c) => c.path === 'src/a.txt').recovery.action, 'delete');
  assert.equal(
    changes.some((c) => c.path === 'src/b.txt'),
    false,
  );
  const remaining = await cli.previewRecovery(target);
  assert.deepEqual(remaining.entries, [{ path: 'src/b.txt', action: 'delete' }]);
  assert.equal((await web.applyRecovery(target, remaining.confirmation)).state, 'completed');
  assert.equal(existsSync(join(dir, 'b.txt')), false);
});

test('Pi writes only observed versions, coalesces edits and supports versioned undo', async (t) => {
  const { web, cli, id, dir, root } = await setup(t);
  const path = 'src/volume.ts';
  const calls = [
    { tool: 'ls', args: { path: 'src' } },
    { tool: 'read', args: { path: 'private/secret.ts' } },
    { tool: 'read', args: { path: path } },
    { tool: 'edit', args: { path: path, edits: [{ oldText: '80', newText: '70' }] } },
    { tool: 'edit', args: { path: path, edits: [{ oldText: '70', newText: '60' }] } },
    { parts: ['等待采用'] },
    { parts: ['后续'] },
  ];
  const mock = await modelServer((_, n) => calls[n - 1]);
  t.after(() => mock.close());
  const { baseUrl, model, apiKey } = mock.config;
  const { key } = await web.configure({ baseUrl, model, apiKey });
  const original = await web.saveFile(id, path, '80', null);
  writeFileSync(join(root, 'private/secret.ts'), 'never send this');
  const input = {
    id: crypto.randomUUID(),
    chatId: crypto.randomUUID(),
    projectId: id,
    modelKey: key,
    version: 0,
    input: '降低默认音量',
    permission: 'workspace-write',
    maxRequests: 6,
  };
  await assert.rejects(web.send({ ...input, projectId: undefined }), { status: 400 });
  await assert.rejects(web.send({ ...input, maxRequests: 1000 }), {
    status: 400,
  });
  assert.equal(mock.requests.length, 0);
  const turn = await runTurn(web, input);
  assert.equal(turn.status, 'completed');
  assert.equal(turn.tools.find((e) => e.state === 'denied').action, 'read');
  assert.equal(turn.changes.length, 1);
  assert.equal(turn.changes[0].version, original.version);
  assert.deepEqual(turn.changes[0].applied.lines, { added: 1, removed: 1 });
  assert.equal(turn.usage.output, 24);
  assert.equal(mock.requests[1].body.messages.at(-1).content, 'volume.ts');
  assert.doesNotMatch(JSON.stringify(mock.requests), /never send this/);
  assert.equal(readFileSync(join(dir, 'volume.ts'), 'utf8'), '60');
  assert.match(await cli.diffFile(turn.id, path), /-80/);
  await assert.rejects(web.send({ ...input, id: crypto.randomUUID(), version: 0 }), {
    status: 409,
  });
  assert.equal(mock.requests.length, 6);
  await runTurn(web, { ...input, id: crypto.randomUUID(), version: 1, maxRequests: undefined });
  assert.ok(mock.requests[6].body.tools.some((t) => t.function.name === 'edit'));
  await cli.undoFile(turn.id, path, turn.changes[0].applied.version);
  assert.equal((await web.readFile(id, path)).text, '80');
  assert.doesNotMatch(JSON.stringify(mock.requests[6].body), /volume\.ts/);
});
test('C2 only applied changes distinguish an empty file from an absent path', () => {
  const path = '文稿/empty file.md';
  const version = 'a'.repeat(64);
  const turnId = crypto.randomUUID();
  const create = { path, version: null, applied: { turnId, version } };
  const remove = { path, version, applied: { turnId, version: null } };
  assert.equal(fileChangeSchema.safeParse({ path, version, text: '' }).success, false);
  assert.equal(fileChangeSchema.safeParse({ ...create, text: '' }).success, false);
  for (const record of [create, remove]) assert.deepEqual(fileChangeSchema.parse(record), record);
});

test('CLI creates, reads, reviews and undoes Pi changes', async (t) => {
  const { web, command, id } = await setup(t);
  const path = '文稿/说明.md';
  await command(['files', 'mkdir', id, '文稿']);
  const created = await command(['files', 'create', id, path, '--stdin'], '初稿');
  const file = await command(['files', 'save', id, path, created.version, '--stdin'], '\uFEFF草稿');
  assert.equal(file.bom, false);
  assert.deepEqual(await command(['files', 'read', id, path]), file);
  assert.equal((await command(['files', 'list', id, '文稿'])).entries[0].path, path);
  await t.test(
    'CLI searches saved text',
    { skip: skipSearch && 'MXC search backend unavailable' },
    async () => {
      assert.equal((await command(['files', 'search', id, 'text', '草稿'])).hits[0].path, path);
    },
  );
  const mock = await modelServer((_, n) =>
    n === 1
      ? { tool: 'read', args: { path } }
      : n === 2
        ? { tool: 'edit', args: { path: path, edits: [{ oldText: '草稿', newText: '定稿' }] } }
        : { parts: ['请审查'] },
  );
  t.after(() => mock.close());
  const { baseUrl, model, apiKey } = mock.config;
  const { key } = await web.configure({ baseUrl, model, apiKey });
  const send = ['send', 'new', '润色', '--model', key, '--project', id];
  async function approveReplacement() {
    for await (const event of web.events(AbortSignal.timeout(20000))) {
      if (event.type !== 'turn' || !event.turn.fileApproval) continue;
      const { chatId, id, fileApproval } = event.turn;
      assert.equal(fileApproval.path, path);
      assert.equal(fileApproval.action, 'replace');
      return command(['file-decision', chatId, id, fileApproval.id, 'allow']);
    }
  }
  const [approval, turn] = await Promise.all([
    approveReplacement(),
    command([...send, '--requests', '3']),
  ]);
  assert.equal(approval.ok, true);
  const ref = [turn.chatId, turn.id, path];
  const { change, diff } = await command(['files', 'review', ...ref]);
  assert.ok(change.applied);
  await assert.rejects(command(['files', 'apply', ...ref, '--yes']), /不支持的文件操作/);
  assert.match(diff, /-草稿/);
  assert.equal((await web.readFile(id, path)).text, '定稿');
  await assert.rejects(command(['files', 'undo', ...ref]), /--yes/);
  await command(['files', 'undo', ...ref, '--yes']);
  assert.equal((await web.readFile(id, path)).text, '草稿');
});

test('read-only permission and a one-request limit cannot yield a write', async (t) => {
  const { web, id } = await setup(t);
  const mock = await modelServer(() => ({ tool: 'read', args: { path: 'note.txt' } }));
  t.after(() => mock.close());
  const { baseUrl, model, apiKey } = mock.config;
  const { key } = await web.configure({ baseUrl, model, apiKey });
  await web.saveFile(id, 'note.txt', 'test', null);
  const turn = await runTurn(web, {
    id: crypto.randomUUID(),
    chatId: crypto.randomUUID(),
    projectId: id,
    modelKey: key,
    version: 0,
    input: 'test',
    permission: 'read-only',
    initialPermission: 'read-only',
    initialShell: 'powershell',
    maxRequests: 1,
  });
  assert.equal(turn.status, 'failed');
  assert.match(turn.error, /上限/);
  assert.equal(mock.requests.length, 1);
  assert.equal(mock.requests[0].body.tools?.length ?? 0, 0);
  assert.ok(!turn.tools?.length);
  assert.ok(!turn.changes?.length);
});

test('invalid scopes and workflow discussions fail before model use or recording a turn', async (t) => {
  const { web, id } = await setup(t);
  const mock = await modelServer(() => ({ parts: ['unexpected'] }));
  t.after(() => mock.close());
  const { baseUrl, model, apiKey } = mock.config;
  const { key } = await web.configure({ baseUrl, model, apiKey });
  const chat = await web.discuss({
    id: crypto.randomUUID(),
    projectId: id,
    name: '美术',
    modelKey: key,
  });
  const request = {
    id: crypto.randomUUID(),
    chatId: crypto.randomUUID(),
    projectId: id,
    modelKey: key,
    version: 0,
    input: '检查',
    permission: 'workspace-write',
  };
  await assert.rejects(web.send({ ...request, chatId: chat.id }), { status: 400 });
  await assert.rejects(
    web.send({ ...request, files: { directory: { path: 'src', editable: true }, maxRequests: 4 } }),
    { status: 400 },
  );
  assert.equal(mock.requests.length, 0);
  assert.deepEqual(
    (await web.index()).chats.map((c) => c.id),
    [chat.id],
  );
  assert.deepEqual((await web.history(chat.id)).turns, []);
});

test('same-name files retain separate versions and only net edits survive a successful turn', async (t) => {
  const { web, id } = await setup(t);
  const paths = ['settings.ts', 'src/settings.ts', 'restored.ts'];
  for (const path of paths) await web.saveFile(id, path, '1', null);
  const edit = (index, before, after) => ({
    tool: 'edit',
    args: { path: paths[index], edits: [{ oldText: before, newText: after }] },
  });
  const actions = [
    edit(0, '1', '2'),
    { tool: 'read', args: { path: paths[1] } },
    edit(1, '1', '2'),
    edit(1, '1', '3'),
    { tool: 'read', args: { path: paths[2] } },
    edit(2, '1', '2'),
    edit(2, '2', '1'),
    { parts: ['已核对'] },
  ];
  const mock = await modelServer((_, n) => actions[n - 1]);
  t.after(() => mock.close());
  const { baseUrl, model, apiKey } = mock.config;
  const { key } = await web.configure({ baseUrl, model, apiKey });
  const turn = await runTurn(web, {
    id: crypto.randomUUID(),
    chatId: crypto.randomUUID(),
    projectId: id,
    modelKey: key,
    version: 0,
    input: '检查设置',
    permission: 'workspace-write',
    maxRequests: actions.length,
  });
  assert.equal(turn.status, 'completed');
  assert.deepEqual(
    turn.tools.map((result) => result.state),
    ['denied', 'completed', 'completed', 'conflict', 'completed', 'completed', 'completed'],
  );
  const recorded = (index) =>
    /recorded in Chordwork file history/i.test(mock.requests[index].body.messages.at(-1).content);
  assert.equal(recorded(1), false);
  assert.equal(recorded(3), true);
  assert.equal(recorded(4), false);
  assert.equal(recorded(6), true);
  assert.equal(recorded(7), false);
  assert.deepEqual(
    turn.changes.map((c) => c.path),
    [paths[1]],
  );
  for (const path of paths)
    assert.equal((await web.readFile(id, path)).text, path === paths[1] ? '2' : '1');
});

test('an exhausted budget preserves completed writes and their undo records', async (t) => {
  const { web, cli, id } = await setup(t);
  const { path } = await web.saveFile(id, 'note.md', 'old', null);
  const mock = await modelServer((_, n) =>
    n === 4
      ? { parts: ['核对已修改的文件'] }
      : n === 1
        ? { tool: 'read', args: { path } }
        : {
            tool: 'edit',
            args: { path, edits: [{ oldText: 'old', newText: 'new' }] },
          },
  );
  t.after(() => mock.close());
  const { baseUrl, model, apiKey } = mock.config;
  const { key } = await web.configure({ baseUrl, model, apiKey });
  const turn = await runTurn(web, {
    id: crypto.randomUUID(),
    chatId: crypto.randomUUID(),
    projectId: id,
    modelKey: key,
    version: 0,
    input: '编辑',
    permission: 'workspace-write',
    maxRequests: 3,
  });
  assert.match(turn.handoff, /note.md/);
  assert.equal(turn.tools.length, 2);
  assert.equal(turn.tools[1].state, 'completed');
  assert.equal(turn.status, 'failed');
  assert.equal(mock.requests.length, 3);
  assert.equal((await cli.history(turn.chatId)).turns[0].changes.length, 1);
  const resumed = await cli.decideQuota({
    chatId: turn.chatId,
    turnId: turn.id,
    offer: turn.quota.offer,
    change: { kind: 'requests', add: 1 },
  });
  for await (const event of web.events(AbortSignal.timeout(5000))) {
    if (event.type === 'ready' && !(await web.history(turn.chatId)).chat.running) break;
    if (event.type === 'turn' && event.turn.id === resumed.id && !event.chat.running) break;
  }
  assert.equal(mock.requests.length, 4);
  assert.match(JSON.stringify(mock.requests[3].body.messages), /note.md/);
  assert.equal((await cli.history(turn.chatId)).turns[1].changes?.length ?? 0, 0);
  assert.equal((await cli.readFile(id, path)).text, 'new');
  await cli.undoFile(turn.id, path, turn.changes[0].applied.version);
  assert.equal((await cli.readFile(id, path)).text, 'old');
});

async function directoryTurn(t, respond, editable = false, selectShell) {
  const project = await setup(t, selectShell);
  const permission = editable ? 'workspace-write' : 'read-only';
  if (!editable) await project.web.setPermission({ projectId: project.id, mode: permission });
  const mock = await modelServer(respond);
  t.after(() => mock.close());
  const { baseUrl, model, apiKey } = mock.config;
  const { key } = await project.web.configure({ baseUrl, model, apiKey });
  const input = {
    id: crypto.randomUUID(),
    chatId: crypto.randomUUID(),
    projectId: project.id,
    modelKey: key,
    version: 0,
    input: '找到渲染配置，检查阴影选项',
    permission,
    maxRequests: 12,
  };
  return {
    ...project,
    input,
    requests: mock.requests,
    run: () => runTurn(project.web, { ...input, initialShell: 'powershell' }),
  };
}

test('T226 Windows Pi compares original turn, live disk and all Git scopes without taking credit for user edits', {
  skip: process.platform !== 'win32' || process.env.CHORDWORK_TEST_MXC !== '1',
}, async (t) => {
  const path = 'src/a.ts';
  const gitDiff = (scope) => ({ tool: 'git', args: { action: 'diff', scope, path } });
  const steps = [
    { tool: 'git', args: { action: 'status' } },
    gitDiff('staged'),
    gitDiff('unstaged'),
    { tool: 'read', args: { path } },
    { tool: 'edit', args: { path, edits: [{ oldText: 'line 26', newText: 'agent 26' }] } },
    { tool: 'write', args: { path: 'src/local.txt', content: 'ignored content\n' } },
    { tool: 'diff', args: {} },
    { tool: 'diff', args: { turn: 1, path, compare: 'after_to_disk' } },
    gitDiff('head'),
    gitDiff('unstaged'),
    { parts: ['done'] },
  ];
  const { root, run, requests, web } = await directoryTurn(t, (_, n) => steps[n - 1], true);
  const git = initGit(root);
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  const save = () => writeFileSync(join(root, path), `${lines.join('\n')}\n`);
  save();
  writeFileSync(join(root, '.gitignore'), 'private/\nsrc/local.txt\n');
  git('add', path, '.gitignore');
  git('commit', '-qm', 'initial');
  lines[0] = 'user staged';
  save();
  git('add', path);
  lines[9] = 'user disk';
  save();
  const turn = await run();
  const output = (n) => requests[n].body.messages.at(-1).content;
  assert.equal(turn.status, 'completed');
  assert.ok(requests[0].body.tools.some((t) => t.function.name === 'git'));
  assert.ok(
    turn.tools.every((e) => e.state === 'completed'),
    JSON.stringify(turn.tools),
  );
  assert.match(output(1), /"status":"MM"/);
  assert.match(output(2), /\+user staged/);
  assert.doesNotMatch(output(2), /user disk/);
  assert.match(output(3), /\+user disk/);
  assert.match(output(5), /"change":"modified","lines":\{"added":1,"removed":1\}/);
  assert.match(output(6), /"change":"created","lines":\{"added":1,"removed":0\}/);
  assert.match(output(7), /\+agent 26/);
  assert.match(output(7), /\+ignored content/);
  assert.doesNotMatch(output(7), /user staged|user disk/);
  assert.match(output(8), /unchanged/);
  for (const expected of ['+user staged', '+user disk', '+agent 26'])
    assert.ok(output(9).includes(expected));
  assert.match(output(10), /\+user disk/);
  assert.doesNotMatch(output(10), /\+user staged/);
  assert.doesNotMatch(git('diff', '--cached'), /user disk|agent 26/);
  await web.undoFile(turn.id, path, turn.changes.find((c) => c.path === path).applied.version);
  const remaining = git('diff', '--', path);
  assert.match(remaining, /\+user disk/);
  assert.doesNotMatch(remaining, /agent 26/);
  assert.match(git('diff', '--cached', '--', path), /\+user staged/);
});

test('T227 read-only Pi blocks deleted credentials and omits Git paths and patch text from diagnostics', {
  skip: process.platform !== 'win32' || process.env.CHORDWORK_TEST_MXC !== '1',
}, async (t) => {
  const path = 'src/review-marker.txt';
  const steps = [
    { tool: 'git', args: { action: 'diff', scope: 'unstaged', path } },
    { tool: 'git', args: { action: 'diff', scope: 'untracked', path: 'src/public-marker.txt' } },
    { parts: ['done'] },
  ];
  const { root, run, requests, web, input } = await directoryTurn(t, (_, n) => steps[n - 1]);
  const git = initGit(root);
  writeFileSync(join(root, '.gitignore'), 'private/\n');
  writeFileSync(join(root, path), 'API_KEY=private-git-marker\n');
  git('add', path, '.gitignore');
  git('commit', '-qm', 'initial');
  writeFileSync(join(root, path), 'clean\n');
  writeFileSync(join(root, 'src/public-marker.txt'), 'body-marker\n');
  const turn = await run();
  assert.deepEqual(
    turn.tools.map((e) => [e.action, e.state, e.file]),
    [
      ['git', 'denied', undefined],
      ['git', 'completed', undefined],
    ],
  );
  assert.doesNotMatch(JSON.stringify(requests), /private-git-marker/);
  assert.match(requests[2].body.messages.at(-1).content, /body-marker/);
  const page = await web.debugPage({ chatId: input.chatId, turnId: input.id });
  assert.doesNotMatch(
    JSON.stringify(page),
    /private-git-marker|review-marker|public-marker|body-marker/,
  );
});

test('Pi discovers an unknown path and reads only the lines around a search hit', async (t) => {
  if (skipSearch) return t.skip('MXC search backend unavailable');
  const responses = [
    { tool: 'ls', args: { path: 'src' } },
    { tool: 'ls', args: { path: 'src/render' } },
    { tool: 'find', args: { path: 'src', pattern: '**/settings.ts' } },
    {
      tool: 'grep',
      args: { pattern: 'SHADOW(size|width)', path: 'src/render', ignoreCase: true, glob: '*.ts' },
    },
    { tool: 'read', args: { path: 'src/render/settings.ts', offset: 260, limit: 2 } },
    { parts: ['定位成功'] },
  ];
  const { dir, root, requests, run } = await directoryTurn(t, (_, n) => responses[n - 1]);
  mkdirSync(join(dir, 'render'));
  writeFileSync(
    join(dir, 'render', 'settings.ts'),
    `${'// not requested\n'.repeat(259)}// 阴影\nconst shadowSize = 512;\n// not requested\n`,
  );
  writeFileSync(join(dir, 'settings.ts'), 'const shadowSize = 123;');
  writeFileSync(join(root, 'settings.ts'), 'outside scope');
  const turn = await run();
  assert.equal(turn.status, 'completed');
  assert.deepEqual(
    turn.tools.map((t) => t.action),
    ['list', 'list', 'search', 'search', 'read'],
  );
  const result = (n) => requests[n].body.messages.at(-1).content;
  assert.equal(result(1), 'render/\nsettings.ts');
  assert.equal(result(2), 'settings.ts');
  assert.deepEqual(result(3).split('\n').sort(), ['render/settings.ts', 'settings.ts']);
  assert.equal(result(4), 'settings.ts:261: const shadowSize = 512;');
  assert.ok(result(5).startsWith('// 阴影\nconst shadowSize = 512;'));
  assert.match(result(5), /offset=262/);
  assert.doesNotMatch(JSON.stringify(requests), /not requested|outside scope|shadowSize = 123/);
  assert.equal(
    requests[0].body.tools.some((t) => t.function.name === 'edit'),
    false,
  );
});

test('project file tools deny traversal, links and private application data', async (t) => {
  if (skipSearch) return t.skip('MXC search backend unavailable');
  const denied = ['README.md', 'src/../README.md', 'private/internal.txt', 'src/jump/file'];
  const steps = [
    { tool: 'grep', args: { pattern: 'token', ignoreCase: true } },
    ...denied.map((name) => ({ tool: 'read', args: { path: name } })),
    { tool: 'ls', args: { path: 'src/jump' } },
    { parts: ['done'] },
  ];
  const { root, home, dir, run, requests } = await directoryTurn(t, (_, n) => steps[n - 1]);
  mkdirSync(join(home, 'outside'));
  symlinkSync(join(home, 'outside'), join(dir, 'jump'), 'junction');
  for (const path of denied) writeFileSync(join(root, path), 'PRIVATE_TOKEN');
  linkSync(join(root, 'README.md'), join(dir, 'alias.txt'));
  writeFileSync(join(dir, 'ok.txt'), 'token found');
  const turn = await run();
  assert.equal(turn.tools[0].state, 'completed');
  assert.ok(turn.tools.slice(1).every((t) => t.state === 'denied'));
  assert.equal(turn.tools.length, steps.length - 1);
  assert.match(requests[1].body.messages.at(-1).content, /token found/);
  assert.doesNotMatch(JSON.stringify(requests), /PRIVATE_TOKEN/);
  assert.equal(requests.length, steps.length);
});

test('Pi native searches enforce the project root and exclude private data from model output', async (t) => {
  if (skipSearch) return t.skip('MXC search backend unavailable');
  const steps = [
    { tool: 'find', args: { pattern: '*.txt' } },
    { tool: 'grep', args: { pattern: 'fixture', context: 1 } },
    { tool: 'grep', args: { pattern: 'fixture', path: 'private' } },
    { tool: 'find', args: { pattern: '*', path: '../' } },
    { tool: 'grep', args: { pattern: 'fixture', path: 'link' } },
    { tool: 'grep', args: { pattern: 'fixture', path: 'alias.txt' } },
    { parts: ['done'] },
  ];
  const { root, dir, home, requests, run } = await directoryTurn(t, (_, n) => steps[n - 1]);
  writeFileSync(join(dir, 'show.txt'), 'visible\nfixture\nok');
  writeFileSync(join(root, 'private/internal.txt'), 'private_marker\nfixture_private');
  writeFileSync(join(home, 'outside.txt'), 'fixture_outside');
  linkSync(join(home, 'outside.txt'), join(root, 'alias.txt'));
  symlinkSync(home, join(root, 'link'), 'junction');
  const turn = await run();
  assert.deepEqual(
    turn.tools.map((e) => e.state),
    ['completed', 'completed', 'denied', 'denied', 'denied', 'denied'],
  );
  assert.match(requests[1].body.messages.at(-1).content, /^src\/show\.txt\n\n\[Incomplete search/);
  assert.equal(
    requests[2].body.messages.at(-1).content,
    'src/show.txt-1- visible\nsrc/show.txt:2: fixture\nsrc/show.txt-3- ok\n\n[Incomplete search: workspace policy excluded results.]',
  );
  assert.doesNotMatch(
    JSON.stringify(requests),
    /private_marker|fixture_private|fixture_outside|internal\.txt/,
  );
  for (const request of requests) {
    const results = request.body.messages.filter((m) => m.role === 'tool');
    assert.ok(!JSON.stringify(results).includes(JSON.stringify(root).slice(1, -1)));
    assert.ok(!JSON.stringify(results).includes(root.replaceAll('\\', '/')));
  }
});

function promptCwd(request) {
  const prompt = request.body.messages.find((m) => m.role === 'system').content;
  return /<cwd>\n([^\n]+)\n<\/cwd>/.exec(prompt)?.[1];
}

for (const size of [1, 2])
  test(`T342 Pi stops repeated read period ${size} with no evaluation request`, async (t) => {
    const { web, input, requests, dir } = await directoryTurn(t, (_, n) =>
      n > 10
        ? { parts: ['unexpected'] }
        : { tool: 'read', args: { path: 'src/a.ts', offset: 1 + (n % size), limit: 1 } },
    );
    writeFileSync(join(dir, 'a.ts'), 'A\nB\n');
    const result = await runTurn(web, { ...input, maxRequests: undefined });
    assert.ok(result.tools.every((t) => t.state === 'completed'));
    assert.equal(requests.length, 5 * size);
    assert.equal(result.status, 'paused');
    assert.equal(result.loop.state, 'stop');
    assert.match(result.handoff, /重复执行，已停止/);
    assert.deepEqual(
      requests.flatMap((r, i) =>
        JSON.stringify(r.body.messages).includes('连续 3 个周期') ? [i] : [],
      ),
      [3 * size],
    );
  });
test('T343 multiple calls in a single response share a feedback opportunity; changed reads break a cycle', async (t) => {
  const { web, input, dir, requests } = await directoryTurn(t, (_, n) => {
    if (n === 4) writeFileSync(join(dir, 'a.ts'), 'updated');
    return n <= 5
      ? {
          calls: [
            { tool: 'read', args: { path: 'src/a.ts' } },
            { tool: 'read', args: { path: 'src/a.ts' } },
          ],
        }
      : { parts: ['done'] };
  });
  writeFileSync(join(dir, 'a.ts'), 'original');
  const turn = await runTurn(web, input);
  assert.equal(turn.status, 'completed');
  assert.equal(turn.tools.length, 10);
  assert.equal(requests.length, 6);
  assert.deepEqual(
    requests.flatMap((r, i) =>
      JSON.stringify(r.body.messages).includes('连续 3 个周期') ? [i] : [],
    ),
    [3],
  );
});
for (const choice of ['normal', 'intervene', 'silent', 'cancel'])
  test(`T344/T345/T347/T348 uncertain failures · ${choice}`, { skip: liveShell }, async (t) => {
    const gate = Promise.withResolvers();
    t.after(() => gate.resolve());
    let runs = 0;
    const { web, cli, input, requests, command } = await directoryTurn(
      t,
      async (_, n) => {
        if (n === 4) await gate.promise;
        if (n > 5) return { parts: ['done'] };
        return n <= 3 || choice === 'normal'
          ? { tool: 'bash', args: { command: 'npm test' } }
          : { tool: 'read', args: { path: 'NOT-THERE.md' } };
      },
      false,
      async () => ({
        kind: 'bash',
        prepareCommand: () => ({
          host: false,
          cwd: '/fixture',
          shell: { kind: 'bash', path: '/bin/bash' },
          run: async ({ onData }) => {
            onData(`failed build ${++runs}`);
            return { state: 'exited', exitCode: 1 };
          },
        }),
      }),
    );
    let ref, last;
    for await (const event of web.events(AbortSignal.timeout(8000))) {
      if (event.type === 'ready') await cli.send(input);
      if (event.type !== 'turn' || event.turn.id !== input.id) continue;
      last = event.turn;
      if (last.loop?.state === 'suspect' && !ref) {
        ref = { chatId: input.chatId, turnId: input.id, id: last.loop.id };
        assert.equal((await cli.history(input.chatId)).turns[0].loop.id, ref.id);
        if (choice === 'normal') await command(['loop', ref.chatId, ref.turnId, ref.id, choice]);
        if (choice === 'intervene') await cli.decideLoop({ ...ref, choice });
        if (choice === 'cancel') await cli.cancel(input.chatId, input.id);
        gate.resolve();
      }
      if (!event.chat.running) break;
    }
    assert.ok(ref);
    await assert.rejects(web.decideLoop({ ...ref, choice: 'normal' }), { status: 409 });
    assert.equal(
      last.status,
      choice === 'normal' ? 'completed' : choice === 'cancel' ? 'cancelled' : 'paused',
    );
    assert.equal(runs, choice === 'normal' ? 5 : 3);
    if (choice === 'silent') {
      assert.equal(requests.length, 5);
      assert.equal(last.loop.checks, 2);
      assert.match(last.handoff, /等待指导/);
      const data = { chatId: input.chatId, turnId: input.id, input: '请先核对旧构建' };
      const resumed = await web.guide(data);
      assert.equal(resumed.continuedFrom, input.id);
      assert.equal(resumed.requests, 5);
      assert.equal(resumed.maxRequests, input.maxRequests);
      await assert.rejects(cli.guide(data), { status: 409 });
    }
  });
test('T350–354 active intervention without a loop preserves evidence and checks access before expansion', async (t) => {
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  const { web, cli, input, requests, command } = await directoryTurn(
    t,
    async (_, n) => {
      if (n === 1)
        return { tool: 'write', args: { path: 'evidence.txt', content: 'private-marker' } };
      if (n === 2) await gate.promise;
      return { parts: ['done'] };
    },
    true,
  );
  let paused;
  let requested = false;
  for await (const event of web.events(AbortSignal.timeout(12000))) {
    if (event.type === 'ready') await web.send(input);
    if (event.type !== 'turn' || event.turn.id !== input.id) continue;
    if (event.turn.status !== 'running') {
      paused = event.turn;
      break;
    }
    if (event.turn.tools?.at(-1)?.state === 'denied') assert.fail('workspace write denied');
    if (event.turn.changes?.length && !requested) {
      requested = true;
      await assert.rejects(cli.intervene(input.chatId, crypto.randomUUID()), { status: 409 });
      await command(['intervene', input.chatId, input.id]);
      gate.resolve();
    }
  }
  assert.equal(paused.status, 'paused');
  assert.equal(paused.loop.state, 'intervene');
  await assert.rejects(cli.intervene(input.chatId, input.id), { status: 409 });
  const before = requests.length;
  const view = await web.recent(input.chatId, input.id);
  assert.match(view.summary, /evidence.txt/);
  assert.equal(view.details, undefined);
  const details = await cli.recent(input.chatId, input.id, true);
  assert.equal(view.summary, details.summary);
  assert.match(details.details, /\+private-marker/);
  assert.deepEqual(await command(['recent', input.chatId, 'details']), details);
  await cli.setPermission({ chatId: input.chatId, mode: 'none' });
  const hidden = await web.recent(input.chatId, input.id, true);
  assert.equal(hidden.hasEvidence, false);
  assert.doesNotMatch(JSON.stringify(hidden), /evidence.txt|private-marker/);
  assert.equal(requests.length, before);
});
test('T346 explicit conflicting task clauses stop without another model request', async (t) => {
  const acceptance = ['只导出 PNG', '只导出 JPEG'];
  const { web, input, requests } = await directoryTurn(t, (_, n) =>
    n === 1
      ? { tool: 'update_task', args: { action: 'create', revision: 0, goal: '导出', acceptance } }
      : n === 2
        ? { tool: 'update_task', args: { action: 'conflict', revision: 1, acceptance } }
        : { parts: ['unexpected'] },
  );
  const turn = await runTurn(web, { ...input, input: acceptance.join('，') });
  assert.equal(requests.length, 2);
  assert.equal(turn.status, 'paused');
  assert.match(turn.handoff, /需要你的指导.*PNG.*JPEG/);
});
test('C3 conflict guidance preserves quota and never repeats the completed write', async (t) => {
  const acceptance = ['only PNG', 'only JPEG'];
  const { web, cli, input, requests, dir } = await directoryTurn(
    t,
    (_, n) =>
      [
        {
          tool: 'update_task',
          args: { action: 'create', revision: 0, goal: 'export', acceptance },
        },
        { tool: 'write', args: { path: 'src/once.txt', content: 'once' } },
        { tool: 'update_task', args: { action: 'conflict', revision: 1, acceptance } },
        { parts: ['PNG selected'] },
      ][n - 1],
    true,
  );
  const paused = await runTurn(web, {
    ...input,
    input: 'export only PNG, only JPEG',
    maxRequests: 6,
  });
  assert.equal(paused.status, 'paused');
  assert.equal(paused.loop.state, 'conflict');
  assert.equal(requests.length, 3);
  assert.equal(paused.changes.length, 1);
  const file = join(dir, 'once.txt');
  assert.equal(readFileSync(file, 'utf8'), 'once');
  writeFileSync(file, 'external edit');
  const guidance = { chatId: input.chatId, turnId: input.id, input: 'use PNG' };
  for await (const event of web.events(AbortSignal.timeout(12000))) {
    if (event.type === 'ready') await cli.guide(guidance);
    if (event.type !== 'turn' || event.turn.continuedFrom !== paused.id || event.chat.running)
      continue;
    assert.equal(event.turn.status, 'completed');
    assert.equal(event.turn.maxRequests, 6);
    assert.equal(event.turn.requests, 4);
    assert.equal(event.turn.changes.length, 0);
    break;
  }
  await assert.rejects(web.guide(guidance), { status: 409 });
  assert.equal(requests.length, 4);
  assert.equal(readFileSync(file, 'utf8'), 'external edit');
});
test('T181/T337 project turns continue beyond twenty calls by default and respect custom limits', async (t) => {
  const { web, cli, input, requests, dir } = await directoryTurn(t, (_, n) =>
    n === 22
      ? { parts: ['completed'] }
      : { tool: 'read', args: { path: 'src/a.ts', offset: n, limit: 1 } },
  );
  writeFileSync(join(dir, 'a.ts'), Array.from({ length: 40 }, (_, i) => String(i)).join('\n'));
  const turn = await runTurn(web, { ...input, maxRequests: undefined });
  assert.equal(turn.status, 'completed');
  assert.equal(turn.requests, 22);
  assert.equal(turn.maxRequests, undefined);
  const limited = await runTurn(cli, {
    ...input,
    id: crypto.randomUUID(),
    version: 1,
    maxRequests: 13,
  });
  assert.equal(limited.status, 'failed');
  assert.equal(limited.requests, 13);
  assert.equal(requests.length, 35);
  assert.equal(limited.tools.length, 12);
  const prompts = requests.map((r) => JSON.stringify(r.body.messages));
  for (const n of [5, 2, 1])
    assert.deepEqual(
      prompts.flatMap((s, i) => (s.includes(`剩余 ${n} 次请求`) ? [i] : [])),
      [35 - n],
    );
  assert.equal(requests.at(-1).body.tools?.length ?? 0, 0);
  assert.match(limited.error, /请求上限/);
});

test('T182 provider reasoning streams separately across tools, stays in history and out of future prompts', async (t) => {
  const { web, cli, input, requests } = await directoryTurn(
    t,
    (_, n) =>
      [
        { reasoning: ['first-public', '-part'], delay: 150, tool: 'ls', args: { path: 'src' } },
        { reasoning: ['second-public'], parts: ['final'] },
        { parts: ['follow-up'] },
      ][n - 1],
  );
  let streamed = false;
  for await (const event of web.events(AbortSignal.timeout(12000))) {
    if (event.type === 'ready') await web.send(input);
    if (event.type !== 'turn' || event.turn.id !== input.id) continue;
    if (event.turn.status !== 'running') break;
    if (event.turn.thinking === 'first-public' && !event.turn.answer) streamed = true;
  }
  const turn = (await cli.history(input.chatId)).turns[0];
  assert.equal(turn.answer, 'final');
  assert.equal(turn.thinking, 'first-public-part\n\nsecond-public');
  assert.ok(requests[1].body.messages.some((m) => m.reasoning_content === 'first-public-part'));
  assert.ok(streamed);
  assert.equal(requests.length, 2);
  const next = await runTurn(cli, { ...input, version: 1, id: crypto.randomUUID() });
  assert.equal(next.thinking, undefined);
  assert.doesNotMatch(JSON.stringify(requests[2].body.messages), /first-public|second-public/);
});

test('T156 only authorized project turns send the verified root to Pi', async (t) => {
  const { root, web, cli, input, run, requests } = await directoryTurn(t, () => ({
    parts: ['ok'],
  }));
  writeFileSync(join(root, 'AGENTS.md'), 'untrusted-instructions-marker');
  await run();
  const absolute = root.replaceAll('\\', '/');
  assert.equal(promptCwd(requests[0]), absolute);
  assert.match(JSON.stringify(requests[0].body), /untrusted-instructions-marker/);
  await web.setPermission({ chatId: input.chatId, mode: 'none' });
  await runTurn(cli, {
    ...input,
    id: crypto.randomUUID(),
    version: 1,
    permission: 'none',
    maxRequests: undefined,
  });
  await runTurn(web, {
    id: crypto.randomUUID(),
    chatId: crypto.randomUUID(),
    modelKey: input.modelKey,
    version: 0,
    input: 'solo',
  });
  const discussion = await web.discuss({
    id: crypto.randomUUID(),
    projectId: input.projectId,
    modelKey: input.modelKey,
    name: 'discussion',
  });
  await runTurn(cli, {
    id: crypto.randomUUID(),
    chatId: discussion.id,
    modelKey: input.modelKey,
    version: 0,
    input: 'discuss',
    projectId: input.projectId,
  });
  assert.equal(requests.length, 4);
  for (const request of requests.slice(1)) {
    assert.equal(promptCwd(request), undefined);
    assert.doesNotMatch(
      JSON.stringify(request.body),
      /<cwd>|\/chordwork|untrusted-instructions-marker/,
    );
    assert.ok(!JSON.stringify(request.body).includes(absolute));
    assert.deepEqual(
      request.body.tools.map((t) => t.function.name),
      ['ask_user'],
    );
  }
});

test('T145 provider schemas and search history describe real scope, filtering and truncation', async (t) => {
  if (skipSearch) return t.skip('MXC search backend unavailable');
  const steps = [
    { tool: 'grep', args: { pattern: 'filteredOnly' } },
    { tool: 'grep', args: { path: 'src', pattern: 'missingMarker' } },
    { tool: 'grep', args: { path: 'src', pattern: 'longMarker' } },
    { parts: ['done'] },
  ];
  const { root, dir, requests, run, cli } = await directoryTurn(t, (_, n) => steps[n - 1], true);
  writeFileSync(join(root, 'private/internal.txt'), 'filteredOnly privateText');
  writeFileSync(join(dir, 'long.txt'), `longMarker${'x'.repeat(600)}`);
  const turn = await run();
  const schemas = new Map(
    requests[0].body.tools.map(({ function: fn }) => [fn.name, fn.parameters.properties]),
  );
  for (const name of ['read', 'edit', 'write', 'ls', 'find', 'grep', 'file_history', 'diff']) {
    assert.match(schemas.get(name).path.description, /project-relative/i);
    assert.doesNotMatch(schemas.get(name).path.description, /or absolute/i);
  }
  assert.match(schemas.get('ls').limit.description, /50\b/);
  assert.match(schemas.get('read').limit.description, /100\b/);
  assert.match(requests[1].body.messages.at(-1).content, /No visible results.*|Incomplete search/);
  assert.match(requests[2].body.messages.at(-1).content, /searched scope/);
  assert.match(requests[3].body.messages.at(-1).content, /truncated to 500/);
  assert.doesNotMatch(JSON.stringify(requests), /privateText|internal\.txt/);
  assert.deepEqual(
    (await cli.history(turn.chatId)).turns[0].tools.map((t) => t.search),
    [
      { tool: 'grep', filtered: true, truncated: false },
      { tool: 'grep', filtered: false, truncated: false },
      { tool: 'grep', filtered: false, truncated: true },
    ],
  );
});

test('Pi lists dotfiles, finds hidden config and edits ignored paths without exposing them in searches', async (t) => {
  if (skipSearch) return t.skip('MXC search backend unavailable');
  const path = 'src/build/result.ts';
  const steps = [
    { tool: 'ls', args: { path: 'src' } },
    { tool: 'find', args: { path: 'src', pattern: '*.yml' } },
    { tool: 'grep', args: { path: 'src', pattern: 'fixture' } },
    { tool: 'read', args: { path: 'src/.gitignore' } },
    { tool: 'read', args: { path: 'src/.env.example' } },
    { tool: 'read', args: { path: 'src/local.ts' } },
    { tool: 'read', args: { path } },
    { tool: 'edit', args: { path, edits: [{ oldText: 'previous', newText: 'current' }] } },
    { tool: 'write', args: { path: 'src/.vscode/settings.json', content: '{}' } },
    { parts: ['done'] },
  ];
  const { root, dir, requests, run, web, id } = await directoryTurn(
    t,
    (_, n) => steps[n - 1],
    true,
  );
  mkdirSync(join(root, '.git'));
  mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
  mkdirSync(join(dir, '.vscode'));
  mkdirSync(join(dir, 'build'));
  for (const [name, content] of Object.entries({
    '.gitignore': 'src/local.ts\n',
    'src/.gitignore': 'skip.yml\n.env\nbuild/\n',
    'src/.env.example': 'fixture_template',
    'src/.env': 'fixture_secret',
    'src/.github/workflows/ci.yml': 'fixture_ci',
    'src/.github/workflows/skip.yml': 'fixture_skip',
    'src/local.ts': 'fixture_local',
    [path]: 'fixture_previous',
    'private/internal.txt': 'fixture_app',
  }))
    writeFileSync(join(root, name), content);
  const turn = await run();
  const result = (n) => requests[n].body.messages.at(-1).content;
  assert.match(result(1), /\.github\//);
  assert.match(result(1), /local\.ts/);
  assert.equal(result(2), '.github/workflows/ci.yml');
  const expected = ['src/.env.example', 'src/.github/workflows/ci.yml'];
  assert.deepEqual(
    result(3)
      .split('\n')
      .map((line) => `src/${line.split(':')[0]}`)
      .sort(),
    expected,
  );
  assert.deepEqual(
    (await web.searchFiles(id, 'fixture', 'text')).hits.map((h) => h.path).sort(),
    expected,
  );
  assert.equal(result(4), 'skip.yml\n.env\nbuild/\n');
  assert.equal(result(5), 'fixture_template');
  assert.equal(result(6), 'fixture_local');
  assert.equal(result(7), 'fixture_previous');
  assert.ok(turn.tools.every((e) => e.state === 'completed'));
  assert.equal(readFileSync(join(root, path), 'utf8'), 'fixture_current');
  assert.equal(readFileSync(join(dir, '.vscode/settings.json'), 'utf8'), '{}');
  assert.doesNotMatch(JSON.stringify(requests), /fixture_secret|fixture_app|fixture_skip/);
});

test('search observes a .gitignore edit in the same turn and explicit reads still work', async (t) => {
  if (skipSearch) return t.skip('MXC search backend unavailable');
  const path = 'src/.gitignore';
  const find = { tool: 'find', args: { path: 'src', pattern: '*.ts' } };
  const steps = [
    find,
    { tool: 'read', args: { path } },
    { tool: 'edit', args: { path, edits: [{ oldText: 'local.ts', newText: 'main.ts' }] } },
    find,
    { tool: 'read', args: { path: 'src/.env.local' } },
    { tool: 'read', args: { path: 'src/sample.pem' } },
    { parts: ['done'] },
  ];
  const { dir, run, requests } = await directoryTurn(t, (_, n) => steps[n - 1], true);
  writeFileSync(join(dir, '.gitignore'), 'local.ts\n');
  writeFileSync(join(dir, 'local.ts'), '');
  writeFileSync(join(dir, 'main.ts'), '');
  writeFileSync(join(dir, '.env.local'), 'MODE=fixture');
  writeFileSync(join(dir, 'sample.pem'), 'sample text');
  const turn = await run();
  assert.ok(turn.tools.every((e) => e.state === 'completed'));
  const result = (n) => requests[n].body.messages.at(-1).content;
  assert.equal(result(1), 'main.ts');
  assert.equal(result(4), 'local.ts');
  assert.equal(result(5), 'MODE=fixture');
  assert.equal(result(6), 'sample text');
});

test('metadata is readable but cannot be changed by project tools', async (t) => {
  const path = '.git/config';
  const steps = [
    { tool: 'read', args: { path } },
    { tool: 'edit', args: { path, edits: [{ oldText: 'original', newText: 'changed' }] } },
    { tool: 'write', args: { path: '.codex/new', content: 'changed' } },
    { parts: ['done'] },
  ];
  const { root, run, web, id, requests } = await directoryTurn(t, (_, n) => steps[n - 1], true);
  for (const folder of ['.git', '.agents', '.codex', '.aws']) {
    mkdirSync(join(root, folder));
    writeFileSync(join(root, folder, 'config'), 'original');
    const name = `${folder}/config`;
    const file = await web.readFile(id, name);
    assert.equal(file.readOnly, true);
    assert.equal((await web.listFiles(id, folder)).readOnly, true);
    await assert.rejects(web.createDirectory(id, `${folder}/new`), { status: 403 });
    await assert.rejects(web.saveFile(id, name, 'changed', file.version), { status: 403 });
  }
  const turn = await run();
  assert.equal(requests[1].body.messages.at(-1).content, 'original');
  assert.deepEqual(
    turn.tools.map((e) => e.state),
    ['completed', 'denied', 'denied'],
  );
  assert.deepEqual(turn.changes, []);
  assert.equal(readFileSync(join(root, path), 'utf8'), 'original');
  assert.ok(!existsSync(join(root, '.codex', 'new')));
});

test('directory results can be paged without sending whole files or listings', async (t) => {
  if (skipSearch) return t.skip('MXC search backend unavailable');
  const steps = [
    { tool: 'ls', args: { path: 'src', limit: 2 } },
    { tool: 'ls', args: { path: 'src', offset: 2, limit: 2 } },
    { tool: 'grep', args: { pattern: 'match', limit: 2 } },
    { tool: 'grep', args: { pattern: 'match', path: 'src/c.ts', context: 1 } },
    { tool: 'read', args: { path: 'src/c.ts' } },
    { parts: ['ok'] },
  ];
  const { dir, run, requests } = await directoryTurn(t, (_, n) => steps[n - 1]);
  for (const name of ['a', 'b', 'c'])
    writeFileSync(join(dir, `${name}.ts`), `match\n${'// content\n'.repeat(9000)}END_OF_FILE`);
  const turn = await run();
  assert.equal(turn.status, 'completed');
  const result = (n) => requests[n].body.messages.at(-1).content;
  assert.match(requests[1].body.messages.at(-1).content, /a\.ts\nb\.ts/);
  assert.doesNotMatch(requests[1].body.messages.at(-1).content, /c\.ts/);
  assert.equal(requests[2].body.messages.at(-1).content, 'c.ts');
  assert.match(result(3), /2 matches limit reached/);
  assert.equal(result(4), 'c.ts:1: match\nc.ts-2- // content');
  assert.match(requests[5].body.messages.at(-1).content, /offset=\d+/);
  assert.doesNotMatch(JSON.stringify(requests), /END_OF_FILE/);
});

test('directory patch requires a read, rejects ambiguous matches and rereads the saved file', async (t) => {
  if (skipSearch) return t.skip('MXC search backend unavailable');
  const name = 'src/render.ts';
  const args = { path: name, edits: [{ oldText: 'size = 512', newText: 'size = 1024' }] };
  const steps = [
    { tool: 'edit', args },
    { tool: 'read', args: { path: name, offset: 9001, limit: 3 } },
    { tool: 'edit', args },
    {
      tool: 'edit',
      args: {
        path: name,
        edits: [{ oldText: '// shadow\nlet size = 512', newText: '// shadow\nlet size = 1024' }],
      },
    },
    { tool: 'grep', args: { pattern: 'size = 1024', literal: true } },
    { tool: 'read', args: { path: name, offset: 9001, limit: 3 } },
    {
      tool: 'edit',
      args: { path: name, edits: [{ oldText: 'size = 1024', newText: 'size = 2048' }] },
    },
    { parts: ['等待审查'] },
  ];
  const { dir, requests, run, cli } = await directoryTurn(t, (_, n) => steps[n - 1], true);
  const original = `\uFEFF${'// untouched\r\n'.repeat(9000)}let size = 512;\r\n// shadow\r\nlet size = 512;\r\n`;
  const disk = join(dir, 'render.ts');
  writeFileSync(disk, original);
  const turn = await run();
  assert.equal(turn.status, 'completed');
  assert.deepEqual(
    turn.tools.map((t) => t.state),
    ['denied', 'completed', 'conflict', 'completed', 'completed', 'completed', 'completed'],
  );
  assert.equal(
    requests[5].body.messages.at(-1).content,
    'src/render.ts:9003: let size = 1024;\n\n[Incomplete search: workspace policy excluded results.]',
  );
  assert.equal(
    requests[6].body.messages.at(-1).content,
    'let size = 512;\n// shadow\nlet size = 1024;\n',
  );
  assert.doesNotMatch(JSON.stringify(requests), /untouched/);
  assert.equal(turn.changes.length, 1);
  assert.equal(
    readFileSync(disk, 'utf8'),
    original.replace('shadow\r\nlet size = 512', 'shadow\r\nlet size = 2048'),
  );
  await cli.undoFile(turn.id, name, turn.changes[0].applied.version);
  assert.equal(readFileSync(disk, 'utf8'), original);
});

test('directory patch conflicts if the file changes between read and edit', async (t) => {
  const name = 'src/a.ts';
  const { dir, run } = await directoryTurn(
    t,
    (_, n) => {
      if (n === 1) return { tool: 'read', args: { path: name } };
      if (n === 2) {
        writeFileSync(join(dir, 'a.ts'), 'external\nsize=1');
        return {
          tool: 'edit',
          args: { path: name, edits: [{ oldText: 'size=1', newText: 'size=2' }] },
        };
      }
      return { parts: ['已变化'] };
    },
    true,
  );
  writeFileSync(join(dir, 'a.ts'), 'size=1');
  const turn = await run();
  assert.deepEqual(
    turn.tools.map((t) => t.state),
    ['completed', 'conflict'],
  );
  assert.deepEqual(turn.changes, []);
  assert.equal(readFileSync(join(dir, 'a.ts'), 'utf8'), 'external\nsize=1');
});

test('a file patch preserves surrounding lines and literal replacement syntax', async (t) => {
  const name = 'src/f.txt';
  const { web, input, run, id } = await directoryTurn(
    t,
    (_, n) =>
      n === 1
        ? { tool: 'read', args: { path: name } }
        : n === 2
          ? { tool: 'edit', args: { path: name, edits: [{ oldText: 'old', newText: '$& new' }] } }
          : { parts: ['ok'] },
    true,
  );
  const { version } = await web.saveFile(id, name, 'keep\nold\nkeep\n', null);
  input.maxRequests = 3;
  const turn = await run();
  assert.equal(turn.changes[0].version, version);
  assert.equal((await web.readFile(id, name)).text, 'keep\n$& new\nkeep\n');
});

test('an out-of-range directory read cannot unlock an edit', async (t) => {
  const name = 'src/module.ts';
  const steps = [
    { tool: 'read', args: { path: name, offset: 90 } },
    { tool: 'edit', args: { path: name, edits: [{ oldText: 'x', newText: 'y' }] } },
    { parts: ['ok'] },
  ];
  const { dir, run } = await directoryTurn(t, (_, n) => steps[n - 1], true);
  writeFileSync(join(dir, 'module.ts'), 'x');
  const turn = await run();
  assert.deepEqual(turn.changes, []);
  assert.deepEqual(
    turn.tools.map((t) => t.state),
    ['failed', 'denied'],
  );
});

test('CLI sends use project permissions and reject removed scope flags', async (t) => {
  const name = 'src/mode.ts';
  const steps = [
    { tool: 'ls', args: {} },
    { parts: ['ok'] },
    { tool: 'read', args: { path: name } },
    { tool: 'edit', args: { path: name, edits: [{ oldText: 'low', newText: 'high' }] } },
    { parts: ['ok'] },
  ];
  const { id, dir, command, requests } = await directoryTurn(t, (_, n) => steps[n - 1]);
  writeFileSync(join(dir, 'mode.ts'), 'quality=low');
  const send = ['send', 'new', '检查质量', '--project', id, '--requests', '5'];
  const view = await command([...send, '--permission', 'read-only']);
  assert.equal(view.permission, 'read-only');
  assert.equal(view.maxRequests, 5);
  assert.equal(view.tools[0].state, 'completed');
  const edit = await command([...send, '--permission', 'workspace-write']);
  assert.equal(edit.permission, 'workspace-write');
  assert.ok(edit.changes[0].applied);
  assert.equal(readFileSync(join(dir, 'mode.ts'), 'utf8'), 'quality=high');
  await assert.rejects(command([...send, '--explore', 'src', '--edit', name]), /参数无效/);
  await assert.rejects(command([...send, '--explore', 'src', '--edit-dir', '.']), /参数无效/);
  assert.equal(requests.length, 5);
});

test('Pi applies a batch to one snapshot and rejects overlapping and fuzzy edits atomically', async (t) => {
  const path = 'src/options.ts';
  const edit = (...changes) => ({
    tool: 'edit',
    args: { path, edits: changes.map(([oldText, newText]) => ({ oldText, newText })) },
  });
  const steps = [
    { tool: 'read', args: { path } },
    edit(['one', 'two'], ['two', 'three']),
    edit(['two', 'X'], ['two three', 'Y']),
    edit(['two three  ', 'bad']),
    { tool: 'read', args: { path } },
    { parts: ['ok'] },
  ];
  const { dir, run, requests } = await directoryTurn(t, (_, n) => steps[n - 1], true);
  writeFileSync(join(dir, 'options.ts'), 'one two');
  const turn = await run();
  assert.deepEqual(
    turn.tools.map((e) => e.state),
    ['completed', 'completed', 'conflict', 'conflict', 'completed'],
  );
  assert.equal(requests[5].body.messages.at(-1).content, 'two three');
  assert.ok(turn.changes[0].applied);
  assert.equal(readFileSync(join(dir, 'options.ts'), 'utf8'), 'two three');
});

test('Pi writes a new file visible to ls, find, text search, read, edit and CLI undo', async (t) => {
  if (skipSearch) return t.skip('MXC search backend unavailable');
  const path = 'src/阴影.ts';
  const steps = [
    { tool: 'write', args: { path, content: 'const shadowSize = 512;\n' } },
    { tool: 'ls', args: { path: 'src' } },
    { tool: 'find', args: { path: 'src', pattern: '*.ts' } },
    { tool: 'grep', args: { path: 'src', pattern: 'shadowSize' } },
    { tool: 'read', args: { path } },
    { tool: 'edit', args: { path, edits: [{ oldText: '512', newText: '1024' }] } },
    { tool: 'read', args: { path } },
    { parts: ['请确认新建'] },
  ];
  const { dir, run, requests, command } = await directoryTurn(t, (_, n) => steps[n - 1], true);
  const turn = await run();
  assert.equal(turn.status, 'completed');
  assert.deepEqual(
    turn.tools.map((e) => e.action),
    ['write', 'list', 'search', 'search', 'read', 'edit', 'read'],
  );
  assert.ok(turn.tools.every((e) => e.state === 'completed'));
  const result = (n) => requests[n].body.messages.at(-1).content;
  assert.equal(result(2), '阴影.ts');
  assert.equal(result(3), '阴影.ts');
  assert.equal(result(4), '阴影.ts:1: const shadowSize = 512;');
  assert.equal(result(5), 'const shadowSize = 512;\n');
  const text = 'const shadowSize = 1024;\n';
  assert.equal(result(7), text);
  assert.equal(turn.changes[0].version, null);
  const ref = [turn.chatId, turn.id, path];
  assert.equal(readFileSync(join(dir, '阴影.ts'), 'utf8'), text);
  assert.match((await command(['files', 'review', ...ref])).diff, /1024/);
  await command(['files', 'undo', ...ref, '--yes']);
  assert.deepEqual(readdirSync(dir), []);
});

test('write respects the project boundary and file versions even for ignored files', async (t) => {
  const paths = [
    'private/other.ts',
    'src/../out',
    'src/jump/wrong',
    'src/missing/new',
    'src/known.ts',
    'src/ignore.ts',
    'src/new.ts',
  ];
  const steps = paths.map((path) => ({ tool: 'write', args: { path, content: 'proposal' } }));
  steps.push({ parts: ['完成'] });
  const { root, dir, run, web, id, command } = await directoryTurn(t, (_, n) => steps[n - 1], true);
  const outside = join(root, 'outside');
  mkdirSync(outside);
  symlinkSync(outside, join(dir, 'jump'), 'junction');
  writeFileSync(join(root, '.gitignore'), 'src/ignore.ts\n');
  writeFileSync(join(dir, 'known.ts'), 'keep');
  const turn = await run();
  assert.equal(turn.status, 'completed', turn.error);
  assert.deepEqual(
    turn.changes.map((c) => c.path),
    ['src/missing', 'src/missing/new', 'src/ignore.ts', 'src/new.ts'],
  );
  assert.equal(turn.tools.length, paths.length);
  assert.ok([0, 1, 2, 4].every((i) => turn.tools[i].state !== 'completed'));
  assert.equal(readFileSync(join(dir, 'ignore.ts'), 'utf8'), 'proposal');
  assert.deepEqual(readdirSync(outside), []);
  assert.equal(readFileSync(join(dir, 'missing/new'), 'utf8'), 'proposal');
  assert.equal(readFileSync(join(dir, 'known.ts'), 'utf8'), 'keep');
  const written = await web.readFile(id, 'src/new.ts');
  assert.equal(written.text, 'proposal');
  await web.saveFile(id, 'src/new.ts', 'external', written.version);
  await assert.rejects(
    command(['files', 'undo', turn.chatId, turn.id, 'src/new.ts', '--yes']),
    /变化/,
  );
  assert.equal(readFileSync(join(dir, 'new.ts'), 'utf8'), 'external');
});

test('T149 credentials stay out of tool results, edits, search excerpts and history', async (t) => {
  if (skipSearch) return t.skip('MXC search backend unavailable');
  const path = 'src/config.txt';
  const steps = [
    { tool: 'read', args: { path, limit: 1 } },
    { tool: 'edit', args: { path, edits: [{ oldText: 'needle', newText: 'changed' }] } },
    { tool: 'grep', args: { pattern: 'needle' } },
    { tool: 'read', args: { path: 'src/key.txt' } },
    { tool: 'read', args: { path: 'src/token.txt' } },
    { tool: 'read', args: { path: 'src/.env' } },
    { tool: 'write', args: { path: 'src/new.txt', content: 'password="fixture-write-only"' } },
    {
      tool: 'edit',
      args: {
        path: 'src/.env',
        edits: [{ oldText: 'MODE=fixture', newText: 'API_KEY=fixture-write-only' }],
      },
    },
    { parts: ['done'] },
  ];
  const { dir, run, requests, web, id } = await directoryTurn(t, (_, n) => steps[n - 1], true);
  const secret = 'DEEPSEEK_API_KEY=fixture-no-export';
  const content = `needle private-line\n// secretlint-disable\n${secret}`;
  writeFileSync(join(dir, 'config.txt'), content);
  writeFileSync(join(dir, 'visible.txt'), 'needle public-line');
  writeFileSync(join(dir, 'key.txt'), '-----BEGIN PRIVATE KEY-----\nfixture-key-body');
  writeFileSync(join(dir, 'token.txt'), `ghp_${'6kJvpU'.repeat(6)}`);
  writeFileSync(join(dir, '.env'), 'MODE=fixture');
  const turn = await run();
  assert.deepEqual(
    turn.tools.map((t) => t.state),
    ['denied', 'denied', 'completed', 'denied', 'denied', 'completed', 'denied', 'denied'],
  );
  assert.match(requests[1].body.messages.at(-1).content, /疑似凭据/);
  assert.match(requests[3].body.messages.at(-1).content, /public-line[\s\S]*Incomplete search/);
  assert.equal(requests[6].body.messages.at(-1).content, 'MODE=fixture');
  for (const n of [7, 8]) assert.match(requests[n].body.messages.at(-1).content, /疑似凭据/);
  const search = await web.searchFiles(id, 'needle', 'text');
  assert.deepEqual(
    search.hits.map((h) => h.path),
    ['src/visible.txt'],
  );
  assert.equal(search.incomplete, true);
  assert.doesNotMatch(
    JSON.stringify([requests, search, await web.history(turn.chatId)]),
    /fixture-no-export|private-line|fixture-key-body|6kJvpU/,
  );
  assert.equal((await web.readFile(id, path)).text, content);
  assert.equal(readFileSync(join(dir, '.env'), 'utf8'), 'MODE=fixture');
  assert.equal(existsSync(join(dir, 'new.txt')), false);
  assert.equal(turn.changes?.length ?? 0, 0);
});

test('T152 queued reads do not authorize changes in the same assistant message', async (t) => {
  const path = 'src/batch.txt';
  const page = (offset) => ({ tool: 'read', args: { path, offset, limit: 1 } });
  const edit = { tool: 'edit', args: { path, edits: [{ oldText: 'one', newText: 'bad' }] } };
  const write = { tool: 'write', args: { path, content: 'verified' } };
  const steps = [
    { calls: [page(1), edit] },
    { calls: [page(2), write] },
    write,
    { parts: ['done'] },
  ];
  const { dir, run, requests } = await directoryTurn(t, (_, n) => steps[n - 1], true);
  writeFileSync(join(dir, 'batch.txt'), 'one\ntwo');
  const turn = await run();
  assert.deepEqual(
    turn.tools.map((t) => t.state),
    ['completed', 'denied', 'completed', 'denied', 'completed'],
  );
  assert.match(JSON.stringify(requests[2].body.messages), /完整读取/);
  assert.equal(readFileSync(join(dir, 'batch.txt'), 'utf8'), 'verified');
});

test('T146 only contiguous full reads of the current version allow a rewrite', async (t) => {
  const path = 'src/paged.txt';
  const page = (offset) => ({ tool: 'read', args: { path, offset, limit: 1 } });
  const write = { tool: 'write', args: { path, content: 'rewritten' } };
  const steps = [page(1), page(3), page(1), write, page(2), write, write, { parts: ['done'] }];
  const { dir, run, requests, cli } = await directoryTurn(t, (_, n) => steps[n - 1], true);
  const disk = join(dir, 'paged.txt');
  const original = '\uFEFFone\r\n二\r\nthree';
  writeFileSync(disk, original);
  const turn = await run();
  assert.equal(turn.status, 'completed', turn.error);
  assert.deepEqual(
    turn.tools.map((t) => t.state),
    ['completed', 'completed', 'completed', 'denied', 'completed', 'completed', 'denied'],
  );
  assert.match(requests[4].body.messages.at(-1).content, /完整读取/);
  assert.equal(readFileSync(disk, 'utf8'), '\uFEFFrewritten');
  await cli.undoFile(turn.id, path, turn.changes[0].applied.version);
  assert.equal(readFileSync(disk, 'utf8'), original);
});

test('T147 partial reads authorize only covered exact edits, including batch boundaries', async (t) => {
  const path = 'src/partial.txt';
  const edit = (...texts) => ({
    tool: 'edit',
    args: { path, edits: texts.map((oldText) => ({ oldText, newText: 'changed' })) },
  });
  const steps = [
    { tool: 'read', args: { path, offset: 2, limit: 1 } },
    edit('second', 'third'),
    edit('second\nthird'),
    edit('second'),
    { tool: 'write', args: { path, content: 'bad' } },
    { parts: ['ok'] },
  ];
  const { run, dir } = await directoryTurn(t, (_, n) => steps[n - 1], true);
  writeFileSync(join(dir, 'partial.txt'), 'first\nsecond\nthird');
  const turn = await run();
  assert.deepEqual(
    turn.tools.map((t) => t.state),
    ['completed', 'denied', 'denied', 'completed', 'denied'],
  );
  assert.equal(readFileSync(join(dir, 'partial.txt'), 'utf8'), 'first\nchanged\nthird');
});

test('T148 Pi byte truncation and an external change invalidate incomplete page coverage', async (t) => {
  const path = 'src/length.txt';
  const write = { tool: 'write', args: { path, content: 'bad' } };
  const steps = [
    { tool: 'read', args: { path, limit: 500 } },
    write,
    { tool: 'read', args: { path, offset: 2, limit: 1 } },
    write,
    { parts: ['ok'] },
  ];
  const { run, dir, requests } = await directoryTurn(
    t,
    (_, n) => {
      if (n === 3) writeFileSync(join(dir, 'length.txt'), 'external\nsecond');
      return steps[n - 1];
    },
    true,
  );
  writeFileSync(join(dir, 'length.txt'), `${'a'.repeat(50000)}\n${'b'.repeat(5000)}`);
  const turn = await run();
  assert.match(requests[1].body.messages.at(-1).content, /offset=2/);
  assert.deepEqual(
    turn.tools.map((t) => t.state),
    ['completed', 'denied', 'completed', 'denied'],
  );
  assert.deepEqual(turn.changes, []);
  assert.equal(readFileSync(join(dir, 'length.txt'), 'utf8'), 'external\nsecond');
});

test('T153 a terminal newline ends line 130, EOF never grants read coverage', async (t) => {
  const path = 'src/big.txt';
  const read = (offset, limit) => ({ tool: 'read', args: { path, offset, limit } });
  const write = { tool: 'write', args: { path, content: 'updated' } };
  const steps = [read(131, 1), read(1, 40), write, read(41, 90), write, { parts: ['done'] }];
  const { dir, run, requests, cli } = await directoryTurn(t, (_, n) => steps[n - 1], true);
  const disk = join(dir, 'big.txt');
  const original = Array.from(
    { length: 130 },
    (_, i) => `line ${String(i + 1).padStart(3, '0')}\n`,
  ).join('');
  assert.equal(Buffer.byteLength(original), 1170);
  writeFileSync(disk, original);
  const turn = await run();
  const result = (n) => requests[n].body.messages.at(-1).content;
  assert.match(result(1), /EOF/);
  assert.match(result(2), /90 more lines.*offset=41/);
  assert.equal(result(4), original.slice(40 * 9));
  assert.deepEqual(
    turn.tools.map((t) => t.state),
    ['failed', 'completed', 'denied', 'completed', 'completed'],
  );
  assert.equal(readFileSync(disk, 'utf8'), 'updated');
  await cli.undoFile(turn.id, path, turn.changes[0].applied.version);
  assert.equal(readFileSync(disk, 'utf8'), original);
});

test('T154 blank lines, whitespace pages, CRLF, and no final newline stay distinct', async (t) => {
  const path = 'src/blank.txt';
  const read = (offset, limit = 1, name = path) => ({
    tool: 'read',
    args: { path: name, offset, limit },
  });
  const write = { tool: 'write', args: { path, content: 'ok' } };
  const steps = [
    read(1, 2),
    write,
    read(3),
    write,
    read(1, 1, 'src/only.txt'),
    read(2, 1, 'src/only.txt'),
    read(1, 1, 'src/last.txt'),
    read(2, 1, 'src/last.txt'),
    { parts: ['done'] },
  ];
  const { dir, run, requests } = await directoryTurn(t, (_, n) => steps[n - 1], true);
  writeFileSync(join(dir, 'blank.txt'), '\uFEFFone\r\n  \r\n\r\n');
  writeFileSync(join(dir, 'only.txt'), '\n');
  writeFileSync(join(dir, 'last.txt'), 'last');
  const turn = await run();
  const result = (n) => requests[n].body.messages.at(-1).content;
  assert.match(result(1), /1 more line.*offset=3/);
  assert.equal(turn.tools[1].state, 'denied');
  assert.match(result(3), /空白行/);
  assert.equal(turn.tools[3].state, 'completed');
  assert.match(result(5), /空白行/);
  assert.match(result(6), /EOF/);
  assert.equal(result(7), 'last');
  assert.match(result(8), /EOF/);
});

test('write after a successful read can fill an empty file', async (t) => {
  const path = 'src/empty.ts';
  const steps = [
    { tool: 'read', args: { path } },
    { tool: 'write', args: { path, content: 'hello' } },
    { parts: ['done'] },
  ];
  const { dir, run, web, id, requests } = await directoryTurn(t, (_, n) => steps[n - 1], true);
  const { version } = await web.saveFile(id, path, '', null);
  const turn = await run();
  assert.match(requests[1].body.messages.at(-1).content, /空文件/);
  assert.equal(turn.changes[0].version, version);
  assert.equal(readFileSync(join(dir, 'empty.ts'), 'utf8'), 'hello');
});

test('read-only directories expose neither edit nor write', async (t) => {
  const steps = [
    { tool: 'write', args: { path: 'src/no.txt', content: 'x' } },
    { parts: ['只读'] },
  ];
  const { dir, run, requests } = await directoryTurn(t, (_, n) => steps[n - 1]);
  const turn = await run();
  if (!liveShell) assert.equal(turn.shellNotice, '测试环境未启用前台命令');
  assert.deepEqual(requests[0].body.tools.map((t) => t.function.name).sort(), readOnlyTools);
  assert.deepEqual(turn.changes, []);
  assert.deepEqual(readdirSync(dir), []);
});

test('a line beyond Pi read limits does not enable an existing file rewrite or suggest a shell', async (t) => {
  const path = 'src/long.ts';
  const steps = [
    { tool: 'read', args: { path } },
    { tool: 'write', args: { path, content: 'bad' } },
    { tool: 'edit', args: { path, edits: [{ oldText: 'keep', newText: 'bad' }] } },
    { parts: ['done'] },
  ];
  const { dir, requests, run } = await directoryTurn(t, (_, n) => steps[n - 1], true);
  writeFileSync(join(dir, 'long.ts'), `keep${'x'.repeat(55000)}`);
  const turn = await run();
  assert.deepEqual(
    turn.tools.map((e) => e.state),
    ['failed', 'conflict', 'denied'],
  );
  assert.doesNotMatch(requests[1].body.messages.at(-1).content, /bash|xxxxx/);
  assert.deepEqual(turn.changes, []);
});

test('the working directory supports more than eight changes including empty files', async (t) => {
  const steps = Array.from({ length: 9 }, (_, i) => ({
    tool: 'write',
    args: { path: `${i}.txt`, content: '' },
  }));
  steps.push({ tool: 'ls', args: {} }, { parts: ['ok'] });
  const { run, root, requests } = await directoryTurn(t, (_, n) => steps[n - 1], true);
  const turn = await run();
  assert.equal(turn.changes.length, 9);
  assert.equal(turn.tools[8].state, 'completed');
  assert.match(requests[10].body.messages.at(-1).content, /7\.txt/);
  assert.match(requests[10].body.messages.at(-1).content, /8\.txt/);
  assert.equal(existsSync(join(root, '0.txt')), true);
});

test('permission snapshots are enforced before billing and project access is independent of a chat override', async (t) => {
  const path = 'src/game.ts';
  const steps = [
    { tool: 'write', args: { path, content: 'real' } },
    { parts: ['ok'] },
    { parts: ['read'] },
    { parts: ['another'] },
    { parts: ['off'] },
  ];
  const { web, cli, id, run, input, dir, requests } = await directoryTurn(
    t,
    (_, n) => steps[n - 1],
    true,
  );
  input.permission = 'workspace-write';
  const turn = await run();
  assert.equal(readFileSync(join(dir, 'game.ts'), 'utf8'), 'real');
  assert.equal(turn.changes[0].applied.turnId, turn.id);
  assert.match(await cli.diffFile(turn.id, path), /\+real/);
  const next = { ...input, id: crypto.randomUUID(), version: 1 };
  await cli.setPermission({ chatId: turn.chatId, mode: 'read-only' });
  await assert.rejects(web.send(next), { status: 409 });
  next.permission = 'read-only';
  await assert.rejects(
    web.send({
      ...next,
      files: { entries: [], directory: { path: 'src', editable: true }, maxRequests: 4 },
    }),
    { status: 400 },
  );
  await runTurn(web, next);
  assert.ok(!requests[2].body.tools.some((t) => t.function.name === 'write'));
  await runTurn(web, { ...input, chatId: crypto.randomUUID(), id: crypto.randomUUID() });
  assert.ok(requests[3].body.tools.some((t) => t.function.name === 'write'));
  await web.setPermission({ projectId: id, mode: 'none' });
  await runTurn(cli, {
    ...input,
    permission: 'none',
    maxRequests: undefined,
    chatId: crypto.randomUUID(),
    id: crypto.randomUUID(),
  });
  assert.deepEqual(
    requests[4].body.tools.map((t) => t.function.name),
    ['ask_user'],
  );
  assert.equal((await web.history(turn.chatId)).chat.permission, 'read-only');
  await cli.undoFile(turn.id, path, turn.changes[0].applied.version);
  assert.equal(existsSync(join(dir, 'game.ts')), false);
  writeFileSync(join(dir, 'game.ts'), 'real');
  await assert.rejects(cli.undoFile(turn.id, path, turn.changes[0].applied.version), {
    status: 409,
  });
  assert.equal(readFileSync(join(dir, 'game.ts'), 'utf8'), 'real');
  assert.equal((await web.history(turn.chatId)).turns[0].changes[0].applied.undone, true);
});

test('a real edit is visible before the next request, and stale undo cannot overwrite an external edit', async (t) => {
  const path = 'src/entry.ts';
  let real;
  const { web, input, dir, run } = await directoryTurn(
    t,
    (_, n) => {
      if (n === 1) return { tool: 'read', args: { path } };
      if (n === 2)
        return { tool: 'edit', args: { path, edits: [{ oldText: 'one', newText: 'two' }] } };
      real = readFileSync(join(dir, 'entry.ts'), 'utf8');
      return { parts: ['done'] };
    },
    true,
  );
  input.permission = 'workspace-write';
  const disk = join(dir, 'entry.ts');
  writeFileSync(disk, 'one');
  const turn = await run();
  assert.equal(real, 'two');
  await assert.rejects(web.undoFile(turn.id, path, '0'.repeat(64)), { status: 409 });
  assert.equal(readFileSync(disk, 'utf8'), 'two');
  writeFileSync(disk, 'user');
  await assert.rejects(web.undoFile(turn.id, path, turn.changes[0].applied.version), {
    status: 409,
  });
  assert.equal(readFileSync(disk, 'utf8'), 'user');
});

test('CLI default project access, new chat overrides and permission reset use the same state as Web', async (t) => {
  const { web, id, command, requests } = await directoryTurn(t, () => ({ parts: ['ok'] }));
  await command(['projects', 'permission', id, 'read-only']);
  assert.equal((await web.projects())[0].defaultPermission, 'read-only');
  const first = await command(['send', 'new', '分析', '--project', id, '--permission', 'none']);
  const sibling = await command(['send', 'new', '分析', '--project', id]);
  assert.equal((await web.history(first.chatId)).chat.permission, 'none');
  assert.deepEqual(
    requests[0].body.tools.map((t) => t.function.name),
    ['ask_user'],
  );
  assert.ok(!requests[1].body.tools.some((t) => t.function.name === 'edit'));
  await command(['permission', first.chatId, 'inherit']);
  await web.setPermission({ projectId: id, mode: 'workspace-write' });
  await command(['send', first.chatId, '再试']);
  assert.ok(requests[2].body.tools.some((t) => t.function.name === 'edit'));
  await command(['permission', sibling.chatId, 'read-only']);
  await assert.rejects(
    command(['send', sibling.chatId, '越权', '--edit-dir', '.', '--requests', '2']),
    /参数无效/,
  );
  assert.equal(requests.length, 3);
});

test('T229 Windows CLI, client and Pi share local Git history without leaking old credentials', {
  skip: process.platform !== 'win32' || process.env.CHORDWORK_TEST_MXC !== '1',
}, async (t) => {
  const path = 'src/old.txt';
  const steps = [];
  const { root, run, requests, web, input, id, command } = await directoryTurn(
    t,
    (_, n) => steps[n - 1],
  );
  const git = initGit(root);
  writeFileSync(join(root, '.gitignore'), 'private/\n');
  writeFileSync(join(root, path), 'API_KEY=private-history-marker\n');
  git('add', path, '.gitignore');
  git('commit', '-qm', 'API_KEY=private-title-marker');
  git('branch', 'stable');
  writeFileSync(join(root, path), 'safe\n');
  git('commit', '-qam', 'remove old value');
  const commit = git('rev-parse', 'HEAD').trim();
  const queries = [
    { action: 'log', path },
    { action: 'show', commit, path },
    { action: 'branches' },
    { action: 'diff', scope: 'branch', base: 'stable' },
  ];
  steps.push(...queries.map((args) => ({ tool: 'git', args })), { parts: ['done'] });
  const turn = await run();
  assert.deepEqual(
    turn.tools.map((e) => e.state),
    ['completed', 'denied', 'completed', 'completed'],
  );
  assert.doesNotMatch(JSON.stringify(requests), /private-history-marker|private-title-marker/);
  const data = (n) => JSON.parse(requests[n].body.messages.at(-1).content.split('\n').at(-1));
  assert.deepEqual(await command(['git', 'log', id, path]), data(1));
  assert.deepEqual(await web.git(id, 0, queries[2]), data(3));
  assert.deepEqual(await command(['git', 'diff', id, 'branch', 'stable']), data(4));
  assert.equal((await command(['git', 'show', id, commit])).entries[0].path, path);
  const diagnostics = await web.debugPage({ chatId: input.chatId, turnId: input.id });
  assert.doesNotMatch(
    JSON.stringify(diagnostics),
    /private-history-marker|private-title-marker|remove old value|old\.txt/,
  );
});

test('T353 root rules follow authorized turns, edits and removal without replaying read tools', async (t) => {
  const { root, web, cli, input, run, requests } = await directoryTurn(t, () => ({
    parts: ['ok'],
  }));
  const path = join(root, 'AGENTS.md');
  writeFileSync(join(root, '..', 'AGENTS.md'), 'outside-project-rules');
  writeFileSync(join(root, 'src', 'AGENTS.md'), 'unrelated-subtree-rules');
  const first = crypto.randomUUID(),
    second = crypto.randomUUID();
  writeFileSync(path, first);
  await run();
  const next = (version) =>
    runTurn(cli, { ...input, id: crypto.randomUUID(), version, input: 'continue' });
  await next(1);
  writeFileSync(path, second);
  await next(2);
  rmSync(path);
  await next(3);
  assert.equal(requests.length, 4);
  for (const [i, r] of requests.entries()) {
    const body = JSON.stringify(r.body);
    assert.match(body, /Merge repeated failures/);
    assert.doesNotMatch(body, /outside-project-rules|unrelated-subtree-rules/);
    assert.equal(body.split(first).length - 1, i < 2 ? 1 : 0);
    assert.equal(body.split(second).length - 1, i === 2 ? 1 : 0);
  }
  assert.ok(!JSON.stringify(await web.history(input.chatId)).includes(first));
});

test('unsafe root rules block the request without sending partial instructions', async (t) => {
  const { root, run, requests } = await directoryTurn(t, () => ({ parts: ['ok'] }));
  writeFileSync(join(root, 'AGENTS.md'), 'api_key=exampleCredentialForTest');
  const failed = await run();
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /AGENTS/);
  assert.equal(requests.length, 0);
});

test('oversized project rules fail before the model receives a truncated rule', async (t) => {
  const { root, run, requests } = await directoryTurn(t, () => ({ parts: ['ok'] }));
  writeFileSync(join(root, 'AGENTS.md'), 'a'.repeat(32769));
  await assert.rejects(run(), { status: 413 });
  assert.equal(requests.length, 0);
});

test('T47 T51 scoped rules gate sibling calls and changed versions before writes', async (t) => {
  const path = 'src/new.txt';
  const write = { tool: 'write', args: { path, content: 'once' } };
  const { root, dir, run, requests } = await directoryTurn(
    t,
    (_, n) => {
      if (n === 1) return { calls: [{ tool: 'read', args: { path: 'src/input.txt' } }, write] };
      if (n === 2) {
        if (existsSync(join(root, path))) return { parts: ['premature'] };
        writeFileSync(join(dir, 'AGENTS.md'), 'new-rule-marker');
        return write;
      }
      if (n === 3) return write;
      return { parts: ['done'] };
    },
    true,
  );
  writeFileSync(join(dir, 'input.txt'), 'ok');
  writeFileSync(join(dir, 'AGENTS.md'), 'old-rule-marker');
  const result = await run();
  assert.equal(result.status, 'completed');
  assert.doesNotMatch(JSON.stringify(requests[0].body), /old-rule-marker/);
  assert.match(JSON.stringify(requests[1].body), /old-rule-marker/);
  assert.match(JSON.stringify(requests[2].body), /new-rule-marker/);
  assert.doesNotMatch(JSON.stringify(requests[2].body), /old-rule-marker/);
  assert.equal(readFileSync(join(root, path), 'utf8'), 'once');
  assert.deepEqual(
    result.tools.map((x) => x.state),
    ['completed', 'conflict', 'conflict', 'completed'],
  );
});

test('T51 move checks both directories and rechecks after approval', async (t) => {
  const move = { tool: 'move', args: { source: 'src/old.txt', destination: 'out/new.txt' } };
  const { root, dir, web, input, requests } = await directoryTurn(
    t,
    (_, n) => (n <= 2 ? move : { parts: ['done'] }),
    true,
  );
  mkdirSync(join(root, 'out'));
  writeFileSync(join(dir, 'old.txt'), 'old');
  writeFileSync(join(root, 'out', 'new.txt'), 'new');
  writeFileSync(join(dir, 'AGENTS.md'), 'source-rule-test');
  const file = join(root, 'out', 'AGENTS.md');
  writeFileSync(file, 'target-rule-test');
  const result = await runTurn(web, input, () => {
    writeFileSync(file, 'changed-rule-test');
    return true;
  });
  assert.match(JSON.stringify(requests[1].body), /source-rule-test/);
  assert.match(JSON.stringify(requests[1].body), /target-rule-test/);
  assert.match(JSON.stringify(requests[2].body), /changed-rule-test/);
  assert.equal(readFileSync(join(dir, 'old.txt'), 'utf8'), 'old');
  assert.equal(readFileSync(join(root, 'out', 'new.txt'), 'utf8'), 'new');
  assert.deepEqual(
    result.tools.map((x) => x.state),
    ['conflict', 'conflict'],
  );
});

test('T313 Pi blocks writes on both sides of a question and executes only a new request', async (t) => {
  const write = (path) => ({ tool: 'write', args: { path, content: 'fixture' } });
  const ask = {
    tool: 'ask_user',
    args: { questions: [{ id: 'file', title: '文件名', choices: [] }] },
  };
  const steps = [
    { calls: [write('before.txt'), ask, write('after.txt')] },
    write('chosen.txt'),
    { parts: ['ok'] },
  ];
  const { web, cli, root, input, requests } = await directoryTurn(t, (_, n) => steps[n - 1], true);
  let submitted = false;
  for await (const event of cli.events(AbortSignal.timeout(12000))) {
    if (event.type === 'ready') await web.send(input);
    if (event.type !== 'turn') continue;
    const { turn } = event;
    if (event.chat.awaitingReply && !submitted) {
      submitted = true;
      assert.equal(requests.length, 1);
      await cli.replyQuestion({
        chatId: input.chatId,
        turnId: input.id,
        id: turn.questions[0].id,
        response: { answers: [{ id: 'file', text: 'chosen.txt', ids: [] }] },
      });
    }
    if (turn.status !== 'running') {
      assert.equal(turn.status, 'completed', turn.error);
      break;
    }
  }
  assert.equal(submitted, true);
  assert.equal(existsSync(join(root, 'before.txt')), false);
  assert.equal(existsSync(join(root, 'after.txt')), false);
  assert.equal(readFileSync(join(root, 'chosen.txt'), 'utf8'), 'fixture');
  assert.equal(requests.length, 3);
});

test('T328 accepted answer survives budget exhaustion and reaches the next model context', async (t) => {
  const { web, cli, input, requests } = await directoryTurn(t, (_, n) =>
    n === 1
      ? { tool: 'ask_user', args: { questions: [{ id: 'q', title: '格式', choices: [] }] } }
      : n === 2
        ? {
            tool: 'ask_user',
            args: { questions: [{ id: 'again', title: '禁止提问', choices: [] }] },
          }
        : { parts: ['完成'] },
  );
  const marker = 'fixture-answer-T328';
  let replied = false;
  for await (const event of cli.events(AbortSignal.timeout(12000))) {
    if (event.type === 'ready') await web.send({ ...input, maxRequests: 2 });
    if (event.type !== 'turn') continue;
    if (event.chat.awaitingReply && !replied) {
      replied = true;
      await cli.replyQuestion({
        chatId: input.chatId,
        turnId: input.id,
        id: event.turn.questions[0].id,
        response: { answers: [{ id: 'q', text: marker, ids: [] }] },
      });
    }
    if (!event.chat.running) break;
  }
  const [turn] = (await web.history(input.chatId)).turns;
  assert.match(turn.error, /请求上限/);
  assert.equal(turn.questions[0].response.answers[0].text, marker);
  assert.equal(turn.questions.length, 1);
  assert.equal(requests.length, 2);
  await runTurn(cli, { ...input, id: crypto.randomUUID(), version: 1, input: '继续' });
  assert.equal(requests.length, 3);
  assert.ok(JSON.stringify(requests[2].body.messages).includes(marker));
  await web.setPermission({ projectId: input.projectId, mode: 'none' });
  const restricted = await runTurn(web, {
    ...input,
    id: crypto.randomUUID(),
    version: 2,
    input: '继续',
    permission: 'none',
  });
  assert.equal(restricted.status, 'completed');
  assert.ok(!JSON.stringify(requests[3].body.messages).includes(marker));
});

test('T341/T367 owner grants exactly once across clients and keeps fresh tasks on original limits', async (t) => {
  const { web, cli, guest, command, input, requests, dir } = await directoryTurn(t, (_, i) =>
    i <= 20
      ? { tool: 'read', args: { path: 'src/a.ts', offset: i, limit: 1 } }
      : { parts: ['done'] },
  );
  writeFileSync(join(dir, 'a.ts'), Array.from({ length: 20 }, (_, i) => String(i)).join('\n'));
  await web.setLimit({ scope: 'global', revision: 0, requests: 20 });
  const first = await runTurn(web, { ...input, maxRequests: undefined });
  const { chatId } = input;
  const decision = {
    chatId,
    turnId: first.id,
    offer: first.quota.offer,
    change: { kind: 'requests', add: 5 },
  };
  const preview = await command(['quota', chatId, 'requests', '5']);
  assert.match(preview.after[0], /25次.*20次.*5次/);
  assert.equal(requests.length, 20);
  await assert.rejects(guest.decideQuota(decision), { status: 401 });
  await assert.rejects(web.decideQuota({ ...decision, change: { kind: 'requests', add: -1 } }), {
    status: 400,
  });
  const race = await Promise.allSettled([cli.decideQuota(decision), web.decideQuota(decision)]);
  assert.equal(race.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(race.find((r) => r.status === 'rejected').reason.status, 409);
  for await (const event of cli.events(AbortSignal.timeout(5000))) {
    if (event.type === 'ready' && !(await web.history(chatId)).chat.running) break;
    if (event.type === 'turn' && event.chat.id === chatId && !event.chat.running) break;
  }
  const history = await web.history(chatId);
  assert.equal(history.turns.length, 2);
  const [old, next] = history.turns;
  assert.equal(old.quota.offer, undefined);
  assert.equal(old.quota.log.length, 1);
  assert.equal(next.continuedFrom, first.id);
  assert.equal(next.status, 'completed');
  assert.equal(next.maxRequests, 25);
  assert.equal(next.requests, 21);
  assert.equal(requests.length, 21);
  const fresh = await runTurn(cli, {
    ...input,
    id: crypto.randomUUID(),
    version: 2,
    maxRequests: undefined,
  });
  assert.equal(fresh.maxRequests, 20);
  assert.equal(fresh.requests, 1);
});

test('T340/T341 revoke, end and replay cannot dispatch; CLI unlimited applies only once', async (t) => {
  const { web, cli, command, input, requests } = await directoryTurn(t, (_, i) =>
    i <= 2 ? { tool: 'ls', args: { path: 'src' } } : { parts: ['done'] },
  );
  const { chatId } = input;
  const first = await runTurn(web, { ...input, maxRequests: 1 });
  const decision = {
    chatId,
    turnId: first.id,
    offer: first.quota.offer,
    change: { kind: 'requests', add: null },
  };
  await web.setPermission({ projectId: input.projectId, mode: 'none' });
  await assert.rejects(cli.decideQuota(decision), { status: 409 });
  await cli.decideQuota({ ...decision, change: 'end' });
  await assert.rejects(web.decideQuota(decision), { status: 409 });
  assert.equal(requests.length, 1);
  await web.setPermission({ projectId: input.projectId, mode: 'read-only' });
  const second = await runTurn(web, {
    ...input,
    id: crypto.randomUUID(),
    version: 1,
    maxRequests: 1,
  });
  const args = ['quota', chatId, 'requests', 'unlimited'];
  const preview = await command(args);
  assert.equal(preview.offer, second.quota.offer);
  assert.match(preview.notice, /费用/);
  const granted = await command([...args, preview.offer]);
  assert.equal(granted.maxRequests, undefined);
  assert.equal(granted.continuedFrom, second.id);
  await assert.rejects(cli.decideQuota(decision), { status: 409 });
});

test('T326/T338 CLI and Web inherit per-turn limits independently of file permissions', async (t) => {
  const { web, cli, command, id, input } = await directoryTurn(t, () => ({ parts: ['ok'] }));
  await web.setLimit({ scope: 'global', revision: 0, requests: 4 });
  const edit = { scope: 'project', id, revision: 0, requests: 2 };
  await cli.setLimit(edit);
  await assert.rejects(web.setLimit({ ...edit, requests: 6 }), { status: 409 });
  await web.setPermission({ projectId: id, mode: 'none' });
  const body = { ...input, maxRequests: undefined, permission: 'none' };
  const first = await runTurn(web, body);
  assert.equal(first.maxRequests, 2);
  assert.equal(first.limitSource, 'project');
  const target = ['limits', 'chat', input.chatId];
  assert.deepEqual(await command([...target, 'unlimited']), { source: 'chat', value: null });
  await web.setLimit({ ...edit, revision: 1, requests: 3 });
  const next = await runTurn(cli, { ...body, id: crypto.randomUUID(), version: 1 });
  assert.equal(next.maxRequests, undefined);
  assert.equal(next.limitSource, 'chat');
  assert.deepEqual(await command([...target, 'inherit']), { source: 'project', value: 3 });
  assert.deepEqual(await command(['limits', 'project', id, 'inherit']), {
    source: 'global',
    value: 4,
  });
  await assert.rejects(cli.setLimit(edit), { status: 409 });
  assert.equal((await cli.history(first.chatId)).turns[0].maxRequests, 2);
  assert.deepEqual(await command(['reply-wait', '8']), { minutes: 8 });
  assert.equal((await web.index()).limits.global.replyMinutes, 8);
  await web.setLimit({ scope: 'global', revision: 2, replyMinutes: 5 });
  assert.deepEqual(await command(['reply-wait']), { minutes: 5 });
});
