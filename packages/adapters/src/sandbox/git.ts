import {
  ChatError,
  type GitEntry,
  type GitQuery,
  type GitResult,
  gitQuerySchema,
} from '@chordwork/core';
import { recordedPatch } from '../patch.js';
import { containsSecret, safeText } from '../sensitive.js';
import type { ProjectFiles } from '../storage/files.js';
import { changed, fingerprint, heads, history, mergeBase } from './git-history.js';
import { type Delta, parseDiff, parseStatus } from './git-output.js';
import { type RunGit, withGit } from './git-runner.js';

const maxBytes = 40 * 1024;
const unsupported = (path: string) =>
  !path || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path) || /^\.git(\/|$)/i.test(path);
const diffArgs = [
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
  '--no-relative',
  '--find-renames',
  '--ignore-submodules=dirty',
];

function page(root: string, result: Omit<GitResult, 'version'>, query: GitQuery, full = false) {
  const { offset: _offset, version: _version, limit: _limit, ...selection } = query;
  const version = fingerprint(root, selection, result);
  const offset = query.offset ?? 0;
  if ((offset || query.version) && query.version !== version) throw changed();
  if (full) return { ...result, version };
  const rows =
    result.patch === undefined
      ? (result.branches ?? result.entries)
      : (result.patch.match(/[^\n]*\n|[^\n]+$/g) ?? []);
  if (offset > rows.length) throw new ChatError(400, 'Git 结果偏移超出范围');
  let end = offset;
  let bytes = 0;
  while (end < rows.length && end - offset < (query.limit ?? 200)) {
    const row = rows[end];
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes > maxBytes) break;
    end++;
  }
  if (end === offset && end < rows.length)
    throw new ChatError(413, 'Git 单行结果过长，无法完整展示');
  return {
    ...result,
    version,
    ...(result.patch === undefined
      ? result.branches
        ? { branches: result.branches.slice(offset, end) }
        : { entries: result.entries.slice(offset, end) }
      : { patch: rows.slice(offset, end).join('') }),
    ...(end < rows.length && { nextOffset: end }),
  };
}

export async function visible(files: ProjectFiles, path: string) {
  if (unsupported(path)) return false;
  try {
    files.gitPath(path);
  } catch (e) {
    if (e instanceof ChatError && [400, 403].includes(e.status)) return false;
    throw e;
  }
  return !(await containsSecret(path));
}

async function blob(run: RunGit, oid: string) {
  if (/^0+$/.test(oid)) return null;
  const text = await run(['cat-file', 'blob', oid]);
  if (text.includes('\0') || Buffer.byteLength(text) > 1024 * 1024)
    throw new ChatError(415, 'Git 对象为二进制或超出文本预览上限');
  return safeText(text);
}

async function patch(
  files: ProjectFiles,
  run: RunGit,
  delta: Delta,
  args: string[],
  committed: boolean,
) {
  const { entry, before, after } = delta;
  if (
    entry.lines === null ||
    entry.status === 'U' ||
    entry.modes?.some((m) => m === '160000' || m === '120000')
  )
    throw new ChatError(415, '二进制、冲突、链接和子模块只提供状态');
  const disk = committed ? null : files.readForDiff(entry.path);
  await blob(run, before);
  if (committed) await blob(run, after);
  else if (disk !== null) await safeText(disk);
  // Git sees only validated literal paths from the summary. Check raw metadata
  // again so a different delta cannot be substituted between the two calls.
  const data = await run([
    ...args,
    '--patch',
    '--full-index',
    '--',
    ...(entry.from ? [entry.from] : []),
    entry.path,
  ]);
  const split = data.indexOf('\0\0');
  if (split === -1 || (!committed && disk !== files.readForDiff(entry.path))) throw changed();
  const verified = parseDiff(data.slice(0, split + 1));
  if (verified.length !== 1 || JSON.stringify(verified[0]) !== JSON.stringify(delta))
    throw changed();
  return safeText(data.slice(split + 2));
}

export async function readStatus(run: RunGit, untracked: boolean, index?: Map<string, string>) {
  return parseStatus(
    await run([
      'status',
      '--porcelain=v2',
      '--branch',
      untracked ? '--untracked-files=all' : '--untracked-files=no',
      '--ignore-submodules=dirty',
      '-z',
    ]),
    index,
  );
}

