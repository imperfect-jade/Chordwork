import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ChatStore, localFolders, ProjectFiles, projectAccess } from '@chordwork/adapters';
import { Conversations } from '@chordwork/core';
import { foregroundTool } from '../packages/adapters/dist/pi/foreground-tool.js';
import { projectTemp } from './support/project-temp.mjs';

const options = { signal: new AbortController().signal, onData() {} };
const host = { sandbox_permissions: 'require_escalated', justification: '需要宿主工具链' };

async function fixture(
  t,
  offline = true,
  sandboxRequired = false,
  access,
  approvalMode = 'ask',
  permission = 'workspace-write',
) {
  const store = new ChatStore(':memory:');
  const projectId = crypto.randomUUID();
  const project = {
    id: projectId,
    defaultPermission: permission,
    defaultApproval: approvalMode,
    sandboxRequired,
  };
  store.findProject = () => project;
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
      files: access?.files ?? { checkAvailable: () => '/fixture' },
      async selectShell(_mode, _signal, outside) {
        events.push(outside ? 'host' : 'sandbox');
        if (!offline && !outside) return { notice: 'MXC unavailable' };
        if (access) return access.selectShell('powershell', _signal, outside);
        return {
          kind: 'bash',
          backgroundCommands: true,
          prepareCommand({ command }, execution) {
            events.push([command, execution]);
            return {
              cwd: '/fixture',
              shell: { kind: 'bash', path: '/bin/bash' },
              host: execution === 'escalated' || execution === 'full',
              outputDirectory: execution !== 'read-only' ? '/fixture' : undefined,
              async run({ onStarted, signal, beforeStart }) {
                beforeStart?.();
                events.push('start');
                onStarted();
                if (command === 'preview' || command === 'build') {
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
      permission,
      approvalMode,
      modelKey: model.key,
      version: 0,
    },
    model,
  );
  const workspace = await ready.promise;
  return { engine, turn, events, workspace, project };
}

test('H1 mandatory isolation never probes host after MXC failure', async (t) => {
  const { workspace, turn, events } = await fixture(t, false, true);
  assert.equal(turn.shellNotice, 'MXC unavailable');
  assert.equal(workspace.command, undefined);
  assert.deepEqual(events, ['sandbox']);
});

test('H1 failed sandbox probe permits one approved real host PowerShell launch', {
  skip: process.platform !== 'win32' || process.env.CHORDWORK_TEST_MXC !== '1',
  timeout: 30000,
}, async (t) => {
  const root = projectTemp('cw-host-only-');
  const files = new ProjectFiles(localFolders.bind(root, false, []), ':memory:');
  const { workspace, turn, engine } = await fixture(t, false, false, projectAccess(files));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(workspace.hostOnly, true, turn.shellNotice);
  const file = join(root, 'starts.txt');
  const result = workspace.command(
    { ...host, command: 'Add-Content -Path starts.txt -Value start' },
    options,
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(existsSync(file), false);
  engine.decideCommand({
    chatId: turn.chatId,
    turnId: turn.id,
    id: turn.commands[0].id,
    allow: true,
  });
  assert.equal((await result).exitCode, 0, turn.commands[0].output);
  assert.equal(readFileSync(file, 'utf8').trim(), 'start');
});

for (const decision of ['allow', 'deny', 'revoke'])
  test(`H1 unavailable MXC exposes only explicit host requests: ${decision}`, async (t) => {
    const { workspace, turn, events, engine, project } = await fixture(t, false);
    assert.match(turn.shellNotice, /MXC unavailable.*单次宿主/);
    assert.equal(workspace.hostOnly, true);
    const tool = foregroundTool(
      '/fixture',
      workspace.command,
      () => true,
      workspace.shell,
      [],
      'ask',
      false,
      false,
      true,
      workspace.hostOnly,
    );
    assert.deepEqual(tool.parameters.required, ['command', 'sandbox_permissions', 'justification']);
    assert.equal(tool.parameters.properties.sandbox_permissions.const, 'require_escalated');
    const command = 'node --version';
    await assert.rejects(workspace.command({ command }, options), { status: 503 });
    await assert.rejects(workspace.command({ ...host, command, justification: '' }, options), {
      status: 400,
    });
    assert.deepEqual(events, ['sandbox', 'host']);
    const result = workspace.command({ ...host, command }, options);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(events, ['sandbox', 'host', [command, 'escalated']]);
    assert.equal(turn.commands[0].state, 'waiting');
    if (decision === 'revoke') project.sandboxRequired = true;
    engine.decideCommand({
      chatId: turn.chatId,
      turnId: turn.id,
      id: turn.commands[0].id,
      allow: decision !== 'deny',
    });
    if (decision === 'allow') assert.equal((await result).exitCode, 0);
    else await assert.rejects(result, { status: decision === 'deny' ? 403 : 409 });
    assert.equal(events.filter((e) => e === 'start').length, decision === 'allow' ? 1 : 0);
  });

for (const offline of [true, false])
  test(`H3 approved host background build starts once and cannot outlive cancellation · sandbox ${offline}`, async (t) => {
    const { workspace, turn, events, engine } = await fixture(t, offline);
    const run = workspace.command({ ...host, command: 'build', background: true }, options);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(turn.commands[0].state, 'waiting');
    assert.ok(!events.includes('start'));
    const ref = { chatId: turn.chatId, turnId: turn.id, id: turn.commands[0].id };
    engine.decideCommand({ ...ref, allow: true });
    assert.deepEqual(await run, { state: 'running', id: ref.id });
    assert.equal(turn.commands[0].execution, 'escalated');
    assert.equal(events.filter((v) => v === 'start').length, 1);
    assert.throws(() => engine.controlCommand({ ...ref, action: 'retain' }), { status: 409 });
    await engine.close();
    assert.equal(turn.commands[0].state, 'cancelled');
  });

test('H3 active preview permits an independent writable command', async (t) => {
  const { workspace, turn, events, engine } = await fixture(t);
  await workspace.command(
    { command: 'preview', purpose: 'preview', userRequest: 'preview', background: true },
    options,
  );
  try {
    assert.equal(turn.commands[0].state, 'running');
    const result = await workspace.command({ command: 'npm test' }, options);
    assert.equal(result.exitCode, 0);
    assert.deepEqual(events, [
      'sandbox',
      ['preview', 'read-only'],
      'start',
      ['npm test', 'workspace-write'],
      'start',
    ]);
    assert.equal(turn.commands[0].state, 'running');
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

test('H3 read-only session cannot request a writable background sandbox', async (t) => {
  const { workspace, events } = await fixture(t, true, false, undefined, 'ask', 'read-only');
  await assert.rejects(
    workspace.command({ command: 'npm test', background: true, workspaceWrite: true }, options),
    { status: 403 },
  );
  assert.deepEqual(events, ['sandbox']);
});

test('H3 writable task does not grant authority to preview or combine with escalation', async (t) => {
  const { workspace, events } = await fixture(t);
  for (const extra of [
    { purpose: 'preview', userRequest: 'preview' },
    host,
    { artifact: 'build/output' },
    { purpose: 'temporary' },
  ]) {
    await assert.rejects(
      workspace.command(
        { command: 'npm test', workspaceWrite: true, background: true, ...extra },
        options,
      ),
      { status: 403 },
    );
  }
  assert.deepEqual(events, ['sandbox']);
});

test('H3 full access permits a quoted preview and finite host tasks without hidden sandbox work', async (t) => {
  const { workspace, turn, engine, events } = await fixture(t, true, false, undefined, 'full');
  await assert.rejects(workspace.command({ command: 'preview', purpose: 'preview' }, options), {
    status: 400,
  });
  await workspace.command(
    { command: 'preview', purpose: 'preview', userRequest: 'preview' },
    options,
  );
  await workspace.command({ command: 'build', background: true }, options);
  const [preview, build] = turn.commands;
  assert.equal(preview.approval, 'full');
  assert.ok(preview.retained);
  assert.ok(build.backgroundAt);
  assert.ok(!build.retained);
  assert.deepEqual(events, ['host', ['preview', 'full'], 'start', ['build', 'full'], 'start']);
  await engine.close();
  assert.equal(build.state, 'cancelled');
});

test('H3 manually moving a writable command preserves the process and stop handle', async (t) => {
  const { workspace, turn, engine, events } = await fixture(t);
  const result = workspace.command({ command: 'build' }, options);
  await new Promise((resolve) => setImmediate(resolve));
  const ref = { chatId: turn.chatId, turnId: turn.id, id: turn.commands[0].id };
  engine.decideCommand({ ...ref, allow: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(turn.commands[0].backgroundAt, undefined);
  engine.controlCommand({ ...ref, action: 'background' });
  assert.deepEqual(await result, { state: 'running', id: ref.id });
  engine.controlCommand({ ...ref, action: 'background' });
  assert.equal(events.filter((v) => v === 'start').length, 1);
  engine.controlCommand({ ...ref, action: 'stop' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(turn.commands[0].state, 'cancelled');
});
