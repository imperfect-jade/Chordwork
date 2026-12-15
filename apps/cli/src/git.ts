import type { ChatClient, GitQuery } from '@chordwork/client';
import { getProject } from './projects.js';

export const gitUsage = `  git status <项目ID>
  git diff <项目ID> unstaged|staged|head|untracked [路径]
  续页追加 --page <偏移> <结果版本>，可选 --json`;

export async function gitCommand(client: ChatClient, args: string[], json: boolean) {
  const paging = args.at(-3) === '--page';
  const page = paging ? { offset: Number(args.at(-2)), version: args.at(-1) } : {};
  const values = paging ? args.slice(0, -3) : args;
  const [action, id, scope, path] = values;
  if (!id) throw new Error(gitUsage);
  let query: GitQuery;
  if (action === 'status' && values.length === 2) query = { action, ...page };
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
    !result.entries.length && !result.warnings.length ? '当前范围无变更' : '',
    ...result.warnings,
    result.nextOffset ? `更多结果请追加 --page ${result.nextOffset} ${result.version}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}
