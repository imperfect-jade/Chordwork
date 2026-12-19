import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createAgentSession,
  createBashToolDefinition,
  createLocalBashOperations,
  createLocalPowerShellOperations,
  createPowerShellToolDefinition,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { connect } from '../packages/adapters/dist/pi/connection.js';
import { resources } from '../packages/adapters/dist/pi/resources.js';
import { modelServer } from './support/model.mjs';
import { projectTemp } from './support/project-temp.mjs';

const windows = process.platform === 'win32';
const define = windows ? createPowerShellToolDefinition : createBashToolDefinition;

test('B0 Pi Shell treats a null exit code as termination, not a running process', async () => {
  const tool = define(process.cwd(), {
    operations: { exec: async () => ({ exitCode: null }) },
    exposeSessionEnvironment: false,
  });
  await assert.rejects(
    tool.execute('probe', { command: 'fixture' }, new AbortController().signal),
    /terminated without an exit code/,
  );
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

for (const mode of ['foreground', 'abort', 'handoff', 'stop']) {
  test(`B0 T374–376 native shell single launch: ${mode}`, { timeout: 35000 }, async (t) => {
    const cwd = projectTemp('cw-background-');
    const marker = crypto.randomUUID();
    const start = join(cwd, 'starts');
    const release = join(cwd, 'release');
    const command = windows
      ? `Add-Content -Encoding ASCII starts "${marker} $PID"; Write-Output "ready"; $timer=[Diagnostics.Stopwatch]::StartNew(); while (!(Test-Path release)) { if ($timer.Elapsed.TotalSeconds -gt 18) { Write-Output "watchdog"; exit 99 }; Start-Sleep -Milliseconds 40 }; Write-Output "finished"; exit 7`
      : `echo "${marker} $$" >> starts; echo ready; SECONDS=0; while [ ! -f release ]; do if ((SECONDS >= 18)); then echo watchdog; exit 99; fi; sleep 0.04; done; echo finished; exit 7`;
    const mock = await modelServer((_, n) =>
      n === 1
        ? { tool: windows ? 'powershell' : 'bash', args: { command } }
        : { parts: ['turn ended'] },
    );
    const owner = new AbortController();
    const ready = Promise.withResolvers();
    const handoff = mode === 'handoff' || mode === 'stop';
    const local = windows ? createLocalPowerShellOperations() : createLocalBashOperations();
    let output = '',
      execution,
      settled = false,
      returned = false,
      ended = false;
    t.after(async () => {
      owner.abort();
      await execution?.catch(() => {});
      mock.close();
      rmSync(cwd, { recursive: true, force: true });
    });
    // A test-only owner holds the original Operations promise and its cancellation signal.
    function launch(signal) {
      assert.equal(execution, undefined);
      execution = local
        .exec(command, cwd, {
          timeout: 22,
          signal,
          env: Object.fromEntries(
            ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'ComSpec', 'PATHEXT']
              .filter((k) => process.env[k])
              .map((k) => [k, process.env[k]]),
          ),
          onData(data) {
            output += data.toString();
            if (output.includes('ready')) ready.resolve();
          },
        })
        .finally(() => {
          settled = true;
        });
      execution.then(() => ready.reject(Error('early exit')), ready.reject);
      return execution;
    }
    const shell = define(cwd, {
      exposeSessionEnvironment: false,
      operations: {
        async exec(_cmd, _cwd, options) {
          const result = await launch(AbortSignal.any([owner.signal, options.signal]));
          options.onData(Buffer.from(output));
          return result;
        },
      },
    });
    const tool = {
      ...shell,
      executionMode: 'sequential',
      async execute(id, args, signal, ...rest) {
        assert.equal(args.command, command);
        try {
          if (!handoff) return await shell.execute(id, args, signal, ...rest);
          launch(owner.signal);
          await ready.promise;
          return {
            content: [{ type: 'text', text: JSON.stringify({ id, state: 'running' }) }],
            details: {},
          };
        } finally {
          returned = true;
        }
      },
    };
    const connection = await connect(mock.config, () => ({
      compacting: false,
      reserve: () => true,
      usage: () => {},
    }));
    const { session } = await createAgentSession({
      ...connection,
      cwd,
      agentDir: cwd,
      sessionManager: SessionManager.inMemory(),
      settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
      resourceLoader: resources('fixture', undefined),
      tools: [tool.name],
      customTools: [tool],
    });
    let disposed = false;
    t.after(() => {
      if (!disposed) session.dispose();
    });
    await session.bindExtensions({ mode: 'rpc' });
    const run = session.prompt('run the fixture once').finally(() => {
      ended = true;
    });
    await Promise.race([
      ready.promise,
      run.then(() => {
        throw Error('no ready output');
      }),
    ]);
    const starts = readFileSync(start, 'ascii').trim().split(/\s+/);
    assert.equal(starts[0], marker);
    assert.equal(starts.length, 2);
    const pid = Number(starts[1]);
    assert.ok(pid > 0 && alive(pid));
    if (handoff) {
      await run;
      session.dispose();
      disposed = true;
      assert.ok(returned && ended);
      assert.equal(mock.requests.length, 2);
      const reply = mock.requests[1].body.messages.at(-1);
      assert.equal(reply.role, 'tool');
      assert.deepEqual(JSON.parse(reply.content), { id: reply.tool_call_id, state: 'running' });
    } else {
      await delay(100);
      assert.ok(!returned && !ended);
      assert.equal(mock.requests.length, 1);
    }
    assert.ok(!settled && alive(pid));
    if (mode === 'abort' || mode === 'stop') {
      const cancelled = assert.rejects(execution, /aborted/);
      if (mode === 'abort') await session.abort();
      else owner.abort();
      await cancelled;
      assert.doesNotMatch(output, /finished|watchdog/);
    } else {
      writeFileSync(release, 'go');
      assert.equal((await execution).exitCode, 7);
      assert.match(output, /finished/);
    }
    await run;
    assert.ok(returned && ended && settled);
    assert.equal(mock.requests.length, mode === 'abort' ? 1 : 2);
    if (mode === 'foreground')
      assert.match(JSON.stringify(mock.requests[1].body.messages), /exited with code 7/);
    for (let i = 0; i < 50 && alive(pid); i++) await delay(40);
    assert.equal(alive(pid), false);
    assert.equal(readFileSync(start, 'ascii').trim(), starts.join(' '));
    assert.equal(existsSync(release), mode === 'foreground' || mode === 'handoff');
  });
}
