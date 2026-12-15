import {
  changeLabel,
  type FileChange,
  type GitResult,
  summarizeChanges,
  type Turn,
} from '@chordwork/client';
import { ChevronDown, ChevronUp, Diff, Undo2 } from 'lucide-react';
import { useState } from 'react';

export type Review = (turnId: string, path?: string) => void;
type Summary = ReturnType<typeof summarizeChanges>;

export function LineCounts({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="lineCounts" role="img" aria-label={`新增 ${added} 行，删除 ${removed} 行`}>
      <span>+{added}</span> <span>-{removed}</span>
    </span>
  );
}

export function PathLabel({ path }: { path: string }) {
  const split = path.lastIndexOf('/') + 1;
  return (
    <span className="changePath" title={path}>
      {split > 0 && <span>{path.slice(0, split)}</span>}
      <b>{path.slice(split)}</b>
    </span>
  );
}

export type ReviewEntry = FileChange | GitResult['entries'][number];
const gitLabels: Record<string, string> = {
  M: '修改',
  A: '新增',
  D: '删除',
  R: '改名',
  C: '复制',
  U: '冲突',
  T: '类型变化',
  '??': '未跟踪',
};
export function entryLabel(change: ReviewEntry) {
  return 'status' in change ? (gitLabels[change.status] ?? change.status) : changeLabel(change);
}
export function FileCounts({ change }: { change: ReviewEntry }) {
  if ('status' in change)
    return (
      <span className="gitCounts">
        {change.lines && <LineCounts {...change.lines} />}
        <span className="treeStatus" data-kind={entryLabel(change)}>
          {change.lines === null ? '二进制 · ' : ''}
          {entryLabel(change)}
        </span>
      </span>
    );
  const { applied } = change;
  if (!applied || applied.undone || applied.directory)
    return <span className="changeState">{changeLabel(change)}</span>;
  if (!applied.lines) return <span className="changeState">{changeLabel(change)} · 无行数</span>;
  return <LineCounts {...applied.lines} />;
}

export function Totals({ stats }: { stats: Summary }) {
  return (
    <>
      {stats.files > stats.unknown && <LineCounts {...stats} />}
      {(stats.unknown > 0 || stats.incomplete) && (
        <span
          className="changeState"
          title={stats.incomplete ? '命令变更可能未全部记录' : '仅统计有文本差异的文件'}
        >
          {stats.incomplete ? '记录不完整' : `${stats.unknown} 个无行数`}
        </span>
      )}
    </>
  );
}

export function quantity({ files, directories }: Summary) {
  return [files && `${files} 个文件`, directories && `${directories} 个目录`]
    .filter(Boolean)
    .join(' · ');
}

export function ChangePill({ turn, review }: { turn: Turn; review: Review }) {
  const stats = summarizeChanges(turn);
  if (!stats.files && !stats.directories) return null;
  return (
    <button
      type="button"
      className="changePill"
      title="查看本轮变更"
      onClick={() => review(turn.id)}
    >
      {quantity(stats)}已更改 <Totals stats={stats} />
    </button>
  );
}

export function ChangeCard({
  turn,
  review,
  undo,
}: {
  turn: Turn;
  review: Review;
  undo: (() => void) | undefined;
}) {
  const [expanded, setExpanded] = useState(false);
  const changes = turn.changes ?? [];
  const stats = summarizeChanges(turn);
  const active = quantity(stats);
  const remaining = changes.slice(3);
  const unit = remaining.some((c) => c.applied?.directory) ? '项' : '个文件';
  return (
    <section className="changeCard" aria-label="本轮变更">
      <div className="changeHead">
        <span className="changeMark">
          <Diff />
        </span>
        <div className="changeTitle">
          <strong>
            {active
              ? `已编辑 ${active}`
              : changes.some((c) => !c.applied)
                ? '文件建议'
                : '已全部撤销'}
          </strong>
          <Totals stats={stats} />
        </div>
        {active && undo && (
          <button type="button" title="撤销本轮" onClick={undo}>
            撤销 <Undo2 />
          </button>
        )}
        <button type="button" className="viewChanges" onClick={() => review(turn.id)}>
          查看变更
        </button>
      </div>
      {(expanded ? changes : changes.slice(0, 3)).map((change) => (
        <button
          type="button"
          className="changeLink"
          title={`${changeLabel(change)} · ${change.path}`}
          key={change.path}
          onClick={() => review(turn.id, change.path)}
        >
          <PathLabel path={change.path} />
          <FileCounts change={change} />
        </button>
      ))}
      {!!remaining.length && (
        <button
          type="button"
          className="moreChanges"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? (
            <>
              收起 <ChevronUp />
            </>
          ) : (
            <>
              再显示 {remaining.length} {unit} <ChevronDown />
            </>
          )}
        </button>
      )}
    </section>
  );
}
