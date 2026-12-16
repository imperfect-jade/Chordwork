import {
  type ChatClient,
  changeLabel,
  type Project,
  summarizeChanges,
  type Turn,
} from '@chordwork/client';
import { ChevronDown, ChevronRight, ChevronsDownUp, FolderTree, RefreshCw, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { FileCounts, PathLabel, quantity, type Review, Totals } from './Changes.js';
import { Diff, LegacyFileReview } from './FileReview.js';
import { GitReview, type GitView, gitViews } from './GitReview.js';
import { OpenInCode, PathIcon, ReviewTree } from './ReviewTree.js';

interface Props {
  client: ChatClient;
  project: Project;
  turns: Turn[];
  selected: { turnId: string; path?: string | undefined } | undefined;
  review: Review;
  gitView: GitView | undefined;
  selectGit: (view: GitView) => void;
  canUndo: boolean;
  openFile: (path: string) => void;
  close: () => void;
}

export default function ChangePanel({
  client,
  project,
  turns,
  selected,
  gitView,
  selectGit,
  review,
  canUndo,
  openFile,
  close,
}: Props) {
  const choices = turns
    .flatMap((turn, index) => {
      if (!turn.changes?.length && turn.id !== selected?.turnId) return [];
      const earlier = (turn.bindingVersion ?? 0) < project.fileHistoryFrom;
      if (earlier && turn.id !== selected?.turnId) return [];
      const label = earlier
        ? `第 ${index + 1} 轮 · 原目录`
        : index === turns.length - 1
          ? turn.status === 'running'
            ? '本轮'
            : '上一轮'
          : `第 ${index + 1} 轮`;
      return [{ turn, label, earlier }];
    })
    .reverse();
  const choice = choices.find((c) => c.turn.id === selected?.turnId) ?? choices[0];
  const turn = gitView ? undefined : choice?.turn;
  const [revision, refresh] = useState(0);
  function reload() {
    setExpanded(new Set());
    refresh((n) => n + 1);
  }
  const historical = !gitView && !!choice?.earlier;
  const stats = turn && summarizeChanges(turn);
  const changes = turn?.changes ?? [];
  const focused = changes.find((c) => c.path === selected?.path);
  const panel = useRef<HTMLElement>(null);
  const [narrow, setNarrow] = useState(true);
  const [tree, setTree] = useState<boolean>();
  const visible = tree ?? !narrow;
  const [expanded, setExpanded] = useState(new Set<string>());
  const rows = useRef(new Map<string, HTMLButtonElement>());
  const list = useRef<HTMLDivElement>(null);

  const legacy = focused && !focused.applied;
  useEffect(() => {
    const root = panel.current;
    if (!root || legacy) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setNarrow(entry.contentRect.width < 570);
    });
    observer.observe(root);
    return () => observer.disconnect();
  }, [legacy]);
  // A timeline or tree selection must reveal the exact turn even for repeated paths.
  useEffect(() => {
    if (!turn?.id) return;
    setExpanded(new Set());
    if (list.current) list.current.scrollTop = 0;
  }, [turn?.id]);
  useEffect(() => {
    const path = selected?.path;
    if (!path) return;
    setExpanded((open) => new Set(open).add(path));
    if (panel.current && panel.current.clientWidth < 570) setTree(false);
    const frame = requestAnimationFrame(() =>
      rows.current.get(path)?.scrollIntoView({ block: 'nearest' }),
    );
    return () => cancelAnimationFrame(frame);
  }, [selected]);

  if (turn && focused && !focused.applied)
    return (
      <LegacyFileReview
        key={turn.id + focused.path}
        change={focused}
        client={client}
        projectId={project.id}
        bindingVersion={project.bindingVersion}
        historical={historical}
        back={() => review(turn.id)}
        close={close}
      />
    );

  const latest = turns.at(-1);
  const version = [
    latest?.id,
    latest?.status,
    latest?.changes?.length,
    latest?.changes?.filter((c) => c.applied?.undone).length,
  ].join(':');
  return (
    <aside ref={panel} className="details changePanel" aria-label="文件变更">
      <div className="reviewBar">
        <div className="reviewScope">
          <label>
            {gitView ? gitViews[gitView] : (choice?.label ?? '文件变更')}
            <ChevronDown />
            <select
              aria-label="选择变更范围"
              value={gitView ?? turn?.id ?? ''}
              onChange={(e) => {
                const value = e.target.value;
                if (Object.hasOwn(gitViews, value)) selectGit(value as GitView);
                else review(value);
              }}
            >
              <optgroup label="对话">
                {!choices.length && (
                  <option value="" disabled>
                    暂无本轮变更
                  </option>
                )}
                {choices.map((c) => (
                  <option key={c.turn.id} value={c.turn.id}>
                    {c.label}
                  </option>
                ))}
              </optgroup>
              <optgroup label="本地 Git">
                {Object.entries(gitViews).map(([id, label]) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </optgroup>
            </select>
          </label>
          {stats && (
            <>
              <span className="scopeAmount">{quantity(stats)}</span>
              <Totals stats={stats} />
            </>
          )}
        </div>
        <div className="reviewTools">
          {gitView && (
            <button type="button" title="刷新 Git 变更" aria-label="刷新 Git 变更" onClick={reload}>
              <RefreshCw />
            </button>
          )}
          <button
            type="button"
            title="折叠全部差异"
            aria-label="折叠全部差异"
            disabled={!expanded.size}
            onClick={() => setExpanded(new Set())}
          >
            <ChevronsDownUp />
          </button>
          {!historical && (
            <button
              type="button"
              title="文件树"
              aria-label="文件树"
              aria-pressed={visible}
              onClick={() => setTree(!visible)}
            >
              <FolderTree />
            </button>
          )}
          <button type="button" title="关闭右侧栏" aria-label="关闭右侧栏" onClick={close}>
            <X />
          </button>
        </div>
      </div>
      {gitView ? (
        <GitReview
          client={client}
          project={project}
          view={gitView}
          revision={revision}
          reload={reload}
          tree={visible}
          narrow={narrow}
          expanded={expanded}
          setExpanded={setExpanded}
          hideTree={() => setTree(false)}
          openFile={openFile}
          lastTurn={choice ? () => review(choice.turn.id) : undefined}
        />
      ) : (
        <div className="reviewBody">
          <div className="reviewList" ref={list} hidden={narrow && visible && !historical}>
            {!changes.length && (
              <p className="panelEmpty">{turn ? '本轮暂无净变更' : '本对话暂无文件变更'}</p>
            )}
            {turn &&
              changes.map((change) => {
                const { path, applied } = change;
                const open = expanded.has(path);
                return (
                  <div key={`${turn.id}:${path}`} className="diffRow">
                    <div className="diffHeading">
                      <button
                        type="button"
                        className="diffToggle"
                        title={`${changeLabel(change)} · ${path}`}
                        aria-expanded={open}
                        ref={(el) => {
                          if (el) rows.current.set(path, el);
                          else rows.current.delete(path);
                        }}
                        onClick={() => {
                          if (!open) return review(turn.id, path);
                          setExpanded((current) => {
                            const next = new Set(current);
                            next.delete(path);
                            return next;
                          });
                        }}
                      >
                        <PathIcon path={path} directory={applied?.directory} />
                        <PathLabel path={path} />
                        {open ? <ChevronDown /> : <ChevronRight />}
                        <FileCounts change={change} />
                      </button>
                      {!historical &&
                        project.status === 'ready' &&
                        applied &&
                        !applied.directory &&
                        (applied.undone ? change.version : applied.version) !== null && (
                          <OpenInCode path={path} openFile={openFile} />
                        )}
                    </div>
                    {open && applied && (
                      <Diff
                        key={applied.version}
                        client={client}
                        turnId={turn.id}
                        bindingVersion={project.bindingVersion}
                        change={change}
                        historical={historical}
                        canUndo={canUndo}
                      />
                    )}
                  </div>
                );
              })}
          </div>
          {visible && !historical && (
            <ReviewTree
              key={version}
              client={client}
              project={project}
              changes={changes}
              active={focused?.path}
              reveal={(path) => {
                if (turn) review(turn.id, path);
              }}
              openFile={openFile}
            />
          )}
        </div>
      )}
    </aside>
  );
}
