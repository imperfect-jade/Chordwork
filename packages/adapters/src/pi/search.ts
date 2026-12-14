import { ChatError, type SearchResult, type SearchTarget } from '@chordwork/core';
import type { FindToolInput, GrepToolInput } from '@earendil-works/pi-coding-agent';
import { sandboxSearch } from '../sandbox/search.js';
import { containsSecret, safeText } from '../sensitive.js';

// Both clients and the model share the isolated SDK executors and output checks.
export async function nativeSearch(
  target: SearchTarget,
  tool: 'find' | 'grep',
  args: FindToolInput | GrepToolInput,
  signal: AbortSignal,
) {
  const { text, truncated, exclude } = await sandboxSearch(target, tool, args, signal);
  const excluded = new Set(exclude);
  const skipped = excluded.size;
  signal.throwIfAborted();
  const block = { type: 'text' as const, text };
  const result = { content: [block], details: undefined };
  const empty = tool === 'find' ? 'No files found matching pattern' : 'No matches found';
  const data: SearchResult = { hits: [], skipped, incomplete: skipped > 0 || truncated, truncated };
  const filtered = '\n\n[Incomplete search: workspace policy excluded results.]';
  if (block.text === empty) {
    block.text += ` in the searched scope. Recursive searches apply ignore rules.${skipped ? filtered : ''}`;
    return { result, data };
  }

  // Pi 1.10 returns text, not structured matches. Check the paths before
  // publishing any lines and preserve Pi's formatting, context and notices.
  const notice = truncated ? block.text.lastIndexOf('\n\n[') : -1;
  const body = notice < 0 ? block.text : block.text.slice(0, notice);
  const visible: string[] = [];
  const allowed = new Map<string, boolean>();
  for (const row of body.split('\n')) {
    // A project path cannot contain ':' but can contain '-1- '.
    const match = tool === 'grep' ? /^([^:]+)(:|-)(\d+)\2 (.*)$/s.exec(row) : undefined;
    if (tool === 'grep' && !match) throw new ChatError(502, '无法识别 Pi 搜索结果的路径');
    const directory = tool === 'find' && row.endsWith('/');
    const path = match?.[1] ?? (directory ? row.slice(0, -1) : row);
    if (excluded.has(path)) continue;
    if (!allowed.has(path)) {
      signal.throwIfAborted();
      let include = target.allows(path, directory);
      if (include && match) {
        // Scan the whole source once, including lines outside Pi's excerpts.
        try {
          include = !(await containsSecret(target.readText(path)));
        } catch (error) {
          if (!(error instanceof ChatError) || error.status >= 500) throw error;
          include = false;
        }
      }
      allowed.set(path, include);
    }
    if (!allowed.get(path)) {
      data.skipped++;
      continue;
    }
    visible.push(row);
    if (match) data.hits.push({ path, line: Number(match[3]), excerpt: match[4] ?? '' });
    else if (!directory) data.hits.push({ path });
  }
  if (data.skipped) {
    block.text =
      (visible.join('\n') || 'No visible results.') +
      (notice < 0 ? '' : block.text.slice(notice)) +
      filtered;
  }
  await safeText(block.text);
  signal.throwIfAborted();
  data.incomplete = data.truncated || data.skipped > 0;
  return { result, data };
}

export async function searchProject(
  target: SearchTarget,
  query: string,
  kind: 'path' | 'text',
  signal: AbortSignal,
) {
  if (kind === 'text')
    return (
      await nativeSearch(
        target,
        'grep',
        { pattern: query, literal: true, ignoreCase: true, limit: 200 },
        signal,
      )
    ).data;
  // Keep the Web and CLI path box literal while asking Pi to match at any depth.
  const part = query.toLowerCase().replace(/[?*[\]{},]/g, '[$&]');
  return (
    await nativeSearch(
      target,
      'find',
      { pattern: `**/{*${part}*,*${part}*/**}`, limit: 200 },
      signal,
    )
  ).data;
}
