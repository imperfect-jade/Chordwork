import { ChatClient, type FileChange, type RecoveryTarget } from '@chordwork/client';
import {
  ArrowUp,
  ChevronDown,
  CodeXml,
  FileText,
  FolderInput,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  FolderTree,
  Lightbulb,
  PanelLeft,
  PanelRight,
  Plus,
  Search,
  Settings2,
  Square,
  Workflow,
  X,
} from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Mark, Pair } from './Access.js';
import PermissionSelect from './PermissionSelect.js';
import type { ProjectAction } from './ProjectDialog.js';
import { folderState, ProjectTree } from './ProjectTree.js';
import { useChat } from './useChat.js';

const Services = lazy(() => import('./Services.js'));
const Message = lazy(() => import('./Message.js'));
const ProjectDialog = lazy(() => import('./ProjectDialog.js'));
const Files = lazy(() => import('./Files.js'));
const FileReview = lazy(() => import('./FileReview.js'));
const RecoveryDialog = lazy(() => import('./RecoveryDialog.js'));
const initial = new URLSearchParams(location.hash.slice(1)).get('pair') ?? '';
if (initial) window.history.replaceState(null, '', location.pathname);

export function App() {
  const [token, setToken] = useState(initial ? '' : (sessionStorage.getItem('bearer') ?? ''));
  const [code, setCode] = useState(initial);
  useEffect(() => {
    function newLink() {
      const value = new URLSearchParams(location.hash.slice(1)).get('pair');
      if (!value) return;
      window.history.replaceState(null, '', location.pathname);
      setToken('');
      setCode(value);
    }
    window.addEventListener('hashchange', newLink);
    return () => window.removeEventListener('hashchange', newLink);
  }, []);
  const client = useMemo(() => new ChatClient(location.origin, token), [token]);
  const expire = useCallback(() => {
    sessionStorage.removeItem('bearer');
    setCode('');
    setToken('');
  }, []);
  const connect = useCallback(
    async (value: string) => {
      const next = await client.pair(value);
      sessionStorage.setItem('bearer', next);
      setToken(next);
    },
    [client],
  );
  return token ? (
    <Workspace client={client} expire={expire} />
  ) : (
    <Pair connect={connect} initial={code} />
  );
}

const ideas = [
  {
    icon: CodeXml,
    title: '解释代码',
    text: '请逐步解释下面这段代码，并指出容易忽略的边界情况。\n\n',
  },
  { icon: Lightbulb, title: '梳理思路', text: '请先和我讨论需求，帮我梳理下面这个想法。\n\n' },
  { icon: FileText, title: '润色文字', text: '请保留原意，让下面这段文字更清晰自然。\n\n' },
];

