import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { localFolders, ProjectFiles } from '@chordwork/adapters';
import { commandFileStatus, showInTaskPanel, waitingForWrite } from '@chordwork/client';
import { reserveWriter } from '../packages/adapters/dist/sandbox/writers.js';
import { liveShell } from './support/project-api.mjs';
import { disk, session } from './support/workspace-session.mjs';

test('command rejects a replaced workspace', (t) => {
  const { files, root } = disk(t);
  const scope = files.commandScope();
  renameSync(root, `${root}-old`);
  mkdirSync(root);
  assert.throws(() => scope.verify(), { status: 409 });
});

test('two file services saving the same baseline leave exactly the winning bytes on disk', async (t) => {
  const { root, files } = disk(t);
  const path = '并发.txt';
  writeFileSync(join(root, path), 'base');
  const version = files.read(path).version;
  const second = new ProjectFiles(
    localFolders.bind(root, false, []),
    join(root, '..', 'data', 'chat.sqlite'),
  );
  files.save(path, 'first', version);
  assert.throws(() => second.save(path, 'second', version), { status: 409 });
  assert.equal(readFileSync(join(root, path), 'utf8'), 'first');
  assert.deepEqual(readdirSync(root), [path]);
});

test('a project downgrade removes tools from an existing inherited session and preserves manual access', async (t) => {
  const path = 'sample.txt';
  const { root, cli, web, chatId, projectId, run, requests } = await session(
    t,
    (_, n) =>
      [
        { tool: 'write', args: { path, content: 'original' } },
        { parts: ['done'] },
        { tool: 'write', args: { path: 'extra.txt', content: 'unwanted' } },
        { parts: ['done'] },
        { parts: ['closed'] },
      ][n - 1] ?? { parts: ['unexpected'] },
  );
  assert.equal((await run(0, 'workspace-write')).changes.length, 1);
  await cli.setPermission({ projectId, mode: 'read-only' });
  const limited = await run(1, 'read-only');
  assert.deepEqual(limited.changes, []);
  const names = requests[2].body.tools.map((x) => x.function.name);
  assert.ok(names.includes('read'));
  assert.ok(!names.includes('write') && !names.includes('edit'));
  assert.deepEqual(readdirSync(root), [path]);
  await cli.setPermission({ projectId, mode: 'none' });
  await run(2, 'none');
  assert.deepEqual(
    requests.at(-1).body.tools.map((t) => t.function.name),
    ['ask_user'],
  );
  assert.equal((await web.readFile(projectId, path)).text, 'original');
  assert.equal((await cli.history(chatId)).turns.length, 3);
});

test('cancelling while waiting invalidates the command decision and prevents host execution', async (t) => {
  let executions = 0;
  const { root, cli, web, run, requests } = await session(
    t,
    (_, n) =>
      n === 1
        ? {
            tool: 'powershell',
            args: {
              command: 'Set-Content -LiteralPath report -Value test',
              sandbox_permissions: 'require_escalated',
              justification: '需要访问宿主',
            },
          }
        : { parts: ['unexpected second request'] },
    async (mode) => {
      assert.equal(mode, 'powershell');
      return {
        kind: mode,
        prepareCommand: (_request, execution) => {
          assert.equal(execution, 'escalated');
          return {
            cwd: root,
            outputDirectory: root,
            host: true,
            shell: { kind: mode, path: 'powershell.exe' },
            async run() {
              executions++;
              return { state: 'exited', exitCode: 0 };
            },
          };
        },
      };
    },
  );
  let decision;
  const turn = await run(0, 'workspace-write', async (d) => {
    decision = d;
    await web.cancel(d.chatId, d.turnId);
  });
  assert.ok(decision, turn.shellNotice ?? turn.error);
  assert.equal(executions, 0);
  assert.equal(turn.status, 'cancelled');
  await assert.rejects(cli.decideCommand(decision), { status: 409 });
  assert.equal(existsSync(join(root, 'report')), false);
  assert.equal(requests.length, 1);
});

test('B1 T409 Web and CLI share command evidence without replaying execution', async (t) => {
  let launches = 0;
  const { root, cli, web, run, chatId, projectId, requests } = await session(
    t,
    (_, n) =>
      n === 1 || n === 3
        ? { tool: 'powershell', args: { command: 'echo test', ...(n === 1 ? { timeout: 9 } : {}) } }
        : { parts: ['done'] },
    async (mode) => ({
      kind: mode,
      prepareCommand: () => ({
        cwd: root,
        shell: { kind: mode, path: 'powershell.exe' },
        async run({ onData }) {
          launches++;
          onData('a'.repeat(16000));
          onData('tail');
          return { state: 'exited', exitCode: 0 };
        },
      }),
    }),
  );
  for (const version of [0, 1]) {
    const turn = await run(version, 'workspace-write', (d) => cli.decideCommand(d));
    const [command] = turn.commands;
    assert.equal(command.projectId, projectId);
    assert.equal(command.timeout, version ? undefined : 9);
    assert.equal(command.timeoutSource, version ? undefined : 'agent');
    assert.equal(command.exitCode, 0);
    assert.ok(command.exitedAt >= command.dispatchedAt);
    assert.equal(command.delivery, undefined);
    assert.equal(command.outputStart, 4);
    assert.equal(command.output.length, 16000);
    assert.ok(command.output.endsWith('tail'));
  }
  const history = await cli.history(chatId);
  assert.deepEqual(await web.history(chatId), history);
  assert.notEqual(history.turns[0].commands[0].id, history.turns[1].commands[0].id);
  assert.equal(launches, 2);
  assert.equal(requests.length, 4);
});

test('B3 T386 Pi approval, execution and timeout report use the same project cap', async (t) => {
  let launches = 0;
  const { root, web, cli, run, projectId, requests } = await session(
    t,
    (_, n) =>
      n === 1
        ? { tool: 'powershell', args: { command: 'echo test', timeout: 1200 } }
        : { parts: ['done'] },
    async (mode) => ({
      kind: mode,
      prepareCommand: (request) => ({
        cwd: root,
        shell: { kind: mode, path: 'powershell.exe' },
        async run() {
          launches++;
          assert.equal(request.timeout, 480);
          return { state: 'timed-out' };
        },
      }),
    }),
  );
  await web.setLimit({ scope: 'project', id: projectId, revision: 0, commandSeconds: 480 });
  await web.setLimit({ scope: 'global', revision: 0, seconds: 720 });
  const turn = await run(0, 'workspace-write', async (d) => {
    const [cmd] = (await web.history(d.chatId)).turns[0].commands;
    assert.equal(cmd.timeout, 480);
    assert.equal(cmd.timeoutSource, 'project');
    assert.ok(cmd.taskRemainingMs > 0 && cmd.taskRemainingMs <= 720000);
    return cli.decideCommand(d);
  });
  assert.equal(launches, 1);
  assert.equal(turn.commands[0].state, 'timed-out');
  assert.equal(turn.status, 'completed');
  assert.equal(requests.length, 2);
  assert.match(JSON.stringify(requests[1].body.messages), /timed out after 480 seconds/);
});

for (const direct of [true, false]) {
  test(`B4 T374 T375 T377 T391 T392 T399 ${direct ? 'direct' : 'manual'} handoff across paired clients`, {
    timeout: 35000,
  }, async (t) => {
    const done = Promise.withResolvers();
    t.after(() => done.resolve({ state: 'cancelled' }));
    const resumed = Promise.withResolvers();
    let launches = 0,
      stops = 0,
      write;
    const { web, cli, root, run, projectId, chatId, requests } = await session(
      t,
      (_, n) => {
        if (n === 1)
          return {
            tool: 'powershell',
            args: {
              command: 'Write-Output ready; Start-Sleep -Seconds 30',
              ...(direct && { background: true }),
            },
          };
        resumed.resolve();
        return { parts: ['independent work'] };
      },
      async (kind) => ({
        kind,
        backgroundCommands: true,
        prepareCommand: () => ({
          cwd: root,
          shell: { kind, path: 'powershell.exe' },
          async run({ onStarted, onData, signal }) {
            launches++;
            write = onData;
            signal.addEventListener('abort', () => {
              stops++;
            });
            onStarted();
            onData('ready');
            return done.promise;
          },
        }),
      }),
    );
    await cli.setPermission({ projectId, mode: 'read-only' });
    const stream = web.events(AbortSignal.timeout(25000));
    await stream.next();
    const result = run(0, 'read-only', undefined, 30000);
    let ref;
    for await (const event of stream) {
      const c = event.turn?.commands?.[0];
      if (!c?.output.includes('ready')) continue;
      ref = { chatId, turnId: event.turn.id, id: c.id };
      assert.equal(!!c.backgroundAt, direct);
      break;
    }
    assert.ok(ref);
    const before = await cli.controlCommand({ ...ref, action: 'read' });
    assert.ok(before.actions.includes('stop'));
    assert.equal(before.actions.includes('background'), !direct);
    await assert.rejects(
      web.controlCommand({ ...ref, turnId: crypto.randomUUID(), action: 'stop' }),
      { status: 404 },
    );
    const switches = await Promise.all(
      [cli, web].map((client) => client.controlCommand({ ...ref, action: 'background' })),
    );
    assert.ok(switches[0].command.backgroundAt);
    assert.deepEqual(switches[0].command.backgroundAt, switches[1].command.backgroundAt);
    await resumed.promise;
    assert.match(JSON.stringify(requests[1].body.messages), new RegExp(ref.id));
    assert.doesNotMatch(JSON.stringify(requests[1].body.messages), /Exit code 0/);
    if (!direct) assert.match(JSON.stringify(requests[1].body.messages), /Recent output.*ready/);
    if (!liveShell) {
      write('after');
      const delta = await web.controlCommand({ ...ref, action: 'read', offset: 5 });
      assert.equal(delta.command.output, 'after');
      assert.equal(delta.command.outputStart, 5);
    }
    const stop = await cli.controlCommand({ ...ref, action: 'stop' });
    assert.equal(stop.command.state, 'running');
    assert.ok(stop.command.stopRequestedAt);
    if (!liveShell) {
      await web.controlCommand({ ...ref, action: 'stop' });
      assert.equal(stops, 1);
      assert.equal(launches, 1);
      done.resolve({ state: 'cancelled', exitCode: 1 });
    }
    const turn = await result;
    assert.equal(turn.commands[0].state, 'cancelled');
    assert.equal(turn.status, 'completed');
    const stale = await web.controlCommand({ ...ref, action: 'background' });
    assert.equal(stale.command.state, 'cancelled');
    assert.deepEqual(stale.actions, []);
    assert.equal(requests.length, 2);
    await cli.setPermission({ projectId, mode: 'none' });
    await assert.rejects(web.controlCommand({ ...ref, action: 'read' }), { status: 403 });
  });
}

