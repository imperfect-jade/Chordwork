import {
  approvalNames,
  ChatClient,
  fullWarning,
  inFileHistory,
  type RecoveryTarget,
  type TaskQuery,
} from '@chordwork/client';
import {
  Activity,
  ArrowUp,
  ChevronDown,
  CodeXml,
  ExternalLink,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  Laptop,
  Lightbulb,
  PanelLeft,
  PanelRight,
  Plus,
  Search,
  Settings,
  Square,
  Terminal,
  Workflow,
  X,
} from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Mark, Pair } from './Access.js';
import { ChangePill } from './Changes.js';
import { ApprovalCard } from './Commands.js';
import { useConversationDrag } from './conversation-drag.js';
import type { GitView } from './GitReview.js';
import { Limits } from './Limits.js';
import PermissionSelect, { ApprovalOptions } from './PermissionSelect.js';
import type { ProjectAction } from './ProjectDialog.js';
import ProjectSettings from './ProjectSettings.js';
import { folderState, ProjectTree } from './ProjectTree.js';
import { QuestionsPanel } from './Questions.js';
import { RecentWork } from './RecentWork.js';
import RightPanel from './RightPanel.js';
import { SkillPicker } from './SkillPicker.js';
import { TaskPanel, TaskSummary } from './TaskPanel.js';

import UsageStrip from './UsageStrip.js';
import { explain, useChat } from './useChat.js';

const Debug = lazy(() => import('./Debug.js'));
const Plugins = lazy(() => import('./Plugins.js'));
const Services = lazy(() => import('./Services.js'));
const QuotaPanel = lazy(() => import('./QuotaPanel.js'));
const Message = lazy(() => import('./Message.js'));
const ProjectDialog = lazy(() => import('./ProjectDialog.js'));
const ChangePanel = lazy(() => import('./ChangePanel.js'));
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

type SelectedChange = { turnId: string; path?: string | undefined };

