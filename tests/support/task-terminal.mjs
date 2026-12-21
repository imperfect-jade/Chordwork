import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';

// The Windows node-pty worker can outlive onExit. Keep it in this fixture
// process, and exit only after checking the actual interactive CLI exit code.
async function testTaskTerminal(chatId, url) {
  const pty = createRequire(import.meta.url)('node-pty');
  const term = pty.spawn(process.execPath, ['apps/cli/dist/main.js', 'chat', chatId], {
    cols: 150,
    rows: 45,
  });
  let output = '',
    exit;
  term.onData((data) => {
    output += data;
  });
  term.onExit(({ exitCode }) => {
    exit = exitCode;
  });
  async function wait(pattern, timeoutMs = 6400) {
    for (let i = 0; i * 40 < timeoutMs; i++) {
      const text = stripVTControlCharacters(output);
      if (pattern.test(text)) {
        output = '';
        return text;
      }
      if (exit !== undefined) break;
      await delay(40);
    }
    assert.fail(`Missing ${pattern}: ${stripVTControlCharacters(output).slice(-500)}`);
  }
  try {
    await wait(/› 你/);
    term.write('/tasks\r');
    assert.match(await wait(/tasks>/), /当前会话 · 1 个活动任务/);
    term.write('project\r');
    assert.match(await wait(/tasks>/), /当前项目/);
    term.write('all\r');
    assert.match(await wait(/tasks>/), /全部项目/);
    term.write('log 1\r');
    const log = await wait(/按 Enter/);
    if (url) assert.ok(log.includes(`port ${new URL(url).port}`), log);
    else assert.match(log, /private-log/);
    term.write('\r');
    await wait(/tasks>/);
    term.write('q\r');
    await wait(/› 你/);
    term.write('draft-text');
    await wait(/draft-text/);
    term.write('\x07');
    const snapshot = await wait(/tasks>/);
    if (url) assert.ok(snapshot.includes(url), snapshot);
    term.write('stop 1\r');
    // Pi waits for the Windows process tree, which can outlast a prompt refresh.
    assert.match(await wait(/tasks>/, 15000), /已取消/);
    term.write('q\r');
    await wait(/draft-text/);
    term.write('\x15/exit\r');
    for (let i = 0; i < 80 && exit === undefined; i++) await delay(40);
    assert.equal(exit, 0);
  } finally {
    if (exit === undefined) term.kill();
  }
}

await testTaskTerminal(process.argv[2], process.argv[3]);
process.exit(0);
