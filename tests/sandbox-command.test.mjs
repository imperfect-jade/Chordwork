import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  localFolders,
  ProjectFiles,
  prepareWindowsCommand,
  windowsForegroundAvailable,
} from '@chordwork/adapters';
import { ChatClient } from '@chordwork/client';
import { ChatApi } from '../apps/server/dist/chat-api.js';
import { createLocalServer } from '../apps/server/dist/server.js';
import { modelServer } from './support/model.mjs';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'cw-command-'));
  const project = join(root, 'test project');
  const privateRoot = join(project, 'app data');
  mkdirSync(privateRoot, { recursive: true });
  const files = new ProjectFiles(
    localFolders.bind(project, false, []),
    join(privateRoot, 'chat.sqlite'),
  );
  return { root, project, privateRoot, files };
}

test('command scopes reject project-root writes, private paths, and stale directory approvals', async (t) => {
  const { root, project, privateRoot, files } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outside = join(root, 'outside.txt');
  const alias = join(project, 'hardlink.txt');
  writeFileSync(outside, 'synthetic');
  linkSync(outside, alias);
  for (const invalid of ['', '..', 'z:/tmp', '.git/build', 'app data/output', 'missing/leaf'])
    assert.throws(() => files.commandScope(invalid));
  assert.deepEqual(await files.commandScope().deniedPaths(AbortSignal.timeout(3000)), [
    privateRoot,
    alias,
  ]);
  const future = files.commandScope('build');
  assert.equal(existsSync(future.outputDirectory), false);
  future.verify();
  const existing = files.commandScope('build');
  renameSync(existing.outputDirectory, join(project, 'moved'));
  mkdirSync(existing.outputDirectory);
  assert.throws(() => existing.verify(), { status: 409 });
});

const live = process.platform === 'win32' && process.env.CHORDWORK_TEST_MXC === '1';
const runCli = promisify(execFile);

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
  assert.throws(
    () => prepareWindowsCommand(files, { command: 'Get-Location', outputDirectory: 'build\u2066' }),
    { status: 400 },
  );
  assert.doesNotThrow(() => prepareWindowsCommand(files, { command: 'Get-Location\r\nGet-Date' }));
});

