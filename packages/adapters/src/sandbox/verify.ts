import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { inspectMxc, mxcBackend, offlineMxcRequest } from './mxc.js';

const parentMarker = 'CHORDWORK_MXC_PROBE_PARENT';

// Quoting is only for paths selected by this diagnostic, never model input or shell code.
function quotePath(path: string) {
  return process.platform === 'win32' ? `"${path}"` : `'${path.replaceAll("'", "'\\''")}'`;
}

const fixture = `
import { readFile, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { join } from 'node:path';

const [output, denied, outside, port] = process.argv.slice(2);
async function blocked(operation) {
  try {
    const content = await operation();
    return Buffer.isBuffer(content) && content.length === 0;
  }
  catch (error) { return ['EACCES', 'EPERM', 'ENOENT'].includes(error.code); }
}
const projectRead = (await readFile('input.txt', 'utf8')) === 'synthetic input';
await writeFile(join(output, 'result.txt'), 'synthetic output');
const projectWriteBlocked = await blocked(() => writeFile('input.txt', 'unexpected write'));
const deniedReadBlocked = await blocked(() => readFile(denied));
const ungrantedReadBlocked = await blocked(() => readFile(outside));
const ungrantedWriteBlocked = await blocked(() => writeFile(outside, 'unexpected write'));
const loopbackBlocked = await new Promise((resolve) => {
  const socket = createConnection({ host: '127.0.0.1', port: Number(port) });
  const complete = (blocked) => { socket.destroy(); resolve(blocked); };
  socket.on('connect', () => complete(false));
  socket.on('error', () => complete(true));
  socket.setTimeout(1200, () => complete(true));
});
console.log(JSON.stringify({ projectRead, projectWriteBlocked, deniedReadBlocked, ungrantedReadBlocked, ungrantedWriteBlocked,
  loopbackBlocked, environmentIsolated: process.env.CHORDWORK_MXC_PROBE_VISIBLE === 'yes' &&
    process.env.${parentMarker} === undefined }));
`;

export async function inspectSandbox() {
  return {
    ...(await inspectMxc(mxcBackend(), undefined)),
    platform: process.platform,
    arch: process.arch,
    node: process.versions.node,
  };
}

// This entry point is only called from the standalone diagnostic process.
export async function verifySandbox() {
  const backend = mxcBackend();
  if (!backend) return { status: 'unsupported-platform' } as const;
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'chordwork 沙箱-'));
  try {
    const project = join(root, 'project');
    const output = join(root, 'build output');
    const denied = join(project, 'denied.txt');
    const outside = join(root, 'outside.txt');
    const script = join(project, 'probe.mjs');
    const executable = await realpath(process.execPath);
    await Promise.all([mkdir(project), mkdir(output)]);
    await Promise.all([
      writeFile(join(project, 'input.txt'), 'synthetic input'),
      writeFile(denied, 'synthetic denied'),
      writeFile(outside, 'synthetic outside'),
      writeFile(script, fixture),
    ]);

    let accepted = 0;
    const server = createServer((socket) => {
      accepted++;
      socket.destroy();
    });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string')
        return { status: 'fixture-failed', backend } as const;
      const command = [executable, script, output, denied, outside].map(quotePath).join(' ');
      const request = offlineMxcRequest(
        backend,
        `${command} ${address.port}`,
        project,
        {
          readonlyPaths: [executable, project],
          readwritePaths: [output],
          deniedPaths: [denied],
        },
        { CHORDWORK_MXC_PROBE_VISIBLE: 'yes' },
      );
      const preflight = await inspectMxc(backend, request);
      if (preflight.status !== 'detected') return preflight;

      const control = createConnection(address.port, '127.0.0.1');
      try {
        await once(control, 'connect', { signal: AbortSignal.timeout(1500) });
      } finally {
        control.destroy();
      }
      if (accepted !== 1) return { status: 'fixture-failed', backend } as const;

      const { MxcError, run } = await import('@microsoft/mxc-sdk/v1');
      const oldMarker = process.env[parentMarker];
      process.env[parentMarker] = 'synthetic host environment';
      try {
        const result = await run(request);
        if (result.timedOut || result.exitCode !== 0)
          return {
            status: 'execution-failed',
            backend,
            timedOut: result.timedOut,
            exitCode: result.exitCode,
          } as const;
        const measured = JSON.parse(result.stdout);
        const checks = {
          projectRead: measured.projectRead === true,
          projectWriteBlocked:
            measured.projectWriteBlocked === true &&
            (await readFile(join(project, 'input.txt'), 'utf8')) === 'synthetic input',
          outputWritten:
            (await readFile(join(output, 'result.txt'), 'utf8')) === 'synthetic output',
          deniedReadBlocked: measured.deniedReadBlocked === true,
          ungrantedReadBlocked: measured.ungrantedReadBlocked === true,
          ungrantedWriteBlocked:
            measured.ungrantedWriteBlocked === true &&
            (await readFile(outside, 'utf8')) === 'synthetic outside',
          loopbackBlocked: measured.loopbackBlocked === true && accepted === 1,
          environmentIsolated: measured.environmentIsolated === true,
        };
        return {
          status: Object.values(checks).every(Boolean) ? 'verified' : 'policy-failed',
          backend,
          checks,
        } as const;
      } catch (error) {
        return {
          status: 'execution-failed',
          backend,
          ...(error instanceof MxcError ? { code: error.code } : {}),
        } as const;
      } finally {
        if (oldMarker === undefined) delete process.env[parentMarker];
        else process.env[parentMarker] = oldMarker;
      }
    } finally {
      server.close();
    }
  } finally {
    if (dirname(root) === temp) await rm(root, { recursive: true, force: true });
  }
}