function Workspace({ client, expire }: { client: ChatClient; expire: () => void }) {
  const c = useChat(client, expire);
  const [action, setAction] = useState<ProjectAction>();
  const [fileView, viewFiles] = useState(false);
  const { project } = c;
  const discussion = c.chat?.workflow;
  const [models, setModels] = useState<'pick' | 'api'>();
  const [query, search] = useState('');
  const [nav, setNav] = useState(() => window.innerWidth > 760);
  const [details, setDetails] = useState<boolean | FileChange>(false);
  const [recovery, setRecovery] = useState<RecoveryTarget>();
  const changes = c.turns.at(-1)?.changes;
  const latestRestorable = c.turns.findLastIndex((turn) =>
    turn.changes?.some((change) => change.applied && !change.applied.undone),
  );
  const reviewedChange =
    typeof details === 'object' && details.applied
      ? (c.turns
          .find((turn) => turn.id === details.applied?.turnId)
          ?.changes?.find((change) => change.path === details.path) ?? details)
      : details;
  const scroller = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const editor = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    follow.current = true;
    if (!c.id && innerWidth > 760) editor.current?.focus();
    const el = scroller.current;
    if (!el?.firstElementChild) return;
    const observer = new ResizeObserver(() => {
      if (follow.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [c.id]);
  const choose = (id: string, projectId?: string) => {
    c.choose(id, projectId);
    if (innerWidth <= 760) setNav(false);
    setDetails(false);
  };
  const inputReady = c.online && !c.loading && !c.sending && !c.setting;
  const submit = () => {
    if (!inputReady) return;
    if (!c.connected) {
      setModels(c.index.models.length && !c.id ? 'pick' : 'api');
      return;
    }
    follow.current = true;
    void c.send();
  };
  const total = c.turns.reduce(
    (n, t) =>
      t.usage ? n + t.usage.input + t.usage.output + t.usage.cacheRead + t.usage.cacheWrite : n,
    0,
  );
  return (
    <div className="app">
      {nav && (
        <>
          <button
            type="button"
            className="shade"
            aria-label="收起导航"
            onClick={() => setNav(false)}
          />
          <aside className="nav">
            <div className="row">
              <div className="brand">
                <Mark />
                Chordwork
              </div>
              <button
                type="button"
                className="icon"
                aria-label="折叠侧栏"
                onClick={() => setNav(false)}
              >
                <PanelLeft />
              </button>
            </div>
            <div className="newActions">
              <button type="button" className="new" onClick={() => choose('')}>
                <Plus />
                新对话
              </button>
              <button
                type="button"
                className="newProject"
                onClick={() => setAction({ kind: 'new' })}
                disabled={c.sending}
              >
                <FolderPlus />
                新项目
              </button>
            </div>
            <label className="search">
              <Search />
              <input
                aria-label="搜索对话"
                placeholder="搜索项目或对话"
                value={query}
                onChange={(e) => search(e.target.value)}
              />
            </label>
            <ProjectTree
              projects={c.projects}
              chats={c.index.chats}
              current={c.id}
              projectId={c.projectId}
              query={query}
              choose={choose}
              discuss={(p) => setAction({ kind: 'discuss', project: p })}
            />
            <button type="button" className="settings" onClick={() => setModels('api')}>
              <Settings2 />
              模型服务<span>{c.index.models.length}</span>
            </button>
            <div className="service">
              <i className={c.online ? '' : 'offline'} />
              {c.online ? '本地服务已连接' : '正在连接本地服务…'}
            </div>
          </aside>
        </>
      )}
      <main className={c.id ? 'conversation' : 'welcome'}>
        <header>
          {!nav && (
            <button
              type="button"
              className="icon"
              aria-label="展开侧栏"
              onClick={() => setNav(true)}
            >
              <PanelLeft />
            </button>
          )}
          {project && (
            <button
              type="button"
              className="crumb"
              title={project.root}
              onClick={() => choose('', project.id)}
            >
              <FolderOpen />
              <span>{project.name}</span>
            </button>
          )}
          {project && <span className="slash">/</span>}
          <strong>{c.chat?.title ?? '新对话'}</strong>
          {discussion && <span className="phase">需求讨论</span>}
          {project && (
            <button
              type="button"
              className="transfer"
              aria-label="项目文件"
              title="项目文件"
              disabled={project.status !== 'ready' || !inputReady}
              onClick={() => viewFiles(true)}
            >
              <FolderTree />
              <span>项目文件</span>
            </button>
          )}
          {c.chat && !c.projectId && (
            <button
              type="button"
              title="转入项目"
              aria-label="转入项目"
              className="transfer"
              disabled={c.sending}
              onClick={() => {
                if (c.chat) setAction({ kind: 'move', chat: c.chat });
              }}
            >
              <FolderInput />
              <span>转入项目</span>
            </button>
          )}
          <button
            type="button"
            title="对话详情"
            aria-label="对话详情"
            className="icon"
            onClick={() => setDetails(details !== true)}
          >
            <PanelRight />
          </button>
        </header>
        {project && project.status !== 'ready' && (
          <div className="folderAlert">
            {folderState[project.status]}，仍可继续文本对话。
            <button type="button" onClick={c.reload}>
              重新检查
            </button>
          </div>
        )}
        {c.id ? (
          <div
            className="timeline"
            ref={scroller}
            onScroll={(e) => {
              const el = e.currentTarget;
              follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 90;
            }}
          >
            <div className="column">
              {c.loading && <p>正在读取对话…</p>}
              {!c.loading && discussion && !c.turns.length && (
                <div className="discussionIntro">
                  <Workflow />
                  <h2>先聊聊「{c.chat?.title}」</h2>
                  <p>
                    可以从目标、已有要求或验收标准开始。主 Agent 会帮你理清需求，当前不会派发任务。
                  </p>
                </div>
              )}
              <Suspense fallback={<p>正在显示消息…</p>}>
                {c.turns.map((t, index) => (
                  <Message
                    key={t.id}
                    turn={t}
                    review={setDetails}
                    openRecovery={
                      project && !discussion && !c.running && c.online ? setRecovery : undefined
                    }
                    canCheckpoint={index <= latestRestorable}
                  />
                ))}
              </Suspense>
            </div>
          </div>
        ) : (
          <div className="hero">
            {project ? (
              <>
                <FolderOpen className="projectHero" />
                <h1>{project.name}</h1>
                <small title={project.root}>{project.root}</small>
              </>
            ) : (
              <>
                <Mark />
                <h1>今天想一起做什么？</h1>
              </>
            )}
          </div>
        )}
        <div className="column controls">
          {changes && changes.length > 0 && (
            <div className="changeStrip">
              <span>
                {changes[0]?.applied ? '本轮修改' : '本轮建议'} · {changes.length} 个文件
              </span>
              {changes.slice(0, 2).map((change) => (
                <button
                  type="button"
                  title={change.path}
                  key={change.path}
                  onClick={() => setDetails(change)}
                >
                  <FileText />
                  <span>{change.path}</span>
                </button>
              ))}
              {changes.length > 2 && (
                <button type="button" className="linkButton" onClick={() => setDetails(true)}>
                  查看全部
                </button>
              )}
            </div>
          )}
          {c.notice && (
            <p role="alert" className="error">
              {c.notice}
            </p>
          )}
          {c.id && !c.connected && c.online && !c.loading && (
            <p className="error">
              原模型不可用。请在模型服务中恢复原连接，或选择其他模型新建对话。
            </p>
          )}
          <div className="composer">
            {c.files && (
              <div className="fileScope">
                <div>
                  {c.files.directory && (
                    <button
                      type="button"
                      disabled={c.sending}
                      title={c.files.directory.path || '项目根目录'}
                      aria-label="移除目录授权"
                      onClick={() => c.setFiles(undefined)}
                    >
                      <FolderSearch />
                      {c.files.directory.editable ? '可写目录' : '只读探索'}
                      <span>{c.files.directory.path || '项目根目录'}</span>
                      <X />
                    </button>
                  )}
                  {c.files.entries.map((entry) => (
                    <button
                      type="button"
                      key={entry.path}
                      title={entry.path}
                      aria-label={`移除 ${entry.path}`}
                      disabled={c.sending}
                      onClick={() => {
                        if (!c.files) return;
                        const entries = c.files.entries.filter((f) => f.path !== entry.path);
                        c.setFiles(entries.length ? { ...c.files, entries } : undefined);
                      }}
                    >
                      {entry.editable ? '可写' : '只读'} <span>{entry.path}</span>
                      <X />
                    </button>
                  ))}
                </div>
                <label>
                  {c.files.directory
                    ? '本轮模型可按需读取目录及子目录'
                    : '仅本轮向所选模型提供文件'}{' '}
                  · 最多
                  <select
                    aria-label="本轮模型请求上限"
                    disabled={c.sending}
                    value={c.files.maxRequests}
                    onChange={(e) =>
                      c.files && c.setFiles({ ...c.files, maxRequests: Number(e.target.value) })
                    }
                  >
                    {Array.from({ length: 12 }, (_, i) => i + 1).map((count) => (
                      <option key={count}>{count}</option>
                    ))}
                  </select>
                  次请求，可能多次计费
                </label>
              </div>
            )}
            <textarea
              aria-label="输入消息"
              rows={3}
              maxLength={8000}
              ref={editor}
              readOnly={c.sending || c.loading}
              aria-busy={c.loading}
              placeholder={
                c.loading
                  ? '正在读取对话…'
                  : discussion
                    ? '与主 Agent 讨论需求…'
                    : project
                      ? '开始项目对话…'
                      : '向 Chordwork 提问…'
              }
              value={c.draft}
              onChange={(e) => c.setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !c.running) {
                  e.preventDefault();
                  if (c.draft.trim()) submit();
                }
              }}
            />
            <div className="row">
              <button
                type="button"
                className="picker"
                onClick={() => setModels(c.index.models.length ? 'pick' : 'api')}
                title={c.model?.endpoint}
              >
                <span className="pi">π</span>
                <span>
                  {c.model?.name ?? (c.index.models.length ? '选择模型' : '添加模型')}
                  {c.model?.label &&
                  c.index.models.filter((m) => m.name === c.model?.name).length > 1
                    ? ` · ${c.model.label}`
                    : ''}
                </span>
                <ChevronDown />
              </button>
              {project && c.permission && (
                <PermissionSelect
                  value={c.override ?? 'inherit'}
                  projectDefault={project.defaultPermission}
                  disabled={!inputReady || !!c.running}
                  change={(value) => void c.changePermission('chat', value)}
                />
              )}
              {c.permission && c.permission !== 'none' && (
                <button
                  type="button"
                  aria-label="探索目录"
                  title="只允许 Pi 本轮访问指定目录或文件"
                  className="exploreButton"
                  disabled={!inputReady}
                  onClick={() => viewFiles(true)}
                >
                  <FolderSearch />
                  <span>限定范围</span>
                </button>
              )}
              {c.running ? (
                <button
                  className="send"
                  type="button"
                  title="停止生成"
                  aria-label="停止生成"
                  onClick={() => {
                    if (c.running) void c.cancel(c.running);
                  }}
                >
                  <Square size={14} fill="currentColor" />
                </button>
              ) : (
                <button
                  className="send"
                  type="button"
                  title="发送消息"
                  aria-label="发送消息"
                  disabled={!c.draft.trim() || !inputReady}
                  onClick={submit}
                >
                  <ArrowUp size={20} />
                </button>
              )}
            </div>
          </div>
          {!c.id ? (
            <div className="ideas">
              {project && (
                <button type="button" onClick={() => setAction({ kind: 'discuss', project })}>
                  <Workflow />
                  新建工作流
                </button>
              )}
              {ideas.map(({ icon: Icon, title, text }) => (
                <button
                  type="button"
                  key={title}
                  onClick={() => {
                    c.setDraft(text);
                    editor.current?.focus();
                  }}
                >
                  <Icon />
                  {title}
                </button>
              ))}
            </div>
          ) : (
            <div className="footnote">
              {c.loading
                ? '正在读取对话…'
                : c.connected
                  ? 'Enter 发送 · Shift + Enter 换行'
                  : '点击模型名称配置连接'}
            </div>
          )}
        </div>
      </main>
      {project && typeof reviewedChange === 'object' && (
        <Suspense fallback={null}>
          <FileReview
            key={reviewedChange.path + (reviewedChange.applied?.turnId ?? '')}
            projectId={project.id}
            client={client}
            change={reviewedChange}
            close={() => setDetails(false)}
          />
        </Suspense>
      )}
      {details === true && (
        <aside className="details">
          <div className="row">
            <h2>对话详情</h2>
            <button
              className="icon"
              type="button"
              onClick={() => setDetails(false)}
              aria-label="关闭详情"
            >
              <X />
            </button>
          </div>
          <dl>
            <dt>运行环境</dt>
            <dd>Pi · {discussion ? '工作流主会话' : project ? '项目对话' : '独立对话'}</dd>
            {changes && changes.length > 0 && (
              <>
                <dt>{changes[0]?.applied ? '本轮修改' : '本轮修改建议'}</dt>
                {changes.map((change) => (
                  <dd key={change.path}>
                    <button type="button" className="changeLink" onClick={() => setDetails(change)}>
                      <FileText />
                      {change.path}
                    </button>
                  </dd>
                ))}
              </>
            )}
            {project && (
              <>
                <dt>项目</dt>
                <dd>{project.name}</dd>
                {!discussion && (
                  <>
                    <dt>项目默认权限</dt>
                    <dd>
                      <PermissionSelect
                        value={project.defaultPermission}
                        disabled={!inputReady || !!c.running}
                        change={(value) => void c.changePermission('project', value)}
                      />
                    </dd>
                    <dd>修改后对跟随项目的会话生效。已单独设置的会话保持原权限。</dd>
                    {c.permission && c.permission !== 'none' && (
                      <>
                        <dt>工作区每轮最多请求</dt>
                        <dd>
                          <select
                            aria-label="工作区请求上限"
                            value={c.limit}
                            onChange={(e) => c.setLimit(Number(e.target.value))}
                          >
                            {Array.from({ length: 12 }, (_, i) => i + 1).map((count) => (
                              <option key={count}>{count}</option>
                            ))}
                          </select>{' '}
                          次 · 可能多次计费
                        </dd>
                      </>
                    )}
                  </>
                )}
                <dt>工作文件夹 · {folderState[project.status]}</dt>
                <dd>{project.root}</dd>
                <dt>执行主机</dt>
                <dd>{project.host}</dd>
                <button type="button" className="linkButton recheck" onClick={c.reload}>
                  重新检查目录
                </button>
                {discussion && (
                  <>
                    <dt>工作流阶段</dt>
                    <dd>需求讨论 · 尚未派发</dd>
                  </>
                )}
              </>
            )}
            <dt>模型</dt>
            <dd>{c.model?.name ?? '待选择'}</dd>
            <dt>服务地址</dt>
            <dd>{c.model?.endpoint ?? '—'}</dd>
            <dt>已报告用量</dt>
            <dd>{total ? `${total.toLocaleString()} tokens` : '暂无数据'}</dd>
            <dt>对话轮数</dt>
            <dd>{c.turns.length}</dd>
            {c.id && (
              <>
                <dt>对话 ID</dt>
                <dd>{c.id}</dd>
              </>
            )}
          </dl>
          <p>
            对话保存在本机。发送时，输入和近期成功的对话会传给所选模型，可能产生费用。
            {project &&
              !discussion &&
              '模型可读取授权范围内的隐藏文件和忽略项。可写时直接修改文件，之后可查看差异和撤销。'}
          </p>
        </aside>
      )}
      {project && fileView && (
        <Suspense fallback={<span role="status">正在打开文件…</span>}>
          <Files
            client={client}
            project={project}
            close={() => viewFiles(false)}
            access={c.files}
            writable={c.permission === 'workspace-write'}
            select={c.permission && c.permission !== 'none' ? c.setFiles : undefined}
          />
        </Suspense>
      )}
      {action && (
        <Suspense fallback={null}>
          <ProjectDialog
            client={client}
            projects={c.projects}
            models={c.index.models}
            current={c.model}
            action={action}
            close={() => setAction(undefined)}
            complete={(id, projectId) => {
              search('');
              if (action.kind !== 'move') choose(id, projectId);
              setAction(undefined);
            }}
          />
        </Suspense>
      )}
      {recovery?.chatId === c.id && (
        <Suspense fallback={<span role="status">正在加载恢复预览…</span>}>
          <RecoveryDialog client={client} target={recovery} close={() => setRecovery(undefined)} />
        </Suspense>
      )}
      {models && (
        <Suspense fallback={<span role="status">正在加载模型服务…</span>}>
          <Services
            initial={models}
            client={client}
            models={c.index.models}
            selected={c.model}
            locked={!!c.id}
            close={() => setModels(undefined)}
            accept={(key) => {
              c.setModel(key);
              if (c.id && key !== c.model?.key) choose('', c.projectId);
              setModels(undefined);
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
