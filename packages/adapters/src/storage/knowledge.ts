import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { KnowledgeTools, ProjectRecord, ProjectSource, Turn } from '@chordwork/core';
import { containsSecret } from '../sensitive.js';

export const knowledgeTables = `
 CREATE TABLE IF NOT EXISTS project_knowledge(
 seq INTEGER PRIMARY KEY, project TEXT NOT NULL, workspace TEXT NOT NULL, id TEXT NOT NULL,
 version INTEGER NOT NULL,title TEXT NOT NULL,body TEXT NOT NULL, source TEXT NOT NULL,
 path TEXT, digest TEXT, revoked INTEGER NOT NULL, UNIQUE(project,workspace,id,version));
 CREATE INDEX IF NOT EXISTS knowledge_scope ON project_knowledge(project,workspace,title,version);
`;
type Row = {
  id: string;
  version: number;
  title: string;
  body: string;
  source: string;
  path: string | null;
  digest: string | null;
  revoked: number;
};
export function knowledge(
  db: DatabaseSync,
  p: ProjectRecord,
  files: ProjectSource,
  turn: Turn,
  check: () => void,
): KnowledgeTools {
  const scope = [p.id, p.identity];
  const used = new Map<string, number>();
  function remember(r: Row) {
    used.set(r.id, r.version);
  }
  const current = (id: string) =>
    db
      .prepare(
        'SELECT * FROM project_knowledge WHERE project=? AND workspace=? AND id=? ORDER BY version DESC LIMIT 1',
      )
      .get(...scope, id) as Row | undefined;
  function valid(r: Row) {
    if (r.revoked) return false;
    if (!r.path) return true;
    try {
      return files.read(r.path).version === r.digest;
    } catch {
      return false;
    }
  }
  function search(query: string, offset = 0, automatic = false) {
    check();
    const rows = db
      .prepare(`SELECT * FROM project_knowledge k WHERE project=? AND workspace=? AND revoked=0
   AND (CASE WHEN ?=1 THEN instr(lower(?),lower(title)) ELSE instr(lower(title),lower(?)) OR instr(lower(body),lower(?)) END)
   AND NOT EXISTS(SELECT 1 FROM project_knowledge n WHERE n.project=k.project AND n.workspace=k.workspace AND n.id=k.id AND n.version>k.version)
   ORDER BY (title=?) DESC,seq DESC LIMIT 11 OFFSET ?`)
      .all(...scope, automatic ? 1 : 0, query, query, query, query, offset) as Row[];
    const matches = rows.slice(0, 10).filter(valid);
    for (const row of matches) remember(row);
    return {
      items: matches.map(({ id, version, title }) => ({ id, version, title })),
      next: rows.length > 10 ? offset + 10 : undefined,
    };
  }
  function get(id: string, version: number, field?: string) {
    check();
    const row = current(id);
    if (!row || row.version !== version || !valid(row))
      throw Error('所需项目知识版本不可用，请核对来源');
    remember(row);
    return {
      id,
      version,
      title: row.title,
      ...(field !== 'source' ? { text: row.body } : {}),
      ...(field !== 'text'
        ? { source: row.path ? { path: row.path, version: row.digest } : { decision: row.source } }
        : {}),
    };
  }
  return {
    search,
    get,
    get used() {
      return used.size > 0;
    },
    valid() {
      for (const [id, v] of used) {
        const r = current(id);
        if (!r || r.version !== v || !valid(r)) return false;
      }
      return true;
    },
    async update({ title, text = '', path, id, version, revoke }) {
      check();
      if (!title.trim() || (await containsSecret([title, text, path].join(' '))))
        throw Error('拒绝保存敏感或无效内容');
      check();
      const input = turn.input.trim();
      const prior = id ? current(id) : undefined;
      if (
        id ? !prior || prior.revoked || prior.version !== version : version !== undefined || revoke
      )
        throw Error('知识版本已失效');
      if (
        /(?:[“”"「」]|\n|\r|举例|例如|假如|不采用|不使用|不再采用|测试一下|示例)/u.test(input) ||
        !input.includes(title) ||
        /先试|试试|暂时|假设|是否|不要|别记|[?？]|^(?:>|`)/u.test(input)
      )
        throw Error('需要明确的项目决定');
      let digest: string | null = null;
      if (prior && prior.title !== title) throw Error('请选择准确的知识标题');
      if (revoke) {
        if (prior?.title !== title || !/(撤销|删除|废止|撤回|forget|revoke)/iu.test(input))
          throw Error('未明确撤销该条目');
      } else if (path) {
        if (
          !input.includes(path) ||
          !/(发布|共享|项目知识|publish)/iu.test(input) ||
          /AGENTS\.md$/iu.test(path)
        )
          throw Error('未授权发布文件');
        const source = files.read(path);
        if (!text.trim() || !source.text.includes(text)) throw Error('文件证据不匹配');
        digest = source.version;
      } else if (
        !text.trim() ||
        !input.includes(text) ||
        !text.includes(title) ||
        !/(?:本项目|这个项目|项目默认|项目决定|项目规范|project).*(?:采用|定为|默认|使用|确定|改为|adopt|use|default)/iu.test(
          text,
        )
      )
        throw Error('请引用用户明确采用的项目决定');
      if (
        !id &&
        db
          .prepare(
            'SELECT revoked FROM project_knowledge WHERE project=? AND workspace=? AND title=? ORDER BY seq DESC LIMIT 1',
          )
          .get(...scope, title)?.revoked === 0
      )
        throw Error('同名条目已存在，请按 ID 和版本修订或细分标题');
      const key = id ?? randomUUID(),
        revision = (version ?? 0) + 1;
      db.prepare(
        'INSERT INTO project_knowledge(project,workspace,id,version,title,body,source,path,digest,revoked) VALUES(?,?,?,?,?,?,?,?,?,?)',
      ).run(
        ...scope,
        key,
        revision,
        title,
        revoke ? '' : text,
        turn.id,
        path ?? null,
        digest,
        revoke ? 1 : 0,
      );
      used.delete(key);
      return { id: key, version: revision, revoked: !!revoke };
    },
    hints() {
      const { items } = search(turn.input, 0, true);
      return items
        .slice(0, 5)
        .map((r) => ({ ref: `knowledge:${r.id}@${r.version}`, text: JSON.stringify(r) }));
    },
  };
}