function Workspace({ client, expire }: { client: ChatClient; expire: () => void }) {
  const c = useChat(client, expire);
  const [picker, setPicker] = useState<'menu' | 'shortcut'>();
  const pickSkill = !!picker;
  const shortcut = /(?:^|\s)\$([\p{L}\p{N}_-]*)$/u;
  const [debug, setDebug] = useState(false);
  const showDebug = () => {
    setDebug(true);
    if (innerWidth <= 760) setNav(false);
  };
  const [action, setAction] = useState<ProjectAction>();
  const { project } = c;
  const discussion = c.chat?.workflow;
  const [settings, setSettings] = useState<'pick' | 'api' | 'plugins'>();
  const [query, search] = useState('');
  const [nav, setNav] = useState(() => window.innerWidth > 760);
  const [tasks, setTasks] = useState<false | TaskQuery['scope']>(false);
  const [details, setDetails] = useState<boolean | SelectedChange | GitView>(false);
  const reviewFile = useCallback((turnId: string, path?: string) => {
    setTasks(false);
    setDetails({ turnId, path });
  }, []);
  const [settingsProjectId, setSettingsProjectId] = useState('');
  const projectSettings = c.projects.find((p) => p.id === settingsProjectId);
  const [recovery, setRecovery] = useState<RecoveryTarget>();
  const [actionNotice, setActionNotice] = useState('');
  const [moving, setMoving] = useState(false);
  const moveInFlight = useRef(false);
  async function openInCode(path = '') {
    if (!project) return;
    setActionNotice('');
    try {
      const link = document.createElement('a');
      link.href = await client.editorUri(project.id, project.bindingVersion, path);
      link.click();
    } catch (error) {
      setActionNotice(`无法用 VS Code 打开。${explain(error)}`);
    }
  }
  const reviewing = c.running?.commands?.find((cmd) => cmd.state === 'reviewing');
  const pendingCommand = c.running?.commands?.find((cmd) => cmd.state === 'waiting');
  const latestTurn = c.turns.at(-1);
  const latestRestorable = c.turns.findLastIndex(
    (turn) =>
      project &&
      inFileHistory(turn, project.fileHistoryFrom) &&
      turn.changes?.some((change) => !change.applied.undone),
  );
  const scroller = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const actions = useRef<HTMLDivElement>(null);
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
    observer.observe(el);
    return () => observer.disconnect();
  }, [c.id]);
  const choose = (id: string, projectId?: string) => {
    c.choose(id, projectId);
    if (innerWidth <= 760) setNav(false);
    setDetails(false);
    setTasks(false);
    setSettingsProjectId('');
    setActionNotice('');
  };
  const inputReady = c.online && !c.loading && !c.sending && !c.setting;
  const drag = useConversationDrag(
    c.online && !c.sending && !action && !moving,
    async (chatId, target) => {
      const chat = c.index.chats.find((entry) => entry.id === chatId);
      if (!chat || chat.projectId || moveInFlight.current) return false;
      setActionNotice('');
      if (!target) {
        setAction({ kind: 'move', chat, create: true });
        return false;
      }
      moveInFlight.current = true;
      setMoving(true);
      try {
        await client.transfer(chatId, target);
        return true;
      } catch (error) {
        setActionNotice(explain(error));
        c.reload();
        return false;
      } finally {
        moveInFlight.current = false;
        setMoving(false);
      }
    },
  );
  const submit = () => {
    if (!inputReady) return;
    if (!c.connected && !c.question) {
      setSettings(c.index.models.length && !c.id ? 'pick' : 'api');
      return;
    }
    follow.current = true;
    void c.send();
  };
  const contextIndex = c.turns.findLastIndex((turn) => turn.status === 'completed');
  const contextTurn = c.turns[contextIndex];
  const canReadFiles = (mode: typeof c.permission) =>
    mode === 'read-only' || mode === 'workspace-write';
  const contextUsage =
    contextIndex >= (c.chat?.contextStart ?? 0) &&
    canReadFiles(contextTurn?.permission) === canReadFiles(c.permission)
      ? contextTurn?.contextUsage
      : undefined;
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
                {...drag.target()}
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
              settings={setSettingsProjectId}
              discuss={(p) => setAction({ kind: 'discuss', project: p })}
              drag={drag}
              openMove={(chat) => {
                setActionNotice('');
                setAction({ kind: 'move', chat });
              }}
            />
            <button type="button" className="settings" onClick={showDebug}>
              <Activity />
              调试
            </button>
            <button
              type="button"
              className="settings settingsEntry"
              aria-label="设置"
              onClick={() => {
                setSettings('api');
                if (innerWidth <= 760) setNav(false);
              }}
            >
              <Settings />
              设置
              <span title={c.online ? '本地服务已连接' : '正在连接本地服务…'}>
                <i className={c.online ? '' : 'offline'} />
                {c.online ? '已连接' : '连接中…'}
              </span>
            </button>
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
          {!nav && (
            <button
              type="button"
              className="icon debugShortcut"
              aria-label="调试"
              title="调试"
              onClick={showDebug}
            >
              <Activity />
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
          <Limits
            chat={c.id}
            project={c.projectId}
            index={c.index}
            change={c.setLimit}
            disabled={!inputReady}
          />
          {discussion && <span className="phase">需求讨论</span>}
          <div className="headerActions">
            {project && (
              <button
                type="button"
                className="transfer"
                aria-label="在 VS Code 中打开项目"
                title="在本机 VS Code 中打开项目"
                disabled={project.status !== 'ready' || !inputReady}
                onClick={() => void openInCode()}
              >
                <ExternalLink />
                <span>在 VS Code 中打开</span>
              </button>
            )}
            <button
              type="button"
              className="icon"
              title="后台任务"
              aria-label="后台任务"
              aria-expanded={!!tasks}
              onClick={() => setTasks(tasks ? false : 'chat')}
            >
              <Terminal />
            </button>
            {project && (
              <button
                type="button"
                title={details && !tasks ? '收起右侧栏' : '打开右侧栏'}
                aria-label={details && !tasks ? '收起右侧栏' : '打开右侧栏'}
                aria-expanded={!!details && !tasks}
                aria-controls={details ? 'right-panel' : undefined}
                className="icon"
                onClick={() => {
                  setTasks(false);
                  setDetails(tasks ? details || true : !details);
                }}
              >
                <PanelRight />
              </button>
            )}
          </div>
        </header>
        {project && project.status !== 'ready' && (
          <div className="folderAlert">
            {folderState[project.status]}，仍可继续文本对话。
            <button type="button" onClick={c.reload}>
              重新检查
            </button>
            <button
              type="button"
              disabled={!inputReady || !!c.running}
              onClick={() => setAction({ kind: 'rebind', project })}
            >
              重新绑定工作文件夹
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
                    client={client}
                    key={t.id}
                    turn={t}
                    review={reviewFile}
                    openRecovery={
                      project?.status === 'ready' &&
                      inFileHistory(t, project.fileHistoryFrom) &&
                      !discussion &&
                      !c.running &&
                      c.online
                        ? (target) =>
                            setRecovery({ ...target, bindingVersion: project.bindingVersion })
                        : undefined
                    }
                    canCheckpoint={index <= latestRestorable}
                  />
                ))}
                {c.turns
                  .slice(-1)
                  .map(
                    (t) =>
                      t.quota && (
                        <QuotaPanel
                          key={t.quota.offer ?? t.id}
                          turn={t}
                          client={client}
                          disabled={!c.online || !!c.running}
                        />
                      ),
                  )}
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
          {!c.question &&
            !pendingCommand &&
            !c.running?.fileApproval &&
            !c.running?.webApproval &&
            latestTurn &&
            !!latestTurn.changes?.length &&
            project &&
            inFileHistory(latestTurn, project.fileHistoryFrom) && (
              <ChangePill turn={latestTurn} review={reviewFile} />
            )}
          {c.notice && !projectSettings && (
            <p role="alert" className="error">
              {c.notice}
            </p>
          )}
          {actionNotice && (
            <p role="alert" className="error">
              {actionNotice}
            </p>
          )}
          {c.id && !c.connected && c.online && !c.loading && (
            <p className="error">
              原模型不可用。请在模型服务中恢复原连接，或选择其他模型新建对话。
            </p>
          )}
          {c.question && (
            <QuestionsPanel
              key={c.question.id}
              card={c.question}
              disabled={!inputReady}
              submit={(answers) => void c.reply({ answers })}
            />
          )}
          {c.online && latestTurn && latestTurn.status !== 'completed' && (
            <RecentWork
              key={[
                latestTurn.id,
                latestTurn.status,
                latestTurn.loop?.state,
                c.permission,
                project?.status,
                project?.bindingVersion,
              ].join('/')}
              client={client}
              turn={latestTurn}
              intervene={() => void c.intervene(latestTurn)}
            />
          )}
          {latestTurn?.status === 'paused' &&
            latestTurn.loop &&
            ['stop', 'paused', 'intervene', 'conflict'].includes(latestTurn.loop.state) && (
              <div className="loopNotice">
                在下方输入指导，按原任务剩余额度接续。
                <button
                  type="button"
                  disabled={!c.online || !c.draft.trim() || c.sending}
                  onClick={() => void c.guide(latestTurn)}
                >
                  按指导继续
                </button>
              </div>
            )}
          {c.running?.loop?.state === 'suspect' && (
            <section className="loopNotice" aria-label="可能在重复执行">
              <strong>需要核对进展</strong>
              <div>
                {c.running.loop.reason} 已检查 {c.running.loop.checks} / 2 批。
              </div>
              <button
                type="button"
                disabled={!c.online}
                onClick={() => {
                  if (c.running) void c.decideLoop(c.running, 'normal');
                }}
              >
                运行正常，继续
              </button>
              <button
                type="button"
                disabled={!c.online}
                onClick={() => {
                  if (c.running) void c.decideLoop(c.running, 'intervene');
                }}
              >
                介入并暂停
              </button>
            </section>
          )}
          {reviewing && c.running && (
            <div className="reviewTakeover">
              <span>独立审查中 · {reviewing.review?.model?.name}</span>
              <button
                type="button"
                disabled={!c.online}
                onClick={() => {
                  if (c.running) void c.takeOverReview(c.running, reviewing.id);
                }}
              >
                转本人审批
              </button>
            </div>
          )}
          {project && <TaskSummary turns={c.turns} open={() => setTasks('chat')} />}
          {c.running && (pendingCommand || c.running.fileApproval || c.running.webApproval) ? (
            <ApprovalCard
              key={c.running.webApproval?.id ?? c.running.fileApproval?.id ?? pendingCommand?.id}
              command={pendingCommand}
              turn={c.running}
              online={c.online}
              decide={c.decide}
              stop={c.cancel}
            />
          ) : (
            <div className="composeStack">
              {!c.id && (
                <div className="composeContext">
                  <span>
                    <Laptop />
                    此计算机
                  </span>
                  <label className="projectChoice" title={project?.root ?? '选择项目'}>
                    <Folder />
                    <span>{project?.name ?? '选择项目'}</span>
                    <ChevronDown />
                    <select
                      aria-label="选择项目"
                      value={c.projectId ?? ''}
                      disabled={!inputReady}
                      onChange={(event) => choose('', event.target.value)}
                    >
                      <option value="">独立对话</option>
                      {c.projects.map((p) => (
                        <option key={p.id} value={p.id} title={p.root} data-detail={p.root}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              )}
              <div className="composer">
                {c.approval === 'full' && c.permission === 'workspace-write' && (
                  <strong className="fullAccessNotice" role="alert">
                    {fullWarning}
                  </strong>
                )}
                {c.skill && (
                  <button
                    type="button"
                    className="reportChip"
                    disabled={c.sending}
                    onClick={() => c.setSkill()}
                    title="移除本轮 Skill"
                  >
                    <span>Skill · {c.skill.name}</span>
                    <X />
                  </button>
                )}
                {c.frameReport && (
                  <button
                    type="button"
                    className="reportChip"
                    disabled={c.sending}
                    onClick={() => c.setFrameReport('')}
                    title="移除本轮报告"
                  >
                    <span>帧时间分析 · {c.frameReport}</span>
                    <X />
                  </button>
                )}
                <textarea
                  aria-label="输入消息"
                  rows={1}
                  maxLength={8000}
                  ref={editor}
                  readOnly={c.sending || c.loading}
                  aria-busy={c.loading}
                  placeholder={
                    c.loading
                      ? '正在读取对话…'
                      : c.question
                        ? '直接回复或追问…'
                        : discussion
                          ? '与主 Agent 讨论需求…'
                          : latestTurn?.status === 'paused'
                            ? '回复上方问题或继续讨论…'
                            : '随心输入'
                  }
                  value={c.draft}
                  onChange={(e) => {
                    const next = e.target.value;
                    c.setDraft(next);
                    if (picker === 'shortcut' && !shortcut.test(next))
                      actions.current?.hidePopover();
                    if (
                      inputReady &&
                      !c.running &&
                      e.target.selectionStart === next.length &&
                      /(?:^|\s)\$$/.test(next)
                    ) {
                      setPicker('shortcut');
                      actions.current?.showPopover();
                    }
                  }}
                  onKeyDown={(e) => {
                    if (picker === 'shortcut' && e.key === 'ArrowDown') {
                      const first =
                        actions.current?.querySelector<HTMLButtonElement>('.skillPicker button');
                      if (first) {
                        e.preventDefault();
                        first.focus();
                      }
                    }
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing && picker === 'shortcut')
                      actions.current?.hidePopover();
                    if (
                      e.key === 'Enter' &&
                      !e.shiftKey &&
                      !e.nativeEvent.isComposing &&
                      (!c.running || c.question)
                    ) {
                      e.preventDefault();
                      if (c.draft.trim()) submit();
                    }
                  }}
                />
                <div className="composeTools">
                  <button
                    type="button"
                    className="moreTools"
                    aria-label="更多操作"
                    title="更多操作"
                    popoverTarget="composeActions"
                  >
                    <Plus />
                  </button>
                  <button
                    type="button"
                    className="mcpShortcut"
                    title="管理 MCP 和测试连接"
                    aria-label="管理 MCP"
                    onClick={() => setSettings('plugins')}
                  >
                    MCP · {project?.sandboxRequired ? '离线' : c.index.webEnabled ? '开' : '关'}
                  </button>
                  <div
                    id="composeActions"
                    className="composeActions"
                    ref={actions}
                    popover="auto"
                    onToggle={(e) => {
                      if (e.newState === 'closed') setPicker(undefined);
                    }}
                  >
                    <button
                      type="button"
                      aria-expanded={pickSkill}
                      disabled={!inputReady || !!c.running}
                      onClick={() => setPicker(pickSkill ? undefined : 'menu')}
                    >
                      选择 Skill
                    </button>
                    {pickSkill && inputReady && !c.running && (
                      <SkillPicker
                        filter={picker === 'shortcut' ? (shortcut.exec(c.draft)?.[1] ?? '') : ''}
                        key={c.scope}
                        client={client}
                        project={c.permission && c.permission !== 'none' ? project : undefined}
                        select={(entry) => {
                          if (picker === 'shortcut')
                            c.setDraft(c.draft.replace(/\$[\p{L}\p{N}_-]*$/u, ''));
                          c.setSkill(entry);
                          actions.current?.hidePopover();
                          editor.current?.focus();
                        }}
                      />
                    )}
                    {project && c.permission && (
                      <label htmlFor="sessionPermission">
                        会话权限
                        <PermissionSelect
                          id="sessionPermission"
                          value={c.override ?? 'inherit'}
                          projectDefault={project.defaultPermission}
                          disabled={!inputReady || !!c.running}
                          change={(value) => void c.changePermission('chat', value)}
                        />
                      </label>
                    )}
                    {project && !c.id && (
                      <button
                        type="button"
                        onClick={() => {
                          actions.current?.hidePopover();
                          setAction({ kind: 'discuss', project });
                        }}
                      >
                        <Workflow />
                        新建工作流
                      </button>
                    )}
                    {c.permission && c.permission !== 'none' && (
                      <label>
                        本轮帧时间分析
                        <input
                          className="reportPath"
                          placeholder="项目内路径，如 frames.json"
                          value={c.frameReport}
                          disabled={!inputReady || !!c.running}
                          onChange={(e) => c.setFrameReport(e.target.value)}
                        />
                        <small>JSON 毫秒数组，如 [12, 20, 15]。按 60 FPS 统计慢帧。</small>
                      </label>
                    )}
                    {ideas.map(({ icon: Icon, title, text }) => (
                      <button
                        type="button"
                        key={title}
                        onClick={() => {
                          actions.current?.hidePopover();
                          c.setDraft(c.draft + text);
                          editor.current?.focus();
                        }}
                      >
                        <Icon />
                        {title}
                      </button>
                    ))}
                  </div>
                  {project && c.permission && c.permission !== 'none' && (
                    <label
                      className="approvalChoice"
                      title={
                        project.sandboxRequired
                          ? '强制离线沙箱，禁止提权'
                          : c.permission === 'workspace-write'
                            ? '常规命令直接运行，脚本和风险操作需审查或本人确认。'
                            : '只读沙箱内直接运行，提权时询问我。'
                      }
                    >
                      {approvalNames[c.approval]}
                      <select
                        aria-label="命令审批"
                        value={c.approvalOverride ?? 'inherit'}
                        disabled={!inputReady || !!c.running}
                        onChange={(e) => void c.setPolicy('chat', e.target.value)}
                      >
                        <option value="inherit">
                          跟随项目 · {approvalNames[project.defaultApproval ?? 'ask']}
                        </option>
                        <ApprovalOptions
                          sandboxRequired={project.sandboxRequired}
                          writable={c.permission === 'workspace-write'}
                        />
                      </select>
                    </label>
                  )}
                  {project && c.permission && c.permission !== 'workspace-write' && (
                    <span className="scopeNote">
                      {c.permission === 'none' ? '无文件访问' : '只读'}
                    </span>
                  )}
                  <button
                    type="button"
                    className="picker"
                    onClick={() => setSettings(c.index.models.length ? 'pick' : 'api')}
                    title={c.model?.endpoint}
                  >
                    <span>
                      {c.model?.name ?? (c.index.models.length ? '选择模型' : '添加模型')}
                      {c.model?.label &&
                      c.index.models.filter((m) => m.name === c.model?.name).length > 1
                        ? ` · ${c.model.label}`
                        : ''}
                    </span>
                    <ChevronDown />
                  </button>
                  {c.running && (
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
                  )}
                  {(!c.running || c.question) && (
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
            </div>
          )}
          {c.id && <UsageStrip turns={c.turns} context={contextUsage} />}
        </div>
      </main>
      {((project && details) || tasks) && (
        <RightPanel nav={nav}>
          {tasks && (
            <TaskPanel
              key={`${c.id}:${project?.id}`}
              chatId={c.id}
              projectId={project?.id}
              scope={tasks === 'project' && !project ? 'chat' : tasks}
              select={setTasks}
              events={c.taskEvents}
              client={client}
              close={() => setTasks(false)}
            />
          )}
          {project &&
            details &&
            (!discussion ? (
              <Suspense
                fallback={
                  <span className="panelLoading" role="status">
                    正在加载差异…
                  </span>
                }
              >
                <ChangePanel
                  key={`${project.id}:${project.bindingVersion}:${typeof details === 'object' ? 'turn' : details}`}
                  gitView={
                    typeof details === 'object'
                      ? undefined
                      : details === true
                        ? 'unstaged'
                        : details
                  }
                  selectGit={setDetails}
                  client={client}
                  project={project}
                  turns={c.turns}
                  selected={typeof details === 'object' ? details : undefined}
                  review={reviewFile}
                  canUndo={c.online && !c.running && project.status === 'ready'}
                  openFile={openInCode}
                  close={() => setDetails(false)}
                />
              </Suspense>
            ) : (
              <aside className="details panelOverview" aria-label="工作区详情">
                <div className="row panelTop">
                  <h2>工作流</h2>
                  <button
                    type="button"
                    className="icon"
                    aria-label="关闭右侧栏"
                    onClick={() => setDetails(false)}
                  >
                    <X />
                  </button>
                </div>
                <div className="workflowStatus">
                  <strong>{c.chat?.title}</strong>
                  <small>需求讨论 · 尚未派发</small>
                </div>
              </aside>
            ))}
        </RightPanel>
      )}
      {projectSettings && (
        <ProjectSettings
          project={projectSettings}
          permission={
            projectSettings.id === c.projectId
              ? (c.permission ?? projectSettings.defaultPermission)
              : projectSettings.defaultPermission
          }
          disabled={
            !inputReady ||
            c.index.chats.some((chat) => chat.projectId === projectSettings.id && chat.running)
          }
          notice={c.notice}
          close={() => setSettingsProjectId('')}
          recheck={c.reload}
          rebind={() => {
            setSettingsProjectId('');
            setAction({ kind: 'rebind', project: projectSettings });
          }}
          index={c.index}
          setPolicy={(scope, value) => c.setPolicy(scope, value, projectSettings)}
          changeDefault={(value) => void c.changePermission('project', value, projectSettings)}
          setLimit={c.setLimit}
        />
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
              if (action.kind === 'rebind') c.reload();
              else {
                search('');
                if (action.kind !== 'move') choose(id, projectId);
              }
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
      {debug && (
        <Suspense fallback={<span role="status">正在加载调试…</span>}>
          <Debug
            client={client}
            chats={c.index.chats}
            projects={c.projects}
            current={c.id}
            openChat={(chat) => {
              setDebug(false);
              choose(chat.id, chat.projectId);
            }}
            waiting={!!pendingCommand || !!c.running?.fileApproval || !!c.running?.webApproval}
            close={() => {
              setDebug(false);
              // The viewport can shrink while the modal is open.
              if (innerWidth <= 760) setNav(false);
            }}
          />
        </Suspense>
      )}
      {settings && (
        <Suspense fallback={<span role="status">正在加载设置…</span>}>
          <Services
            chatId={c.chat?.id}
            projectId={project?.id}
            initial={settings}
            plugins={
              <Suspense fallback={<p role="status">正在加载插件…</p>}>
                <Plugins
                  key={c.scope}
                  client={client}
                  project={project}
                  readable={!!c.permission && c.permission !== 'none'}
                  ready={inputReady && !c.running}
                  initialMcp={settings === 'plugins'}
                  webAccess={!!c.index.webEnabled}
                  grantedChat={c.index.webSessions?.includes(c.id) ? c.id : undefined}
                  selected={c.skill?.id}
                  select={(entry) => {
                    c.setSkill(entry);
                    if (innerWidth <= 760) setNav(false);
                    setSettings(undefined);
                    requestAnimationFrame(() => editor.current?.focus());
                  }}
                />
              </Suspense>
            }
            terminal={
              <section className="terminalSettings">
                <h3>会话终端</h3>
                {project && c.permission && c.permission !== 'none' ? (
                  <>
                    <p>
                      仅用于{c.id ? '当前' : '即将创建的'}项目对话 · {project.name}
                    </p>
                    <label>
                      前台命令解释器{' '}
                      <select
                        className="shellPicker"
                        aria-label="前台命令解释器"
                        title="前台命令解释器"
                        value={c.shell}
                        disabled={!inputReady || !!c.running}
                        onChange={(e) => void c.changeShell(e.target.value as typeof c.shell)}
                      >
                        <option value="auto">Git Bash 优先</option>
                        <option value="bash">Git Bash</option>
                        <option value="powershell">Windows PowerShell</option>
                      </select>
                    </label>
                    <p>
                      选择「Git Bash 优先」时，如果 Git Bash 不可用，将说明原因并尝试已通过检查的
                      Windows PowerShell。
                    </p>
                    {c.running && <p>回合结束后可切换解释器。</p>}
                    {c.notice && (
                      <p role="alert" className="error">
                        {c.notice}
                      </p>
                    )}
                  </>
                ) : (
                  <p>请打开普通项目对话并开启文件访问，再选择 Git Bash 或 Windows PowerShell。</p>
                )}
              </section>
            }
            client={client}
            models={c.index.models}
            selected={c.model}
            locked={!!c.id}
            close={() => setSettings(undefined)}
            accept={(key) => {
              c.setModel(key);
              if (c.id && key !== c.model?.key) choose('', c.projectId);
              setSettings(undefined);
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