export async function inspectGit(
  files: ProjectFiles,
  query: GitQuery,
  run: RunGit,
  warnings: string[],
  signal: AbortSignal,
  forIndex = false,
) {
  const scope = query.action === 'diff' ? query.scope : query.action;
  const path = 'path' in query ? query.path : undefined;
  if (path && !(await visible(files, path))) throw new ChatError(403, '不允许查询该路径');
  const status = await readStatus(run, scope === 'status' || scope === 'untracked');
  if (
    forIndex &&
    path &&
    status.entries.some(
      (e) => e.path === path && (e.status.includes('U') || ['AA', 'DD'].includes(e.status)),
    )
  )
    throw new ChatError(409, '文件存在合并冲突，请先处理冲突');
  async function showPatch(get: () => Promise<string>) {
    try {
      return await get();
    } catch (e) {
      if (forIndex && e instanceof ChatError && [413, 415].includes(e.status)) return undefined;
      throw e;
    }
  }
  const { branch, head } = status;
  if (branch && (unsupported(branch) || (await containsSecret(branch))))
    throw new ChatError(403, '分支名称无法安全展示');
  const root = files.checkAvailable();
  const base = { branch, head, entries: [], scope };
  const notices = () => [...new Set(warnings)];
  const shallow = files.readForDiff('.git/shallow');
  if (shallow) warnings.push('浅克隆仅包含本地可见历史');
  if (query.action === 'log') {
    const version = fingerprint(root, scope, head, branch, shallow, query.path);
    if ((query.offset || query.version) && query.version !== version) throw changed();
    const result = await history(run, query, head, warnings);
    return { ...base, ...result, version, warnings: notices() };
  }
  if (query.action === 'branches') {
    const branches = await heads(run, warnings);
    return page(root, { ...base, branches, warnings: notices() }, query);
  }
  const extra: Pick<GitResult, 'commits' | 'comparison'> = {};
  let revisions: string[] = [];
  let initial = false;
  if (query.action === 'show') {
    const { commits } = await history(run, query, head, warnings);
    const commit = commits[0];
    if (!commit) throw new ChatError(404, '未找到提交');
    if (shallow?.split(/\r?\n/).includes(commit.id))
      throw new ChatError(409, '浅克隆边界缺少父提交，无法展示完整差异');
    const from = commit.parents[(query.parent ?? 1) - 1];
    if (!from && (query.parent || commit.parents.length))
      throw new ChatError(400, '该提交没有指定的父提交');
    extra.commits = commits;
    extra.comparison = { from: from ?? null, to: commit.id };
    initial = !from;
    revisions = from ? [from, commit.id] : [commit.id];
  } else if (query.action === 'diff' && query.scope === 'branch') {
    if (!head) throw new ChatError(409, '当前分支还没有提交');
    const comparison = await mergeBase(run, query.base, head, warnings);
    extra.comparison = comparison;
    revisions = [comparison.from, head];
  }
  let snapshot: string | undefined;
  function checkSnapshot(data: unknown) {
    snapshot = fingerprint(root, branch, head, scope, extra.comparison, data);
    if ('snapshot' in query && query.snapshot && query.snapshot !== snapshot) throw changed();
  }
  let entries = status.entries;
  let body: string | undefined;
  if (files.gitPath('.gitmodules') || entries.some((e) => e.modes?.includes('160000')))
    warnings.push('子模块只比较引用，不递归读取内部修改');
  if (scope === 'untracked') {
    entries = entries.filter((e) => e.status === '??');
    checkSnapshot(entries);
    if (path) entries = entries.filter((e) => e.path === path);
    if (path && entries.length) {
      body = await showPatch(async () => {
        const text = files.readForDiff(path);
        if (text === null) throw changed();
        return recordedPatch(path, null, await safeText(text));
      });
    }
  } else if (scope !== 'status') {
    const args = [
      ...(initial ? ['diff-tree', '--no-commit-id', '-r', '--root'] : ['diff']),
      ...diffArgs,
      '--raw',
      '--no-abbrev',
      '--numstat',
      '-z',
      ...(scope === 'staged' ? ['--cached'] : scope === 'head' && head ? [head] : revisions),
    ];
    if (scope === 'head' && !head)
      throw new ChatError(409, '仓库尚无首次提交，请分别查看 staged、unstaged 和 untracked');
    const output = await run(args);
    checkSnapshot(output);
    const deltas = parseDiff(output).filter(
      ({ entry }) => !path || entry.path === path || entry.from === path,
    );
    entries = deltas.map((d) => d.entry);
    if (path && deltas.length) {
      const delta = deltas[0];
      if (!delta || deltas.length !== 1) throw new ChatError(409, '路径存在冲突，请查看 Git 状态');
      for (const name of [delta.entry.path, delta.entry.from]) {
        if (name && !(await visible(files, name))) throw new ChatError(403, '变更路径无法安全展示');
      }
      body = await showPatch(() =>
        patch(files, run, delta, args, scope === 'staged' || !!extra.comparison),
      );
    }
  }
  const allowed: GitEntry[] = [];
  for (const entry of entries) {
    signal.throwIfAborted();
    if ((await visible(files, entry.path)) && (!entry.from || (await visible(files, entry.from))))
      allowed.push(entry);
  }
  if (allowed.length !== entries.length) warnings.push('部分路径因权限、链接或敏感检查未列出');
  const result = {
    scope,
    head,
    branch,
    ...extra,
    ...(snapshot && { snapshot }),
    entries: allowed,
    warnings: notices(),
    ...(body !== undefined && { patch: body }),
  };
  return page(files.checkAvailable(), result, query, forIndex);
}

export function queryGit(files: ProjectFiles, input: GitQuery, signal: AbortSignal) {
  const parsed = gitQuerySchema.safeParse(input);
  if (!parsed.success) throw new ChatError(400, 'Git 查询参数无效');
  return withGit(
    files,
    signal,
    (run, warnings) => inspectGit(files, parsed.data, run, warnings, signal),
    parsed.data.action === 'branches' ||
      (parsed.data.action === 'diff' && parsed.data.scope === 'branch'),
  );
}
