import { createHash } from 'node:crypto';
import { ChatError, type GitQuery, type GitResult } from '@chordwork/core';
import { containsSecret } from '../sensitive.js';
import type { RunGit } from './git-runner.js';

export const changed = () => new ChatError(409, 'Git 比对内容已变化，请从第一页重新查询');
export const fingerprint = (...data: unknown[]) =>
  createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 32);
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
function malformed(): never {
  throw new ChatError(502, 'Git 历史输出不完整或格式无法识别');
}
const controls = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

export async function heads(run: RunGit, warnings: string[]) {
  const output = await run([
    'for-each-ref',
    '--format=%(objectname)%00%(refname:strip=2)',
    'refs/heads/',
  ]);
  const branches = [];
  for (const line of output.split('\n')) {
    if (!line) continue;
    const [id, name, ...rest] = line.split('\0');
    if (!id || !oid.test(id) || !name || rest.length) malformed();
    if (controls.test(name) || (await containsSecret(name))) {
      warnings.push('部分分支因敏感检查未列出');
      continue;
    }
    branches.push({ id, name });
  }
  return branches;
}

export async function mergeBase(run: RunGit, base: string, head: string, warnings: string[]) {
  const target = (await heads(run, warnings)).find((b) => b.name === base);
  if (!target) throw new ChatError(404, '未找到可用的本地基准分支');
  const ids = (await run(['merge-base', '--all', target.id, head])).trim().split('\n');
  if (ids.length !== 1) throw new ChatError(409, '存在多个共同祖先，无法确定唯一比较基线');
  const from = ids[0];
  if (!from || !oid.test(from)) malformed();
  return { from, to: head, base: target.id };
}

type HistoryQuery = Extract<GitQuery, { action: 'log' | 'show' }>;
export async function history(
  run: RunGit,
  query: HistoryQuery,
  head: string | null,
  warnings: string[],
) {
  const single = query.action === 'show';
  const ref = single ? query.commit : head;
  const commits: NonNullable<GitResult['commits']> = [];
  if (!ref) return { commits };
  const limit = single ? 1 : Math.min(query.limit ?? 30, 100);
  const offset = single ? 0 : (query.offset ?? 0);
  const data = await run([
    'log',
    '-z',
    '--format=%H%x00%ct%x00%P%x00%B',
    '--no-show-signature',
    '--no-decorate',
    '--no-notes',
    '--no-ext-diff',
    '--no-textconv',
    ...(single ? ['--no-walk'] : [`--skip=${offset}`, `--max-count=${limit + 1}`]),
    '--end-of-options',
    ref,
    '--',
    ...(!single && query.path ? [query.path] : []),
  ]);
  if (data && !data.endsWith('\0')) malformed();
  const fields = data ? data.slice(0, -1).split('\0') : [];
  if (fields.length % 4) malformed();
  let bytes = 0;
  for (let i = 0; i < fields.length; i += 4) {
    if (commits.length === limit) break;
    const id = fields[i],
      time = Number(fields[i + 1]),
      parents = fields[i + 2]?.split(' ').filter(Boolean),
      message = fields[i + 3];
    if (
      !id ||
      !oid.test(id) ||
      !Number.isSafeInteger(time) ||
      !Number.isFinite(new Date(time * 1000).getTime()) ||
      !parents ||
      parents.some((p) => !oid.test(p)) ||
      message === undefined
    )
      malformed();
    const first = message.trim().split(/\r?\n/, 1)[0] ?? '';
    // Inspect the whole message before taking its title. Never return author data or body.
    const hidden = controls.test(first) || (await containsSecret(message));
    if (hidden) warnings.push('部分提交说明已隐藏');
    const title = hidden ? null : first.length > 200 ? `${first.slice(0, 199)}…` : first;
    const commit = { id, time, parents, title };
    bytes += Buffer.byteLength(JSON.stringify(commit));
    if (bytes > 40 * 1024) {
      if (!commits.length) throw new ChatError(413, '提交元数据超限');
      break;
    }
    commits.push(commit);
  }
  if (single && (commits.length !== 1 || commits[0]?.id !== ref))
    throw new ChatError(404, '找不到指定的本地提交');
  return {
    commits,
    ...(fields.length / 4 > commits.length && { nextOffset: offset + commits.length }),
  };
}
