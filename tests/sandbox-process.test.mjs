import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { Readable, Writable } from 'node:stream';
import test from 'node:test';
import { configureContainerUi, offlineMxcRequest } from '../packages/adapters/dist/sandbox/mxc.js';
import { runMxc, UnconfirmedExit } from '../packages/adapters/dist/sandbox/process.js';

// A synthetic MXC SDK exercises lifecycle races on every CI platform.
function fixture() {
  const controller = new AbortController();
  const events = [];
  const request = offlineMxcRequest(
    'processcontainer',
    'fixture',
    'root',
    { readonlyPaths: ['root'] },
    {},
  );
  configureContainerUi(request);
  const options = {
    request,
    signal: controller.signal,
    verify() {
      events.push('verify');
    },
  };
  const child = {
    standardInput: new Writable({
      write(data, _, done) {
        events.push(data.toString());
        done();
      },
    }),
    standardOutput: Readable.from(['result']),
    standardError: Readable.from(['diagnostic']),
    async wait() {
      events.push('wait');
      return { exitCode: 7, timedOut: false };
    },
    kill() {
      events.push('kill');
    },
    dispose() {
      events.push('dispose');
    },
  };
  const sdk = {
    getPlatformSupport() {
      events.push('discover');
      return { isSupported: true, availableMethods: ['processcontainer'] };
    },
    probe(candidate) {
      assert.equal(candidate, request);
      events.push('probe');
      return {
        tier: 'base-container',
        probes: {
          baseContainerSupportsDenyPaths: true,
          uiCapabilities: {
            canBlockClipboardRead: true,
            canBlockClipboardWrite: true,
            canBlockInputInjection: true,
            canBlockExternalUiObjects: true,
            canBlockGlobalUiNamespace: true,
          },
        },
      };
    },
    async spawn() {
      events.push('spawn');
      return child;
    },
  };
  return { controller, events, options, child, sdk };
}

test('T164 MXC reuses discovery only, verifies every request and never retries a failed start', async () => {
  const { events, options, sdk } = fixture();
  assert.deepEqual(await runMxc(options, sdk), { state: 'exited', exitCode: 7 });
  sdk.spawn = async () => {
    events.push('failed');
    throw new Error('private fixture');
  };
  await assert.rejects(runMxc(options, sdk), { status: 503, message: /^(?!.*private).*MXC/ });
  options.verify = () => {
    events.push('stale');
    throw new Error('stale');
  };
  await assert.rejects(runMxc(options, sdk), /stale/);
  sdk.probe = () => {
    events.push('denied');
    return { tier: 'unsupported' };
  };
  await assert.rejects(runMxc(options, sdk), { status: 503 });
  assert.deepEqual(events, [
    'discover',
    'probe',
    'verify',
    'spawn',
    'wait',
    'dispose',
    'probe',
    'verify',
    'failed',
    'probe',
    'stale',
    'denied',
  ]);
});

test('T165 cancellation during MXC launch sends no input, waits and releases once', async () => {
  const { controller, events, options, child, sdk } = fixture();
  options.stdin = 'must not be sent';
  sdk.spawn = async () => {
    controller.abort();
    return child;
  };
  assert.deepEqual(await runMxc(options, sdk), { state: 'cancelled', exitCode: 7 });
  assert.deepEqual(events.slice(3), ['kill', 'wait', 'dispose']);
  assert.equal(getEventListeners(options.signal, 'abort').length, 0);
});

test('T166 broken MXC pipes stop the process before releasing its handle', async () => {
  const { events, options, child, sdk } = fixture();
  const stopped = Promise.withResolvers();
  child.wait = async () => {
    events.push('wait');
    await stopped.promise;
    events.push('stopped');
    return { exitCode: 1 };
  };
  child.kill = () => {
    events.push('kill');
    stopped.resolve();
  };
  options.stdout = async () => {
    throw new Error('untrusted output');
  };
  await assert.rejects(runMxc(options, sdk), { status: 503, message: /^(?!.*untrusted).*MXC/ });
  assert.deepEqual(events.slice(3), ['spawn', 'wait', 'kill', 'stopped', 'dispose']);
  assert.equal(getEventListeners(options.signal, 'abort').length, 0);
});

