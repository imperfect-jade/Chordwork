import type { DirectorySource, ToolEvent } from '@chordwork/core';
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

export type Invoke = (
  id: string,
  action: ToolEvent['action'],
  signal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<{ text: string } | { error: 'denied' | 'conflict' }>,
  name?: string,
) => Promise<{ content: { type: 'text'; text: string }[]; details: undefined }>;

const folder = Type.Optional(
  Type.String({
    maxLength: 4096,
    description: 'Project-relative directory. Omit to start at the authorized root.',
  }),
);
const page = {
  offset: Type.Optional(
    Type.Integer({
      minimum: 0,
      description: 'Zero-based result offset. Use next from the previous response.',
    }),
  ),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
};
const name = Type.String({
  minLength: 1,
  maxLength: 4096,
  description: 'Exact project-relative file path as returned by cw_list or cw_search.',
});
const positive = Type.Integer({ minimum: 1 });
function json(value: unknown) {
  return { text: JSON.stringify(value) };
}

function readSlice(text: string, start: number, count: number, column: number) {
  const lines = text.split('\n');
  const first = lines[start - 1];
  if (first === undefined || column > first.length + 1)
    return { error: 'outside file', total: lines.length };
  const selected = lines.slice(start - 1, start - 1 + count);
  selected[0] = first.slice(column - 1);
  const block = selected.join('\n');
  const limit = 8192;
  if (block.length > limit) {
    const boundary = block.lastIndexOf('\n', limit);
    if (boundary >= 0) {
      const part = block.slice(0, boundary);
      return {
        start,
        column,
        text: part,
        next: start + part.split('\n').length,
        total: lines.length,
      };
    }
    const end = /[\uD800-\uDBFF]/.test(block.charAt(limit - 1)) ? limit - 1 : limit;
    return {
      start,
      column,
      text: block.slice(0, end),
      next: start,
      nextColumn: column + end,
      total: lines.length,
    };
  }
  const next = start + selected.length;
  return {
    start,
    column,
    text: block,
    next: next <= lines.length ? next : undefined,
    total: lines.length,
  };
}

export function directoryTools(source: DirectorySource, invoke: Invoke): ToolDefinition[] {
  function resolve(path?: string) {
    return !path || path === '.' ? source.path : path;
  }
  return [
    defineTool({
      name: 'cw_list',
      label: '浏览目录',
      description:
        'List one directory. Returns project-relative paths, directory flags and optional next offset.',
      parameters: Type.Object({ path: folder, ...page }, { additionalProperties: false }),
      execute: (id, { path, offset = 0, limit = 50 }, signal) =>
        invoke(
          id,
          'list',
          signal,
          async () => {
            const { entries, skipped } = await source.list(resolve(path));
            const end = offset + limit;
            return json({
              entries: entries.slice(offset, end),
              skipped,
              next: end < entries.length ? end : undefined,
            });
          },
          resolve(path),
        ),
    }),
    defineTool({
      name: 'cw_search',
      label: '搜索项目',
      description:
        'Recursively find a case-insensitive literal in file paths (path) or file content (text). For incomplete scans narrow the directory or query.',
      parameters: Type.Object(
        {
          query: Type.String({ minLength: 1, maxLength: 256 }),
          kind: Type.Union([Type.Literal('path'), Type.Literal('text')]),
          path: folder,
          ...page,
        },
        { additionalProperties: false },
      ),
      execute: (id, { path, query, kind, offset = 0, limit = 20 }, signal) =>
        invoke(
          id,
          'search',
          signal,
          async (signal) => {
            const result = await source.search(
              resolve(path),
              query,
              kind,
              signal,
              offset,
              limit + 1,
            );
            const more = result.hits.length > limit;
            return json({
              ...result,
              hits: result.hits.slice(0, limit),
              next: more ? offset + limit : undefined,
            });
          },
          resolve(path),
        ),
    }),
    defineTool({
      name: 'cw_read',
      label: '分段读取',
      description:
        'Read UTF-8 text. start is a 1-based line, count defaults to 100. Continue at next (and nextColumn as column for very long lines).',
      parameters: Type.Object(
        {
          name,
          start: Type.Optional(positive),
          count: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
          column: Type.Optional(positive),
        },
        { additionalProperties: false },
      ),
      execute: (id, { name, start = 1, count = 100, column = 1 }, signal) =>
        invoke(
          id,
          'read',
          signal,
          async () => {
            const file = source.read(name);
            return json(readSlice(file.text, start, count, column));
          },
          name,
        ),
    }),
  ];
}
