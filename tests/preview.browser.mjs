import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { localFolders, ProjectFiles, prepareWindowsCommand } from '@chordwork/adapters';
import { projectTemp } from './support/project-temp.mjs';

test('B7 T136 Windows offline preview reachability', {
  skip: process.platform !== 'win32' || process.env.CHORDWORK_TEST_MXC !== '1',
  timeout: 50000,
}, async (t) => {
  const home = projectTemp('cw-preview-');
  const root = join(home, 'project');
  mkdirSync(root);
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  const files = new ProjectFiles(localFolders.bind(root, false, []), ':memory:');
  const nonce = crypto.randomUUID();
  const controlBody = crypto.randomUUID();
  let hits = 0;
  const control = createServer((req, res) => {
    if (req.url === '/control') hits++;
    res.writeHead(200, { 'Content-Type': 'text/plain' }).end(controlBody);
  });
  control.listen(0, '127.0.0.1');
  await once(control, 'listening');
  t.after(() => {
    control.close();
    control.closeAllConnections();
  });
  const controlUrl = `http://127.0.0.1:${control.address().port}/control`;
  assert.equal(await (await fetch(controlUrl)).text(), controlBody);
  writeFileSync(
    join(root, 'serve.cjs'),
    `
 const server=require('node:http').createServer((req,res)=>res.end(req.url==='/app/'?'${nonce}':'wrong'));
 server.listen(0,'127.0.0.1',async()=>{
 const url='http://127.0.0.1:'+server.address().port+'/app/';
 const host=await fetch('${controlUrl}',{signal:AbortSignal.timeout(1800)}).then(()=>'accessible').catch(()=>'blocked');
 console.log('control',host,'self',await fetch(url,{signal:AbortSignal.timeout(1800)}).then(r=>r.text()).catch(e=>'blocked'),url);
 });
 setTimeout(()=>process.exit(1),30000);
 `,
  );
  writeFileSync(
    join(root, 'peer.cjs'),
    "fetch(process.argv[2],{signal:AbortSignal.timeout(1800)}).then(r=>r.text()).then(console.log).catch(()=>console.log('blocked'))",
  );
  const stop = new AbortController();
  const ready = Promise.withResolvers();
  let output = '';
  const running = prepareWindowsCommand(files, {
    command: 'node serve.cjs',
    purpose: 'preview',
  }).run({
    signal: stop.signal,
    onData(text) {
      output += text;
      const url = output.match(/http:\/\/127\.0\.0\.1:\d+\/app\//)?.[0];
      if (url) ready.resolve(url);
    },
  });
  try {
    const url = await Promise.race([ready.promise, running.then(() => assert.fail(output))]);
    assert.ok(output.includes(`control blocked self ${nonce}`), output);
    assert.equal(hits, 1);
    const host = await fetch(url, { signal: AbortSignal.timeout(1800), redirect: 'manual' })
      .then((r) => r.text())
      .catch(() => null);
    assert.notEqual(host, nonce);
    let peer = '';
    const other = await prepareWindowsCommand(files, { command: `node peer.cjs ${url}` }).run({
      signal: AbortSignal.timeout(10000),
      onData: (text) => {
        peer += text;
      },
    });
    assert.equal(other.exitCode, 0, peer);
    assert.equal(peer.trim(), 'blocked');
    const { chromium } = createRequire(import.meta.url)('playwright');
    const browser = await chromium.launch({
      channel: process.env.CHORDWORK_BROWSER_CHANNEL,
      headless: true,
    });
    try {
      const page = await browser.newPage();
      assert.equal(await (await page.goto(controlUrl)).text(), controlBody);
      assert.equal(hits, 2);
      const browserOk = await page
        .goto(url, { timeout: 4500 })
        .then((r) => r.text())
        .then((body) => body === nonce)
        .catch(() => false);
      assert.equal(browserOk, false);
      t.diagnostic(
        'Internal HTTP succeeded. Peer, host and Edge did not reach the preview. Host control isolated.',
      );
    } finally {
      await browser.close();
    }
  } finally {
    stop.abort();
    assert.equal((await running).state, 'cancelled');
  }
});