test('B4 T376 real MXC hands off once after 10s and retains the natural nonzero exit', {
  skip: !liveShell,
  timeout: 45000,
}, async (t) => {
  const { cli, run, requests, projectId } = await session(t, (_, n) =>
    n === 1
      ? {
          tool: 'powershell',
          args: {
            command: 'Write-Output first; Start-Sleep -Seconds 13; Write-Output last; exit 7',
            timeout: 25,
          },
        }
      : { parts: ['independent work'] },
  );
  await cli.setPermission({ projectId, mode: 'read-only' });
  const turn = await run(0, 'read-only', undefined, 40000);
  assert.equal(turn.commands.length, 1);
  const [c] = turn.commands;
  assert.ok(c.backgroundAt - c.startedAt >= 9900 && c.backgroundAt < c.exitedAt);
  assert.equal(c.exitCode, 7);
  assert.equal(c.state, 'failed');
  assert.match(c.output, /first[\s\S]+last/);
  assert.equal(c.delivery, 'pending');
  assert.equal(requests.length, 2);
  assert.match(JSON.stringify(requests[1].body.messages), new RegExp(c.id));
  assert.ok(turn.executedMs >= 13000);
});

test('B5 T379 T383 wait once then read a bounded excerpt without polling', {
  timeout: 35000,
}, async (t) => {
  const done = Promise.withResolvers();
  t.after(() => done.resolve({ state: 'cancelled' }));
  let id;
  const { cli, projectId, requests, run, root } = await session(
    t,
    (body, n) => {
      if (n === 1)
        return {
          tool: 'powershell',
          args: {
            command: 'Start-Sleep -Seconds 2; Write-Output error123; exit 7',
            background: true,
          },
        };
      if (n === 2) {
        id = JSON.stringify(body.messages).match(/Command ([a-f0-9-]+) is running/)?.[1];
        setTimeout(() => done.resolve({ state: 'exited', exitCode: 7 }), 250);
        return { tool: 'wait_commands', args: { ids: [id] } };
      }
      if (n === 3) return { tool: 'read_command_output', args: { id, offset: 0, length: 5 } };
      return { parts: ['done'] };
    },
    async (kind) => ({
      kind,
      backgroundCommands: true,
      prepareCommand: () => ({
        cwd: root,
        shell: { kind, path: 'powershell.exe' },
        async run({ onStarted, onData }) {
          onStarted();
          await done.promise;
          onData('error123');
          return done.promise;
        },
      }),
    }),
  );
  await cli.setPermission({ projectId, mode: 'read-only' });
  const turn = await run(0, 'read-only', undefined, 30000);
  assert.equal(turn.commands[0].delivery, 'delivered');
  assert.equal(requests.length, 4);
  const tools = (n) =>
    requests[n].body.messages.filter((m) => m.role === 'tool').map((m) => m.content);
  assert.match(String(tools(2).at(-1)), /exitCode.*7/);
  assert.doesNotMatch(JSON.stringify(requests[2].body.messages), /Background command evidence/);
  assert.match(String(tools(3).at(-1)), /output.*error/);
  assert.doesNotMatch(String(tools(3).at(-1)), /error123/);
});
test('B5 T378 one normal request includes both results and no raw logs', {
  skip: liveShell,
}, async (t) => {
  const { cli, projectId, requests, run, root } = await session(
    t,
    (_, n) =>
      n === 1
        ? {
            calls: [1, 2, 3].map((i) => ({
              tool: 'powershell',
              args: { command: `echo ${i}`, background: i !== 3 },
            })),
          }
        : { parts: ['done'] },
    async (kind) => ({
      kind,
      backgroundCommands: true,
      prepareCommand: ({ command }) => ({
        cwd: root,
        shell: { kind, path: 'powershell.exe' },
        async run({ onStarted, onData }) {
          onStarted();
          if (command === 'echo 3') await new Promise((resolve) => setTimeout(resolve, 100));
          else {
            await new Promise((resolve) => setTimeout(resolve, 5));
            onData('private-line');
          }
          return { state: 'exited', exitCode: command === 'echo 2' ? 7 : 0 };
        },
      }),
    }),
  );
  await cli.setPermission({ projectId, mode: 'read-only' });
  const turn = await run(0, 'read-only');
  const json = JSON.stringify(requests[1].body.messages);
  assert.equal(requests.length, 2);
  assert.doesNotMatch(json, /private-line/);
  assert.equal((json.match(/Background command evidence/g) ?? []).length, 1);
  for (const c of turn.commands.slice(0, 2)) {
    assert.equal(c.delivery, 'delivered');
    assert.match(json, new RegExp(c.id));
  }
});

test('B5 T380 T381 T410 detached MXC result waits for the next user input', {
  skip: !liveShell,
  timeout: 45000,
}, async (t) => {
  let id;
  const { cli, web, projectId, chatId, run, requests } = await session(t, (body, n) => {
    if (n === 1)
      return {
        tool: 'powershell',
        args: { command: 'Start-Sleep -Seconds 14; Write-Output complete', background: true },
      };
    if (n === 2) {
      id = JSON.stringify(body.messages).match(/Command ([a-f0-9-]+) is running/)?.[1];
      return { tool: 'wait_commands', args: { ids: [id] } };
    }
    return { parts: ['received'] };
  });
  await cli.setPermission({ projectId, mode: 'read-only' });
  const events = cli.events(AbortSignal.timeout(35000));
  await events.next();
  const result = run(0, 'read-only', undefined, 35000);
  let ref;
  for await (const event of events) {
    const c = event.turn?.commands?.[0];
    if (c?.backgroundAt && !ref) {
      ref = { chatId, turnId: event.turn.id, id: c.id };
      await new Promise((resolve) =>
        setTimeout(resolve, Math.max(0, c.startedAt + 10200 - Date.now())),
      );
      await web.controlCommand({ ...ref, action: 'retain' });
      assert.equal((await cli.history(chatId)).chat.running, true);
      await cli.cancel(chatId, ref.turnId);
      assert.equal((await result).status, 'paused');
    }
    if (
      event.type === 'command-updated' &&
      event.id === ref?.id &&
      (await cli.controlCommand({ ...ref, action: 'read' })).command.exitCode === 0
    )
      break;
  }
  assert.equal(requests.length, 2);
  assert.equal((await cli.history(chatId)).turns[0].commands[0].delivery, 'pending');
  await run(1, 'read-only');
  assert.equal(requests.length, 3);
  assert.match(JSON.stringify(requests[2].body.messages), new RegExp(id));
  assert.equal((await cli.history(chatId)).turns[0].commands[0].delivery, 'delivered');
  await run(2, 'read-only');
  assert.doesNotMatch(JSON.stringify(requests[3].body.messages), new RegExp(id));
});

test('B5c panel policy separates purpose, importance and elapsed runtime', () => {
  const task = { managed: true, state: 'running', startedAt: 1000, purpose: 'task' };
  assert.equal(showInTaskPanel(task, 60999), false);
  assert.equal(showInTaskPanel(task, 61000), true);
  assert.equal(showInTaskPanel({ ...task, state: 'completed', exitedAt: 2000 }, 99000), false);
  assert.equal(showInTaskPanel({ ...task, purpose: 'temporary' }, 99000), false);
  assert.equal(showInTaskPanel({ ...task, userRequest: 'track build' }, 1001), true);
  assert.equal(showInTaskPanel({ ...task, purpose: 'preview' }, 1001), true);
});

