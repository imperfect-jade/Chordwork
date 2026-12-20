import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { localFolders, ProjectFiles, prepareWindowsCommand } from '@chordwork/adapters';
import { configureContainerUi, offlineMxcRequest } from '../packages/adapters/dist/sandbox/mxc.js';
import { runMxc } from '../packages/adapters/dist/sandbox/process.js';
import { projectTemp } from './support/project-temp.mjs';

for (const mode of ['offline', 'loopback', 'filtered', 'vite']) {
  test(`B7 T136 Windows ${mode} preview reachability`, {
    skip:
      process.platform !== 'win32' ||
      process.env.CHORDWORK_TEST_MXC !== '1' ||
      (mode !== 'offline' && process.env.CHORDWORK_TEST_LOOPBACK !== '1'),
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
    const vite = mode === 'vite';
    if (vite) {
      writeFileSync(
        join(root, 'index.html'),
        `<title>${nonce}</title><script type="module" src="/main.js"></script>`,
      );
      writeFileSync(
        join(root, 'main.js'),
        "document.body.textContent='first';if(import.meta.hot)import.meta.hot.accept();",
      );
      writeFileSync(
        join(root, 'serve.cjs'),
        `
      setTimeout(()=>process.exit(1),30000);
      (async()=>{
        const {createServer}=await import('${pathToFileURL(resolve('node_modules/vite/dist/node/index.js')).href}');
        const server=await createServer({configFile:false,envFile:false,base:'/app/',cacheDir:process.env.LOCALAPPDATA,server:{host:'127.0.0.1',port:${control.address().port},watch:{usePolling:true}}});
        await server.listen();
        const url='http://127.0.0.1:'+server.httpServer.address().port+'/app/';
        const host=await fetch('${controlUrl}',{signal:AbortSignal.timeout(1800)}).then(()=>'accessible').catch(()=>'blocked');
        const body=await fetch(url).then(r=>r.text());
        console.log('control',host,'self',body.includes('${nonce}')?'${nonce}':'wrong',url);
      })();
      `,
      );
    }
    const stop = new AbortController();
    const ready = Promise.withResolvers();
    let output = '';
    async function launch(script, signal, onData) {
      if (mode === 'offline')
        return prepareWindowsCommand(files, { command: `node ${script}` }).run({ signal, onData });
      const tmp = join(home, crypto.randomUUID());
      mkdirSync(tmp);
      const request = offlineMxcRequest(
        'processcontainer',
        `"${process.execPath}" ${script}`,
        root,
        {
          readonlyPaths: [root, process.execPath, ...(vite ? [resolve('node_modules')] : [])],
          readwritePaths: [tmp],
        },
        { SYSTEMROOT: process.env.SYSTEMROOT, TEMP: tmp, TMP: tmp, LOCALAPPDATA: tmp },
      );
      configureContainerUi(request);
      request.timeoutMs = 32000;
      request.network.ingress.hostLoopback = 'allow';
      if (mode === 'filtered')
        request.network.egress.deny = [
          {
            to: [{ cidr: '127.0.0.1/32' }],
            ports: [{ protocol: 'tcp', port: control.address().port }],
          },
        ];
      async function consume(stream) {
        for await (const text of stream) onData(text);
      }
      return runMxc({
        request,
        signal,
        verify() {
          files.checkAvailable();
        },
        stdout: consume,
        stderr: consume,
      });
    }
    const running = launch('serve.cjs', stop.signal, (text) => {
      output += text;
      const url = output.match(/http:\/\/127\.0\.0\.1:\d+\/app\//)?.[0];
      if (url) ready.resolve(url);
    });
    try {
      const url = await Promise.race([ready.promise, running.then(() => assert.fail(output))]);
      assert.ok(output.includes(`self ${nonce}`), output);
      assert.notEqual(new URL(url).port, String(control.address().port));
      const reached = hits > 1;
      const host = await fetch(url, { signal: AbortSignal.timeout(1800), redirect: 'manual' })
        .then((r) => r.text())
        .catch(() => null);
      let peer = '';
      const other = await launch(`peer.cjs ${url}`, AbortSignal.timeout(10000), (text) => {
        peer += text;
      });
      assert.equal(other.exitCode, 0, peer);
      const { chromium } = createRequire(import.meta.url)('playwright');
      const browser = await chromium.launch({
        channel: process.env.CHORDWORK_BROWSER_CHANNEL,
        headless: true,
      });
      try {
        const page = await browser.newPage();
        assert.equal(await (await page.goto(controlUrl)).text(), controlBody);
        assert.equal(hits, reached ? 3 : 2);
        if (vite)
          page.on('websocket', (socket) =>
            socket.on('framereceived', (frame) => {
              if (String(frame.payload).includes('"connected"'))
                void page
                  .evaluate(() => {
                    window.hmrConnected = true;
                  })
                  .catch(() => {});
            }),
          );
        const browserOk = await page
          .goto(url, { timeout: 4500 })
          .then((r) => r.text())
          .then((body) => body.includes(nonce))
          .catch(() => false);
        t.diagnostic(
          JSON.stringify({
            mode,
            control: reached,
            host: !!host?.includes(nonce),
            peer: peer.includes(nonce),
            browserOk,
          }),
        );
        if (vite) {
          await page.waitForFunction(() => document.body.textContent === 'first', null, {
            timeout: 5000,
          });
          await page.waitForFunction(() => !!window.hmrConnected, null, { timeout: 5000 });
          await page.evaluate(() => {
            window.marker = true;
          });
          writeFileSync(
            join(root, 'main.js'),
            "document.body.textContent='second';if(import.meta.hot)import.meta.hot.accept();",
          );
          await page.waitForFunction(() => document.body.textContent === 'second', null, {
            timeout: 5000,
          });
          assert.equal(await page.evaluate(() => window.marker), true, 'unexpected page reload');
          assert.equal(await (await fetch(controlUrl)).text(), controlBody);
        }
        if (mode === 'offline') {
          assert.equal(reached, false);
          assert.equal(host === nonce, false);
          assert.equal(peer.trim(), 'blocked');
          assert.equal(browserOk, false);
        } else {
          assert.ok(host?.includes(nonce));
          assert.ok(peer.includes(nonce));
          assert.equal(browserOk, true);
          assert.equal(reached, true);
        }
      } finally {
        await browser.close();
      }
    } finally {
      stop.abort();
      const outcome = await running;
      assert.equal(outcome.state, 'cancelled', output);
    }
  });
}
