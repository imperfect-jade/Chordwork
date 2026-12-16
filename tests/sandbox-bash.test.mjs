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
      layout + '/bin/git.exe',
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
