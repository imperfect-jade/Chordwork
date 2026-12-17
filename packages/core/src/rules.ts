import { ChatError } from './error.js';
import type { ProjectRules, ProjectSource } from './workspace.js';

export function ruleScope(project: ProjectSource, root?: ProjectRules) {
  const tracked = new Map<string, ProjectRules | undefined>([['AGENTS.md', root]]);
  let dynamic = false;
  let seen = new Map<string, string>();
  function check(paths: string[], write = true) {
    if (!project.projectRules) return;
    const chain = new Set(['AGENTS.md']);
    for (const path of paths) {
      const parts = path.split('/');
      if (parts.some((part) => !part || part === '.' || part === '..' || part.includes('\\')))
        throw new ChatError(400, '无效的项目路径');
      for (let i = 1; i < parts.length; i++) chain.add(`${parts.slice(0, i).join('/')}/AGENTS.md`);
    }
    let changed = false;
    for (const name of chain) {
      const rule = project.projectRules(name);
      tracked.set(name, rule);
      if (name === 'AGENTS.md' ? rule?.version !== root?.version : !!rule) dynamic = true;
      if (seen.get(name) !== rule?.version) changed = true;
    }
    if (write && changed)
      throw new ChatError(
        409,
        '适用的 AGENTS.md 已变化，本次操作未执行。请复核当前目录规则后重新决定。',
      );
  }
  function snapshot() {
    return [...tracked].flatMap(([path, rule]) => (rule ? [{ path, ...rule }] : []));
  }
  return {
    check,
    snapshot,
    accept: (rows: ReturnType<typeof snapshot>) => {
      seen = new Map(rows.map((r) => [r.path, r.version]));
    },
    get dynamic() {
      return dynamic;
    },
  };
}