test('T167 MXC termination and wait failures cannot be reported as successful cancellation', async () => {
  for (const failure of ['kill', 'wait', 'dispose']) {
    const { controller, events, options, child, sdk } = fixture();
    child.wait = async () => {
      controller.abort();
      if (failure === 'wait') throw new Error('private wait');
      return { exitCode: 0 };
    };
    child.kill = () => {
      events.push('kill');
      if (failure === 'kill') throw new Error('private kill');
    };
    if (failure === 'dispose')
      child.dispose = () => {
        events.push('dispose');
        throw new Error('private dispose');
      };
    await assert.rejects(runMxc(options, sdk), { status: 503, message: /^(?!.*private).*MXC/ });
    assert.deepEqual(events.slice(-2), ['kill', 'dispose']);
    assert.equal(getEventListeners(options.signal, 'abort').length, 0);
  }
});

test('T168 MXC waits for both output handlers even when the other stream fails', async () => {
  const { events, options, sdk } = fixture();
  options.stdin = 'input';
  options.stdout = async () => {
    throw new Error('private');
  };
  options.stderr = async (stream) => {
    for await (const part of stream) {
      await new Promise((resolve) => setImmediate(resolve));
      events.push(part);
    }
  };
  await assert.rejects(runMxc(options, sdk), { status: 503 });
  assert.ok(events.includes('input'));
  assert.deepEqual(events.slice(-2), ['diagnostic', 'dispose']);
});

test('T168 MXC wait failure cannot leave a pending output callback after the caller returns', async () => {
  const { child, events, options, sdk } = fixture();
  child.wait = async () => {
    throw new Error('private');
  };
  options.stdout = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    events.push('handled');
  };
  await assert.rejects(runMxc(options, sdk), UnconfirmedExit);
  assert.deepEqual(
    events.filter((e) => e === 'kill' || e === 'dispose'),
    ['kill', 'dispose'],
  );
  assert.ok(events.includes('handled'));
  assert.equal(getEventListeners(options.signal, 'abort').length, 0);
});

function managed(manager, overrides = {}) {
  const f = fixture();
  const ref = { chatId: crypto.randomUUID(), turnId: crypto.randomUUID(), id: crypto.randomUUID() };
  const command = {
    id: ref.id,
    state: 'running',
    execution: 'read-only',
    output: '',
    outputStart: 0,
  };
  const prepared = {
    run: ({ signal, onStarted, onData }) =>
      runMxc(
        {
          ...f.options,
          signal,
          onStarted,
          stdout: async (stream) => {
            for await (const part of stream) onData(part);
          },
        },
        f.sdk,
      ),
    ...overrides,
  };
  const run = () =>
    manager.run(ref, command, prepared, { signal: f.controller.signal, onData() {} });
  return { ...f, ref, command, run };
}

test('B2 T370 T371 T391 retained read-only commands stay independent and stop only after wait', async () => {
  const { CommandProcesses } = await import('@chordwork/core');
  const manager = new CommandProcesses();
  const a = managed(manager),
    b = managed(manager);
  const waited = Promise.withResolvers();
  const live = Promise.withResolvers();
  a.child.wait = () => {
    live.resolve();
    return waited.promise;
  };
  const done = a.run();
  await live.promise;
  assert.equal(manager.retain(a.ref, true), true);
  await assert.rejects(a.run(), { status: 409 });
  assert.equal(manager.stop({ ...a.ref, chatId: b.ref.chatId }), undefined);
  a.controller.abort();
  await manager.finishTurn(a.ref.chatId, a.ref.turnId);
  assert.equal(manager.retain(a.ref, false), false);
  assert.equal(a.command.stopRequestedAt, undefined);
  assert.equal((await b.run()).exitCode, 7);
  assert.equal(manager.retain(b.ref, true), false);
  assert.equal(manager.stop(b.ref), undefined);
  const stopped = manager.stop(a.ref);
  assert.equal(manager.stop(a.ref), stopped);
  assert.equal(a.command.stopReason, 'user');
  assert.equal(a.command.exitCode, undefined);
  assert.equal(a.command.state, 'running');
  waited.resolve({ exitCode: 9, timedOut: false });
  await stopped;
  assert.equal((await done).state, 'cancelled');
  assert.equal(a.command.exitCode, 9);
  assert.equal(a.command.output, 'result');
  assert.deepEqual(
    a.events.filter((e) => ['spawn', 'kill', 'dispose'].includes(e)),
    ['spawn', 'kill', 'dispose'],
  );
  assert.equal(manager.retain(a.ref, true), false);
  await assert.rejects(a.run(), { status: 409 });
});

