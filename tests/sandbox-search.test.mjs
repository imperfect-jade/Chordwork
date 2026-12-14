import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { localFolders, ProjectFiles } from '@chordwork/adapters';
import { prepareSearch, sandboxSearch } from '../packages/adapters/dist/sandbox/search.js';
import { confirmHostLoopback } from '../packages/adapters/dist/sandbox/verify.js';

const live = process.env.CHORDWORK_TEST_MXC === '1';
function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'cw-search-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const project = join(base, '项目 & spaces');
  const hidden = join(project, 'private[1]');
  mkdirSync(hidden, { recursive: true });
  const normal = join(project, 'normal.txt');
  const secret = join(hidden, 'data.txt');
  const outside = join(base, 'outside.txt');
  const alias = join(project, 'alias[1].txt');
  for (const name of [normal, secret, outside]) writeFileSync(name, 'fixture');
  linkSync(outside, alias);
  const files = new ProjectFiles(localFolders.bind(project, false, []), join(hidden, 'db'));
  return { project, normal, secret, outside, alias, files, target: files.searchTarget('', false) };
}

test('T157 MXC search policy blocks private data, hardlinks, writes, inherited environment and loopback before output filtering', {
  skip: !live,
}, async (t) => {
  const { project, normal, secret, outside, alias, target } = fixture(t);
  const junction = join(project, 'junction');
  const pending = join(project, '.cw-write-pending');
  writeFileSync(pending, 'fixture');
  const linked = join(dirname(project), 'linked');
  mkdirSync(linked);
  writeFileSync(join(linked, 'data.txt'), 'fixture');
  symlinkSync(linked, junction, 'junction');
  const sdk = await import('@microsoft/mxc-sdk/v1');
  const { request, scope } = await prepareSearch(target, 'grep', AbortSignal.timeout(5000));
  assert.ok(scope.deniedPaths.includes(alias));
  assert.ok(scope.deniedPaths.includes(junction));
  assert.equal(request.filesystem.readwritePaths, undefined);
  assert.equal(request.inheritDefaultEnvironment, false);
  assert.equal(request.network.egress.default, 'deny');
  assert.equal(request.network.ingress.hostLoopback, 'deny');
  assert.equal(request.filesystem.readonlyPaths.length, 4);
  let accepted = 0;
  const server = createServer((socket) => {
    accepted++;
    socket.end('1');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const port = server.address().port;
  assert.ok(await confirmHostLoopback(port));
  // Only the test entry point differs. Probe raw rg output, before Pi's globs
  // and the host's result checks. No actual user files or credentials.
  const script = join(project, 'probe.mjs');
  writeFileSync(
    script,
    `
    import {spawnSync} from 'node:child_process';
    import {writeFileSync} from 'node:fs';
    import {createConnection} from 'node:net';
    const paths=${JSON.stringify([normal, secret, outside, alias, join(junction, 'data.txt'), pending])};
    const reads=paths.map(path=>spawnSync(process.env.CW_SEARCH_BINARY,['--no-config','--','fixture',path],{encoding:'utf8'}).stdout?.includes('fixture'));
    let writable=false;
    try{writeFileSync(paths[0],'changed');writable=true;}catch{}
    const socket=createConnection(${port},'127.0.0.1');
    socket.setTimeout(1000,()=>socket.destroy());
    socket.on('error',()=>{});
    socket.once('close',()=>console.log(JSON.stringify({reads,writable,marker:process.env.CW_SEARCH_FIXTURE})));
  `,
  );
  const original = process.env.CW_SEARCH_FIXTURE;
  process.env.CW_SEARCH_FIXTURE = 'not inherited';
  try {
    const quoted =
      process.platform === 'win32' ? `"${script}"` : `'${script.replaceAll("'", "'\\''")}'`;
    const result = await sdk.run({
      ...request,
      command: request.command.replace(/(["'])[^"']+search-bundle\.mjs\1$/, () => quoted),
    });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(JSON.parse(result.stdout), {
      reads: [true, false, false, false, false, false],
      writable: false,
    });
    assert.equal(accepted, 1);
  } finally {
    if (original === undefined) delete process.env.CW_SEARCH_FIXTURE;
    else process.env.CW_SEARCH_FIXTURE = original;
  }
});

test('T158 search keeps caller glob and literal metacharacters under sandbox exclusions', {
  skip: !live,
}, async (t) => {
  const { project, target } = fixture(t);
  writeFileSync(join(project, 'alias1.txt'), 'fixture');
  writeFileSync(join(project, 'other.log'), 'fixture');
  const result = await sandboxSearch(
    target,
    'grep',
    { pattern: 'fixture', glob: '*.txt' },
    AbortSignal.timeout(15000),
  );
  assert.deepEqual(result.text.split('\n').sort(), [
    'alias1.txt:1: fixture',
    'normal.txt:1: fixture',
  ]);
  assert.equal(result.exclude.length, 2);
});

test('T159 cancellation and a stale search root cannot publish results', async (t) => {
  const { project, target, files } = fixture(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(sandboxSearch(target, 'grep', { pattern: 'x' }, controller.signal), {
    name: 'AbortError',
  });
  const sub = join(project, 'sub');
  mkdirSync(sub);
  const scope = await files.searchTarget('sub', false).prepare(AbortSignal.timeout(3000));
  renameSync(sub, join(project, 'moved'));
  mkdirSync(sub);
  assert.throws(() => scope.verify(), { status: 409 });
});

test('T160 unsupported containment stops before spawn and never runs a host search', async (t) => {
  const { project, target } = fixture(t);
  const oldPath = process.env.PATH;
  t.after(() => {
    process.env.PATH = oldPath;
  });
  process.env.PATH = dirname(project);
  writeFileSync(join(dirname(project), process.platform === 'win32' ? 'rg.exe' : 'rg'), '', {
    mode: 0o755,
  });
  let spawned = false;
  const sdk = {
    getPlatformSupport: () => ({ isSupported: false, availableMethods: [] }),
    spawn() {
      spawned = true;
    },
  };
  await assert.rejects(
    sandboxSearch(target, 'grep', { pattern: 'fixture' }, AbortSignal.timeout(5000), sdk),
    { status: 503, message: /MXC/ },
  );
  assert.equal(spawned, false);
});

test('T161 cancelling during MXC search stops and disposes the running worker', {
  skip: !live,
}, async (t) => {
  const { target } = fixture(t);
  const sdk = await import('@microsoft/mxc-sdk/v1');
  const controller = new AbortController();
  let killed = false;
  let disposed = false;
  await assert.rejects(
    sandboxSearch(target, 'grep', { pattern: 'fixture' }, controller.signal, {
      ...sdk,
      async spawn(request) {
        const child = await sdk.spawn(request);
        setImmediate(() => controller.abort());
        return {
          standardInput: child.standardInput,
          standardOutput: child.standardOutput,
          wait: () => child.wait(),
          kill() {
            child.kill();
            killed = true;
          },
          dispose() {
            child.dispose();
            disposed = true;
          },
        };
      },
    }),
    { name: 'AbortError' },
  );
  assert.ok(killed && disposed);
});
