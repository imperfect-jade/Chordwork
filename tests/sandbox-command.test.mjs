import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  ChatStore,
  localFolders,
  ProjectFiles,
  prepareWindowsCommand,
  windowsForegroundAvailable,
} from '@chordwork/adapters';
import { ChatClient } from '@chordwork/client';
import { CommandProcesses } from '@chordwork/core';
import { ChatApi } from '../apps/server/dist/chat-api.js';
import { createLocalServer } from '../apps/server/dist/server.js';
import { observeChanges } from '../packages/adapters/dist/sandbox/changes.js';
import { windowsToolchain } from '../packages/adapters/dist/sandbox/toolchain.js';
import { initGit } from './support/git.mjs';
import { modelServer, setupModel } from './support/model.mjs';
import { projectTemp } from './support/project-temp.mjs';

function fixture() {
  const root = projectTemp('cw-command-');
  const project = join(root, 'test project');
  const privateRoot = join(project, 'app data');
  mkdirSync(privateRoot, { recursive: true });
  const files = new ProjectFiles(
    localFolders.bind(project, false, []),
    join(privateRoot, 'chat.sqlite'),
  );
  return { root, project, privateRoot, files };
}

test('command scopes use the project and exclude private paths and aliases', async (t) => {
  const { root, project, privateRoot, files } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outside = join(root, 'outside.txt');
  const alias = join(project, 'hardlink.txt');
  writeFileSync(outside, 'synthetic');
  linkSync(outside, alias);
  assert.equal(files.commandScope().cwd, project);
  assert.deepEqual(await files.commandScope().deniedPaths(AbortSignal.timeout(3000)), [
    privateRoot,
    alias,
  ]);
  files.commandScope().verify();
  assert.ok(!existsSync(join(project, 'build')));
});

test('T279 Git pointers protect file edits, shared metadata, snapshots and pending commands', async (t) => {
  const { root, project, files } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pointer = join(project, '.git');
  mkdirSync(join(project, 'admin'));
  mkdirSync(join(project, 'common'));
  writeFileSync(pointer, 'gitdir: admin\n');
  writeFileSync(join(project, 'admin', 'commondir'), '../common\n');
  writeFileSync(join(project, 'common', 'config'), 'fixture');
  const scope = files.commandScope();
  assert.ok(scope.metadata.includes(join(project, 'admin')));
  assert.ok(scope.metadata.includes(join(project, 'common')));
  const config = files.read('common/config');
  assert.equal(config.readOnly, true);
  assert.throws(() => files.save('common/config', 'replacement', config.version), { status: 403 });
  assert.throws(() => files.save('admin/new-file', 'new', null), { status: 403 });
  assert.equal(
    [...files.outputMetadata('').keys()].some((p) => p.startsWith('common/')),
    false,
  );
  await assert.rejects(files.prepareDeletion('common/config'), { status: 403 });
  assert.throws(() => files.deletionTree('admin'), { status: 403 });
  writeFileSync(pointer, 'gitdir: common\n');
  assert.throws(() => scope.verify(), { status: 409 });
  writeFileSync(pointer, 'invalid');
  assert.throws(() => files.commandScope(), { status: 403 });
});

const live = process.platform === 'win32' && process.env.CHORDWORK_TEST_MXC === '1';
const runCli = promisify(execFile);

for (const bash of [true, false])
  test(
    `T177/T252 ${bash ? 'Bash' : 'PowerShell'} offline Git, Node and npm scripts run inside the approved MXC workspace`,
    { skip: !live, timeout: 45000 },
    (t) => offlineBuild(t, bash),
  );