for (const mode of ['cleanup', 'explicit', 'cancel']) {
  test(`B5c ${mode} keeps only requested preview and never relaunches`, {
    timeout: 45000,
  }, async (t) => {
    const input = '请拉起预览供我使用，同时启动临时程序验证';
    const command = 'Write-Output running; Start-Sleep -Seconds 60';
    const launched = [];
    const { cli, web, requests, projectId, chatId, run, root } = await session(
      t,
      (body, n) => {
        if (n === 1)
          return {
            calls: [
              {
                tool: 'powershell',
                args: { command, purpose: 'preview', userRequest: '拉起预览供我使用' },
              },
              { tool: 'powershell', args: { command, purpose: 'temporary' } },
            ],
          };
        if (n === 2 && mode !== 'cleanup') {
          const ids = [
            ...JSON.stringify(body.messages).matchAll(/Command ([a-f0-9-]+) is running/g),
          ].map((m) => m[1]);
          if (mode === 'cancel') return { tool: 'wait_commands', args: { ids: [ids[1]] } };
          return { tool: 'stop_command', args: { id: ids[1] } };
        }
        return { parts: ['finished'] };
      },
      async (kind) => ({
        kind,
        backgroundCommands: true,
        prepareCommand: () => ({
          cwd: root,
          shell: { kind, path: 'powershell.exe' },
          async run({ onStarted, signal }) {
            launched.push(signal);
            onStarted();
            await new Promise((resolve) =>
              signal.addEventListener('abort', resolve, { once: true }),
            );
            if (mode === 'cancel') await new Promise((resolve) => setTimeout(resolve, 150));
            return { state: 'cancelled', exitCode: 1 };
          },
        }),
      }),
    );
    await cli.setPermission({ projectId, mode: 'read-only' });
    const stream = cli.events(AbortSignal.timeout(35000));
    if (mode === 'cancel') await stream.next();
    const result = run(0, 'read-only', undefined, 40000, input);
    if (mode === 'cancel')
      for await (const event of stream) {
        if (event.turn?.commands?.[1]?.backgroundAt) {
          await web.cancel(chatId, event.turn.id);
          break;
        }
      }
    const turn = await result;
    const stored = (await cli.history(chatId)).turns[0];
    assert.equal(stored.commands[0].state, 'running');
    assert.equal(turn.status, stored.status);
    assert.equal(turn.status, mode === 'cancel' ? 'paused' : 'completed');
    assert.equal(turn.commands.length, 2);
    const [preview, temp] = turn.commands;
    assert.equal(preview.retained, true);
    assert.equal(preview.state, 'running');
    assert.equal(temp.state, 'cancelled');
    assert.equal(temp.stopReason, mode === 'explicit' ? 'agent' : 'turn');
    assert.ok(temp.exitedAt);
    if (!liveShell) {
      assert.equal(launched.length, 2);
      assert.equal(launched[0].aborted, false);
      assert.equal(launched[1].aborted, true);
    }
    const ref = { chatId, turnId: turn.id, id: preview.id };
    const events = cli.events(AbortSignal.timeout(10000));
    await events.next();
    await web.controlCommand({ ...ref, action: 'stop' });
    for await (const event of events)
      if (
        event.type === 'command-updated' &&
        event.id === preview.id &&
        (await cli.controlCommand({ ...ref, action: 'read' })).command.state === 'cancelled'
      )
        break;
    assert.equal((await cli.controlCommand({ ...ref, action: 'read' })).command.state, 'cancelled');
    if (mode === 'explicit') assert.equal(requests.length, 3);
  });
}

test('B5c rejects an invented preview request before launch', { skip: liveShell }, async (t) => {
  let launches = 0;
  const { cli, projectId, run } = await session(
    t,
    (_, n) =>
      n === 1
        ? {
            tool: 'powershell',
            args: { command: 'echo test', purpose: 'preview', userRequest: 'show me a preview' },
          }
        : { parts: ['done'] },
    async (kind) => ({
      kind,
      backgroundCommands: true,
      prepareCommand: () => {
        launches++;
        throw Error('unexpected');
      },
    }),
  );
  await cli.setPermission({ projectId, mode: 'read-only' });
  const turn = await run(0, 'read-only');
  assert.equal(launches, 0);
  assert.equal(turn.commands?.length ?? 0, 0);
});

for (const changed of [true, false]) {
  test(`B6a writable session isolates concurrent caches, checks inputs and protects undo (changed=${changed})`, async (t) => {
    const path = 'source.txt';
    const gate = Promise.withResolvers();
    const cache = "$p = Join-Path $env:TEMP 'same.txt'; ";
    const barrier =
      'for($i=0; $i -lt 100 -and !(Test-Path external.txt); $i++){ Start-Sleep -Milliseconds 100 }; ';
    let id;
    const { root, web, cli, run, requests, chatId } = await session(
      t,
      (body, n) => {
        if (n === 1)
          return {
            calls: [
              {
                tool: 'powershell',
                args: {
                  purpose: 'preview',
                  userRequest: 'check fixture',
                  command:
                    cache +
                    'Set-Content $p preview; ' +
                    barrier +
                    'Get-Content $p; Get-Content source.txt; Start-Sleep -Seconds 60',
                },
              },
              {
                tool: 'powershell',
                args: {
                  background: true,
                  inputs: [changed ? path : 'stable.txt'],
                  command:
                    cache +
                    "Set-Content $p report; try { [IO.File]::WriteAllText((Join-Path $PWD 'escape.txt'),'bad'); exit 4 } catch {}; " +
                    barrier +
                    "Start-Sleep -Milliseconds 500; Get-Content $p; if ((Get-Content $p) -ne 'report') {exit 3}; exit 0",
                },
              },
            ],
          };
        if (n === 2) {
          id = [
            ...JSON.stringify(body.messages).matchAll(/Command ([a-f0-9-]+) is running/g),
          ][1]?.[1];
          return { tool: 'read', args: { path } };
        }
        if (n === 3)
          return { tool: 'edit', args: { path, edits: [{ oldText: 'old', newText: 'new' }] } };
        if (n === 4) {
          writeFileSync(join(root, 'external.txt'), 'editor');
          gate.resolve();
          if (id) return { tool: 'wait_commands', args: { ids: [id] } };
        }
        return { parts: ['done'] };
      },
      async (kind) => ({
        kind,
        backgroundCommands: true,
        prepareCommand: (request, execution) => ({
          cwd: root,
          shell: { kind, path: 'powershell.exe' },
          async run({ onStarted, signal, onData }) {
            assert.equal(execution, 'read-only');
            onStarted();
            if (request.purpose === 'preview') {
              await new Promise((resolve) =>
                signal.addEventListener('abort', resolve, { once: true }),
              );
              return { state: 'cancelled', exitCode: 1 };
            }
            await gate.promise;
            onData('report');
            return { state: 'exited', exitCode: 0 };
          },
        }),
      }),
    );
    writeFileSync(join(root, path), 'old\nkeep\n');
    writeFileSync(join(root, 'stable.txt'), 'stable');
    const turn = await run(0, 'workspace-write', undefined, 40000);
    assert.ok(id, JSON.stringify(turn.commands));
    const [preview, task] = turn.commands;
    assert.equal(preview.state, 'running');
    assert.equal(preview.retained, true);
    assert.equal(task.exitCode, 0, JSON.stringify(task));
    assert.match(task.output, /report/);
    assert.equal(existsSync(join(root, 'escape.txt')), false);
    assert.match(
      JSON.stringify(requests.at(-1).body.messages),
      changed ? /inputs_changed/ : /declared_inputs_match/,
    );
    assert.deepEqual(
      turn.changes.map((c) => c.path),
      [path],
    );
    const file = join(root, path);
    assert.equal(readFileSync(file, 'utf8'), 'new\nkeep\n');
    const undo = () => web.undoFile(turn.id, path, turn.changes[0].applied.version);
    if (changed) {
      writeFileSync(file, 'editor');
      await assert.rejects(undo(), { status: 409 });
      assert.equal(readFileSync(file, 'utf8'), 'editor');
    } else {
      await undo();
      assert.equal(readFileSync(file, 'utf8'), 'old\nkeep\n');
    }
    assert.equal(readFileSync(join(root, 'external.txt'), 'utf8'), 'editor');
    const ref = { chatId, turnId: turn.id, id: preview.id };
    const active = (await cli.controlCommand({ ...ref, action: 'read' })).command;
    assert.equal(active.state, 'running');
    if (liveShell) assert.match(active.output, /preview[\s\S]*new/);
    await cli.controlCommand({ ...ref, action: 'stop' });
  });
}

test('B6a inaccessible inputs prevent launch, missing evidence cannot certify the current version', {
  skip: liveShell,
}, async (t) => {
  let launched = 0;
  const { root, run, requests } = await session(
    t,
    (body, n) => {
      if (n === 1)
        return {
          tool: 'powershell',
          args: { command: 'echo blocked', background: true, inputs: ['../outside.txt'] },
        };
      if (n === 2)
        return { tool: 'powershell', args: { command: 'echo allowed', background: true } };
      if (n === 3) {
        const id = JSON.stringify(body.messages).match(/Command ([a-f0-9-]+) is running/)?.[1];
        if (id) return { tool: 'wait_commands', args: { ids: [id] } };
      }
      return { parts: ['done'] };
    },
    async (kind) => ({
      kind,
      backgroundCommands: true,
      prepareCommand: () => ({
        cwd: root,
        shell: { kind, path: 'powershell.exe' },
        async run({ onStarted }) {
          launched++;
          onStarted();
          return { state: 'exited', exitCode: 0 };
        },
      }),
    }),
  );
  const turn = await run(0, 'workspace-write');
  assert.equal(launched, 1);
  assert.equal(turn.commands[0].startedAt, undefined);
  assert.equal(turn.commands[1].exitCode, 0);
  assert.ok(
    requests.some(({ body }) => JSON.stringify(body.messages).includes('inputs_unverified')),
  );
});

