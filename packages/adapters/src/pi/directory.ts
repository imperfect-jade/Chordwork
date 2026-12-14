import { basename, resolve } from 'node:path';
import type { TaskWorkspace, ToolEvent } from '@chordwork/core';
import {
  type AgentToolResult,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  defineTool,
  type FindToolInput,
  type GrepToolInput,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { safeText } from '../sensitive.js';
import { nativeSearch } from './search.js';

export type Invoke = <T extends AgentToolResult<unknown>>(
  id: string,
  action: ToolEvent['action'],
  signal: AbortSignal | undefined,
  run: (
    signal: AbortSignal,
    report: (summary: NonNullable<ToolEvent['search']>) => void,
  ) => Promise<T>,
  name?: string,
) => Promise<T>;

const offset = Type.Optional(
  Type.Integer({ minimum: 0, description: 'Zero-based result offset.' }),
);
const directoryPath = Type.Optional(
  Type.String({
    maxLength: 4096,
    description: 'Project-relative directory using / separators. Omit for the project root.',
  }),
);
export function directoryTools(
  cwd: string,
  source: TaskWorkspace,
  invoke: Invoke,
): ToolDefinition[] {
  function folder(path?: string) {
    return !path || path === '.' ? '' : path;
  }
  const ls = createLsToolDefinition(cwd);
  const list = defineTool({
    ...ls,
    description:
      'List a project directory. Entries are relative to the listed folder. Use offset to continue.',
    parameters: Type.Object({
      path: directoryPath,
      offset,
      limit: Type.Optional(
        Type.Integer({ minimum: 1, description: 'Maximum entries. Default 50.' }),
      ),
    }),
    execute: (id, { path, offset = 0, limit }, signal, update, ctx) =>
      invoke(
        id,
        'list',
        signal,
        async (signal) => {
          const root = folder(path);
          const dirs = new Set<string>();
          const listing = await source.list(root);
          const names = listing.entries.map((entry) => {
            const name = basename(entry.path);
            if (entry.directory) dirs.add(name);
            return name;
          });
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
          const result = await tool.execute(
            id,
            { path: '.', limit: limit ?? 50 },
            signal,
            update,
            ctx,
          );
          const block = result.content[0];
          if (block?.type === 'text') await safeText(block.text);
          if (listing.skipped && block?.type === 'text')
            block.text += '\n\n[Some entries were excluded by workspace policy.]';
          return result;
        },
        folder(path),
      ),
  });
  const find = createFindToolDefinition(cwd);
  const grep = createGrepToolDefinition(cwd);
  async function search(
    tool: 'find' | 'grep',
    args: FindToolInput | GrepToolInput,
    signal: AbortSignal,
    report: (summary: NonNullable<ToolEvent['search']>) => void,
  ) {
    const target = source.searchTarget(folder(args.path), tool === 'grep');
    const { result, data } = await nativeSearch(target, tool, args, signal);
    report({ tool, filtered: data.skipped > 0, truncated: !!data.truncated });
    return result;
  }
  const scopedFind = defineTool({
    ...find,
    parameters: Type.Object({ ...find.parameters.properties, path: directoryPath }),
    execute: (id, args, signal) =>
      invoke(
        id,
        'search',
        signal,
        (signal, report) => search('find', args, signal, report),
        folder(args.path),
      ),
  });
  const scopedGrep = defineTool({
    ...grep,
    parameters: Type.Object({
      ...grep.parameters.properties,
      path: Type.Optional(
        Type.String({
          maxLength: 4096,
          description:
            'Project-relative directory or file using / separators. Omit for the project root.',
        }),
      ),
    }),
    execute: (id, args, signal) =>
      invoke(
        id,
        'search',
        signal,
        (signal, report) => search('grep', args, signal, report),
        folder(args.path),
      ),
  });
  return [list, scopedFind, scopedGrep];
}
