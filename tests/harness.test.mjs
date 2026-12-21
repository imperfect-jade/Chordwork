import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ChatStore } from '@chordwork/adapters';
import { Conversations } from '@chordwork/core';

const options = { signal: new AbortController().signal, onData() {} };
const host = { sandbox_permissions: 'require_escalated', justification: '需要宿主工具链' };

async function fixture(t, offline = true) {
  const store = new ChatStore(':memory:');
  const projectId = crypto.randomUUID();
  store.findProject = () => ({ id: projectId, defaultPermission: 'workspace-write' });
  const ready = Promise.withResolvers();
  const done = Promise.withResolvers();
  const events = [];
  const model = { key: 'a'.repeat(32), name: 'test', endpoint: 'http://127.0.0.1' };
  const engine = new Conversations(
    store,
    async (_key, _history, _discussion, task) => ({
      run() {
        ready.resolve(task.workspace);
        return done.promise;
      },
      async cancel() {
        done.resolve({ status: 'cancelled' });
      },
      async close() {},
    }),
    () => {},
    () => ({
      files: { checkAvailable: () => '/fixture' },
      async selectShell(_mode, _signal, outside) {
        events.push(outside ? 'host' : 'sandbox');
        if (!offline && !outside) return { notice: 'MXC unavailable' };
        return {
          kind: 'bash',
          backgroundCommands: !outside,
          prepareCommand({ command }, execution) {
            events.push([command, execution]);
            return {
              cwd: '/fixture',
              shell: { kind: 'bash', path: '/bin/bash' },
              host: execution === 'escalated',
              async run({ onStarted, signal }) {
                events.push('start');
                onStarted();
                if (command === 'preview') {
                  await new Promise((resolve) =>
                    signal.addEventListener('abort', resolve, { once: true }),
                  );
                  return { state: 'cancelled' };
                }
                return { state: 'exited', exitCode: 0 };
              },
            };
          },
        };
      },
    }),
  );
  t.after(async () => {
    await engine.close();
    store.close();
  });
  const turn = engine.send(
    {
      id: crypto.randomUUID(),
      chatId: crypto.randomUUID(),
      projectId,
      input: 'preview',
      permission: 'workspace-write',
      modelKey: model.key,
      version: 0,
    },
    model,
  );
  const workspace = await ready.promise;
  return { engine, turn, events, workspace };
}

test('H0 MXC preflight failure hides the host request path', async (t) => {
  const { workspace, turn, events } = await fixture(t, false);
  assert.equal(turn.shellNotice, 'MXC unavailable');
  assert.equal(workspace.command, undefined);
  assert.deepEqual(events, ['sandbox']);
});

test('H0 finite host build is rejected before preparation or approval', async (t) => {
  const { workspace, turn, events } = await fixture(t);
  await assert.rejects(
    workspace.command({ ...host, command: 'build', background: true }, options),
    { status: 409, message: '当前权限不支持此后台执行方式' },
  );
  assert.deepEqual(events, ['sandbox']);
  assert.equal(turn.commands?.length ?? 0, 0);
});

test('H0 active preview blocks an independent writable command before preparation', async (t) => {
  const { workspace, turn, events, engine } = await fixture(t);
  await workspace.command(
    { command: 'preview', purpose: 'preview', userRequest: 'preview', background: true },
    options,
  );
  try {
    assert.equal(turn.commands[0].state, 'running');
    await assert.rejects(workspace.command({ command: 'npm test' }, options), {
      status: 409,
      message: /后台命令仍在运行/,
    });
    assert.deepEqual(events, ['sandbox', ['preview', 'read-only'], 'start']);
    assert.equal(turn.commands.length, 1);
  } finally {
    engine.controlCommand({
      chatId: turn.chatId,
      turnId: turn.id,
      id: turn.commands[0].id,
      action: 'stop',
    });
  }
});

test('H0 Git porcelain alone misses a second edit to an already dirty staged path', (t) => {
  const cwd = mkdtempSync(join(process.cwd(), '.cw-git-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd });
  const path = join(cwd, 'file.txt');
  git('init', '-q');
  writeFileSync(path, 'base');
  git('add', 'file.txt');
  const sample = (text) => {
    writeFileSync(path, text);
    return {
      status: git('status', '--porcelain=v2', '-z'),
      diff: git('diff', '--no-ext-diff', '--no-textconv'),
    };
  };
  const before = sample('first');
  const after = sample('other');
  assert.deepEqual(before.status, after.status);
  assert.notDeepEqual(before.diff, after.diff);
});
