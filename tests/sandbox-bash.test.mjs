import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { windowsToolchain } from '../packages/adapters/dist/sandbox/toolchain.js';
import { projectTemp } from './support/project-temp.mjs';

test('T248 Git Bash discovery validates the whole installation without launching candidates', {
  skip: process.platform !== 'win32',
}, (t) => {
  const root = projectTemp('cw-discovery-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  const env = process.env;
  process.env = { ...env, ProgramFiles: root, 'ProgramFiles(x86)': root };
  t.after(() => {
    process.env = env;
  });
  function install(base, layout) {
    for (const file of [
      'cmd/git.exe',
      `${layout}/bin/git.exe`,
      'bin/bash.exe',
      'usr/bin/bash.exe',
      'etc/fstab',
      'usr/bin/msys-2.0.dll',
    ]) {
      const path = join(base, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, 'fixture');
    }
    return join(base, 'cmd');
  }
  const alt = join(root, 'alternative');
  process.env.PATH = [install(project, 'mingw64'), join(root, 'WSL'), install(alt, 'ucrt64')].join(
    ';',
  );
  assert.equal(windowsToolchain(project, true).launcher, join(alt, 'bin/bash.exe'));
  const standard = join(root, 'Git');
  install(standard, 'mingw64');
  const chain = windowsToolchain(project, true);
  assert.equal(chain.launcher, join(standard, 'bin/bash.exe'));
  for (const base of [standard, alt]) rmSync(join(base, 'usr/bin/msys-2.0.dll'));
  assert.throws(() => chain.verify(), { status: 409 });
  assert.equal(windowsToolchain(project, true).launcher, undefined);
  assert.ok(windowsToolchain(project).tools.some((t) => t.name === 'git'));
});

import {
  localFolders,
  ProjectFiles,
  prepareWindowsCommand,
  projectAccess,
} from '@chordwork/adapters';
import { checkShell } from '../packages/adapters/dist/sandbox/foreground.js';

test('T282 masks known Windows, Git Bash and JSON paths and owner fields without rewriting project text', async () => {
  const { identityFilter } = await import('../packages/adapters/dist/identity.js');
  const home = 'C:\\Users\\测试 Person';
  const temp = `${home}\\AppData\\Local\\Temp`;
  const project = `${home}\\repo`;
  const mask = identityFilter(project, undefined, {
    homes: [home],
    temps: [temp, 'C:\\Users\\TEST~1\\Temp'],
    username: '测试 Person',
  });
  assert.equal(mask('HOME=/c/Users/测试 Person/AppData/Local/Temp/random'), 'HOME=<TEMP>/random');
  assert.equal(mask('C:\\Users\\TEST~1\\Temp\\test'), '<TEMP>\\test');
  assert.equal(mask(JSON.stringify(`${home}\\other`)), JSON.stringify('<HOME>\\other'));
  assert.equal(mask(`${project}\\src`), `${project}\\src`);
  assert.equal(mask(`${home}2\\a`), `${home}2\\a`);
  assert.equal(mask('测试 Person.txt'), '测试 Person.txt');
  assert.equal(mask('-rw-r--r-- 1 测试 Person None 123 file'), '-rw-r--r-- 1 <USER> None 123 file');
  assert.equal(mask('USERNAME=测试 Person\n'), 'USERNAME=<USER>\n');
});

const live = process.platform === 'win32' && process.env.CHORDWORK_TEST_MXC === '1';
test('T250–252 MXC Git Bash preserves command transport, isolated temp and exit status', {
  skip: !live,
}, async (t) => {
  const root = projectTemp('cw-bash-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = new ProjectFiles(localFolders.bind(root, false, []), ':memory:');
  const chain = windowsToolchain(root, true);
  assert.ok(chain.launcher);
  await checkShell(windowsToolchain(root), AbortSignal.timeout(15000));
  await checkShell(chain, AbortSignal.timeout(15000));
  async function run(command, timeout = 20) {
    let output = '';
    const result = await prepareWindowsCommand(files, { command, timeout }, chain).run({
      signal: AbortSignal.timeout(30000),
      onData: (s) => {
        output += s;
      },
    });
    return { output, result };
  }
  const identity = await run('printf "HOME=%s\\n" "$HOME"; printf "%s" "$HOME" >&2');
  assert.match(identity.output, /HOME=<TEMP>/);
  assert.doesNotMatch(identity.output, /chordwork-command-/);
  await Promise.all(
    ['甲', '乙'].map(async (marker) => {
      const command = `printf '%s' '${marker}' >/tmp/same && bash -c 'cat /tmp/same' | cat
node -e "if(process.env.PI_BASH_COMMAND)process.exit(2);console.log(require('fs').readFileSync(require('path').join(require('os').tmpdir(),'same'),'utf8'))"
#${'x'.repeat(7500)}
printf '%s' "$(printf '%s' '中文\\xyz')"
exit 37`;
      const { output, result } = await run(command);
      assert.equal(output.trim(), `${marker + marker}\n中文\\xyz`);
      assert.equal(result.exitCode, 37);
    }),
  );
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ scripts: { test: 'node -e "console.log(12345)"' } }),
  );
  const npm = await run('npm test');
  assert.equal(npm.result.exitCode, 0, npm.output);
  assert.match(npm.output, /12345/);
  assert.equal((await run('sleep 10', 1)).result.state, 'timed-out');
  const stop = new AbortController();
  const cancelled = await prepareWindowsCommand(
    files,
    { command: 'echo ready; sleep 10' },
    chain,
  ).run({
    signal: stop.signal,
    onData: (s) => {
      if (s.includes('ready')) stop.abort();
    },
  });
  assert.equal(cancelled.state, 'cancelled');
});