async function offlineBuild(t, bash) {
  const { root, files, project, privateRoot } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(project, '.git', 'objects'), { recursive: true });
  mkdirSync(join(project, '.git', 'refs'));
  writeFileSync(join(project, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  // Exercise npm's normal local .bin resolution with the locked compiler.
  for (const part of ['.bin/tsc.cmd', 'typescript/bin', 'typescript/lib']) {
    cpSync(
      new URL(`../node_modules/${part}`, import.meta.url),
      join(project, 'node_modules', part),
      { recursive: true },
    );
  }
  writeFileSync(
    join(project, 'package.json'),
    JSON.stringify({
      name: 'offline-project',
      version: '1.0.0',
      scripts: {
        test: 'node --test example.test.cjs',
        build: 'tsc --target es2022 --lib es2022 --outDir build result.ts',
      },
    }),
  );
  writeFileSync(join(privateRoot, 'private.txt'), 'private');
  writeFileSync(
    join(project, 'example.test.cjs'),
    `
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    require('node:test')('isolated child', () => {
      assert.equal(process.env.CHORDWORK_FIXTURE_MARKER, undefined);
      assert.throws(() => fs.readFileSync('app data/private.txt'));
      assert.throws(() => fs.writeFileSync('../outside.txt','forbidden'));
      assert.equal(process.env.npm_config_offline, 'true');
      console.log('passed-inside');
    });
  `,
  );
  writeFileSync(join(project, 'result.ts'), 'export const result: string = "构建完成";');
  const command = bash
    ? `node --version && git --version && git status --short || exit 22
git diff --no-index -- package.json result.ts
[ "$?" = 1 ] || exit 23
npm test && npm run build`
    : [
        '$ErrorActionPreference = "Stop"',
        'node --version',
        'git --version',
        'git status --short',
        'if ($LASTEXITCODE) { exit $LASTEXITCODE }',
        'git diff --no-index -- package.json result.ts',
        'if ($LASTEXITCODE -ne 1) { exit 23 }',
        'npm.cmd --version',
        'npm test',
        'if ($LASTEXITCODE) { exit $LASTEXITCODE }',
        'npm.cmd run build',
      ].join('; ');
  let output = '';
  let changes;
  const previous = process.env.CHORDWORK_FIXTURE_MARKER;
  process.env.CHORDWORK_FIXTURE_MARKER = 'host-only';
  try {
    const chain = windowsToolchain(project, bash);
    if (bash) assert.ok(chain.launcher);
    const result = await prepareWindowsCommand(files, { command }, chain, { writable: true }).run({
      signal: AbortSignal.timeout(35000),
      onData(text) {
        output += text;
      },
      onChanges(batch) {
        changes = batch;
      },
    });
    assert.deepEqual(result, { state: 'exited', exitCode: 0 }, output);
    assert.ok(output.includes(process.version), output);
    assert.match(output, /git version/);
    assert.match(output, /\?\? package\.json/);
    assert.match(output, /diff --git a\/package.json b\/result.ts/);
    assert.match(output, /passed-inside/);
    assert.equal(existsSync(join(root, 'outside.txt')), false);
    assert.match(
      readFileSync(join(project, 'build', 'result.js'), 'utf8'),
      /const result = "构建完成"/,
    );
    assert.deepEqual(
      changes.files.map((f) => f.path),
      ['build/result.js'],
    );
    assert.deepEqual(changes.directories, [
      { path: 'build', before: null, after: files.directoryVersion('build') },
    ]);
  } finally {
    if (previous === undefined) delete process.env.CHORDWORK_FIXTURE_MARKER;
    else process.env.CHORDWORK_FIXTURE_MARKER = previous;
  }
}

for (const bash of [true, false]) {
  test(`T284 MXC ${bash ? 'Bash' : 'PowerShell'} reads an empty global Git config and project attributes without warnings`, {
    skip: !live,
    timeout: 30000,
  }, async (t) => {
    const { root, project, files } = fixture();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    initGit(project);
    writeFileSync(join(project, '.gitattributes'), '*.txt text eol=lf\n');
    const chain = windowsToolchain(project, bash);
    if (bash) assert.ok(chain.launcher);
    const command = bash
      ? 'git check-attr eol -- sample.txt && git config --global --list --name-only'
      : 'git check-attr eol -- sample.txt; if ($LASTEXITCODE) {exit $LASTEXITCODE}; git config --global --list --name-only';
    let output = '';
    const result = await prepareWindowsCommand(files, { command }, chain).run({
      signal: AbortSignal.timeout(20000),
      onData(text) {
        output += text;
      },
    });
    assert.equal(result.exitCode, 0, output);
    assert.equal(output.trim(), 'sample.txt: eol: lf');
  });
  test(`T280 MXC ${bash ? 'Bash' : 'PowerShell'} protects the actual in-project Git directory`, {
    skip: !live,
    timeout: 30000,
  }, async (t) => {
    const { root, project, files } = fixture();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const meta = join(project, 'git metadata');
    initGit(project, false)('init', '-q', '-b', 'main', '--separate-git-dir', meta);
    writeFileSync(
      join(project, 'check.cjs'),
      "const fs=require('node:fs');fs.writeFileSync('ok','ok');try{fs.writeFileSync('git metadata/fixture','test')}catch(e){console.log(e.code)}",
    );
    const chain = windowsToolchain(project, bash);
    if (bash) assert.ok(chain.launcher);
    let output = '';
    const result = await prepareWindowsCommand(files, { command: 'node check.cjs' }, chain, {
      writable: true,
    }).run({
      signal: AbortSignal.timeout(20000),
      onData(text) {
        output += text;
      },
    });
    assert.equal(result.exitCode, 0, output);
    assert.equal(existsSync(join(meta, 'fixture')), false);
    assert.match(output, /EPERM|EACCES/);
    assert.equal(readFileSync(join(project, 'ok'), 'utf8'), 'ok');
  });
  for (const existing of [true, false]) {
    test(`T277 MXC ${bash ? 'Bash' : 'PowerShell'} protects ${existing ? 'existing' : 'absent'} root Git metadata`, {
      skip: !live,
      timeout: 30000,
    }, async (t) => {
      const { root, project, files } = fixture();
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const gitDir = join(project, '.git');
      if (existing) {
        const git = initGit(project);
        assert.equal(git('branch', '--show-current').trim(), 'main');
        assert.ok(![...files.outputMetadata('').keys()].some((p) => p.startsWith('.git/')));
      }
      const head = join(gitDir, 'HEAD');
      const before = existing ? readFileSync(head) : undefined;
      writeFileSync(
        join(project, 'check.cjs'),
        `
        const fs = require('node:fs');
        fs.writeFileSync('ordinary.txt','tracked');
        const attempt = fn => { try {fn(); console.log('allowed')} catch(e){console.log(e.code)} };
        if (fs.existsSync('.git')) {
          attempt(()=>fs.appendFileSync('.git/HEAD','fixture'));
          attempt(()=>fs.writeFileSync('.git/fixture','fixture'));
        } else attempt(()=>fs.mkdirSync('.git'));
      `,
      );
      let output = '',
        changes;
      const chain = windowsToolchain(project, bash);
      if (bash) assert.ok(chain.launcher);
      const result = await prepareWindowsCommand(files, { command: 'node check.cjs' }, chain, {
        writable: true,
      }).run({
        signal: AbortSignal.timeout(20000),
        onData(text) {
          output += text;
        },
        onChanges(batch) {
          changes = batch;
        },
      });
      assert.equal(result.exitCode, 0, output);
      assert.equal(existsSync(gitDir), existing, output);
      if (existing) {
        assert.deepEqual(readFileSync(head), before, output);
        assert.equal(existsSync(join(gitDir, 'fixture')), false, output);
      }
      assert.match(output, /EACCES|EPERM/);
      assert.deepEqual(
        changes.files.map((f) => f.path),
        ['ordinary.txt'],
      );
    });
  }
}
test('T278 MXC Bash provides rmdir for empty workspace directories', {
  skip: !live,
  timeout: 30000,
}, async (t) => {
  const { root, project, files } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(project, 'empty-fixture'));
  const chain = windowsToolchain(project, true);
  assert.ok(chain.launcher);
  let output = '';
  const result = await prepareWindowsCommand(files, { command: 'rmdir empty-fixture' }, chain, {
    writable: true,
  }).run({
    signal: AbortSignal.timeout(20000),
    onData(text) {
      output += text;
    },
  });
  assert.equal(result.exitCode, 0, output);
  assert.equal(existsSync(join(project, 'empty-fixture')), false);
});

function fakeGit(root, layout = 'mingw64') {
  const cmd = join(root, 'cmd');
  const bin = join(root, layout, 'bin');
  mkdirSync(cmd, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(cmd, 'git.exe'), 'fixture');
  writeFileSync(join(bin, 'git.exe'), 'fixture');
  writeFileSync(join(bin, 'neighbor.txt'), 'unrelated');
  return { cmd, bin };
}