for (const action of ['changed', 'cancel', 'resume']) {
  test(`B6b T404 rechecks a queued session before launch: ${action}`, async (t) => {
    const path = 'source.txt';
    const { root, chatId, projectId, web, cli, run, requests } = await session(
      t,
      (_, n) =>
        n === 1
          ? { tool: 'powershell', args: { command: 'Write-Output ready', inputs: [path] } }
          : { parts: ['done'] },
      async (kind) => ({
        kind,
        backgroundCommands: true,
        prepareCommand: () => ({
          cwd: root,
          outputDirectory: root,
          shell: { kind, path: 'powershell.exe' },
          async run({ signal, onQueued, beforeStart, onStarted, onData }) {
            const release = await reserveWriter(root, signal, onQueued);
            try {
              signal.throwIfAborted();
              beforeStart();
              onStarted();
              onData('ready');
              return { state: 'exited', exitCode: 0 };
            } finally {
              release();
            }
          },
        }),
      }),
    );
    writeFileSync(join(root, path), 'base');
    const signal = AbortSignal.timeout(25000);
    const release = await reserveWriter(join(root, 'build'), signal);
    const stream = web.events(signal);
    await stream.next();
    const result = run(0, 'workspace-write', undefined, 30000);
    try {
      for await (const event of stream) {
        const command = event.turn?.commands?.[0];
        if (!command?.queuedAt) continue;
        assert.equal(waitingForWrite(command), true);
        assert.match(commandFileStatus(command), /尚未启动/);
        assert.equal(command.startedAt, undefined);
        assert.equal(requests.length, 1);
        if (action === 'changed') writeFileSync(join(root, path), 'modified');
        if (action === 'cancel') {
          await assert.rejects(cli.setPermission({ projectId, mode: 'read-only' }), {
            status: 409,
          });
          await web.cancel(chatId, event.turn.id);
        }
        break;
      }
    } finally {
      release();
    }
    const turn = await result;
    const [command] = turn.commands;
    assert.ok(command.queuedAt);
    assert.equal(waitingForWrite(command), false);
    assert.equal(command.startedAt !== undefined, action === 'resume');
    if (action === 'resume') assert.match(command.output, /ready/);
    if (action === 'changed') assert.match(command.error, /输入已变化/);
    if (action === 'cancel') {
      await cli.setPermission({ projectId, mode: 'read-only' });
      assert.equal(requests.length, 1);
    }
  });
}

test('B6b T404 sibling writes proceed, unknown exit blocks both ancestors and descendants', async () => {
  const signal = AbortSignal.timeout(3000);
  const root = join(process.cwd(), crypto.randomUUID());
  const first = await reserveWriter(join(root, 'a'), signal);
  const sibling = await reserveWriter(join(root, 'ab'), signal);
  sibling();
  const waiting = reserveWriter(root, signal);
  first(true);
  await assert.rejects(waiting, { status: 409 });
  await assert.rejects(reserveWriter(join(root, 'a', 'nested'), signal), { status: 409 });
  (await reserveWriter(join(root, 'b'), signal))();
});

test('B6b T404 two chat sessions start each MXC writer once and in exit order', {
  skip: !liveShell,
}, async (t) => {
  const { cli, web, run, chatId, requests } = await session(t, (_, n) => {
    if (n === 1) return { tool: 'powershell', args: { command: 'Start-Sleep -Seconds 40' } };
    if (n === 2) return { tool: 'powershell', args: { command: 'Write-Output second' } };
    return { parts: ['done'] };
  });
  const other = crypto.randomUUID();
  const events = web.events(AbortSignal.timeout(35000));
  await events.next();
  const first = run(0, 'workspace-write', (d) => cli.decideCommand(d), 50000);
  let second;
  let id;
  for await (const event of events) {
    const c = event.turn?.commands?.[0];
    if (!c) continue;
    if (!second && event.turn.chatId === chatId && c.startedAt) {
      id = event.turn.id;
      second = run(0, 'workspace-write', undefined, 40000, 'second task', other);
    }
    if (event.turn.chatId === other && c.queuedAt) {
      assert.equal(c.startedAt, undefined);
      assert.equal(requests.length, 2);
      await web.cancel(chatId, id);
      break;
    }
  }
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.commands.length, 1);
  assert.equal(b.commands.length, 1);
  assert.equal(a.commands[0].state, 'cancelled');
  assert.ok(a.commands[0].exitedAt <= b.commands[0].startedAt);
  assert.equal(b.commands[0].exitCode, 0);
  assert.match(b.commands[0].output, /second/);
});

for (const scenario of ['new', 'replaced', 'old', 'failed', 'changed', 'denied']) {
  test(`B6c T374 T380 scoped background output: ${scenario}`, async (t) => {
    const artifact = 'out/app.bin';
    const path = 'source.txt';
    const command =
      'Start-Sleep -Milliseconds 700; ' +
      (scenario === 'old' ? '' : 'Set-Content out/app.bin fresh; ') +
      (scenario === 'failed' ? 'exit 7' : 'exit 0');
    let approved = 0;
    let id;
    const { root, cli, run, requests } = await session(
      t,
      (body, n) => {
        if (n === 1)
          return {
            tool: 'powershell',
            args: { background: true, inputs: [path], artifact, command },
          };
        if (n === 2 && scenario !== 'denied') {
          id = JSON.stringify(body.messages).match(/Command ([a-f0-9-]+) is running/)?.[1];
          if (scenario === 'changed') writeFileSync(join(root, path), 'second');
          if (id) return { tool: 'wait_commands', args: { ids: [id] } };
        }
        if (n === 3 && id) {
          if (scenario === 'replaced') writeFileSync(join(root, artifact), 'external');
          return {
            tool: 'powershell',
            args: { requiresArtifact: id, command: 'Write-Output packaged' },
          };
        }
        return { parts: ['done'] };
      },
      async (kind) => ({
        kind,
        backgroundCommands: true,
        prepareCommand: (request) =>
          request.requiresArtifact
            ? {
                cwd: root,
                shell: { kind, path: 'powershell.exe' },
                outputDirectory: root,
                async run({ beforeStart, onStarted, onData }) {
                  beforeStart();
                  onStarted();
                  onData('packaged');
                  return { state: 'exited', exitCode: 0 };
                },
              }
            : {
                cwd: root,
                shell: { kind, path: 'powershell.exe' },
                artifact,
                outputDirectory: join(root, 'out'),
                async run({ onStarted, beforeStart }) {
                  beforeStart();
                  onStarted();
                  await new Promise((resolve) => setTimeout(resolve, 180));
                  if (scenario !== 'old') writeFileSync(join(root, artifact), 'fresh');
                  const files = new ProjectFiles(localFolders.bind(root, false, []), ':memory:');
                  return {
                    state: 'exited',
                    exitCode: scenario === 'failed' ? 7 : 0,
                    artifactVersion:
                      scenario === 'old' ? undefined : files.artifactVersion(artifact),
                  };
                },
              },
      }),
    );
    mkdirSync(join(root, 'out'));
    writeFileSync(join(root, path), 'first');
    writeFileSync(join(root, artifact), 'old');
    const turn = await run(
      0,
      'workspace-write',
      (d) => {
        approved++;
        return cli.decideCommand({ ...d, allow: scenario !== 'denied' });
      },
      35000,
    );
    assert.equal(approved, 1, JSON.stringify(turn.commands));
    const [build] = turn.commands;
    assert.equal(build.outputDirectory, join(root, 'out'));
    assert.equal(build.approval, 'user');
    if (scenario === 'denied') {
      assert.equal(build.startedAt, undefined);
      assert.equal(readFileSync(join(root, artifact), 'utf8'), 'old');
      return;
    }
    assert.ok(build.backgroundAt, JSON.stringify(build));
    assert.equal(build.exitCode, scenario === 'failed' ? 7 : 0, JSON.stringify(build));
    const verified = scenario === 'new' || scenario === 'replaced';
    assert.equal(!!build.artifact.version, verified || scenario === 'changed');
    assert.equal(!!build.artifact.verifiedAt, verified);
    const packaging = turn.commands[1];
    assert.equal(!!packaging?.startedAt, scenario === 'new', JSON.stringify(turn.commands));
    if (scenario === 'new') assert.match(packaging.output, /packaged/);
    if (scenario === 'replaced') assert.match(packaging.error, /产物已变化/);

    const text = requests
      .flatMap((r) => r.body.messages)
      .map((m) => m.content)
      .join(' ');
    assert.ok(text.includes(`"verified":${verified}`), text.slice(-800));
    if (scenario === 'changed') assert.match(text, /inputs_changed/);
  });
}

async function confirmPreviewStopped(cli, ref, url) {
  for await (const event of cli.events(AbortSignal.timeout(22000))) {
    if (event.type !== 'ready' && !(event.type === 'command-updated' && event.id === ref.id))
      continue;
    const { command } = await cli.controlCommand({ ...ref, action: 'read' });
    if (command.state === 'running') continue;
    assert.equal(command.state, 'cancelled');
    await assert.rejects(fetch(url, { signal: AbortSignal.timeout(1500) }));
    return;
  }
  assert.fail('missing preview exit');
}

