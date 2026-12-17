import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { localFolders, ProjectFiles } from '@chordwork/adapters';
import { ChatClient } from '@chordwork/client';
import { createLocalServer } from '../apps/server/dist/server.js';
import { modelServer } from './support/model.mjs';
import { projectApi } from './support/project-api.mjs';
import { projectTemp } from './support/project-temp.mjs';

function disk(t, shutdown) {
  const home = projectTemp('cw-review-');
  const root = join(home, '验收 project');
  mkdirSync(root);
  mkdirSync(join(home, 'data'));
  t.after(async () => {
    await shutdown?.();
    rmSync(home, { recursive: true, force: true });
  });
  return {
    home,
    root,
    files: new ProjectFiles(localFolders.bind(root, false, []), join(home, 'data', 'chat.sqlite')),
  };
}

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

async function session(t, reply, selectShell) {
  let close;
  const { home, root } = disk(t, () => close?.());
  const mock = await modelServer(reply);
  const api = projectApi(join(home, 'data', 'chat.sqlite'), selectShell);
  const server = createLocalServer(api);
  server.listen(0, '127.0.0.1');
  close = async () => {
    mock.close();
    server.close();
    server.closeAllConnections();
    await api.close();
  };
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const cli = new ChatClient(origin, api.cliToken);
  const web = new ChatClient(origin, await new ChatClient(origin).pair(await cli.pairingCode()));
  const { baseUrl, model, apiKey } = mock.config;
  const { key } = await web.configure({ baseUrl, model, apiKey });
  const { id: projectId } = await web.createProject({
    id: crypto.randomUUID(),
    name: 'review',
    root,
    createFolder: false,
    defaultPermission: 'workspace-write',
  });
  const chatId = crypto.randomUUID();
  async function run(version, permission, onWaiting) {
    const id = crypto.randomUUID();
    let handled = false;
    for await (const e of cli.events(AbortSignal.timeout(15000))) {
      if (e.type === 'ready')
        await web.send({
          id,
          chatId,
          projectId,
          version,
          permission,
          initialShell: version === 0 ? 'powershell' : undefined,
          modelKey: key,
          input: 'check fixture',
        });
      if (e.type !== 'turn' || e.turn.id !== id) continue;
      const command = e.turn.commands?.[0];
      if (command?.state === 'waiting' && !handled) {
        handled = true;
        assert.ok(onWaiting);
        await onWaiting({ chatId, turnId: id, id: command.id, allow: true });
      }
      if (e.turn.status !== 'running') return e.turn;
    }
    assert.fail('missing terminal event');
  }
  return { root, cli, web, chatId, projectId, run, requests: mock.requests };
}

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
