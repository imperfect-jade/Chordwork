import { type History, inFileHistory, type Project } from '@chordwork/contracts';
import { workspacePermissions } from './workspace.js';

const states = {
  running: '执行中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '已中断',
  paused: '已暂停',
  reviewing: '审查中',
  waiting: '等待授权',
  denied: '已拒绝',
  'timed-out': '超时',
  conflict: '冲突',
  blocked: '受阻',
  unverified: '待核实',
  pending: '计划',
  done: '完成',
};
const stamp = (at: number) => new Date(at).toISOString();
function brief(text: string) {
  return text.length > 180 ? `${text.slice(0, 180)}…` : text;
}
type Attempt = {
  at?: number | undefined;
  label: string;
  result: string;
  evidence: string;
  key: string;
};

// Project only the current task into the intervention view. Never add this view to model context.
export function recentWork(
  { chat, turns }: History,
  project?: Project,
  patch?: (id: string, path: string, deleted: boolean) => string | undefined,
) {
  const last = turns.at(-1);
  const start = chat.contextStart ?? 0;
  const hidden = { summary: '当前权限或上下文已变化，近期工作不可见。', hasEvidence: false };
  if (!last || turns.length <= start) return hidden;
  const permission = chat.permission ?? project?.defaultPermission;
  if (
    chat.projectId &&
    (!project ||
      project.id !== chat.projectId ||
      project.status !== 'ready' ||
      !workspacePermissions(permission).read ||
      chat.workflow)
  )
    return hidden;
  const visible = turns
    .slice(start)
    .filter((t) => !project || inFileHistory(t, project.fileHistoryFrom));
  if (visible.at(-1) !== last) return hidden;
  let first = visible.length - 1;
  while (first > 0 && visible[first]?.continuedFrom === visible[first - 1]?.id) first--;
  const task = visible.flatMap((t) => t.taskUpdates ?? []).at(-1);
  // A restored task may have unrelated work between revisions. Include only its own turns.
  let active: number | undefined;
  const scope = visible.filter((t, index) => {
    const update = t.taskUpdates?.at(-1);
    if (update) active = update.state === 'ended' ? undefined : update.id;
    return index >= first || (task && task.state !== 'ended' && (update?.id ?? active) === task.id);
  });
  const current = scope.flatMap((t) => t.taskUpdates ?? []).at(-1);
  const lines: string[] = [];
  const records: string[] = [];
  let updated = last.loop?.at ?? last.created;
  let change = '';
  let hasEvidence = false;
  const attempts: string[] = [];
  for (const t of scope) {
    const rows: Attempt[] = [];
    for (const c of t.commands ?? []) {
      const result = states[c.state] + (c.exitCode === undefined ? '' : ` · 退出码 ${c.exitCode}`);
      const base = c.baseline?.map((b) => `${b.path} @ ${b.version}`).join('\n');
      const evidence = [
        c.id,
        c.cwd,
        c.taskRevision === undefined ? '' : `任务修订 ${c.taskRevision}`,
        c.approval,
        base ? `执行前记录（不证明实际采用）\n${base}` : '输入版本待核实',
        c.error,
        c.outputStart ? '输出前段已截断' : '',
        c.output || '无输出记录',
      ]
        .filter(Boolean)
        .join('\n');
      rows.push({
        at: c.at,
        label: c.command,
        result,
        evidence,
        key: JSON.stringify([
          c.command,
          c.cwd,
          c.taskRevision,
          base,
          result,
          c.error,
          c.output,
          c.outputStart,
        ]),
      });
    }
    for (const f of t.tools ?? []) {
      const label = [f.action, f.file].filter(Boolean).join(' ');
      rows.push({
        at: f.at,
        label,
        result: states[f.state],
        key: JSON.stringify(f.search ?? null),
        evidence: '',
      });
    }
    rows.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
    const facts: string[] = [];
    for (let i = 0; i < rows.length; ) {
      const row = rows[i];
      if (!row) break;
      let j = i + 1;
      while (
        j < rows.length &&
        rows[j]?.label === row.label &&
        rows[j]?.result === row.result &&
        rows[j]?.key === row.key
      )
        j++;
      const end = rows[j - 1] ?? row;
      updated = Math.max(updated, end.at ?? 0);
      const times = row.at
        ? stamp(row.at) + (end.at && end.at !== row.at ? ` – ${stamp(end.at)}` : '')
        : '时间缺失';
      const label = `${row.label} · ${row.result}${j - i > 1 ? ` × ${j - i} 次` : ''}`;
      attempts.push(`${brief(row.label)} · ${row.result}${j - i > 1 ? ` × ${j - i} 次` : ''}`);
      if (patch)
        facts.push(
          [times, label, row.evidence, j - i > 1 ? end.evidence : ''].filter(Boolean).join('\n'),
        );
      i = j;
    }
    for (const f of t.changes ?? []) {
      const a = f.applied;
      change = `${f.path} @ ${a.version?.slice(0, 12) ?? '已删除'}${a.undone ? '（已撤销）' : ''}`;
      if (patch)
        facts.push(
          [
            f.path,
            `${f.version ?? '新建'} → ${a.version ?? '删除'}`,
            a.undone ? '已撤销' : '',
            a.capture || a.directory || a.opaque
              ? '无文本差异预览'
              : (patch(t.id, f.path, a.version === null) ?? '差异记录缺失'),
          ]
            .filter(Boolean)
            .join('\n'),
        );
    }
    const revisions = t.taskUpdates?.filter((u) => u.id === current?.id) ?? [];
    hasEvidence ||= !!(rows.length || t.changes?.length || revisions.length);
    if (patch && (facts.length || revisions.length)) {
      records.push(`回合 ${t.id} · ${stamp(t.created)}\n用户指示 · ${t.input}`);
      for (const u of revisions) {
        records.push(
          [
            `任务 ${u.id} · 修订 ${u.revision} · ${u.state}`,
            ...[u.goal, ...(u.constraints ?? []), ...u.acceptance].map(
              (q) => `用户原文 #${q.turn} · ${q.text}`,
            ),
            ...u.steps.map(
              (s) =>
                'Agent · ' +
                states[s.state] +
                ' · ' +
                s.text +
                (s.operation ? ` → ${s.operation}` : ''),
            ),
          ].join('\n'),
        );
      }
      records.push(...facts);
    }
  }
  lines.push(`单 Agent · ${states[last.status]} · ${stamp(updated)}`);
  if (current) lines.push(`任务目标 · ${brief(current.goal.text)}`);
  lines.push(`用户指示 · ${brief(last.input)}`);
  if (change) lines.push(`最近记录的变化 · ${change}`);
  if (attempts.length) lines.push(`近期操作 · ${attempts.slice(-4).join(' / ')}`);
  if (change || attempts.length)
    lines.push('当前版本的构建与验收待核实。历史退出码仅适用于当次执行。');
  else lines.push('操作结果待核实。');
  if (current)
    for (const s of current.steps.slice(-3))
      lines.push(`Agent 步骤 · ${states[s.state]} · ${brief(s.text)}`);
  lines.push(last.answer ? `Agent 说明 · ${brief(last.answer)}` : '暂无本轮 Agent 说明');
  if (last.error || last.loop?.reason) lines.push(brief(last.error || last.loop?.reason || ''));
  if (!attempts.length && !change) lines.push('缺少操作记录，无法确认执行情况。');
  return {
    summary: lines.join('\n'),
    hasEvidence,
    details: records.length ? records.join('\n\n') : undefined,
  };
}