function withPath(path, files) {
  const previous = process.env.PATH;
  process.env.PATH = path;
  try {
    const chain = windowsToolchain(files.checkAvailable());
    return {
      commandTools: chain.tools.map((t) => t.name),
      prepareCommand: (request) => prepareWindowsCommand(files, request, chain),
    };
  } finally {
    process.env.PATH = previous;
  }
}

test('T178 tool discovery ignores project PATH entries and preserves PowerShell without Git', {
  skip: !windowsForegroundAvailable(),
}, (t) => {
  const { root, files, project } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const alternative = fakeGit(join(root, 'new Git'), 'ucrt64');
  assert.ok(withPath(alternative.cmd, files).commandTools.includes('git'));
  const untrusted = fakeGit(project);
  const access = withPath(untrusted.cmd, files);
  assert.ok(!access.commandTools.includes('git'));
  assert.ok(access.commandTools.includes('node'));
  assert.equal(access.prepareCommand({ command: 'Get-Location' }).cwd, project);
});

test('T179 installation directories are enumerable but unrelated files stay unreadable and replacements invalidate approvals', {
  skip: !live,
  timeout: 40000,
}, async (t) => {
  const { root, files, project } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { cmd, bin } = fakeGit(join(root, 'test tools'));
  const access = withPath(cmd, files);
  assert.ok(access.commandTools.includes('git'));
  writeFileSync(
    join(project, 'check.cjs'),
    `
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    const bin = process.env.PATH.split(';').at(-1);
    assert.ok(fs.readdirSync(bin).includes('neighbor.txt'));
    assert.throws(()=>fs.readFileSync(require('node:path').join(bin,'neighbor.txt')));
    console.log('enumeration-only');
  `,
  );
  const run = access.prepareCommand({ command: 'node check.cjs' });
  let output = '';
  const result = await run.run({
    signal: AbortSignal.timeout(20000),
    onData(text) {
      output += text;
    },
  });
  assert.deepEqual(result, { state: 'exited', exitCode: 0 }, output);
  assert.match(output, /enumeration-only/);
  const pending = access.prepareCommand({
    command: 'Write-Output ready',
  });
  renameSync(join(bin, 'git.exe'), join(bin, 'previous'));
  writeFileSync(join(bin, 'git.exe'), 'replacement');
  await assert.rejects(pending.run({ signal: AbortSignal.timeout(15000), onData() {} }), {
    status: 409,
  });
  assert.equal(existsSync(join(project, 'build')), false);
});

test('T180 failed offline test scripts return their exit code and cannot write the project by default', {
  skip: !live,
  timeout: 30000,
}, async (t) => {
  const { root, files, project } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(
    join(project, 'package.json'),
    JSON.stringify({ name: 'failed-test', version: '1.0.0', scripts: { test: 'node fail.cjs' } }),
  );
  writeFileSync(
    join(project, 'fail.cjs'),
    `
    const fs = require('node:fs');
    require('node:assert/strict').throws(()=>fs.writeFileSync('unapproved.txt','blocked'));
    console.error('failed-inside');
    process.exitCode=17;
  `,
  );
  let output = '';
  const result = await prepareWindowsCommand(files, { command: 'npm.cmd test' }).run({
    signal: AbortSignal.timeout(25000),
    onData(text) {
      output += text;
    },
    onChanges() {
      assert.fail('No writable directory');
    },
  });
  assert.deepEqual(result, { state: 'exited', exitCode: 17 }, output);
  assert.match(output, /failed-inside/);
  assert.ok(!existsSync(join(project, 'unapproved.txt')));
});

test('T185 Windows MXC flushes the default PowerShell table before reporting success', {
  skip: !live,
}, async (t) => {
  const { root, project, files } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let output = '';
  const result = await prepareWindowsCommand(files, { command: 'Get-Location' }).run({
    signal: AbortSignal.timeout(15000),
    onData(text) {
      output += text;
    },
  });
  assert.deepEqual(result, { state: 'exited', exitCode: 0 });
  assert.ok(output.includes(project), JSON.stringify(output));
});

