import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { Readable, Writable } from 'node:stream';
import test from 'node:test';
import { configureContainerUi, offlineMxcRequest } from '../packages/adapters/dist/sandbox/mxc.js';
import { runMxc } from '../packages/adapters/dist/sandbox/process.js';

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
  assert.deepEqual(await runMxc(options, sdk), { state: 'cancelled' });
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
  await assert.rejects(runMxc(options, sdk), { status: 503 });
  assert.ok(events.includes('handled'));
  assert.equal(getEventListeners(options.signal, 'abort').length, 0);
});
