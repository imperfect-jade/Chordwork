import type { ChatClient, GitQuery } from '@chordwork/client';
import { getProject } from './projects.js';

export const gitUsage = `  git status <项目ID>
  git diff <项目ID> unstaged|staged|head|untracked [路径]
  git log <项目ID> [路径]
  git show <项目ID> <完整提交ID> [路径] [--parent 父提交序号]
  git branches <项目ID>
  git diff <项目ID> branch <本地基准分支> [路径]
  续页追加 --page <偏移> <结果版本>，可选 --json`;

export async function gitCommand(client: ChatClient, args: string[], json: boolean) {
  const paging = args.at(-3) === '--page';
  const page = paging ? { offset: Number(args.at(-2)), version: args.at(-1) } : {};
  const values = paging ? args.slice(0, -3) : args;
  const [action, id, scope, path] = values;
  if (!id) throw new Error(gitUsage);
  let query: GitQuery;
  if ((action === 'status' || action === 'branches') && values.length === 2)
    query = { action, ...page };
  else if (action === 'log' && values.length <= 3) query = { action, path: scope, ...page };
  else if (action === 'show' && scope) {
    const parent = values.at(-2) === '--parent' ? Number(values.at(-1)) : undefined;
    if (values.length - (parent === undefined ? 0 : 2) > 4) throw new Error(gitUsage);
    query = {
      action,
      commit: scope,
      parent,
      path: path === '--parent' && parent !== undefined ? undefined : path,
      ...page,
    };
  } else if (action === 'diff' && scope === 'branch' && path && values.length <= 5)
    query = { action, scope, base: path, path: values[4], ...page };
  else if (
    action === 'diff' &&
    values.length <= 4 &&
    (scope === 'unstaged' || scope === 'staged' || scope === 'head' || scope === 'untracked')
  )
    query = { action, scope, path, ...page };
  else throw new Error(gitUsage);
  const result = await client.git(id, (await getProject(client, id)).bindingVersion, query);
  if (json) return JSON.stringify(result);
  return [
    `${result.branch ?? '分离 HEAD'} · ${result.head ?? '尚无提交'} · ${result.scope}`,
    ...(result.branches ?? []).map((b) => `${b.name}  ${b.id}`),
    ...(result.commits ?? []).map(
      (c) =>
        `${c.id}  ${new Date(c.time * 1000).toISOString()}  ${c.title ?? '说明已隐藏'}${c.parents.length > 1 ? ' · 合并提交' : ''}`,
    ),
    result.comparison && `${result.comparison.from ?? '空树'} → ${result.comparison.to}`,
    ...result.entries.map((e) =>
      [
        e.status,
        e.from ? `${e.from} → ${e.path}` : e.path,
        e.lines ? `+${e.lines.added} -${e.lines.removed}` : e.lines === null ? '二进制' : '',
      ]
        .filter(Boolean)
        .join('  '),
    ),
    result.patch,
    !result.entries.length &&
    !result.warnings.length &&
    !result.commits?.length &&
    !result.branches?.length
      ? '当前范围无结果'
      : '',
    ...result.warnings,
    result.nextOffset ? `更多结果请追加 --page ${result.nextOffset} ${result.version}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}