for (const kind of ['powershell', 'bash'])
  test(`T186/T253 ${kind} Pi requests separate approvals in order and returns each shell result by call ID`, {
    skip: !live,
    timeout: 40000,
  }, async (t) => {
    const { root, project, privateRoot } = fixture();
    writeFileSync(join(project, 'probe.txt'), 'abc');
    const commands =
      kind === 'bash'
        ? ['wc -c probe.txt', 'echo should-not-run', "printf '  '"]
        : [
            'Get-ChildItem | Select-Object Name,Length',
            'Write-Output should-not-run',
            "Write-Output '  '",
          ];
    const mock = await modelServer((body) =>
      body.messages.at(-1).role === 'tool'
        ? { parts: ['done'] }
        : {
            calls: commands.map((command) => ({
              tool: kind,
              args: {
                command,
                sandbox_permissions: 'require_escalated',
                justification: '需要在宿主环境验证输出',
              },
            })),
          },
    );
    const api = new ChatApi(join(privateRoot, 'chat.sqlite'));
    const server = createLocalServer(api);
    t.after(async () => {
      mock.close();
      server.close();
      server.closeAllConnections();
      await api.close();
      rmSync(root, { recursive: true, force: true });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const client = new ChatClient(`http://127.0.0.1:${server.address().port}`, api.cliToken);
    const connection = await setupModel(client, mock);
    const bound = await client.createProject({
      id: crypto.randomUUID(),
      name: 'fixture',
      root: project,
      createFolder: false,
      defaultPermission: 'read-only',
    });
    const chatId = crypto.randomUUID();
    const turnId = crypto.randomUUID();
    const decisions = new Set();
    for await (const event of client.events(AbortSignal.timeout(30000))) {
      if (event.type === 'ready')
        await client.send({
          chatId,
          id: turnId,
          projectId: bound.id,
          initialShell: kind === 'bash' ? undefined : kind,
          modelKey: connection.key,
          input: 'fixture',
          permission: 'read-only',
          bindingVersion: 0,
          version: 0,
        });
      if (event.type !== 'turn' || event.turn.id !== turnId) continue;
      const records = event.turn.commands ?? [];
      const pending = records.filter((c) => c.state === 'waiting');
      assert.ok(pending.length <= 1);
      const entry = pending[0];
      if (entry && !decisions.has(entry.id)) {
        assert.equal(entry.shell.kind, kind);
        assert.equal(entry.execution, 'escalated');
        assert.equal(entry.justification, '需要在宿主环境验证输出');
        assert.match(entry.shell.path, kind === 'bash' ? /bash.exe$/i : /(powershell|pwsh).exe$/i);
        await assert.rejects(client.setShell({ chatId, mode: 'auto' }), { status: 409 });
        assert.equal(entry.command, commands[decisions.size]);
        assert.ok(records.every((c) => c.state !== 'running'));
        decisions.add(entry.id);
        const decision = { chatId, turnId, id: entry.id, allow: decisions.size !== 2 };
        await assert.rejects(client.decideCommand({ ...decision, turnId: crypto.randomUUID() }), {
          status: 409,
        });
        if (decisions.size === 1) {
          const port = String(server.address().port);
          writeFileSync(join(root, `cli-${port}.token`), api.cliToken);
          const entrypoint = fileURLToPath(new URL('../apps/cli/dist/main.js', import.meta.url));
          const result = await runCli(
            process.execPath,
            [entrypoint, 'command', chatId, turnId, entry.id, 'allow', '--json'],
            { env: { ...process.env, CHORDWORK_PORT: port, CHORDWORK_HOME: root } },
          );
          assert.deepEqual(JSON.parse(result.stdout), { ok: true });
        } else await client.decideCommand(decision);
        await assert.rejects(client.decideCommand(decision), { status: 409 });
      }
      if (event.turn.status !== 'running') {
        assert.equal(event.turn.status, 'completed');
        break;
      }
    }
    assert.equal(decisions.size, 3);
    const { rows } = await client.debugPage({ chatId, turnId });
    const requests = rows.filter((r) => r.kind === 'request');
    const tools = rows.filter((r) => r.kind === 'tool');
    assert.equal(requests.length, 2);
    assert.deepEqual(
      tools.map((r) => r.name),
      [kind, kind, kind],
    );
    t.diagnostic(
      JSON.stringify({
        kind,
        states: requests.map((r) => r.state),
        repeated: requests.flatMap((r) => r.tools).filter((r) => r.repeat).length,
        cache: requests.map((r) => r.cacheReported),
        outputs: tools.map((r) => r.length),
      }),
    );
    assert.deepEqual(
      mock.requests[0].body.tools
        .map((t) => t.function.name)
        .filter((n) => ['bash', 'powershell'].includes(n)),
      [kind],
    );
    await client.setShell({ chatId, mode: 'powershell' });
    assert.equal((await client.history(chatId)).chat.shellPreference, 'powershell');
    const records = (await client.history(chatId)).turns[0].commands;
    assert.deepEqual(
      records.map((c) => c.state),
      ['completed', 'denied', 'completed'],
    );
    assert.equal(records[0].shell.kind, kind);
    const pattern = kind === 'bash' ? /3\s+probe\.txt/ : /probe\.txt\s+3/;
    assert.match(records[0].output, pattern);
    const results = mock.requests.at(-1).body.messages.filter((m) => m.role === 'tool');
    assert.deepEqual(
      results.map((m) => m.tool_call_id),
      ['call_1', 'call_1_1', 'call_1_2'],
    );
    assert.match(results[0].content, pattern);
    assert.match(results[1].content, /用户拒绝/);
    assert.match(results[2].content, /exit code 0.*no (?:visible )?output/i);
  });

test('T151 invisible command and output path controls are refused before approval', {
  skip: !windowsForegroundAvailable(),
}, (t) => {
  const { root, files } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const control of ['\u202e', '\u200b', '\r', '\u001b']) {
    assert.throws(() => prepareWindowsCommand(files, { command: `Get-Location${control}` }), {
      status: 400,
    });
  }
  assert.doesNotThrow(() => prepareWindowsCommand(files, { command: 'Get-Location\r\nGet-Date' }));
});

for (const kind of ['powershell', 'bash'])
  test(`T143/T254 ${kind} Windows Pi commands follow workspace permissions and preserve tracked changes across Web and CLI`, {
    skip: !live,
    timeout: 45000,
  }, async (t) => {
    const { root, project, privateRoot } = fixture();
    let shutdown;
    t.after(async () => {
      await shutdown?.();
      rmSync(root, { recursive: true, force: true });
    });
    const source = join(project, 'source.txt');
    const outside = join(root, 'outside.txt');
    const output = join(project, 'build');
    mkdirSync(output);
    writeFileSync(source, 'original');
    writeFileSync(outside, 'outside-content');
    writeFileSync(join(privateRoot, 'private.txt'), 'app-contents');
    writeFileSync(join(output, '.cw-write-pending'), 'unfinished-contents');
    const oldText = '\uFEFF修改前\r\n';
    writeFileSync(join(output, 'edit.txt'), oldText);
    writeFileSync(join(output, 'remove.txt'), 'restore me');
    writeFileSync(join(output, 'private.txt'), 'API_KEY=fixture-credential-content');
    linkSync(outside, join(project, 'hardlink.txt'));
    linkSync(outside, join(output, 'hardlink.txt'));
    const command =
      kind === 'bash'
        ? `echo "开始 $(cat source.txt)"
node -p "process.cwd()"
node -p "process.env.TEMP"
node --version
sleep 1
echo produced > build/result.txt
echo 修改后 > build/edit.txt
rm build/remove.txt
echo harmless > build/private.txt
echo changed > source.txt || echo source-blocked
cat hardlink.txt || echo hardlink-blocked
echo changed > build/hardlink.txt || echo write-alias-blocked
cat 'app data/private.txt' || echo app-data-blocked
cat build/.cw-write-pending || echo temporary-blocked
echo stderr-marker >&2
printf 'API_KEY='
sleep 0.15
echo 'fixture-''stdout-local'
echo 'password=''fixture-''stderr-local' >&2
exit 7`
        : [
            "Write-Output ('开始 ' + (Get-Content -LiteralPath source.txt))",
            'Write-Output (Get-Location).Path',
            'Write-Output $env:TEMP',
            'node --version',
            'Start-Sleep -Milliseconds 1000',
            'Set-Content -LiteralPath build/result.txt -Value produced -ErrorAction Stop',
            "Set-Content -LiteralPath build/edit.txt -Value '修改后' -ErrorAction Stop",
            'Remove-Item -LiteralPath build/remove.txt -ErrorAction Stop',
            'Set-Content -LiteralPath build/private.txt -Value harmless -ErrorAction Stop',
            "try { Set-Content -LiteralPath source.txt -Value changed -ErrorAction Stop } catch { Write-Output 'source-blocked' }",
            "try { Get-Content -LiteralPath hardlink.txt -ErrorAction Stop } catch { Write-Output 'hardlink-blocked' }",
            "try { Set-Content -LiteralPath build/hardlink.txt -Value changed -ErrorAction Stop } catch { Write-Output 'write-alias-blocked' }",
            "try { Get-Content -LiteralPath 'app data/private.txt' -ErrorAction Stop } catch { Write-Output 'app-data-blocked' }",
            "try { Get-Content -LiteralPath 'build/.cw-write-pending' -ErrorAction Stop } catch { Write-Output 'temporary-blocked' }",
            "[Console]::Error.WriteLine('stderr-marker')",
            "[Console]::Write('API_KEY=')",
            'Start-Sleep -Milliseconds 150',
            "[Console]::WriteLine(('fixture-' + 'stdout-local'))",
            "[Console]::Error.Write(('password=' + 'fixture-' + 'stderr-local'))",
            'exit 7',
          ].join('; ');
    const mock = await modelServer((body) =>
      body.messages.at(-1).role === 'tool'
        ? { parts: ['已查看命令结果'] }
        : { tool: kind, args: { command } },
    );
    const api = new ChatApi(join(privateRoot, 'chat.sqlite'));
    const server = createLocalServer(api);
    server.listen(0, '127.0.0.1');
    shutdown = async () => {
      mock.close();
      server.close();
      server.closeAllConnections();
      await api.close();
    };
    await once(server, 'listening');
    const port = String(server.address().port);
    const origin = `http://127.0.0.1:${port}`;
    writeFileSync(join(root, `cli-${port}.token`), api.cliToken);
    const cli = new ChatClient(origin, api.cliToken);
    const web = new ChatClient(origin, await new ChatClient(origin).pair(await cli.pairingCode()));
    const model = await setupModel(web, mock);
    const bound = await web.createProject({
      id: crypto.randomUUID(),
      name: 'test',
      root: project,
      createFolder: false,
      defaultPermission: 'read-only',
    });
    const artifact = join(output, 'result.txt');
    async function execute(allow) {
      const chatId = crypto.randomUUID();
      const turnId = crypto.randomUUID();

      let streamed = false;
      let confirmed = false;
      for await (const event of cli.events(AbortSignal.timeout(20000))) {
        if (event.type === 'ready')
          await (allow ? web : cli).send({
            chatId,
            id: turnId,
            projectId: bound.id,
            initialShell: kind,
            modelKey: model.key,
            input: 'Run the fixture',
            permission: allow ? 'workspace-write' : 'read-only',
            initialPermission: allow ? 'workspace-write' : undefined,
            bindingVersion: 0,
            version: 0,
          });
        if (event.type !== 'turn' || event.turn.id !== turnId) continue;
        const entry = event.turn.commands?.[0];
        assert.doesNotMatch(
          entry?.output ?? '',
          /API_KEY=|fixture-stdout-local|fixture-stderr-local/,
        );
        if (entry?.state === 'waiting' && !confirmed) {
          assert.ok(allow);
          assert.equal(entry.execution, 'workspace-write');
          confirmed = true;
          await cli.decideCommand({ chatId, turnId, id: entry.id, allow: true });
        }
        if (entry?.state === 'running' && entry.output.includes('开始 original')) streamed = true;
        if (event.turn.status !== 'running') {
          assert.equal(event.turn.status, 'completed');
          assert.equal(entry.approval, allow ? 'user' : 'policy');
          assert.equal(confirmed, allow);
          assert.equal(entry.execution, allow ? 'workspace-write' : 'read-only');
          assert.equal(entry.cwd, bound.root);
          assert.doesNotMatch(
            JSON.stringify(await web.history(chatId)),
            /fixture-stdout-local|fixture-stderr-local|chordwork-command-/,
          );
          return { entry, streamed, turn: event.turn };
        }
      }
      assert.fail('Missing final turn');
    }
    const denied = await execute(false);
    assert.equal(denied.entry.state, 'failed');
    assert.match(denied.entry.output, kind === 'bash' ? /source-blocked/ : /UnauthorizedAccess/);
    assert.equal(readFileSync(source, 'utf8'), 'original');
    assert.equal(existsSync(artifact), false);
    const approved = await execute(true);
    const spec = mock.requests[0].body.tools.find((t) => t.function.name === kind).function;
    assert.match(spec.description, /node, npm\.cmd, git/);
    for (const tool of approved.entry.toolchain) assert.ok(!spec.description.includes(tool.path));
    assert.ok(approved.streamed);
    assert.ok(approved.entry.output.includes(bound.root));
    assert.match(approved.entry.output, /<TEMP>/);
    assert.match(mock.requests.at(-1).body.messages.at(-1).content, /<TEMP>/);
    assert.doesNotMatch(JSON.stringify(mock.requests), /chordwork-command-/);
    assert.ok(approved.entry.output.includes(process.version));
    assert.ok(
      mock.requests[0].body.messages[0].content.includes(
        `<cwd>\n${bound.root.replaceAll('\\', '/')}\n</cwd>`,
      ),
    );
    assert.equal(approved.entry.state, 'failed');
    assert.equal(approved.entry.exitCode, 7);

    assert.match(approved.entry.output, /hardlink-blocked/);
    assert.match(approved.entry.output, /write-alias-blocked/);
    assert.match(approved.entry.output, /app-data-blocked/);
    assert.match(approved.entry.output, /temporary-blocked/);
    assert.match(approved.entry.output, /stderr-marker/);
    assert.equal(approved.entry.output.match(/疑似凭据/g)?.length, 2);
    assert.match(mock.requests.at(-1).body.messages.at(-1).content, /疑似凭据/);
    assert.doesNotMatch(JSON.stringify(mock.requests), /fixture-stdout-local|fixture-stderr-local/);
    assert.doesNotMatch(approved.entry.output, /outside-content|app-contents|unfinished-contents/);
    assert.equal(readFileSync(artifact, 'utf8').trim(), 'produced');
    assert.equal(readFileSync(source, 'utf8').trim(), 'changed');
    assert.equal(readFileSync(outside, 'utf8'), 'outside-content');
    const { turn } = approved;
    assert.deepEqual(turn.changes, []);
    assert.equal(approved.entry.observation.source, 'metadata');
    for (const path of ['build/edit.txt', 'build/remove.txt', 'build/result.txt', 'source.txt'])
      assert.ok(approved.entry.observation.paths.includes(path));
    assert.equal(denied.turn.changes.length, 0);
    assert.doesNotMatch(
      JSON.stringify(mock.requests),
      /修改前|restore me|fixture-credential-content/,
    );
    await assert.rejects(cli.diffFile(turn.id, 'build/edit.txt'), { status: 404 });
    await assert.rejects(web.diffFile(turn.id, 'build/private.txt'), { status: 404 });
    assert.ok(existsSync(artifact));
  });

test('T155 Windows MXC reads and writes UTF-8 by default and honors explicit encoding', {
  skip: !live,
  timeout: 30000,
}, async (t) => {
  const { root, files, project } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(project, 'build'));
  const source = join(project, '中文 源文件.txt');
  const content = '中文注释 · 和弦 🎼';
  writeFileSync(source, content, 'utf8');
  const command = [
    "$text = Get-Content -LiteralPath '中文 源文件.txt' -Raw -ErrorAction Stop",
    'Write-Output $text',
    'Set-Content -LiteralPath build/result.txt -Value $text -NoNewline',
    "Add-Content -LiteralPath build/result.txt -Value '完成' -NoNewline",
    '$text | Out-File -LiteralPath build/report.txt -NoNewline',
    '$text > build/redirect.txt',
    'Set-Content -LiteralPath build/utf16.txt -Value $text -Encoding Unicode -NoNewline',
    'Get-Content -LiteralPath build/utf16.txt -Raw -Encoding Unicode',
  ].join('; ');
  let output = '';
  let captured;
  const result = await prepareWindowsCommand(files, { command }, undefined, { writable: true }).run(
    {
      signal: AbortSignal.timeout(20000),
      onChanges(batch) {
        captured = batch;
      },
      onData(text) {
        output += text;
      },
    },
  );
  assert.deepEqual(result, { state: 'exited', exitCode: 0 });
  assert.equal(captured.partial, true);
  assert.deepEqual(captured.files.map((f) => f.path).sort(), [
    'build/redirect.txt',
    'build/report.txt',
    'build/result.txt',
  ]);
  assert.deepEqual(output.trim().split(/\r?\n/), [content, content]);
  assert.deepEqual(readFileSync(source), Buffer.from(content));
  assert.equal(
    new TextDecoder('utf-8', { fatal: true })
      .decode(readFileSync(join(project, 'build', 'redirect.txt')))
      .trimEnd(),
    content,
  );
  for (const [name, expected] of [
    ['result.txt', `${content}完成`],
    ['report.txt', content],
  ]) {
    assert.equal(
      new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(join(project, 'build', name))),
      expected,
    );
  }
  assert.deepEqual(
    readFileSync(join(project, 'build', 'utf16.txt')),
    Buffer.from(`\uFEFF${content}`, 'utf16le'),
  );
});