for (const mode of ['deny', 'only', 'finish', 'cancel']) {
  test(`B7b T370 explicit host preview approval and cleanup: ${mode}`, {
    skip: !liveShell || process.env.CHORDWORK_TEST_LOOPBACK !== '1',
    timeout: 55000,
  }, async (t) => {
    const input = '请为我启动本机预览';
    const nonce = crypto.randomUUID();
    const { terminal, origin, root, web, cli, chatId, requests, run } = await session(
      t,
      (body, n) => {
        if (n === 1)
          return {
            tool: 'powershell',
            args: {
              command: 'npm.cmd --offline run dev',
              purpose: 'preview',
              userRequest: input,
              sandbox_permissions: 'require_escalated',
              justification: '启动本机回环预览，供浏览器访问',
            },
          };
        const id = JSON.stringify(body.messages).match(/Command ([a-f0-9-]+) is running/)?.[1];
        if (((n === 3 && mode === 'finish') || (n === 2 && mode === 'only')) && id)
          return { tool: 'wait_commands', args: { ids: [id], mode: 'ready' } };
        if (n === 2 && mode === 'finish')
          return { tool: 'write', args: { path: 'notes.md', content: 'independent work' } };
        if (n === 4 && mode === 'finish')
          return {
            tool: 'powershell',
            args: {
              command: 'npm.cmd test',
              background: true,
              workspaceWrite: true,
              inputs: ['notes.md'],
            },
          };
        if (n === 5 && mode === 'finish') {
          const ids = Array.from(
            JSON.stringify(body.messages).matchAll(/Command ([a-f0-9-]+) is running/g),
            (m) => m[1],
          );
          if (ids.length === 2) return { tool: 'wait_commands', args: { ids: [ids[1]] } };
        }
        if (n === 2 && mode === 'cancel' && id)
          return { tool: 'wait_commands', args: { ids: [id] } };
        return { parts: ['done'] };
      },
    );
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'fixture',
        scripts: { dev: 'node serve.cjs', test: 'node verify.cjs' },
      }),
    );
    writeFileSync(
      join(root, 'verify.cjs'),
      "const fs=require('node:fs');fs.appendFileSync('tested.txt','1');console.log(fs.readFileSync('notes.md','utf8'));",
    );
    writeFileSync(
      join(root, 'serve.cjs'),
      `
   require('node:fs').appendFileSync('starts.txt','1');
   const server=require('node:http').createServer((req,res)=>{if(req.url==='/notes')return res.end(require('node:fs').readFileSync('notes.md'));res.statusCode=req.url==='/app/'?200:404;res.end('${nonce}');});
   server.listen(0,'127.0.0.1',()=>console.log('port',server.address().port,'Local: http://localhost:'+server.address().port+'/app/'));
   setTimeout(()=>process.exit(1),35000);
 `,
    );
    let approved = 0;
    const stream = web.events(AbortSignal.timeout(32000));
    await stream.next();
    const result = run(
      0,
      'workspace-write',
      (d) => {
        approved++;
        assert.equal(existsSync(join(root, 'starts.txt')), false);
        return cli.decideCommand({ ...d, allow: mode !== 'deny' });
      },
      42000,
      input,
    );
    let port;
    for await (const event of stream) {
      const c = event.turn?.commands?.[0];
      if (event.turn?.status && event.turn.status !== 'running' && !c?.retained) break;
      if (mode === 'deny') continue;
      if (event.type === 'command-updated' || c?.backgroundAt) {
        const turnId = event.turn?.id ?? event.turnId;
        const id = c?.id ?? event.id;
        if (!turnId || !id) continue;
        const command = (await cli.controlCommand({ chatId, turnId, id, action: 'read' })).command;
        port = command.output.match(/port (\d+)/)?.[1];
        if (!port) continue;
        if (mode === 'cancel') await web.cancel(chatId, turnId);
        break;
      }
    }
    const turn = await result;
    assert.equal(approved, 1, JSON.stringify(turn.commands));
    const command = turn.commands[0];
    assert.equal(command.execution, 'escalated');
    assert.equal(command.approval, 'user');
    if (mode === 'deny') {
      assert.equal(command.state, 'denied');
      assert.equal(existsSync(join(root, 'starts.txt')), false);
      return;
    }
    assert.ok(port, JSON.stringify(command));
    assert.equal(command.retained, true);
    assert.equal(turn.status, mode === 'cancel' ? 'paused' : 'completed');
    assert.equal(readFileSync(join(root, 'starts.txt'), 'utf8'), '1');
    const url = `http://127.0.0.1:${port}/`;
    assert.equal(await (await fetch(url)).text(), nonce);
    if (mode === 'finish') {
      assert.equal(await (await fetch(`${url}notes`)).text(), 'independent work');
      const check = turn.commands[1];
      assert.equal(check?.execution, 'workspace-write');
      assert.equal(check?.exitCode, 0, JSON.stringify(check));
      assert.equal(readFileSync(join(root, 'tested.txt'), 'utf8'), '1');
      assert.ok(check.observation.paths.includes('tested.txt'));
      assert.match(check.output, /independent work/);
      writeFileSync(join(root, 'external.txt'), 'outside');
    }
    let link, panel, draft, tasks, scope, count;
    if (mode === 'finish' && process.env.CHORDWORK_BROWSER_CHANNEL) {
      const { chromium } = createRequire(import.meta.url)('playwright');
      const browser = await chromium.launch({ channel: process.env.CHORDWORK_BROWSER_CHANNEL });
      t.after(() => browser.close());
      const page = await browser.newPage();
      page.setDefaultTimeout(8000);
      await page.goto(`${origin}/#pair=${await cli.pairingCode()}`);
      await page.getByText(input, { exact: true }).first().click();
      link = page.getByRole('link', { name: /打开本机预览/ });
      assert.equal(await link.getAttribute('href'), `${url}app/`);
      const [preview] = await Promise.all([page.waitForEvent('popup'), link.click()]);
      await preview.getByText(nonce, { exact: true }).waitFor();
      await preview.close();
      draft = page.locator('.composer textarea');
      await draft.fill('保留这条草稿');
      tasks = page.getByRole('button', { name: '后台任务', exact: true });
      await page.getByRole('button', { name: '打开右侧栏' }).click();
      scope = page.getByLabel('选择变更范围');
      await scope.selectOption(turn.id);
      count = page.getByRole('button', { name: /1 个活动任务/ });
      await count.click();
      panel = page.getByRole('complementary', { name: '后台任务' });
      await panel.getByText('npm.cmd --offline run dev', { exact: true }).waitFor();
      const range = panel.getByLabel('任务范围');
      await range.selectOption('all');
      await panel.getByText(/review \/ /).waitFor();
      await count.click();
      assert.equal(await range.inputValue(), 'chat');
      assert.equal(await panel.locator('pre').count(), 0);
      await panel.getByRole('button', { name: '查看日志' }).click();
      await panel
        .locator('pre')
        .filter({ hasText: `port ${port}` })
        .waitFor();
      assert.equal(await panel.getByRole('link').getAttribute('href'), `${url}app/`);
    }
    const ref = { chatId, turnId: turn.id, id: command.id };
    if (mode === 'cancel' && process.env.CHORDWORK_TEST_PTY === '1') await terminal(`${url}app/`);
    else if (panel) await panel.getByRole('button', { name: '停止命令' }).click();
    else await web.controlCommand({ ...ref, action: 'stop' });
    await confirmPreviewStopped(cli, ref, url);
    if (mode === 'finish' || mode === 'only') {
      assert.equal(command.preview?.url, `${url}app/`);
      assert.ok(JSON.stringify(requests.at(-1).body.messages).includes(`${url}app/`));
    }
    await link?.waitFor({ state: 'detached' });
    if (panel) {
      await panel.getByText('最近结束', { exact: true }).waitFor();
      await panel.getByRole('button', { name: '关闭后台任务' }).click();
      await scope.waitFor();
      assert.equal(await scope.inputValue(), turn.id);
      assert.equal(await count.count(), 0);
      assert.equal(await draft.inputValue(), '保留这条草稿');
      await tasks.click();
      await panel.getByText(/已取消/).waitFor();
      assert.equal(await panel.getByRole('button', { name: '停止命令' }).count(), 0);
    }
    assert.equal(requests.length, mode === 'finish' ? 6 : mode === 'only' ? 3 : 2);
    if (mode === 'finish') {
      assert.equal(readFileSync(join(root, 'notes.md'), 'utf8'), 'independent work');
      assert.deepEqual(
        (await cli.history(chatId)).turns[0].changes.map((c) => c.path),
        ['notes.md'],
      );
      await web.undoFile(turn.id, 'notes.md', turn.changes[0].applied.version);
      assert.equal(existsSync(join(root, 'notes.md')), false);
      assert.equal(readFileSync(join(root, 'external.txt'), 'utf8'), 'outside');
    }
  });
}

