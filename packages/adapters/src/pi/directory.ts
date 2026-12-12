import { basename, resolve } from 'node:path';
import {
  ChatError,
  type DirectoryWorkspace,
  type ToolEvent,
  type WorkspaceFile,
} from '@chordwork/core';
import {
  createFindToolDefinition,
  createLsToolDefinition,
  defineTool,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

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
  const scopedFind: typeof find = {
    ...find,
    execute: (id, args, signal, update, ctx) =>
      invoke(
        id,
        'search',
        signal,
        async (signal) => {
          const root = folder(args.path);
          if (!args.pattern || args.pattern.length > 256)
            throw new ChatError(400, '文件匹配模式须为 1 至 256 个字符');
          let incomplete = false;
          const tool = createFindToolDefinition(cwd, {
            operations: {
              exists: async () => true,
              glob: async (pattern, _path, { limit }) => {
                const result = await source.search(root, pattern, 'glob', signal, 0, limit);
                incomplete = result.incomplete && result.hits.length < limit;
                return result.hits.map(({ path }) => (root ? path.slice(root.length + 1) : path));
              },
            },
          });
          const result = await tool.execute(id, { ...args, path: '.' }, signal, update, ctx);
          if (incomplete)
            result.content.push({ type: 'text', text: 'Search incomplete. Narrow the directory.' });
          return result;
        },
        folder(args.path),
      ),
  };
  // Pi grep always passes --hidden to ripgrep. Its operations cannot filter protected files.
  const search = defineTool({
    name: 'cw_search',
    label: '搜索项目',
    description:
      'Search authorized files for a case-insensitive literal. Results use project-relative paths. Continue with next as offset. Narrow the directory if incomplete.',
    parameters: Type.Object(
      {
        query: Type.String({ minLength: 1, maxLength: 256 }),
        kind: Type.Union([Type.Literal('path'), Type.Literal('text')]),
        path: Type.Optional(Type.String({ maxLength: 4096 })),
        offset,
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
      },
      { additionalProperties: false },
    ),
    execute: (id, { path, query, kind, offset = 0, limit = 20 }, signal) =>
      invoke(
        id,
        'search',
        signal,
        async (signal) => {
          const result = await source.search(folder(path), query, kind, signal, offset, limit + 1);
          const text = JSON.stringify({
            ...result,
            hits: result.hits.slice(0, limit),
            next: result.hits.length > limit ? offset + limit : undefined,
          });
          return { content: [{ type: 'text' as const, text }], details: undefined };
        },
        folder(path),
      ),
  });
  return [list, defineTool(scopedFind), search];
}
