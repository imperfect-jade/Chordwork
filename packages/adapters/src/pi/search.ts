import { ChatError, type SearchResult, type SearchTarget } from '@chordwork/core';
import {
  createFindTool,
  createGrepTool,
  type FindToolInput,
  type GrepToolInput,
} from '@earendil-works/pi-coding-agent';
import { containsSecret, safeText } from '../sensitive.js';

// Both clients and the model use the SDK executors. Bind "." to a verified host
// location, never the session's virtual cwd or an unvalidated model argument.
export async function nativeSearch(
  target: SearchTarget,
  tool: 'find' | 'grep',
  args: FindToolInput | GrepToolInput,
  signal: AbortSignal,
  id: string,
) {
  const native = tool === 'find' ? createFindTool(target.root) : createGrepTool(target.root);
  const result = await native
    .execute(id, { ...args, path: '.' }, signal)
    .catch((error: unknown) => {
      signal.throwIfAborted();
      const binary = tool === 'find' ? 'fd' : 'rg';
      if (error instanceof Error && error.message.includes('not available'))
        throw new ChatError(503, `Pi 找不到 ${binary}，请安装到 PATH 或 Pi 的 bin 目录`);
      throw new ChatError(400, `Pi ${tool} 搜索失败，请检查匹配表达式和目录访问权限`);
    });
  signal.throwIfAborted();
  const block = result.content[0];
  if (block?.type !== 'text') throw new ChatError(502, 'Pi 未返回搜索文本');
  const empty = tool === 'find' ? 'No files found matching pattern' : 'No matches found';
  const data: SearchResult = { hits: [], skipped: 0, incomplete: false, truncated: false };
  if (block.text === empty) {
    block.text += ' in the searched scope. Recursive searches apply ignore rules.';
    return { result, data };
  }

  // Pi 1.10 returns text, not structured matches. Check the paths before
  // publishing any lines and preserve Pi's formatting, context and notices.
  const notice = result.details ? block.text.lastIndexOf('\n\n[') : -1;
  const body = notice < 0 ? block.text : block.text.slice(0, notice);
  const visible: string[] = [];
  const allowed = new Map<string, boolean>();
  for (const row of body.split('\n')) {
    // A project path cannot contain ':' but can contain '-1- '.
    const match = tool === 'grep' ? /^([^:]+)(:|-)(\d+)\2 (.*)$/s.exec(row) : undefined;
    if (tool === 'grep' && !match) throw new ChatError(502, '无法识别 Pi 搜索结果的路径');
    const directory = tool === 'find' && row.endsWith('/');
    const path = match?.[1] ?? (directory ? row.slice(0, -1) : row);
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
      '\n\n[Incomplete search: workspace policy excluded results.]';
  }
  // Both native tools report details only when a result or line was truncated.
  data.truncated = !!result.details;
  // Pi truncation metadata can contain a copy of the original text.
  if (data.skipped) result.details = undefined;
  await safeText(block.text);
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
        'files',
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
      'files',
    )
  ).data;
}
