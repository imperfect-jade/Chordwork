import { writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { resolve } from 'node:path';
import { rolldown } from 'rolldown';

// Ship only the SDK's search code to MXC. Do not grant the dependency tree,
// Pi profile, credentials, server code or a model runtime to the worker.
const root = resolve('packages/adapters/dist/sandbox');
const required = new Set(['core/tools/find.js', 'core/tools/grep.js', 'utils/tools-manager.js']);
const build = await rolldown({
  input: resolve(root, 'search-worker.js'),
  platform: 'node',
  treeshake: { moduleSideEffects: false },
  plugins: [
    {
      name: 'pi-search-process',
      resolveId(id, importer) {
        // Pi 1.10 uses the bare import. The adapter uses node:child_process.
        const source = importer
          ?.replaceAll('\\', '/')
          .split('/@earendil-works/pi-coding-agent/dist/')[1];
        if (id === 'child_process' && required.has(source)) {
          required.delete(source);
          return resolve(root, 'search-process.js');
        }
      },
    },
  ],
});
try {
  const { output } = await build.generate({ format: 'esm', codeSplitting: false });
  const chunk = output[0];
  if (
    output.length !== 1 ||
    required.size !== 0 ||
    chunk.type !== 'chunk' ||
    !chunk.moduleIds.includes(resolve(root, 'search-process.js')) ||
    chunk.imports.some((id) => !isBuiltin(id))
  )
    throw new Error('Unexpected Pi search subprocess or bundle dependency');
  await writeFile(resolve(root, 'search-bundle.mjs'), chunk.code);
} finally {
  await build.close();
}
