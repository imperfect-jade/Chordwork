import { globSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, resolve, sep } from 'node:path';
import ts from 'typescript';

const allowed = {
  '@chordwork/core': ['@chordwork/contracts'],
  '@chordwork/adapters': ['@chordwork/core'],
  '@chordwork/contracts': [],
  '@chordwork/client': ['@chordwork/contracts'],
  '@chordwork/server': ['@chordwork/contracts', '@chordwork/core', '@chordwork/adapters'],
  '@chordwork/cli': ['@chordwork/client'],
  '@chordwork/web': ['@chordwork/client'],
};

function fail(file, cause) {
  console.error(`${file}: ${cause}`);
  process.exitCode = 1;
}

for (const manifest of globSync(['apps/*/package.json', 'packages/*/package.json'])) {
  const { name, dependencies = {} } = JSON.parse(readFileSync(manifest, 'utf8'));
  const root = dirname(manifest);
  if (!Object.hasOwn(allowed, name)) {
    fail(manifest, '请为新工作区声明依赖边界');
    continue;
  }

  for (const dep of Object.keys(dependencies)) {
    if (dep.startsWith('@earendil-works/') && name !== '@chordwork/adapters') {
      fail(manifest, 'Pi SDK 依赖只能在适配器中声明');
    }
    if (dep.startsWith('@chordwork/') && !allowed[name].includes(dep)) {
      fail(manifest, `禁止依赖 ${dep}`);
    }
  }

  for (const src of globSync('src/**/*.{ts,tsx}', { cwd: root })) {
    const file = resolve(root, src);
    const { importedFiles } = ts.preProcessFile(readFileSync(file, 'utf8'), true, true);
    for (const { fileName: specifier } of importedFiles) {
      if (specifier.startsWith('.')) {
        if (!resolve(dirname(file), specifier).startsWith(resolve(root, 'src') + sep)) {
          fail(file, `跨包引用请使用公开入口 ${specifier}`);
        }
      } else if (isBuiltin(specifier)) {
        if (!['@chordwork/server', '@chordwork/cli', '@chordwork/adapters'].includes(name)) {
          fail(file, `浏览器共享代码不能依赖 ${specifier}`);
        }
      } else {
        const dep = specifier
          .split('/')
          .slice(0, specifier.startsWith('@') ? 2 : 1)
          .join('/');
        if (
          !Object.hasOwn(dependencies, dep) ||
          (dep.startsWith('@chordwork/') && dep !== specifier)
        ) {
          fail(file, `未声明依赖或使用了内部路径 ${specifier}`);
        }
      }
    }
  }
}