test('B2 T400 T402 shutdown during spawn waits for the original handle and rejects new work', async () => {
  const { CommandProcesses } = await import('@chordwork/core');
  const manager = new CommandProcesses();
  const a = managed(manager);
  const launch = Promise.withResolvers();
  const started = Promise.withResolvers();
  a.sdk.spawn = () => {
    started.resolve();
    return launch.promise;
  };
  const done = a.run();
  await started.promise;
  const closed = manager.close();
  await assert.rejects(managed(manager).run(), { status: 409 });
  assert.equal(manager.retain(a.ref, true), false);
  assert.equal(a.command.stopReason, 'shutdown');
  launch.resolve(a.child);
  await closed;
  assert.equal((await done).state, 'cancelled');
  assert.deepEqual(a.events.slice(-3), ['kill', 'wait', 'dispose']);
  assert.equal(a.command.exitCode, 7);
});

test('B2 T402 failed wait has no exit evidence or reusable stop handle', async () => {
  const { CommandProcesses } = await import('@chordwork/core');
  const manager = new CommandProcesses();
  const a = managed(manager);
  a.child.wait = async () => {
    throw Error('failed');
  };
  await assert.rejects(a.run(), { status: 503 });
  assert.equal(a.command.exitCode, undefined);
  assert.equal(manager.stop(a.ref), undefined);
  await manager.close();
});

test('B2 T370 T371 T372 turn cleanup checks the latest retention decision and refuses host or writable retention', async () => {
  const { CommandProcesses } = await import('@chordwork/core');
  for (const scope of [{}, { host: true }, { outputDirectory: 'out' }]) {
    const manager = new CommandProcesses();
    const a = managed(manager, scope);
    const live = Promise.withResolvers();
    const exit = Promise.withResolvers();
    a.child.wait = () => {
      live.resolve();
      return exit.promise;
    };
    a.child.kill = () => exit.resolve({ exitCode: 42, timedOut: false });
    const done = a.run();
    assert.equal(manager.retain(a.ref, true), false);
    await live.promise;
    if (scope.host || scope.outputDirectory) assert.equal(manager.retain(a.ref, true), false);
    else {
      assert.equal(manager.retain(a.ref, true), true);
      assert.equal(manager.retain(a.ref, false), true);
    }
    await manager.finishTurn(a.ref.chatId, a.ref.turnId);
    assert.equal((await done).state, 'cancelled');
    assert.equal(a.command.stopReason, 'turn');
    assert.equal(a.command.exitCode, 42);
    assert.equal(manager.stop(a.ref), undefined);
    assert.equal(new CommandProcesses().stop(a.ref), undefined);
  }
});

for (const seconds of [9, 60])
  test(`B4 T376 foreground wait vs ${seconds}s execution`, async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
    const { CommandProcesses } = await import('@chordwork/core');
    const manager = new CommandProcesses();
    const { ref, command } = managed(manager);
    command.managed = true;
    const start = Promise.withResolvers();
    const finished = Promise.withResolvers();
    const controller = new AbortController();
    let launches = 0;
    const answer = manager.execute(
      ref,
      command,
      {
        async run({ onStarted, signal }) {
          launches++;
          await start.promise;
          onStarted();
          await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
          assert.equal(signal.aborted, false);
          finished.resolve();
          return seconds === 9
            ? { state: 'exited', exitCode: 7 }
            : { state: 'timed-out', exitCode: 1 };
        },
      },
      { signal: controller.signal, onData() {} },
      false,
    );
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(30000);
    assert.equal(command.backgroundAt, undefined);
    start.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(9000);
    assert.equal(command.backgroundAt, undefined);
    if (seconds === 9) {
      assert.deepEqual(await answer, { state: 'exited', exitCode: 7 });
      assert.equal(manager.background(ref), false);
    } else {
      t.mock.timers.tick(1000);
      assert.deepEqual(await answer, { state: 'running', id: ref.id });
      controller.abort();
      assert.equal(command.backgroundAt - command.startedAt, 10000);
      t.mock.timers.tick(50000);
      await finished.promise;
      await manager.waitForBackground(ref.chatId, ref.turnId);
      assert.equal(command.state, 'timed-out');
      assert.equal(command.exitedAt - command.startedAt, 60000);
    }
    assert.equal(launches, 1);
  });
