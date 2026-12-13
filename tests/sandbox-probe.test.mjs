import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  inspectMxc,
  mxcBackend,
  offlineMxcRequest,
} from '../packages/adapters/dist/sandbox/mxc.js';
import { confirmHostLoopback } from '../packages/adapters/dist/sandbox/verify.js';

test('MXC selection stays on the documented backend and rejects a weaker Windows policy', async () => {
  assert.equal(mxcBackend('win32'), 'processcontainer');
  assert.equal(mxcBackend('linux'), 'bubblewrap');
  assert.equal(mxcBackend('darwin'), undefined);
  const alternate = {
    getPlatformSupport: () => ({
      isSupported: true,
      availableMethods: ['isolation_session', 'lxc'],
    }),
    probe: () => assert.fail('must not probe an alternate backend'),
  };
  for (const backend of ['processcontainer', 'bubblewrap']) {
    assert.deepEqual(await inspectMxc(backend, undefined, alternate), {
      status: 'backend-unavailable',
      backend,
    });
  }
  const backend = 'processcontainer';
  const request = offlineMxcRequest(
    backend,
    'fixed diagnostic',
    'synthetic project',
    {
      readonlyPaths: ['synthetic project'],
      readwritePaths: ['synthetic build'],
      deniedPaths: ['synthetic private file'],
    },
    { ALLOWED: 'synthetic' },
  );
  assert.deepEqual(request.containment, { type: backend });
  assert.deepEqual(request.network, {
    egress: { default: 'deny' },
    ingress: { default: 'deny', hostLoopback: 'deny' },
  });
  assert.deepEqual(request.environment, { ALLOWED: 'synthetic' });
  assert.equal(request.inheritDefaultEnvironment, false);
  const sdk = {
    getPlatformSupport: () => ({ isSupported: true, availableMethods: [backend] }),
    probe: (candidate) => {
      assert.equal(candidate, request);
      return { tier: 'base-container', probes: { baseContainerSupportsDenyPaths: false } };
    },
  };
  assert.deepEqual(await inspectMxc(backend, request, sdk), {
    status: 'policy-unavailable',
    backend,
  });
  sdk.probe = () => ({ tier: 'base-container', probes: { baseContainerSupportsDenyPaths: true } });
  assert.deepEqual(await inspectMxc(backend, request, sdk), { status: 'detected', backend });

  const uiRequest = {
    ...request,
    ui: { disable: false, clipboard: 'none', allowInputInjection: false },
  };
  const uiCapabilities = {
    canBlockClipboardRead: true,
    canBlockClipboardWrite: true,
    canBlockInputInjection: true,
    canBlockExternalUiObjects: true,
    canBlockGlobalUiNamespace: false,
  };
  sdk.probe = () => ({
    tier: 'base-container',
    probes: { baseContainerSupportsDenyPaths: true, uiCapabilities },
  });
  assert.deepEqual(await inspectMxc(backend, uiRequest, sdk), {
    status: 'policy-unavailable',
    backend,
  });
  uiCapabilities.canBlockGlobalUiNamespace = true;
  assert.deepEqual(await inspectMxc(backend, uiRequest, sdk), { status: 'detected', backend });
});

test('sandbox diagnostics reject arbitrary executable and project parameters', async () => {
  const entry = fileURLToPath(new URL('../apps/server/dist/sandbox-probe.js', import.meta.url));
  await assert.rejects(
    promisify(execFile)(process.execPath, [entry, '--live', 'node -v'], { timeout: 6000 }),
    (error) => error.code === 1 && error.stdout === '' && error.stderr.includes('sandbox:probe'),
  );
});

test('the host loopback control waits for the listener to reply', async (t) => {
  const connected = Promise.withResolvers();
  const server = createServer((socket) => connected.resolve(socket));
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;

  const result = confirmHostLoopback(port);
  const client = await connected.promise;
  await new Promise(setImmediate);
  const beforeReply = await Promise.race([result, Promise.resolve('still waiting')]);
  client.end('1');
  assert.equal(beforeReply, 'still waiting');
  assert.equal(await result, true);
});