test('T144 Windows MXC stops foreground PowerShell on cancellation and deadline', {
  skip: !live,
  timeout: 40000,
}, async (t) => {
  const { files, project, root } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const signal = new AbortController();
  mkdirSync(join(project, 'build'));
  const batches = [];
  const command =
    'Add-Content -LiteralPath build/early.txt -Value early; Write-Output started; Start-Sleep -Seconds 12; Set-Content -LiteralPath build/late.txt -Value late';
  const cancelled = await prepareWindowsCommand(files, { command }, undefined, {
    writable: true,
  }).run({
    signal: signal.signal,
    onChanges(batch) {
      batches.push(batch);
    },
    onData(text) {
      if (text.includes('started')) signal.abort();
    },
  });
  assert.equal(cancelled.state, 'cancelled');
  const timedOut = await prepareWindowsCommand(
    files,
    {
      command,
      timeout: 3,
    },
    undefined,
    { writable: true },
  ).run({
    signal: new AbortController().signal,
    onChanges(batch) {
      batches.push(batch);
    },
    onData() {},
  });
  assert.equal(timedOut.state, 'timed-out');
  assert.deepEqual(
    batches.map((batch) => batch.files.map((file) => file.path)),
    [['build/early.txt'], ['build/early.txt']],
  );
  assert.equal(batches[0].files[0].before, null);
  assert.equal(batches[0].files[0].after.version, batches[1].files[0].before.version);
  assert.equal(existsSync(join(project, 'build', 'late.txt')), false);
});

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

