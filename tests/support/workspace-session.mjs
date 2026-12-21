import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { localFolders, ProjectFiles } from '@chordwork/adapters';
import { ChatClient } from '@chordwork/client';
import { createLocalServer } from '../../apps/server/dist/server.js';
import { modelServer, setupModel } from './model.mjs';
import { projectApi } from './project-api.mjs';
import { projectTemp } from './project-temp.mjs';

export function disk(t, shutdown) {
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

export async function session(t, reply, selectShell) {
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
  const { key } = await setupModel(web, mock);
  const { id: projectId } = await web.createProject({
    id: crypto.randomUUID(),
    name: 'review',
    root,
    createFolder: false,
    defaultPermission: 'workspace-write',
  });
  const chatId = crypto.randomUUID();
  async function run(
    version,
    permission,
    onWaiting,
    waitMs = 15000,
    input = 'check fixture',
    conversation = chatId,
    targetProject = projectId,
  ) {
    const id = crypto.randomUUID();
    const handled = new Set();
    for await (const e of cli.events(AbortSignal.timeout(waitMs))) {
      if (e.type === 'ready')
        await web.send({
          id,
          chatId: conversation,
          projectId: targetProject,
          version,
          permission,
          initialShell: version === 0 ? 'powershell' : undefined,
          modelKey: key,
          input,
        });
      if (e.type !== 'turn' || e.turn.id !== id) continue;
      for (const command of e.turn.commands ?? []) {
        if (command.state !== 'waiting' || handled.has(command.id)) continue;
        handled.add(command.id);
        assert.ok(onWaiting);
        await onWaiting({ chatId: conversation, turnId: id, id: command.id, allow: true });
      }
      if (e.turn.status !== 'running') return e.turn;
    }
    assert.fail('missing terminal event');
  }
  async function terminal(url = '') {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const port = String(server.address().port);
    writeFileSync(join(home, `cli-${port}.token`), api.cliToken);
    await promisify(execFile)(process.execPath, ['tests/support/task-terminal.mjs', chatId, url], {
      windowsHide: true,
      timeout: 30000,
      env: { ...process.env, CHORDWORK_HOME: home, CHORDWORK_PORT: port },
    });
  }
  return { terminal, origin, root, cli, web, chatId, projectId, run, requests: mock.requests };
}