test('B7b explicit host preview still requires user approval and a scoped quote', {
  skip: liveShell,
}, async (t) => {
  const input = 'start preview';
  const args = {
    command: 'echo test',
    purpose: 'preview',
    userRequest: input,
    sandbox_permissions: 'require_escalated',
    justification: 'local preview',
  };
  let launched = 0;
  const { root, cli, run } = await session(
    t,
    (_, n) => {
      if (n === 1)
        return { tool: 'powershell', args: { ...args, userRequest: 'invented request' } };
      if (n === 2) return { tool: 'powershell', args };
      return { parts: ['done'] };
    },
    async (kind) => ({
      kind,
      backgroundCommands: true,
      prepareCommand: () => ({
        cwd: root,
        outputDirectory: root,
        host: true,
        shell: { kind, path: 'powershell.exe' },
        async run() {
          launched++;
          return { state: 'exited', exitCode: 0 };
        },
      }),
    }),
  );
  const turn = await run(
    0,
    'workspace-write',
    (decision) => cli.decideCommand({ ...decision, allow: false }),
    15000,
    input,
  );
  assert.equal(turn.commands.length, 1);
  const [command] = turn.commands;
  assert.equal(command.state, 'denied');
  assert.equal(command.approval, 'user');
  assert.match(commandFileStatus({ ...command, state: 'waiting' }), /沙箱外.*本轮完成或终止/);
  assert.equal(launched, 0);
});

test('H3 active host preview allows writers without disabling writer exclusion', async () => {
  const root = join(process.cwd(), crypto.randomUUID());
  const signal = AbortSignal.timeout(2500);
  const release = await reserveWriter(root, signal, undefined, true);
  try {
    const build = await reserveWriter(join(root, 'build'), signal);
    let queued = false;
    const next = reserveWriter(root, signal, () => {
      queued = true;
    });
    assert.equal(queued, true);
    build();
    (await next)();
    (await reserveWriter(`${root}-other`, signal))();
  } finally {
    release();
  }
  (await reserveWriter(root, signal))();
});

test('B7d T372 retained previews survive intervening turns without transferring ownership', {
  skip: liveShell,
}, async (t) => {
  const input = '启动本机预览';
  const url = 'http://127.0.0.1:5173/app/';
  let id,
    launches = 0,
    checks = 0;
  const { root, cli, chatId, run, requests } = await session(
    t,
    (_, n) => {
      if (n === 1)
        return {
          tool: 'powershell',
          args: {
            command: 'npm.cmd run dev',
            purpose: 'preview',
            userRequest: input,
            sandbox_permissions: 'require_escalated',
            justification: 'local preview',
          },
        };
      if (n === 4 || n === 8) return { tool: 'wait_commands', args: { ids: [id], mode: 'ready' } };
      if (n === 5) return { tool: 'stop_command', args: { id } };
      return { parts: ['done'] };
    },
    async (kind) => ({
      kind,
      backgroundCommands: true,
      prepareCommand: () => ({
        cwd: root,
        outputDirectory: root,
        host: true,
        shell: { kind, path: 'powershell.exe' },
        async run({ signal, onStarted, onReady }) {
          launches++;
          onStarted();
          onReady(url, async () => {
            checks++;
            return checks === 1;
          });
          await once(signal, 'abort');
          return { state: 'cancelled', exitCode: 1 };
        },
      }),
    }),
  );
  const turn = await run(0, 'workspace-write', (d) => cli.decideCommand(d), 15000, input);
  id = turn.commands[0].id;
  await run(1, 'workspace-write');
  const reuse = await run(2, 'workspace-write', undefined, 15000, '继续使用之前的预览');
  const messages = (n) => JSON.stringify(requests[n - 1].body.messages);
  assert.ok(messages(4).includes('Background command evidence only'));
  assert.ok(messages(5).includes(url));
  assert.equal(checks, 1);
  assert.equal(launches, 1);
  assert.equal(reuse.commands?.length ?? 0, 0);
  const ref = { chatId, turnId: turn.id, id };
  assert.equal((await cli.controlCommand({ ...ref, action: 'read' })).command.state, 'running');
  await run(0, 'workspace-write', undefined, 15000, 'other chat', crypto.randomUUID());
  assert.ok(!messages(7).includes(id));
  await run(3, 'workspace-write', undefined, 15000, '再次复核');
  assert.equal(checks, 2);
  assert.ok(messages(9).includes('unverified'));
  assert.equal(launches, 1);
  await cli.controlCommand({ ...ref, action: 'stop' });
});

for (const mode of ['success', 'failure', 'cancel', 'conflict']) {
  test(`B7d T372 external service keeps ownership: ${mode}`, {
    skip: !liveShell || process.env.CHORDWORK_TEST_LOOPBACK !== '1',
    timeout: 45000,
  }, async (t) => {
    const seen = Promise.withResolvers();
    const nonce = crypto.randomUUID();
    let hits = 0;
    const other = createServer((_req, res) => {
      hits++;
      seen.resolve();
      if (mode === 'cancel' && hits === 1) return;
      res.statusCode = mode === 'failure' && hits === 1 ? 503 : 200;
      res.end(nonce);
    });
    other.listen(0, '127.0.0.1');
    await once(other, 'listening');
    t.after(() => {
      other.close();
      other.closeAllConnections();
    });
    const port = other.address().port;
    const url = `http://127.0.0.1:${port}/app/`;
    const conflict = mode === 'conflict';
    const input = conflict ? '请启动本机预览' : `检查已有服务 ${url}，不要重启`;
    const { cli, web, run } = await session(t, (_, n) =>
      n === 1
        ? {
            tool: 'powershell',
            args: {
              command: conflict
                ? `node -e "require('node:http').createServer().listen(${port},'127.0.0.1')"`
                : `node -e "fetch('${url}',{redirect:'error'}).then(async r=>{console.log(await r.text());process.exitCode=r.ok?0:1})"`,
              ...(conflict && { purpose: 'preview', userRequest: input }),
              sandbox_permissions: 'require_escalated',
              justification: '本机预览验证',
            },
          }
        : { parts: ['done'] },
    );
    let approvals = 0;
    const turn = await run(
      0,
      'workspace-write',
      async (d) => {
        approvals++;
        await cli.decideCommand(d);
        if (mode === 'cancel') {
          await seen.promise;
          await web.cancel(d.chatId, d.turnId);
        }
      },
      35000,
      input,
    );
    assert.equal(approvals, 1, JSON.stringify(turn).slice(-600));
    const [command] = turn.commands;
    assert.equal(command.preview, undefined);
    if (conflict) {
      const ref = { chatId: turn.chatId, turnId: turn.id, id: command.id, action: 'read' };
      let result = command;
      if (result.state === 'running') {
        for await (const event of cli.events(AbortSignal.timeout(10000))) {
          if (event.type !== 'ready' && event.type !== 'command-updated') continue;
          result = (await cli.controlCommand(ref)).command;
          if (result.state !== 'running') break;
        }
      }
      assert.equal(result.state, 'failed');
      assert.match(result.output, /EADDRINUSE/);
      assert.equal(result.preview, undefined);
    } else {
      assert.ok(!command.retained);
      assert.equal(
        command.state,
        mode === 'cancel' ? 'cancelled' : mode === 'failure' ? 'failed' : 'completed',
      );
      if (mode !== 'cancel') assert.ok(command.output.includes(nonce));
    }
    assert.equal(hits, conflict ? 0 : 1);
    assert.equal(await (await fetch(url)).text(), nonce);
  });
}

