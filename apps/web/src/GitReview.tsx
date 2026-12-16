import {
  type ChatClient,
  type GitQuery,
  type GitReceipt,
  type GitResult,
  gitResultLabel,
  type Project,
  ServiceError,
} from '@chordwork/client';
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  GitBranch,
  GitCommitHorizontal,
  Search,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { entryLabel, FileCounts, LineCounts, PathLabel } from './Changes.js';
import { PatchLines } from './FileReview.js';
import { GitAction } from './GitAction.js';
import { OpenInCode, PathIcon, ReviewTree } from './ReviewTree.js';
import { explain } from './useChat.js';
import './git-review.css';

export const gitViews = {
  unstaged: '未暂存',
  staged: '已暂存',
  untracked: '未跟踪',
  head: '全部已跟踪',
  log: '提交',
  branches: '分支',
};
export type GitView = keyof typeof gitViews;
type Source = { client: ChatClient; project: Project };
interface Props extends Source {
  view: GitView;
  revision: number;
  reload: () => void;
  tree: boolean;
  narrow: boolean;
  hideTree: () => void;
  expanded: Set<string>;
  setExpanded: (next: Set<string>) => void;
  openFile: (path: string) => void;
  lastTurn: (() => void) | undefined;
}
type Detail = Extract<GitQuery, { action: 'show' | 'diff' }>;

function append(previous: GitResult | undefined, page: GitResult) {
  if (!previous) return page;
  return {
    ...page,
    entries: page.patch === undefined ? [...previous.entries, ...page.entries] : page.entries,
    warnings: [...new Set([...previous.warnings, ...page.warnings])],
    ...(page.scope === 'log' && {
      commits: [...(previous.commits ?? []), ...(page.commits ?? [])],
    }),
    ...(page.branches && { branches: [...(previous.branches ?? []), ...page.branches] }),
    ...(page.patch !== undefined && { patch: (previous.patch ?? '') + page.patch }),
  };
}

