import { createHash } from 'node:crypto';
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
import { type Delta, parseDiff, parseStatus } from './git-output.js';
import { type RunGit, withGit } from './git-runner.js';

const maxBytes = 40 * 1024;
const changed = () => new ChatError(409, 'Git 比对内容已变化，请从第一页重新查询');
const unsupported = (path: string) =>
  !path || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path) || /^\.git(\/|$)/i.test(path);
const diffArgs = [
  'diff',
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
  '--no-relative',
  '--find-renames',
  '--ignore-submodules=dirty',
];

function page(root: string, result: Omit<GitResult, 'version'>, query: GitQuery) {
  const version = createHash('sha256')
    .update(JSON.stringify([root, query.action === 'diff' ? query.path : null, result]))
    .digest('hex')
    .slice(0, 32);
  const offset = query.offset ?? 0;
  if ((offset || query.version) && query.version !== version) throw changed();
  const rows =
    result.patch === undefined ? result.entries : (result.patch.match(/[^\n]*\n|[^\n]+$/g) ?? []);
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
      ? { entries: result.entries.slice(offset, end) }
      : { patch: rows.slice(offset, end).join('') }),
    ...(end < rows.length && { nextOffset: end }),
  };
}

async function visible(files: ProjectFiles, path: string) {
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
  staged: boolean,
) {
  const { entry, before, after } = delta;
  if (
    entry.lines === null ||
    entry.status === 'U' ||
    entry.modes?.some((m) => m === '160000' || m === '120000')
  )
    throw new ChatError(415, '二进制、冲突、链接和子模块只提供状态');
  const disk = staged ? null : files.readForDiff(entry.path);
  await blob(run, before);
  if (staged) await blob(run, after);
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
  if (split === -1 || (!staged && disk !== files.readForDiff(entry.path))) throw changed();
  const verified = parseDiff(data.slice(0, split + 1));
  if (verified.length !== 1 || JSON.stringify(verified[0]) !== JSON.stringify(delta))
    throw changed();
  return safeText(data.slice(split + 2));
}

export async function inspectGit(
  files: ProjectFiles,
  query: GitQuery,
  run: RunGit,
  warnings: string[],
  signal: AbortSignal,
) {
  const scope = query.action === 'status' ? 'status' : query.scope;
  const path = query.action === 'diff' ? query.path : undefined;
  if (path && !(await visible(files, path))) throw new ChatError(403, '不允许查询该路径');
  const status = parseStatus(
    await run([
      'status',
      '--porcelain=v2',
      '--branch',
      '--untracked-files=all',
      '--ignore-submodules=dirty',
      '-z',
    ]),
  );
  const { branch, head } = status;
  if (branch && (unsupported(branch) || (await containsSecret(branch))))
    throw new ChatError(403, '分支名称无法安全展示');
  let entries = status.entries;
  let body: string | undefined;
  if (files.gitPath('.gitmodules') || entries.some((e) => e.modes?.includes('160000')))
    warnings.push('子模块只比较引用，不递归读取内部修改');
  if (scope === 'untracked') {
    entries = entries.filter((e) => e.status === '??' && (!path || e.path === path));
    if (path && entries.length) {
      const text = files.readForDiff(path);
      if (text === null) throw changed();
      body = recordedPatch(path, null, await safeText(text));
    }
  } else if (scope !== 'status') {
    const args = [
      ...diffArgs,
      '--raw',
      '--no-abbrev',
      '--numstat',
      '-z',
      ...(scope === 'staged' ? ['--cached'] : scope === 'head' && head ? [head] : []),
    ];
    if (scope === 'head' && !head)
      throw new ChatError(409, '仓库尚无首次提交，请分别查看 staged、unstaged 和 untracked');
    const deltas = parseDiff(await run(args)).filter(
      ({ entry }) => !path || entry.path === path || entry.from === path,
    );
    entries = deltas.map((d) => d.entry);
    if (path && deltas.length) {
      const delta = deltas[0];
      if (!delta || deltas.length !== 1) throw new ChatError(409, '路径存在冲突，请查看 Git 状态');
      for (const name of [delta.entry.path, delta.entry.from]) {
        if (name && !(await visible(files, name))) throw new ChatError(403, '变更路径无法安全展示');
      }
      body = await patch(files, run, delta, args, scope === 'staged');
    }
  }
  const allowed: GitEntry[] = [];
  for (const entry of entries) {
    signal.throwIfAborted();
    if ((await visible(files, entry.path)) && (!entry.from || (await visible(files, entry.from))))
      allowed.push(entry);
  }
  if (allowed.length !== entries.length) warnings.push('部分路径因权限、链接或敏感检查未列出');
  return page(
    files.checkAvailable(),
    {
      scope,
      head,
      branch,
      entries: allowed,
      warnings: [...new Set(warnings)],
      ...(body !== undefined && { patch: body }),
    },
    query,
  );
}

export function queryGit(files: ProjectFiles, input: GitQuery, signal: AbortSignal) {
  const parsed = gitQuerySchema.safeParse(input);
  if (!parsed.success) throw new ChatError(400, 'Git 查询参数无效');
  return withGit(files, signal, (run, warnings) =>
    inspectGit(files, parsed.data, run, warnings, signal),
  );
}