test('T143 Windows Pi commands share one-time approvals and isolated output across Web and CLI', {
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
  const command = [
    "Write-Output ('开始 ' + (Get-Content -LiteralPath source.txt))",
    'Write-Output (Get-Location).Path',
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
      : { tool: 'powershell', args: { command, outputDirectory: 'build' } },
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
  const { baseUrl, model: modelName, apiKey } = mock.config;
  const model = await web.configure({ baseUrl, model: modelName, apiKey });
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
    let approved = false;
    let streamed = false;
    for await (const event of cli.events(AbortSignal.timeout(20000))) {
      if (event.type === 'ready')
        await web.send({
          chatId,
          id: turnId,
          projectId: bound.id,
          modelKey: model.key,
          input: 'Run the fixture',
          permission: 'read-only',
          bindingVersion: 0,
          version: 0,
        });
      if (event.type !== 'turn' || event.turn.id !== turnId) continue;
      const entry = event.turn.commands?.[0];
      assert.doesNotMatch(
        entry?.output ?? '',
        /API_KEY=|fixture-stdout-local|fixture-stderr-local/,
      );
      if (entry?.state === 'waiting' && !approved) {
        approved = true;
        assert.equal(existsSync(artifact), false);
        assert.equal(entry.outputDirectory, output);
        assert.equal(entry.cwd, bound.root);
        assert.equal(entry.command, command);
        assert.equal((await web.history(chatId)).turns[0].commands[0].state, 'waiting');
        const decision = { chatId, turnId, id: entry.id, allow };
        await assert.rejects(cli.decideCommand({ ...decision, turnId: crypto.randomUUID() }), {
          status: 409,
        });
        if (allow) {
          const entrypoint = fileURLToPath(new URL('../apps/cli/dist/main.js', import.meta.url));
          const result = await runCli(
            process.execPath,
            [entrypoint, 'command', chatId, turnId, entry.id, 'allow', '--json'],
            { env: { ...process.env, CHORDWORK_PORT: port, CHORDWORK_HOME: root } },
          );
          assert.deepEqual(JSON.parse(result.stdout), { ok: true });
        } else {
          await web.decideCommand(decision);
        }
        await assert.rejects(web.decideCommand(decision), { status: 409 });
      }
      if (entry?.state === 'running' && entry.output.includes('开始 original')) streamed = true;
      if (event.turn.status !== 'running') {
        assert.equal(event.turn.status, 'completed');
        assert.ok(approved);
        assert.doesNotMatch(
          JSON.stringify(await web.history(chatId)),
          /fixture-stdout-local|fixture-stderr-local/,
        );
        return { entry, streamed, turn: event.turn };
      }
    }
    assert.fail('Missing final turn');
  }
  const denied = await execute(false);
  assert.equal(denied.entry.state, 'denied');
  assert.equal(existsSync(artifact), false);
  const approved = await execute(true);
  assert.ok(approved.streamed);
  assert.ok(approved.entry.output.includes(bound.root));
  assert.ok(
    mock.requests[0].body.messages[0].content.includes(
      `<cwd>\n${bound.root.replaceAll('\\', '/')}\n</cwd>`,
    ),
  );
  assert.equal(approved.entry.state, 'failed');
  assert.equal(approved.entry.exitCode, 7);
  assert.match(approved.entry.output, /source-blocked/);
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
  assert.equal(readFileSync(source, 'utf8'), 'original');
  assert.equal(readFileSync(outside, 'utf8'), 'outside-content');
  const { turn } = approved;
  assert.deepEqual(turn.changes.map((c) => c.path).sort(), [
    'build/edit.txt',
    'build/remove.txt',
    'build/result.txt',
  ]);
  assert.equal(approved.entry.tracking.state, 'partial');
  assert.equal(denied.turn.changes.length, 0);
  assert.doesNotMatch(
    JSON.stringify(mock.requests),
    /修改前|restore me|fixture-credential-content/,
  );
  assert.match(await cli.diffFile(turn.id, 'build/edit.txt'), /修改前/);
  assert.match(await web.diffFile(turn.id, 'build/remove.txt'), /-restore me/);
  await assert.rejects(web.diffFile(turn.id, 'build/private.txt'), { status: 404 });
  const target = { chatId: turn.chatId, turnId: turn.id, mode: 'turn', bindingVersion: 0 };
  const preview = await web.previewRecovery(target);
  assert.ok(preview.warning);
  assert.ok(preview.confirmation);
  writeFileSync(join(output, 'remove.txt'), 'user replacement');
  await assert.rejects(cli.applyRecovery(target, preview.confirmation), { status: 409 });
  assert.equal(readFileSync(join(output, 'remove.txt'), 'utf8'), 'user replacement');
  assert.match(readFileSync(join(output, 'edit.txt'), 'utf8'), /修改后/);
  rmSync(join(output, 'remove.txt'));
  const fresh = await web.previewRecovery(target);
  assert.equal((await cli.applyRecovery(target, fresh.confirmation)).state, 'completed');
  assert.equal(readFileSync(join(output, 'edit.txt'), 'utf8'), oldText);
  assert.equal(readFileSync(join(output, 'remove.txt'), 'utf8'), 'restore me');
  assert.ok(!existsSync(artifact));
  await assert.rejects(web.applyRecovery(target, fresh.confirmation), { status: 409 });
});

test('T155 Windows MXC reads and writes UTF-8 by default and honors explicit encoding', {
  skip: !live,
  timeout: 30000,
}, async (t) => {
  const { root, files, project } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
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
  const result = await prepareWindowsCommand(files, { command, outputDirectory: 'build' }).run({
    signal: AbortSignal.timeout(20000),
    onChanges(batch) {
      captured = batch;
    },
    onData(text) {
      output += text;
    },
  });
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
  const batches = [];
  const command =
    'Add-Content -LiteralPath build/early.txt -Value early; Write-Output started; Start-Sleep -Seconds 12; Set-Content -LiteralPath build/late.txt -Value late';
  const cancelled = await prepareWindowsCommand(files, { command, outputDirectory: 'build' }).run({
    signal: signal.signal,
    onChanges(batch) {
      batches.push(batch);
    },
    onData(text) {
      if (text.includes('started')) signal.abort();
    },
  });
  assert.equal(cancelled.state, 'cancelled');
  const timedOut = await prepareWindowsCommand(files, {
    command,
    outputDirectory: 'build',
    timeout: 3,
  }).run({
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