test('T249 automatic fallback checks PowerShell, explicit Bash stays disabled without an installation', {
  skip: !live,
}, async (t) => {
  const root = projectTemp('cw-shell-choice-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const key of ['ProgramFiles', 'ProgramFiles(x86)', 'PATH']) {
    const original = process.env[key];
    process.env[key] = root;
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
  const access = projectAccess(new ProjectFiles(localFolders.bind(root, false, []), ':memory:'));
  const signal = AbortSignal.timeout(20000);
  const bash = await access.selectShell('bash', signal);
  assert.equal(bash.prepareCommand, undefined);
  assert.match(bash.notice, /Git Bash/);
  const auto = await access.selectShell('auto', signal);
  assert.equal(auto.kind, 'powershell');
  assert.match(auto.notice, /Git Bash.*Windows PowerShell/);
  assert.equal(auto.prepareCommand({ command: 'Get-Location' }).shell.kind, 'powershell');
});

import { shellLabel } from '@chordwork/client';

test('T256 old command history never guesses an installation path', () => {
  assert.equal(shellLabel({}), 'PowerShell（历史记录）');
});

test('workspace shell writes ordinary files, protects metadata and denies project escape', {
  skip: !live,
}, async (t) => {
  const root = projectTemp('cw-workspace-shell-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  for (const name of ['.git', '.codex', '.agents', 'private']) {
    mkdirSync(join(project, name), { recursive: true });
    writeFileSync(join(project, name, 'data'), 'original');
  }
  writeFileSync(join(project, 'source'), 'before');
  const files = new ProjectFiles(
    localFolders.bind(project, false, []),
    join(project, 'private', 'db'),
  );
  const chain = windowsToolchain(project, true);
  assert.ok(chain.launcher);
  const command = `echo after > source && echo new > result || exit 2
if mkdir .aws; then echo unsafe;exit 4;fi
for dir in .git .codex .agents .aws private ..; do
  if echo altered > "$dir/data"; then echo "unsafe $dir"; exit 3; fi
done
echo done`;
  let changes,
    output = '';
  const opts = {
    signal: AbortSignal.timeout(20000),
    onData: (s) => {
      output += s;
    },
    onChanges: (c) => {
      changes = c;
    },
  };
  const result = await prepareWindowsCommand(files, { command }, chain, { writable: true }).run(
    opts,
  );
  assert.equal(result.exitCode, 0, output);
  assert.deepEqual(changes.files.map((f) => f.path).sort(), ['result', 'source']);
  assert.equal(
    (await prepareWindowsCommand(files, { command: 'echo nope > source' }, chain).run(opts))
      .exitCode,
    1,
  );
});
