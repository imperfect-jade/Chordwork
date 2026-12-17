import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { getHealth } from '@chordwork/client';
import { localAddress, parseServiceHealth } from '@chordwork/contracts';
import { createLocalServer } from '../apps/server/dist/server.js';

const expected = { service: 'chordwork', status: 'ok', apiVersion: 1 };
const cli = fileURLToPath(new URL('../apps/cli/dist/main.js', import.meta.url));

async function start(t) {
  const server = createLocalServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return localAddress(String(server.address().port));
}

function runCli(port, ...args) {
  return promisify(execFile)(process.execPath, [cli, ...args], {
    env: { ...process.env, CHORDWORK_PORT: port },
    timeout: 5000,
  });
}

test('health contract rejects other services, malformed payloads and unsupported versions', () => {
  for (const value of [
    null,
    {},
    'ok',
    { ...expected, service: 'other' },
    { ...expected, apiVersion: 2 },
    { ...expected, status: 'error' },
  ]) {
    assert.throws(() => parseServiceHealth(value));
  }
});

test('both clients use the same loopback endpoint and versioned contract', async (t) => {
  const origin = await start(t);
  assert.deepEqual(await getHealth(origin), expected);
  const { stdout, stderr } = await runCli(new URL(origin).port, 'status', '--json');
  assert.deepEqual(JSON.parse(stdout), expected);
  assert.equal(stderr, '');
});

test('server delivers the built web client and its local scripts and styles', async (t) => {
  const origin = await start(t);
  const page = await fetch(origin);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /id="root"/);
  const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)];
  assert.ok(assets.length >= 2);
  for (const [, path] of assets) {
    const asset = await fetch(origin + path);
    assert.equal(asset.status, 200);
    assert.match(
      asset.headers.get('content-type'),
      path.endsWith('.svg') ? /image\/svg\+xml/ : /text\/(css|javascript)/,
    );
    await asset.body.cancel();
  }
});

test('local HTTP surface rejects foreign origins, invalid hosts, writes and unknown files', async (t) => {
  const origin = await start(t);
  const denied = await fetch(`${origin}/v1/health`, { headers: { Origin: 'https://example.org' } });
  assert.equal(denied.status, 403);
  const req = request(origin, { headers: { Host: 'example.org' } });
  req.end();
  const [response] = await once(req, 'response');
  response.resume();
  assert.equal(response.statusCode, 403);
  assert.equal((await fetch(`${origin}/v1/health`, { method: 'POST' })).status, 405);
  for (const path of ['/package.json', '/.env', '/assets/source.js.map', '/v1/unknown']) {
    assert.equal((await fetch(origin + path)).status, 404);
  }
});

test('CLI reports invalid arguments and connection settings without polluting stdout', async () => {
  await assert.rejects(runCli('41731', 'unknown'), { code: 2, stdout: '' });
  await assert.rejects(runCli('65536', 'status', '--json'), {
    code: 1,
    stdout: '',
    stderr: /CHORDWORK_PORT/,
  });
  for (const port of ['', '0', 'port', '80/path', '1e3', '65536'])
    assert.throws(() => localAddress(port));
});

test('provider icons are served locally with image MIME types', async (t) => {
  const origin = await start(t);
  for (const name of [
    'deepseek.ico',
    ...'bailian volcengine zhipu kimi openai claude gemini openrouter ollama lmstudio vllm'
      .split(' ')
      .map((id) => id + '.png'),
  ]) {
    const response = await fetch(new URL('/providers/' + name, origin));
    assert.equal(response.status, 200, name);
    assert.equal(
      response.headers.get('content-type'),
      name.endsWith('ico') ? 'image/x-icon' : 'image/png',
    );
    assert.ok((await response.arrayBuffer()).byteLength > 0);
  }
  assert.equal((await fetch(new URL('/providers/index.html', origin))).status, 404);
});