// The caller keys the component by view, selection and revision. A page may
// only extend the matching server version, and never survive a scope change.
function usePage({ client, project }: Source, initial: GitQuery) {
  const [query, request] = useState(initial);
  const [data, setData] = useState<GitResult>();
  const [status, setStatus] = useState<number>();
  const [error, fail] = useState('');
  const [busy, loading] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void client
      .git(project.id, project.bindingVersion, query, signal)
      .then((page) => {
        if (!signal.aborted) setData((old) => append(old, page));
      })
      .catch((e) => {
        if (!signal.aborted) {
          fail(explain(e));
          setStatus(e instanceof ServiceError ? e.status : undefined);
        }
      })
      .finally(() => {
        if (!signal.aborted) loading(false);
      });
    return () => controller.abort();
  }, [client, project.id, project.bindingVersion, query]);
  const more = data?.nextOffset !== undefined && !error && (
    <button
      type="button"
      className="linkButton gitMore"
      disabled={busy}
      onClick={() => {
        loading(true);
        request({ ...query, offset: data.nextOffset, version: data.version });
      }}
    >
      {busy ? '正在读取…' : '加载更多'}
    </button>
  );
  const notice = (
    <>
      {busy && !data && (
        <p role="status" className="panelEmpty">
          正在读取本地 Git…
        </p>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {data?.warnings.map((w) => (
        <p key={w} className="gitWarning">
          {w}
        </p>
      ))}
    </>
  );
  return {
    data,
    notice,
    more,
    error,
    missing: status === 404,
    noText: status === 413 || status === 415,
  };
}

function GitPatch({ query, done, ...source }: Source & { query: Detail; done: () => void }) {
  const { data, notice, more, noText } = usePage(source, query);
  const [full, setFull] = useState(false);
  const patch = data?.patch;
  const entry = data?.entries[0];
  const hunks =
    entry?.status === 'M' && entry.modes?.[0] === entry.modes?.[1]
      ? (patch?.match(/(?<=\n)@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/g) ?? [])
      : [];
  const scope = query.action === 'diff' ? query.scope : undefined;
  const hunk = patch?.indexOf('\n@@ ') ?? -1;
  return (
    <div className="recordedDiff">
      {notice}
      {(data || noText) &&
        query.path &&
        (scope === 'unstaged' || scope === 'staged' || scope === 'untracked') && (
          <GitAction
            {...source}
            done={done}
            hunks={hunks}
            edit={{
              action: scope === 'staged' ? 'unstage' : 'stage',
              path: query.path,
              scope,
              snapshot: query.snapshot,
              version: data?.version,
            }}
          />
        )}
      {patch !== undefined && (
        <PatchLines visible={!full && hunk >= 0 ? patch.slice(hunk + 1) : patch} full={full} />
      )}
      {data && !patch && <p>当前版本没有可显示的文本差异</p>}
      {(more || hunk >= 0) && (
        <div className="fileBottom">
          {more}
          {hunk >= 0 && (
            <button
              type="button"
              className="linkButton"
              aria-pressed={full}
              onClick={() => setFull(!full)}
            >
              {full ? '仅看差异' : '显示补丁头'}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function start(view: GitView): GitQuery {
  return view === 'log' || view === 'branches' ? { action: view } : { action: 'diff', scope: view };
}
export function GitReview(props: Props) {
  const [receipt, report] = useState<GitReceipt>();
  function complete(result?: GitReceipt) {
    report(result);
    props.reload();
  }
  const [query, setQuery] = useState(() => start(props.view));
  function select(next: GitQuery) {
    props.setExpanded(new Set());
    if (props.narrow) props.hideTree();
    setQuery(next);
  }
  return (
    <>
      {receipt && (
        <div className="gitContext" role="status">
          {gitResultLabel(receipt)}
          <button type="button" className="linkButton" onClick={() => report(undefined)}>
            关闭
          </button>
        </div>
      )}
      <GitPage
        complete={complete}
        key={JSON.stringify([query, props.revision])}
        {...props}
        query={query}
        select={select}
      />
    </>
  );
}

function description(data: GitResult, query: GitQuery) {
  const { comparison } = data;
  if (comparison) {
    const range = `${comparison.from?.slice(0, 8) ?? '空树'} → ${comparison.to.slice(0, 8)}`;
    return query.action === 'diff' && query.scope === 'branch'
      ? `${query.base} 的共同祖先 → HEAD · ${range}`
      : range;
  }
  switch (data.scope) {
    case 'unstaged':
      return '暂存区 → 工作区';
    case 'staged':
      return data.head ? 'HEAD → 暂存区' : '空树 → 暂存区';
    case 'head':
      return 'HEAD → 工作区';
    case 'untracked':
      return '工作区 · 未跟踪且未忽略';
    case 'log':
      return '本地提交记录';
    case 'branches':
      return '选择基准分支 · 仅比较已提交内容';
    default:
      return '';
  }
}

function GitPage(
  props: Props & {
    complete: (receipt?: GitReceipt) => void;
    query: GitQuery;
    select: (query: GitQuery) => void;
  },
) {
  const { project, client, view, tree, narrow, expanded, setExpanded, query, select } = props;
  const { data, notice, more, error, missing } = usePage(props, query);
  const [switchTo, pick] = useState('');
  const [filter, search] = useState('');
  const [active, focus] = useState<string>();
  const rows = useRef(new Map<string, HTMLButtonElement>());
  const detail = query.action === 'show' || query.action === 'diff' ? query : undefined;
  const nested = query.action === 'show' || (query.action === 'diff' && query.scope === 'branch');
  const noRepository = missing && !nested && !data;
  const match = (value: string) => value.toLowerCase().includes(filter.toLowerCase().trim());
  const entries = data?.entries.filter((e) => match(e.path) || (!!e.from && match(e.from))) ?? [];
  const commits = data?.commits?.filter((c) => match(c.id) || match(c.title ?? '')) ?? [];
  const branches = data?.branches?.filter((b) => match(b.name)) ?? [];
  const files = entries.filter((e) => e.lines);
  const added = files.reduce((n, e) => n + (e.lines?.added ?? 0), 0);
  const removed = files.reduce((n, e) => n + (e.lines?.removed ?? 0), 0);
  const commit = data?.commits?.[0];
  const empty = detail
    ? !entries.length
    : query.action === 'log'
      ? !commits.length
      : !branches.length;
  function reveal(path: string) {
    focus(path);
    setExpanded(new Set(expanded).add(path));
    if (narrow) props.hideTree();
    requestAnimationFrame(() => rows.current.get(path)?.scrollIntoView({ block: 'nearest' }));
  }
  return (
    <>
      {nested && (
        <div className="gitBack">
          <button type="button" className="linkButton" onClick={() => select(start(view))}>
            <ArrowLeft />
            {view === 'log' ? '提交列表' : '选择分支'}
          </button>
          {query.action === 'show' && commit && (
            <strong title={commit.title ?? ''}>{commit.title ?? '提交说明已隐藏'}</strong>
          )}
          {query.action === 'show' && commit && commit.parents.length > 1 && (
            <select
              aria-label="比较父提交"
              value={query.parent ?? 1}
              onChange={(e) => select({ ...query, parent: Number(e.target.value) })}
            >
              {commit.parents.map((id, i) => (
                <option key={id} value={i + 1}>
                  父提交 {i + 1} · {id.slice(0, 8)}
                </option>
              ))}
            </select>
          )}
        </div>
      )}
      {data && (
        <div className="gitContext">
          <span title={data.head ?? ''}>
            <GitBranch />
            {data.branch ?? data.head?.slice(0, 8) ?? '尚无提交'}
          </span>
          <span>{description(data, query)}</span>
          {detail && (
            <span className="gitTotals">
              {data.nextOffset ? '已加载 ' : ''}
              {filter ? '匹配 ' : ''}
              {entries.length} 个文件{' '}
              {files.length > 0 && <LineCounts added={added} removed={removed} />}
              {files.length > 0 && files.length < entries.length && <small>仅文本</small>}
            </span>
          )}
        </div>
      )}
      <div className="reviewBody">
        <div className="reviewList gitList" hidden={tree && narrow}>
          {data && (!detail || !tree) && (
            <label className="gitSearch">
              <Search />
              <input
                type="search"
                aria-label="筛选 Git 结果"
                placeholder={
                  detail
                    ? '筛选变更文件…'
                    : query.action === 'log'
                      ? '筛选提交说明或 ID…'
                      : '筛选本地分支…'
                }
                value={filter}
                onChange={(e) => search(e.target.value)}
              />
            </label>
          )}
          {!noRepository && notice}
          {data?.scope === 'staged' && data.entries.length > 0 && (
            <GitAction
              client={client}
              project={project}
              edit={{ action: 'commit', message: '' }}
              done={props.complete}
            />
          )}
          {data?.scope === 'branches' && data.head && (
            <GitAction
              client={client}
              project={project}
              edit={{ action: 'create', branch: '' }}
              done={props.complete}
            />
          )}
          {noRepository && (
            <section className="gitSetup">
              <GitBranch aria-hidden="true" />
              <strong>此项目尚未启用 Git</strong>
              <p role="status">
                初始化仓库后即可查看 Git
                差异、创建提交和管理分支。若项目是已有仓库的子目录，请打开仓库根目录。
              </p>
              <GitAction
                client={client}
                project={project}
                edit={{ action: 'init' }}
                done={props.reload}
              />
              <small>对话文件历史和撤销功能仍可使用。</small>
            </section>
          )}
          {error && props.lastTurn && (
            <button type="button" className="linkButton gitMore" onClick={props.lastTurn}>
              查看对话文件历史
            </button>
          )}
          {data && empty && (
            <p className="panelEmpty">
              {filter
                ? '已加载结果中无匹配项'
                : data.warnings.length
                  ? '没有可显示的结果'
                  : detail
                    ? '此范围没有变更'
                    : query.action === 'log'
                      ? '尚无提交'
                      : '暂无本地分支'}
            </p>
          )}
          {query.action === 'log' &&
            commits.map((c) => (
              <button
                type="button"
                key={c.id}
                className="gitChoice"
                title={c.id}
                onClick={() => select({ action: 'show', commit: c.id })}
              >
                <GitCommitHorizontal />
                <span>
                  <b>{c.title ?? '提交说明已隐藏'}</b>
                  <small>
                    {c.id.slice(0, 8)} · {new Date(c.time * 1000).toLocaleString()}
                    {c.parents.length > 1 ? ' · 合并提交' : ''}
                  </small>
                </span>
                <ChevronRight />
              </button>
            ))}
          {query.action === 'branches' &&
            branches.map((b) => (
              <div key={b.name}>
                <div className="gitBranchRow">
                  <button
                    type="button"
                    className="gitChoice"
                    onClick={() => select({ action: 'diff', scope: 'branch', base: b.name })}
                  >
                    <GitBranch />
                    <span>
                      <b>{b.name}</b>
                      <small>
                        {b.id.slice(0, 8)}
                        {b.name === data?.branch ? ' · 当前分支' : ''}
                      </small>
                    </span>
                    <ChevronRight />
                  </button>
                  {b.name !== data?.branch && (
                    <button
                      className="linkButton"
                      type="button"
                      aria-label={`切换到 ${b.name}`}
                      onClick={() => pick(switchTo === b.name ? '' : b.name)}
                    >
                      {switchTo === b.name ? '收起' : '切换'}
                    </button>
                  )}
                </div>
                {switchTo === b.name && (
                  <GitAction
                    client={client}
                    project={project}
                    edit={{ action: 'switch', branch: b.name }}
                    done={props.complete}
                  />
                )}
              </div>
            ))}
          {detail &&
            entries.map((e) => {
              const open = expanded.has(e.path);
              const path = e.path;
              return (
                <div className="diffRow" key={path}>
                  <div className="diffHeading">
                    <button
                      type="button"
                      className="diffToggle"
                      aria-expanded={open}
                      title={`${entryLabel(e)} · ${path}`}
                      ref={(el) => {
                        if (el) rows.current.set(path, el);
                        else rows.current.delete(path);
                      }}
                      onClick={() => {
                        if (!open) return reveal(path);
                        const next = new Set(expanded);
                        next.delete(path);
                        setExpanded(next);
                      }}
                    >
                      <PathIcon path={path} />
                      <PathLabel path={path} />
                      {open ? <ChevronDown /> : <ChevronRight />}
                      <FileCounts change={e} />
                    </button>
                    {project.status === 'ready' && e.status !== 'D' && (
                      <OpenInCode path={path} openFile={props.openFile} />
                    )}
                  </div>
                  {open && (
                    <>
                      {e.from && <p className="gitOrigin">来自 {e.from}</p>}
                      <GitPatch
                        done={props.reload}
                        client={client}
                        project={project}
                        query={{ ...detail, path, snapshot: data?.snapshot }}
                      />
                    </>
                  )}
                </div>
              );
            })}
          {more}
        </div>
        {tree && (
          <ReviewTree
            client={client}
            project={project}
            changes={detail && data ? entries : undefined}
            fileFilter={detail ? { value: filter, set: search } : undefined}
            active={active}
            reveal={reveal}
            openFile={props.openFile}
          />
        )}
      </div>
    </>
  );
}