test('B2 T401 T402 MXC contains descendants after shell exit and owner loss', {
  skip: !live,
  timeout: 50000,
}, async (t) => {
  const { root, project, files, privateRoot } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // The fixture self-expires even on platforms without a kill-on-close job.
  writeFileSync(join(project, 'child.cjs'), 'setTimeout(()=>{},15000)');
  writeFileSync(
    join(project, 'launch.cjs'),
    `
 const child=require('node:child_process').spawn(process.execPath,['child.cjs'],{stdio:'ignore',windowsHide:true});
 console.log('worker',child.pid);
 child.unref();
 `,
  );
  let output = '';
  const before = Date.now();
  const result = await prepareWindowsCommand(files, { command: 'node launch.cjs' }).run({
    signal: AbortSignal.timeout(18000),
    onData: (text) => {
      output += text;
    },
  });
  assert.equal(result.exitCode, 0, output);
  const pid = Number(/worker (\d+)/.exec(output)?.[1]);
  assert.ok(pid, output);
  t.diagnostic(`shell returned after ${Date.now() - before} ms`);
  assert.equal(alive(pid), false, 'descendant survived the shell');
  writeFileSync(
    join(project, 'running.cjs'),
    "console.log('running',process.pid);setTimeout(()=>{},15000)",
  );
  const scratch = join(root, 'owner-temp');
  mkdirSync(scratch);
  const owner = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
 import {ProjectFiles,localFolders,prepareWindowsCommand} from '@chordwork/adapters';
 const files=new ProjectFiles(localFolders.bind(process.argv[1],false,[]),process.argv[2]);
 await prepareWindowsCommand(files,{command:'node running.cjs'}).run({signal:AbortSignal.timeout(18000),onData:text=>process.stdout.write(text)});
 `,
      project,
      join(privateRoot, 'owner.sqlite'),
    ],
    {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, TEMP: scratch, TMP: scratch },
    },
  );
  t.after(() => {
    if (owner.exitCode === null && !owner.killed) owner.kill();
  });
  const exited = once(owner, 'exit');
  let line = '';
  for await (const chunk of owner.stdout) {
    line += chunk;
    if (/running \d+/.test(line)) break;
  }
  const active = Number(/running (\d+)/.exec(line)?.[1]);
  assert.ok(active, line);
  assert.equal(alive(active), true);
  owner.kill();
  await exited;
  for (let n = 0; n < 30 && alive(active); n++)
    await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(alive(active), false, 'worker survived owner loss');
});

test('B2 T370 T371 T373 T391 T400 real read-only MXC workers survive turn cleanup and stop individually', {
  skip: !live,
  timeout: 50000,
}, async (t) => {
  const { root, files, privateRoot, project } = fixture();
  const other = fixture();
  const db = join(privateRoot, 'commands.sqlite');
  let store = new ChatStore(db);
  const manager = new CommandProcesses((ref, event) =>
    assert.equal(store.recordCommandEvent(ref, event), true),
  );
  t.after(async () => {
    await manager.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(other.root, { recursive: true, force: true });
  });
  for (const folder of [project, other.project])
    writeFileSync(
      join(folder, 'watch.cjs'),
      `
 console.log('started',process.pid);
 setInterval(()=>console.log('tick'),250);
 setTimeout(()=>process.exit(0),24000);
 `,
    );
  async function launch(workspace) {
    const ref = {
      chatId: crypto.randomUUID(),
      turnId: crypto.randomUUID(),
      id: crypto.randomUUID(),
    };
    const command = {
      id: ref.id,
      projectId: crypto.randomUUID(),
      command: 'node watch.cjs',
      state: 'running',
      execution: 'read-only',
      output: '',
      outputStart: 0,
    };
    const owner = new AbortController();
    const ready = Promise.withResolvers();
    let launches = 0;
    const prepared = prepareWindowsCommand(workspace, { command: command.command });
    const done = manager.run(
      ref,
      command,
      {
        ...prepared,
        run(options) {
          launches++;
          return prepared.run(options);
        },
      },
      {
        signal: owner.signal,
        onData() {
          if (/started (\d+)/.test(command.output)) ready.resolve();
        },
      },
    );
    await Promise.race([ready.promise, done.then(() => assert.fail(command.output))]);
    const pid = Number(/started (\d+)/.exec(command.output)[1]);
    assert.equal(manager.retain(ref, true), true);
    await manager.finishTurn(ref.chatId, ref.turnId);
    store.save(
      { id: ref.chatId, version: 1, updated: 1, running: false },
      { id: ref.turnId, chatId: ref.chatId, status: 'completed', commands: [command] },
    );
    owner.abort();
    assert.equal(launches, 1);
    return { pid, ref, done, command };
  }
  const first = await launch(files);
  const second = await launch(other.files);
  assert.notEqual(first.pid, second.pid);
  assert.equal(alive(first.pid), true);
  const read = ({ ref }) => store.findCommand(ref.chatId, ref.id).command;
  for (let n = 0; n < 30 && !read(second).output.includes('tick'); n++)
    await new Promise((resolve) => setTimeout(resolve, 100));
  assert.match(read(second).output, /tick/);
  assert.equal(manager.stop({ ...first.ref, id: second.ref.id }), undefined);
  await manager.stop(first.ref);
  assert.equal((await first.done).state, 'cancelled');
  assert.equal(alive(first.pid), false);
  assert.equal(alive(second.pid), true);
  await manager.close();
  assert.equal((await second.done).state, 'cancelled');
  assert.equal(alive(second.pid), false);
  store.close();
  store = new ChatStore(db);
  assert.equal(read(first).stopReason, 'user');
  assert.equal(read(second).stopReason, 'shutdown');
  for (const worker of [first, second]) {
    const saved = read(worker);
    assert.equal(saved.state, 'cancelled');
    assert.ok(Number.isInteger(saved.exitCode));
    assert.ok(saved.startedAt <= saved.stopRequestedAt && saved.stopRequestedAt <= saved.exitedAt);
    assert.equal(store.findTurn(worker.ref.turnId).status, 'completed');
    assert.equal(saved.delivery, undefined);
    assert.equal(saved.output.match(/started/g).length, 1);
  }
});

test('B2 T372 T400 closing ChatApi stops its MXC command and leaves an unrelated listener alone', {
  skip: !live,
  timeout: 45000,
}, async (t) => {
  const { root, project, privateRoot } = fixture();
  const file = join(privateRoot, 'service.sqlite');
  const external = createServer((_req, res) => res.end('external'));
  external.listen(0, '127.0.0.1');
  await once(external, 'listening');
  const url = `http://127.0.0.1:${external.address().port}`;
  const mock = await modelServer(() => ({
    tool: 'powershell',
    args: { command: 'node watch.cjs' },
  }));
  const api = new ChatApi(file);
  const server = createLocalServer(api);
  let closing;
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    external.close();
    mock.close();
    await (closing ?? api.close());
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(
    join(project, 'watch.cjs'),
    "console.log('live',process.pid);setTimeout(()=>{},20000)",
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const cli = new ChatClient(`http://127.0.0.1:${server.address().port}`, api.cliToken);
  const { key } = await setupModel(cli, mock);
  const projectId = crypto.randomUUID(),
    chatId = crypto.randomUUID(),
    id = crypto.randomUUID();
  await cli.createProject({
    id: projectId,
    name: 'owned',
    root: project,
    createFolder: false,
    defaultPermission: 'read-only',
  });
  let pid;
  for await (const event of cli.events(AbortSignal.timeout(25000))) {
    if (event.type === 'ready')
      await cli.send({
        id,
        chatId,
        projectId,
        bindingVersion: 0,
        modelKey: key,
        permission: 'read-only',
        initialShell: 'powershell',
        input: 'run',
        version: 0,
      });
    if (event.type !== 'turn' || event.turn.id !== id) continue;
    const command = event.turn.commands?.[0];
    if (command?.output.includes('live ')) {
      pid = Number(/live (\d+)/.exec(command.output)[1]);
      assert.ok(command.startedAt);
      break;
    }
    assert.equal(event.turn.status, 'running', event.turn.error);
  }
  assert.ok(pid && alive(pid));
  closing = api.close();
  await closing;
  assert.equal(alive(pid), false);
  assert.equal(await (await fetch(url)).text(), 'external');
  const store = new ChatStore(file);
  try {
    const command = store.findTurn(id).commands[0];
    assert.equal(command.stopReason, 'shutdown');
    assert.equal(command.state, 'cancelled');
    assert.ok(command.exitedAt);
    assert.equal(mock.requests.length, 1);
  } finally {
    store.close();
  }
});

test('B3 T388 MXC and host support unbounded silent commands and explicit limits over one minute', {
  skip: !live,
  timeout: 180000,
}, async () => {
  await Promise.all(
    [false, true].flatMap((host) =>
      [undefined, 150].map(async (timeout) => {
        const { root, files } = fixture();
        try {
          const command = 'Start-Sleep -Seconds 123; Write-Output finished';
          const prepared = prepareWindowsCommand(files, { command, timeout }, undefined, { host });
          let text = '';
          const result = await prepared.run({
            signal: AbortSignal.timeout(165000),
            onData: (chunk) => {
              text += chunk;
            },
          });
          assert.equal(result.state, 'exited');
          assert.equal(result.exitCode, 0, text);
          assert.match(text, /finished/);
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }),
    ),
  );
});

test('B3 T388 reject unsupported Pi host timer before dispatch', { skip: !live }, () => {
  assert.throws(
    () =>
      prepareWindowsCommand(
        {},
        { command: 'echo test', timeout: 2147484 },
        {},
        {
          host: true,
        },
      ),
    /2147483/,
  );
});

test('B3 T388 unconfirmed MXC exit blocks the next project writer', { skip: !live }, async (t) => {
  const { root, files } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const prepare = () =>
    prepareWindowsCommand(files, { command: 'Write-Output test' }, undefined, { writable: true });
  const options = { signal: AbortSignal.timeout(30000), onData() {} };
  await assert.rejects(
    prepare().run({
      ...options,
      onStarted() {
        throw Error('lost after spawn');
      },
    }),
    { status: 503, message: /无法确认/ },
  );
  await assert.rejects(prepare().run(options), { status: 409, message: /退出状态未知/ });
});

test('B6b T404 nested MXC writers wait for exit, unrelated work proceeds and cancellation drops the waiter', {
  skip: !live,
}, async (t) => {
  const { root, project, files, privateRoot } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const child = join(project, 'child');
  mkdirSync(child);
  const nested = new ProjectFiles(
    localFolders.bind(child, false, []),
    join(privateRoot, 'chat.sqlite'),
  );
  const options = { signal: AbortSignal.timeout(30000), onData() {} };
  const writer = (scope, command) =>
    prepareWindowsCommand(scope, { command }, undefined, { writable: true });
  const started = Promise.withResolvers();
  const stop = new AbortController();
  const holder = writer(files, 'Start-Sleep -Seconds 20').run({
    ...options,
    signal: stop.signal,
    onStarted: started.resolve,
  });
  try {
    await started.promise;
    const cancel = new AbortController();
    let queued = 0;
    const blocked = writer(nested, 'Set-Content forbidden.txt bad').run({
      ...options,
      signal: cancel.signal,
      onQueued() {
        queued++;
      },
    });
    const next = writer(nested, 'Set-Content final.txt done').run({
      ...options,
      onQueued() {
        queued++;
      },
    });
    const read = await prepareWindowsCommand(nested, { command: 'Get-Location' }).run(options);
    cancel.abort();
    const cancelled = await Promise.allSettled([blocked]);
    stop.abort();
    await holder;
    assert.equal((await next).exitCode, 0);
    assert.equal(read.exitCode, 0);
    assert.equal(queued, 2);
    assert.equal(cancelled[0].status, 'rejected');
    assert.equal(existsSync(join(child, 'forbidden.txt')), false);
    assert.equal(readFileSync(join(child, 'final.txt'), 'utf8').trim(), 'done');
  } finally {
    stop.abort();
    await holder;
  }
});

test('B6c scoped MXC keeps project read-only outside artifact directory', {
  skip: !live,
}, async (t) => {
  const { root, project, files } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(project, 'out'));
  const artifact = 'out/build.bin';
  const command =
    "try { [IO.File]::WriteAllText((Join-Path $PWD 'escape.txt'),'bad'); exit 4 } catch {}; [IO.File]::WriteAllBytes((Join-Path $PWD 'out/build.bin'),[byte[]](0,1,2)); exit 0";
  const build = prepareWindowsCommand(files, { command, background: true, artifact }, undefined, {
    writable: true,
  });
  assert.equal(build.outputDirectory, join(project, 'out'));
  let output = '';
  const result = await build.run({
    signal: AbortSignal.timeout(25000),
    onData: (text) => {
      output += text;
    },
  });
  assert.equal(result.exitCode, 0, output);
  assert.equal(existsSync(join(project, 'escape.txt')), false);
  assert.deepEqual(readFileSync(join(project, artifact)), Buffer.from([0, 1, 2]));
  for (const path of ['build.bin', '../build.bin', 'out/../build.bin', '.git/config'])
    assert.throws(() =>
      prepareWindowsCommand(files, { command, background: true, artifact: path }, undefined, {
        writable: true,
      }),
    );
});

test('H2 real MXC Git observation preserves the index and excludes ignored paths', {
  skip: !live,
  timeout: 30000,
}, async (t) => {
  const { root, project, files } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = initGit(project);
  writeFileSync(join(project, '.gitignore'), 'ignored\n');
  writeFileSync(join(project, 'dirty'), 'base');
  git('add', 'dirty', '.gitignore');
  const index = readFileSync(join(project, '.git', 'index'));
  writeFileSync(join(project, 'dirty'), 'first');
  const finish = await observeChanges(files, '', AbortSignal.timeout(10000));
  assert.ok(finish);
  writeFileSync(join(project, 'dirty'), 'other');
  writeFileSync(join(project, 'ignored'), 'ignored');
  writeFileSync(join(project, 'new'), 'created');
  const result = await finish();
  assert.equal(result.source, 'git');
  assert.deepEqual(result.paths.sort(), ['dirty', 'new']);
  assert.deepEqual(readFileSync(join(project, '.git', 'index')), index);
  git('commit', '-qm', 'base');
  const checkCommit = await observeChanges(files, '', AbortSignal.timeout(10000));
  writeFileSync(join(project, 'committed'), 'added');
  git('add', 'committed');
  git('commit', '-qm', 'update');
  const committed = await checkCommit();
  assert.ok(committed.paths.includes('committed'));
  assert.equal(committed.partial, true);
});