test('B8b T389 T392 scope, metadata, revocation and stable command identities', {
  skip: liveShell,
}, async (t) => {
  let launches = 0;
  const { terminal, origin, root, cli, web, chatId, projectId, run, requests } = await session(
    t,
    (_body, n) =>
      n % 2 === 1
        ? {
            tool: 'powershell',
            args: { command: 'echo same', purpose: 'preview', userRequest: 'preview' },
          }
        : { parts: ['done'] },
    async (kind) => ({
      kind,
      backgroundCommands: true,
      prepareCommand: () => ({
        cwd: root,
        shell: { kind, path: 'powershell.exe' },
        async run({ onStarted, onData, signal }) {
          launches++;
          onStarted();
          onData('private-log');
          if (launches < 3) {
            await once(signal, 'abort');
            return { state: 'cancelled', exitCode: 1 };
          }
          return { state: 'exited', exitCode: 0 };
        },
      }),
    }),
  );
  await cli.setPermission({ projectId, mode: 'read-only' });
  const other = await cli.createProject({
    id: crypto.randomUUID(),
    root: join(root, 'other'),
    name: 'another',
    createFolder: true,
    defaultPermission: 'read-only',
  });
  for (const [id, project] of [
    [chatId, projectId],
    [crypto.randomUUID(), projectId],
    [crypto.randomUUID(), other.id],
  ]) {
    const turn = await run(
      0,
      'read-only',
      undefined,
      15000,
      id === chatId ? 'preview primary' : 'preview please',
      id,
      project,
    );
    assert.equal(turn.status, 'completed');
  }
  const local = await web.listTasks({ scope: 'chat', chatId });
  assert.equal(local.length, 1);
  assert.equal((await cli.listTasks({ scope: 'project', projectId })).length, 2);
  const all = await web.listTasks({ scope: 'all' });
  assert.equal(new Set(all.map((row) => row.command.id)).size, 3);
  assert.doesNotMatch(JSON.stringify(all), /private-log|"userRequest"|"cwd"|"output"/);
  const target = all.find((row) => row.projectName === 'another');
  const ref = { chatId: target.turn.chatId, turnId: target.turn.id, id: target.command.id };
  assert.match(
    (await cli.controlCommand({ ...ref, action: 'read' })).command.output,
    /private-log/,
  );
  let panel;
  if (process.env.CHORDWORK_BROWSER_CHANNEL) {
    const { chromium } = createRequire(import.meta.url)('playwright');
    const browser = await chromium.launch({ channel: process.env.CHORDWORK_BROWSER_CHANNEL });
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    await page.goto(`${origin}/#pair=${await cli.pairingCode()}`);
    const open = page.getByRole('button', { name: '后台任务', exact: true });
    await open.click();
    panel = page.getByRole('complementary', { name: '后台任务' });
    const select = panel.getByLabel('任务范围');
    assert.equal(await select.locator('option[value=project]').count(), 0);
    await open.click();
    await page.getByText('preview primary', { exact: true }).first().click();
    await open.click();
    await panel.locator('article').first().waitFor();
    assert.equal(await panel.locator('article').count(), 1);
    await select.selectOption('project');
    await panel.locator('article').nth(1).waitFor();
    assert.equal(await panel.locator('article').count(), 2);
    await select.selectOption('all');
    await panel.locator('article').nth(2).waitFor();
    const otherRow = panel.locator('article').filter({ hasText: 'another' });
    await otherRow.getByText('查看日志').click();
    await otherRow.getByText('private-log').waitFor();
  }
  await cli.setPermission({ projectId: other.id, mode: 'none' });
  if (panel) await panel.getByText('private-log').waitFor({ state: 'detached' });
  assert.equal((await web.listTasks({ scope: 'all' })).length, 2);
  for (const action of ['read', 'stop'])
    await assert.rejects(web.controlCommand({ ...ref, action }));
  const own = local[0];
  const sibling = all.find((row) => row.projectName === 'review' && row.turn.chatId !== chatId);
  const stop = {
    action: 'stop',
    chatId: sibling.turn.chatId,
    turnId: sibling.turn.id,
    id: sibling.command.id,
  };
  await assert.rejects(web.controlCommand({ ...stop, id: own.command.id }));
  const events = cli.events(AbortSignal.timeout(5000));
  await events.next();
  await web.controlCommand(stop);
  for await (const event of events) {
    if (
      event.type === 'command-updated' &&
      event.id === stop.id &&
      (await cli.controlCommand({ ...stop, action: 'read' })).command.state === 'cancelled'
    )
      break;
  }
  const remaining = (await cli.listTasks({ scope: 'all' })).filter(
    (row) => row.command.state === 'running',
  );
  assert.deepEqual(
    remaining.map((row) => row.command.id),
    [own.command.id],
  );
  if (process.env.CHORDWORK_TEST_PTY === '1') {
    const before = requests.length;
    await terminal();
    assert.equal(requests.length, before);
    assert.equal(
      (
        await web.controlCommand({
          action: 'read',
          chatId,
          turnId: own.turn.id,
          id: own.command.id,
        })
      ).command.state,
      'cancelled',
    );
  } else
    await cli.controlCommand({ action: 'stop', chatId, turnId: own.turn.id, id: own.command.id });
  assert.equal(launches, 3);
});

