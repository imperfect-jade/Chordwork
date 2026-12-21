import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { hostPreviewProbe, previewCandidates } from '../packages/adapters/dist/sandbox/preview.js';
import { previewUrl } from '../packages/client/dist/index.js';
import { applyCommandEvent } from '../packages/core/dist/command-events.js';

test('preview candidates only nominate local HTTP paths without credentials or query strings', () => {
  assert.deepEqual(previewCandidates('Local: \x1b[36mhttp://localhost:5173/app/\x1b[0m'), [
    'http://127.0.0.1:5173/app/',
    'http://[::1]:5173/app/',
  ]);
  for (const url of [
    'https://example.org/http://localhost:123/',
    'http://127.0.0.1:123/?secret=x',
    'http://localhost:123@host/',
    'http://localhost:65536/',
    'http://0.0.0.0:123/',
    'http://localhost:123/#secret',
  ])
    assert.deepEqual(previewCandidates(url), []);
});

test('only live approved previews publish a link once and stop hides it immediately', () => {
  const command = {
    purpose: 'preview',
    state: 'running',
    execution: 'escalated',
    approval: 'user',
    retained: true,
    dispatchedAt: 1,
    backgroundAt: 2,
  };
  const event = { kind: 'ready', url: 'http://127.0.0.1:1234/', at: 3 };
  for (const override of [
    { execution: 'read-only' },
    { state: 'failed' },
    { approval: 'auto' },
    { stopReason: 'user' },
    { exitCode: 0 },
    { retained: false },
  ])
    assert.equal(applyCommandEvent({ ...command, ...override }, event), false);
  assert.ok(applyCommandEvent(command, event));
  assert.equal(previewUrl(command), event.url);
  assert.equal(applyCommandEvent(command, event), false);
  assert.ok(applyCommandEvent(command, { kind: 'stop', reason: 'user', at: 4 }));
  assert.equal(previewUrl(command), undefined);
});

test('B7c ignores an unrelated listener and checks the real child on the same run', {
  skip: process.platform !== 'win32' || process.env.CHORDWORK_TEST_LOOPBACK !== '1',
  timeout: 40000,
}, async (t) => {
  let hits = 0;
  const other = createServer((_, res) => {
    hits++;
    res.end('wrong');
  });
  other.listen(0, '127.0.0.1');
  await once(other, 'listening');
  t.after(() => other.close());
  const verified = Promise.withResolvers();
  let recheck;
  const probe = hostPreviewProbe(AbortSignal.timeout(35000), (url, check) => {
    recheck = check;
    verified.resolve(url);
  });
  await probe.run(async () => {
    const child = spawn(
      process.execPath,
      [
        '-e',
        `const s=require('node:http').createServer((req,res)=>{if(req.url==='/redirect')res.writeHead(302,{Location:'http://127.0.0.1:${other.address().port}/'});res.end('ok')});s.listen(0,'127.0.0.1',()=>console.log(s.address().port));setTimeout(()=>process.exit(),30000)`,
      ],
      { windowsHide: true },
    );
    const exit = once(child, 'exit');
    try {
      const [port] = await once(child.stdout, 'data');
      const url = `http://127.0.0.1:${String(port).trim()}/`;
      probe.output(`http://127.0.0.1:${other.address().port}/ ${url}redirect ${url}`);
      assert.equal(await Promise.race([verified.promise, exit]), url);
      assert.equal(await recheck(AbortSignal.timeout(5000)), true);
      assert.equal(hits, 0);
    } finally {
      child.kill();
      await exit;
    }
  });
  assert.equal(await recheck(AbortSignal.timeout(5000)), false);
  assert.ok(other.listening);
});
