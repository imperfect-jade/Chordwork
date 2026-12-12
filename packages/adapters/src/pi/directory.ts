import { basename, resolve } from 'node:path';
import {
  ChatError,
  type DirectoryWorkspace,
  type ToolEvent,
  type WorkspaceFile,
} from '@chordwork/core';
import {
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  defineTool,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { nativeSearch } from './search.js';

export type Invoke = <T>(
  id: string,
  action: ToolEvent['action'],
  signal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
  name?: string,
) => Promise<T>;

const offset = Type.Optional(
  Type.Integer({ minimum: 0, description: 'Zero-based result offset.' }),
);
export function directoryTools(
  cwd: string,
  source: DirectoryWorkspace | undefined,
  files: ReadonlyMap<string, WorkspaceFile>,
  invoke: Invoke,
): ToolDefinition[] {
  function folder(path?: string) {
    return !path || path === '.' ? (source?.path ?? '') : path;
  }
  const ls = createLsToolDefinition(cwd);
  const list = defineTool({
    ...ls,
    description:
      'List the authorized folder or selected file IDs. Directory entries are relative to the listed folder. Use offset to continue.',
    parameters: Type.Object({ ...ls.parameters.properties, offset }),
    execute: (id, { path, offset = 0, limit }, signal, update, ctx) =>
      invoke(
        id,
        'list',
        signal,
        async (signal) => {
          const root = folder(path);
          if (!source && root) throw new ChatError(403, 'Access denied');
          const dirs = new Set<string>();
          const names = source
            ? (await source.list(root)).entries.map((entry) => {
                const name = basename(entry.path);
                if (entry.directory) dirs.add(name);
                return name;
              })
            : [...files.keys()];
          // Pi sorts after readdir. An offset needs the same order before slicing.
          if (offset) names.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
          const tool = createLsToolDefinition(cwd, {
            operations: {
              exists: async () => true,
              stat: async (path) => ({
                isDirectory: () => path === resolve(cwd) || dirs.has(basename(path)),
              }),
              readdir: async () => names.slice(offset),
            },
          });
          return tool.execute(id, { path: '.', limit: limit ?? 50 }, signal, update, ctx);
        },
        folder(path),
      ),
  });
  if (!source) return [list];
  const find = createFindToolDefinition(cwd);
  const grep = createGrepToolDefinition(cwd);
  const scopedFind = defineTool({
    ...find,
    execute: (id, args, signal) =>
      invoke(
        id,
        'search',
        signal,
        async (signal) => {
          const target = source.searchTarget(folder(args.path), false);
          return (await nativeSearch(target, 'find', args, signal, id)).result;
        },
        folder(args.path),
      ),
  });
  const scopedGrep = defineTool({
    ...grep,
    execute: (id, args, signal) =>
      invoke(
        id,
        'search',
        signal,
        async (signal) => {
          const target = source.searchTarget(folder(args.path), true);
          return (await nativeSearch(target, 'grep', args, signal, id)).result;
        },
        folder(args.path),
      ),
  });
  return [list, scopedFind, scopedGrep];
}