for (const background of [false, true])
  test(background
    ? 'H3 ARM64 host build overlaps Pi documentation and delivers once'
    : 'B9 ARM64 approved host Clang produces a real AArch64 object once', {
    skip: !liveShell || !process.env.CHORDWORK_TEST_NDK_CLANG,
    timeout: 50000,
  }, async (t) => {
    const compiler = process.env.CHORDWORK_TEST_NDK_CLANG;
    assert.match(compiler, /^[a-z]:\\[^'\r\n]+\\clang\.exe$/i);
    const barrier = background
      ? 'for ($i=0; $i -lt 200 -and !(Test-Path notes.md); $i++) {Start-Sleep -Milliseconds 50}; if (!(Test-Path notes.md)) {exit 91}; '
      : '';
    const { root, run, cli, requests } = await session(t, (body, n) => {
      if (background && n === 2)
        return { tool: 'write', args: { path: 'notes.md', content: 'parallel notes' } };
      if (background && n === 3) {
        const id = JSON.stringify(body.messages).match(/Command ([a-f0-9-]+) is running/)?.[1];
        if (id) return { tool: 'wait_commands', args: { ids: [id] } };
      }
      return n === 1
        ? {
            tool: 'powershell',
            args: {
              ...(background && { background: true, inputs: ['sample.c'] }),
              command: `Add-Content -Path starts.txt -Value start; ${barrier}& '${compiler}' --target=aarch64-linux-android24 -c sample.c -o sample.o; exit $LASTEXITCODE`,
              sandbox_permissions: 'require_escalated',
              justification: '使用指定的本机 NDK 将临时测试源码交叉编译为 ARM64 对象文件',
            },
          }
        : { parts: ['done'] };
    });
    writeFileSync(join(root, 'sample.c'), 'int twice(int x){return 2*x;}');
    writeFileSync(join(root, 'sample.o'), 'stale');
    let approvals = 0;
    const turn = await run(
      0,
      'workspace-write',
      (d) => {
        approvals++;
        return cli.decideCommand(d);
      },
      40000,
      '编译 ARM64 目标',
    );
    assert.equal(approvals, 1);
    assert.equal(turn.commands[0].exitCode, 0, turn.commands[0].output);
    assert.equal(readFileSync(join(root, 'starts.txt'), 'utf8').trim(), 'start');
    const object = readFileSync(join(root, 'sample.o'));
    assert.equal(object.toString('hex', 0, 6), '7f454c460201');
    assert.equal(object.readUInt16LE(18), 183);
    if (background) {
      assert.equal(readFileSync(join(root, 'notes.md'), 'utf8'), 'parallel notes');
      assert.ok(turn.commands[0].backgroundAt);
      assert.equal(turn.commands[0].delivery, 'delivered');
      assert.match(JSON.stringify(requests.at(-1).body.messages), /declared_inputs_match/);
    }
    assert.equal(requests.length, background ? 4 : 2);
  });

test('B9 T403 read-only helper and Pi editing stay independent in a writable turn', {
  skip: !liveShell,
  timeout: 45000,
}, async (t) => {
  const { root, run, requests } = await session(t, (body, n) => {
    if (n === 1)
      return {
        tool: 'powershell',
        args: { background: true, command: 'Start-Sleep -Seconds 3; Write-Output done' },
      };
    if (n === 2) return { tool: 'write', args: { path: 'notes.md', content: 'draft' } };
    if (n === 3) return { tool: 'powershell', args: { command: 'Get-Content notes.md' } };
    if (n === 4)
      return { tool: 'powershell', args: { background: true, command: 'Get-Content notes.md' } };
    if (n === 5)
      return {
        tool: 'wait_commands',
        args: {
          ids: [...JSON.stringify(body.messages).matchAll(/Command ([a-f0-9-]+) is running/g)].map(
            (m) => m[1],
          ),
        },
      };
    return { parts: ['done'] };
  });
  const turn = await run(0, 'workspace-write', undefined, 40000);
  assert.equal(readFileSync(join(root, 'notes.md'), 'utf8'), 'draft');
  const first = turn.commands[0],
    last = turn.commands.at(-1);
  assert.equal(first.exitCode, 0);
  assert.equal(last.exitCode, 0);
  assert.ok(last.startedAt < first.exitedAt);
  assert.match(last.output, /draft/);
  assert.equal(turn.commands.length, 3);
  assert.equal(turn.commands[1].execution, 'workspace-write');
  assert.equal(turn.commands[1].exitCode, 0);
  assert.match(turn.commands[1].output, /draft/);
  assert.doesNotMatch(JSON.stringify(requests[3].body.messages), /当前无法并发/);
});

test('B9 ARM64 scoped MXC reports compiler availability and never certifies stale output', {
  skip: !liveShell || !process.env.CHORDWORK_TEST_NDK_CLANG,
  timeout: 50000,
}, async (t) => {
  const compiler = process.env.CHORDWORK_TEST_NDK_CLANG;
  assert.match(compiler, /^[a-z]:\\[^'\r\n]+\\clang\.exe$/i);
  assert.ok(existsSync(compiler));
  const { root, run, cli, requests } = await session(t, (body, n) => {
    if (n === 1)
      return {
        tool: 'powershell',
        args: {
          background: true,
          inputs: ['sample.c'],
          artifact: 'out/sample.o',
          command: `Add-Content out/starts.txt start; Start-Sleep -Seconds 3; if(!(Test-Path -LiteralPath '${compiler}')){Write-Output compiler_unavailable;exit 42}; & '${compiler}' --target=aarch64-linux-android24 -c sample.c -o out/sample.o; exit $LASTEXITCODE`,
        },
      };
    if (n === 2) return { tool: 'write', args: { path: 'notes.md', content: 'ARM64 build notes' } };
    if (n === 3)
      return {
        tool: 'wait_commands',
        args: {
          ids: [JSON.stringify(body.messages).match(/Command ([a-f0-9-]+) is running/)?.[1]],
        },
      };
    return { parts: ['done'] };
  });
  mkdirSync(join(root, 'out'));
  writeFileSync(join(root, 'sample.c'), 'int twice(int x){return 2*x;}');
  const path = join(root, 'out', 'sample.o');
  writeFileSync(path, 'stale');
  const turn = await run(
    0,
    'workspace-write',
    (d) => cli.decideCommand(d),
    40000,
    '后台编译 ARM64 并撰写说明',
  );
  const c = turn.commands[0];
  assert.equal(readFileSync(join(root, 'out', 'starts.txt'), 'utf8').trim(), 'start');
  assert.equal(readFileSync(join(root, 'notes.md'), 'utf8'), 'ARM64 build notes');
  assert.equal(requests.length, 4);
  t.diagnostic(`MXC exit=${c.exitCode}, artifact verified=${!!c.artifact.verifiedAt}`);
  if (c.exitCode === 42) {
    assert.match(c.output, /compiler_unavailable/);
    assert.equal(c.artifact.verifiedAt, undefined);
    assert.equal(readFileSync(path, 'utf8'), 'stale');
  } else {
    assert.equal(c.exitCode, 0, c.output);
    assert.equal(readFileSync(path).readUInt16LE(18), 183);
    assert.ok(c.artifact.verifiedAt);
  }
});

test('B9 T370 hidden WinForms render is checked and the temporary helper stopped', {
  skip: !liveShell || process.env.CHORDWORK_TEST_RENDER !== '1',
  timeout: 45000,
}, async (t) => {
  const ready = Promise.withResolvers();
  const command = `
 $ErrorActionPreference='Stop'
 Add-Type -AssemblyName System.Windows.Forms
 $form=New-Object System.Windows.Forms.Form
 $form.FormBorderStyle='None'
 $form.BackColor=[Drawing.Color]::CornflowerBlue
 $form.ClientSize=New-Object Drawing.Size(96,96)
 $bitmap=New-Object Drawing.Bitmap(96,96)
 if(!$form.Handle){throw 'no handle'}
 $form.DrawToBitmap($bitmap,$form.ClientRectangle)
 if($bitmap.GetPixel(48,48).ToArgb() -ne $form.BackColor.ToArgb()){throw 'wrong pixel'}
 Write-Output 'frame-ok'
 Start-Sleep -Seconds 20`;
  const { web, run, requests } = await session(t, async (body, n) => {
    if (n === 1) return { tool: 'powershell', args: { command, purpose: 'temporary' } };
    if (n === 2) {
      await ready.promise;
      const id = JSON.stringify(body.messages).match(/Command ([a-f0-9-]+) is running/)?.[1];
      if (id) return { tool: 'stop_command', args: { id } };
    }
    return { parts: ['done'] };
  });
  const stream = web.events(AbortSignal.timeout(30000));
  await stream.next();
  const done = run(0, 'workspace-write', undefined, 35000);
  try {
    for await (const event of stream) {
      const c = event.turn?.commands?.[0];
      if (c && (c.output.includes('frame-ok') || c.state !== 'running')) break;
    }
  } finally {
    ready.resolve();
  }
  const turn = await done;
  const c = turn.commands[0];
  assert.match(c.output, /frame-ok/, JSON.stringify(c));
  assert.equal(c.state, 'cancelled');
  assert.equal(c.stopReason, 'agent');
  assert.ok(c.exitedAt);
  assert.equal(showInTaskPanel(c), false);
  assert.equal(requests.length, 3);
});

test('H3 cancelling the turn stops the approved host verification child process', {
  skip: !liveShell,
  timeout: 40000,
}, async (t) => {
  const { root, run, web, cli, chatId } = await session(t, (body, n) => {
    if (n === 1)
      return {
        tool: 'powershell',
        args: {
          command: 'node verify.cjs',
          purpose: 'temporary',
          sandbox_permissions: 'require_escalated',
          justification: '用宿主 Node 验证临时进程树的停止',
        },
      };
    const id = JSON.stringify(body.messages).match(/Command ([a-f0-9-]+) is running/)?.[1];
    if (n === 2 && id) return { tool: 'wait_commands', args: { ids: [id] } };
    return { parts: ['done'] };
  });
  writeFileSync(
    join(root, 'verify.cjs'),
    "console.log('verification-ready',process.pid);setTimeout(()=>process.exit(1),25000)",
  );
  const stream = web.events(AbortSignal.timeout(30000));
  await stream.next();
  const result = run(0, 'workspace-write', (d) => cli.decideCommand(d), 35000);
  let pid;
  for await (const event of stream) {
    if (event.turn?.status && event.turn.status !== 'running') break;
    const c = event.turn?.commands?.[0];
    const ready = c?.output.match(/verification-ready (\d+)/);
    if (!ready || !c.backgroundAt) continue;
    pid = Number(ready[1]);
    assert.equal(showInTaskPanel(c), false);
    await web.cancel(chatId, event.turn.id);
    break;
  }
  const turn = await result;
  assert.ok(pid, JSON.stringify(turn.commands));
  assert.equal(turn.commands[0].state, 'cancelled');
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('H5 T393 Web stop cancels the host build and MXC helper but CLI can still manage the preview', {
  skip:
    !liveShell ||
    process.env.CHORDWORK_TEST_LOOPBACK !== '1' ||
    !process.env.CHORDWORK_TEST_NDK_CLANG,
  timeout: 55000,
}, async (t) => {
  const compiler = process.env.CHORDWORK_TEST_NDK_CLANG;
  assert.match(compiler, /^[a-z]:\\[^'\r\n]+\\clang\.exe$/i);
  const input = '请为我启动预览，同时交叉编译 ARM64 并运行临时验证';
  const { root, run, web, cli, chatId, requests } = await session(t, (body, n) => {
    const ids = Array.from(
      JSON.stringify(body.messages).matchAll(/Command ([a-f0-9-]+) is running/g),
      (m) => m[1],
    );
    if (n === 1)
      return {
        tool: 'powershell',
        args: {
          command: 'node preview.cjs',
          purpose: 'preview',
          userRequest: '请为我启动预览',
          sandbox_permissions: 'require_escalated',
          justification: '在本机回环地址提供预览',
        },
      };
    if (n === 2) return { tool: 'wait_commands', args: { ids, mode: 'ready' } };
    if (n === 3)
      return {
        tool: 'powershell',
        args: {
          command: `& '${compiler}' --target=aarch64-linux-android24 -c sample.c -o sample.o; if ($LASTEXITCODE) {exit $LASTEXITCODE}; node postbuild.cjs`,
          background: true,
          inputs: ['sample.c', 'postbuild.cjs'],
          sandbox_permissions: 'require_escalated',
          justification: '用本机 NDK 编译并执行构建后处理',
        },
      };
    if (n === 4)
      return {
        tool: 'powershell',
        args: {
          command: 'Write-Output helper-ready; Start-Sleep -Seconds 35',
          purpose: 'temporary',
        },
      };
    if (n === 5) return { tool: 'wait_commands', args: { ids: ids.slice(1) } };
    return { parts: ['done'] };
  });
  writeFileSync(
    join(root, 'preview.cjs'),
    `
    const server=require('node:http').createServer((req,res)=>res.end('still running'));
    server.listen(0,'127.0.0.1',()=>console.log('Local: http://127.0.0.1:'+server.address().port+'/'));
    setTimeout(()=>process.exit(1),45000);
  `,
  );
  writeFileSync(join(root, 'sample.c'), 'int twice(int x){return 2*x;}');
  writeFileSync(
    join(root, 'postbuild.cjs'),
    "console.log('build-ready',process.pid);setTimeout(()=>process.exit(1),35000)",
  );
  const approvals = [];
  const stream = web.events(AbortSignal.timeout(40000));
  await stream.next();
  const result = run(
    0,
    'workspace-write',
    (d) => {
      approvals.push(d.id);
      return cli.decideCommand(d);
    },
    45000,
    input,
  );
  let pid, commands, turnId;
  for await (const e of stream) {
    if (e.type === 'turn') {
      if (e.turn.status !== 'running') break;
      commands = e.turn.commands;
      turnId = e.turn.id;
    } else if (e.type !== 'command-updated') continue;
    if (!commands?.[2]?.backgroundAt) continue;
    const [build, helper] = await Promise.all(
      commands
        .slice(1)
        .map(
          async ({ id }) =>
            (await cli.controlCommand({ chatId, turnId, id, action: 'read' })).command,
        ),
    );
    const match = build.output.match(/build-ready (\d+)/);
    if (!match || !helper.output.includes('helper-ready')) continue;
    pid = Number(match[1]);
    await web.cancel(chatId, turnId);
    break;
  }
  const turn = await result;
  assert.ok(pid, JSON.stringify(turn.commands));
  const [preview, build, helper] = turn.commands;
  assert.deepEqual(approvals, [preview.id, build.id]);
  assert.equal(turn.status, 'paused');
  assert.equal(build.state, 'cancelled');
  assert.equal(helper.state, 'cancelled');
  assert.equal(helper.execution, 'read-only');
  assert.equal(showInTaskPanel(helper), false);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.equal(readFileSync(join(root, 'sample.o')).readUInt16LE(18), 183);
  assert.equal(preview.retained, true);
  assert.equal(preview.state, 'running');
  const url = preview.preview.url;
  assert.equal(await (await fetch(url)).text(), 'still running');
  const ref = { chatId, turnId: turn.id, id: preview.id };
  await cli.controlCommand({ ...ref, action: 'stop' });
  await confirmPreviewStopped(cli, ref, url);
  assert.ok(requests.length <= 5);
});
