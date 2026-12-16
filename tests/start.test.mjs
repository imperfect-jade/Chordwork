import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ChatClient } from '@chordwork/client';
import { DEFAULT_PORT } from '@chordwork/contracts';

const main = new URL('../apps/server/dist/main.js', import.meta.url);
const cli = fileURLToPath(new URL('../apps/cli/dist/main.js', import.meta.url));
const exec = promisify(execFile);
function isolated(t) {
  const root = mkdtempSync(join(tmpdir(), 'cw-start-'));
  const env = { ...process.env, CHORDWORK_HOME: root };
  for (const key of Object.keys(env)) if (/^CHORDWORK_(PORT|PI_.*)$/i.test(key)) delete env[key];
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, env };
}

test('busy default falls back to loopback, pairs via the CLI and cleans up on shutdown', {
  timeout: 20000,
}, async (t) => {
  const { root, env } = isolated(t);
  // A browser can reconnect to the default port while the real service is stopped.
  const blocker = createServer((socket) => socket.destroy());
  try {
    blocker.listen(DEFAULT_PORT, '127.0.0.1');
    await once(blocker, 'listening');
    t.after(() => blocker.close());
  } catch (error) {
    // Another local process or the OS may already have reserved the default.
    if (!['EADDRINUSE', 'EACCES'].includes(error.code)) throw error;
  }
  // Trigger the real SIGINT handler through stdin on both Windows and Unix.
  const fixture =
    "process.stdin.once('data',()=>process.emit('SIGINT'));process.stdin.unref();await import(process.argv[1])";
  const child = spawn(process.execPath, ['--input-type=module', '-e', fixture, main.href], {
    env,
    windowsHide: true,
  });
  const exited = once(child, 'exit');
  let stderr = '';
  child.stderr.on('data', (s) => {
    stderr += s;
  });
  try {
    const ready = await Promise.race([
      once(child.stdout, 'data'),
      exited.then(() => {
        throw Error(stderr);
      }),
    ]);
    const origin = ready[0].toString().match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    assert.ok(origin);
    const port = new URL(origin).port;
    assert.notEqual(Number(port), DEFAULT_PORT);
    const marker = join(root, 'server.port');
    assert.equal(readFileSync(marker, 'utf8'), port);
    const auth = join(root, `cli-${port}.token`);
    assert.ok(existsSync(auth));
    const run = (...args) => exec(process.execPath, [cli, ...args], { env, timeout: 6000 });
    const status = await run('status');
    assert.ok(status.stdout.includes(origin));
    const { stdout } = await run('pair', '--json');
    const token = await new ChatClient(origin).pair(JSON.parse(stdout).code);
    assert.deepEqual(await new ChatClient(origin, token).projects(), []);
    await assert.rejects(exec(process.execPath, [fileURLToPath(main)], { env, timeout: 5000 }), {
      code: 1,
      stderr: /已被占用.*cli -- pair/,
    });
    assert.equal(readFileSync(marker, 'utf8'), port);
    child.stdin.end('stop');
    assert.equal((await exited)[0], 0);
    assert.equal(existsSync(marker), false);
    assert.equal(existsSync(auth), false);
  } finally {
    if (child.exitCode === null) child.kill();
    await exited;
  }
});

test('an explicit busy port fails with the address and OS code, without publishing credentials', async (t) => {
  const { root, env } = isolated(t);
  const blocker = createServer();
  blocker.listen(0, '127.0.0.1');
  await once(blocker, 'listening');
  t.after(() => blocker.close());
  const port = String(blocker.address().port);
  env.CHORDWORK_PORT = port;
  await assert.rejects(exec(process.execPath, [fileURLToPath(main)], { env, timeout: 6000 }), {
    code: 1,
    stderr: new RegExp(`127[.]0[.]0[.]1:${port}.*EADDRINUSE.*CHORDWORK_PORT`),
  });
  assert.equal(existsSync(join(root, 'server.port')), false);
  assert.equal(existsSync(join(root, `cli-${port}.token`)), false);
});

test('CLI accepts only local port numbers and an explicit setting takes priority', async (t) => {
  const { root, env } = isolated(t);
  writeFileSync(join(root, 'server.port'), 'https://example.invalid');
  await assert.rejects(exec(process.execPath, [cli, 'status'], { env, timeout: 5000 }), {
    code: 1,
    stderr: /server\.port/,
  });
  env.CHORDWORK_PORT = '99999';
  await assert.rejects(exec(process.execPath, [cli, 'status'], { env, timeout: 5000 }), {
    code: 1,
    stderr: /CHORDWORK_PORT/,
  });
});
