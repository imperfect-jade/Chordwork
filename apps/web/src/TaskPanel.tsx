import {
  type ChatClient,
  type CommandRecord,
  commandExit,
  commandPurpose,
  previewUrl,
  showInTaskPanel,
  type TaskQuery,
  type TaskSummaryRecord,
  type Turn,
  taskPanelDelayMs,
} from '@chordwork/client';
import { Activity, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { ProcessActions, states } from './Commands.js';
import './tasks.css';

function tasks(turns: Turn[]) {
  return turns.flatMap((turn) =>
    (turn.commands ?? [])
      .filter((c) => c.managed && c.startedAt !== undefined)
      .map((command) => ({ turn, command })),
  );
}

export function TaskSummary({ turns, open }: { turns: Turn[]; open: () => void }) {
  const [tick, refresh] = useState(0);
  const running = tasks(turns).filter(({ command }) => command.state === 'running');
  const now = Date.now();
  const count = running.filter(({ command }) => showInTaskPanel(command, now)).length;
  const next = running.reduce(
    (at, { command }) =>
      command.purpose !== 'temporary' && !showInTaskPanel(command, now)
        ? Math.min(at, (command.startedAt ?? 0) + taskPanelDelayMs)
        : at,
    Infinity,
  );
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => refresh(tick + 1), Math.max(1, next - Date.now()));
    return () => clearTimeout(timer);
  }, [next, tick]);
  return count ? (
    <button type="button" className="taskSummary" onClick={open}>
      <Activity size={15} />
      {count} 个活动任务<span>查看全部</span>
    </button>
  ) : null;
}

function TaskLog({ client, row }: { client: ChatClient; row: TaskSummaryRecord }) {
  const { turn, command, outputSize } = row;
  const [snapshot, setSnapshot] = useState<CommandRecord>();
  const [error, setError] = useState('');
  // A changed output size invalidates the expanded log, without polling.
  // biome-ignore lint/correctness/useExhaustiveDependencies: outputSize is the log revision
  useEffect(() => {
    let active = true;
    setError('');
    client
      .controlCommand({ action: 'read', chatId: turn.chatId, turnId: turn.id, id: command.id })
      .then(
        ({ command }) => {
          if (active) setSnapshot(command);
        },
        (e) => {
          if (active) setError(e.message);
        },
      );
    return () => {
      active = false;
    };
  }, [client, turn.chatId, turn.id, command.id, outputSize]);
  if (error) return <div role="alert">{error}</div>;
  if (!snapshot) return <small>正在读取日志…</small>;
  return (
    <pre>
      {snapshot.outputStart > 0 && '［已省略较早的输出］\n'}
      {snapshot.output || '暂无输出'}
    </pre>
  );
}

function TaskRow({
  client,
  row,
  now,
  source,
}: {
  client: ChatClient;
  row: TaskSummaryRecord;
  now: number;
  source: boolean;
}) {
  const { turn, command: c } = row;
  const [expanded, toggle] = useState(false);
  const url = previewUrl(c);
  const end = c.exitedAt ?? (c.state === 'running' ? now : undefined);
  const seconds =
    end === undefined ? undefined : Math.max(0, Math.floor((end - (c.startedAt ?? end)) / 1000));
  return (
    <article className="taskRow">
      <div className="row">
        <strong>{commandPurpose(c)}</strong>
        <small>
          {c.state === 'running'
            ? c.backgroundAt === undefined
              ? '前台'
              : '后台'
            : states[c.state]}
          {c.state !== 'running' && commandExit(c)}
          {seconds !== undefined && ` · ${Math.floor(seconds / 60)}分${seconds % 60}秒`}
        </small>
      </div>
      {source && (
        <small>
          {row.projectName} / {row.chatTitle}
        </small>
      )}
      <code title={c.command}>{c.command.split('\n')[0]}</code>
      {url && (
        <a href={url} target="_blank" rel="noopener noreferrer">
          打开预览 · {url}
        </a>
      )}
      {c.state === 'running' && <ProcessActions compact client={client} turn={turn} command={c} />}
      <button type="button" aria-expanded={expanded} onClick={() => toggle(!expanded)}>
        {expanded ? '收起日志' : '查看日志'}
      </button>
      {expanded && <TaskLog client={client} row={row} />}
    </article>
  );
}

function TaskList({
  client,
  scope,
  chatId,
  projectId,
  events,
}: {
  client: ChatClient;
  scope: TaskQuery['scope'];
  chatId: string;
  projectId: string | undefined;
  events: EventTarget;
}) {
  const [rows, setRows] = useState<TaskSummaryRecord[]>();
  const [error, setError] = useState('');
  const [, tick] = useState(0);
  useEffect(() => {
    const query: TaskQuery | undefined =
      scope === 'chat'
        ? chatId
          ? { scope, chatId }
          : undefined
        : scope === 'project'
          ? projectId
            ? { scope, projectId }
            : undefined
          : { scope };
    if (!query) {
      setRows([]);
      return;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let busy = false,
      dirty = false;
    function change() {
      dirty = true;
      if (!busy && !timer) timer = setTimeout(load, 300);
    }
    async function load() {
      timer = undefined;
      busy = true;
      dirty = false;
      try {
        if (!query) return;
        const next = await client.listTasks(query, controller.signal);
        if (!controller.signal.aborted) {
          setRows(next);
          setError('');
        }
      } catch (e) {
        if (!controller.signal.aborted) {
          setRows([]);
          setError(e instanceof Error ? e.message : '读取后台任务失败');
        }
      } finally {
        busy = false;
        if (dirty && !controller.signal.aborted) change();
      }
    }
    events.addEventListener('change', change);
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
      events.removeEventListener('change', change);
    };
  }, [client, scope, chatId, projectId, events]);
  const running = rows?.some((row) => row.command.state === 'running');
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [running]);
  if (error)
    return (
      <p className="panelEmpty" role="alert">
        {error}
      </p>
    );
  if (!rows) return <p className="panelLoading">正在读取任务…</p>;
  const now = Date.now();
  const live = rows
    .filter((r) => r.visibleAt <= now && r.command.state === 'running')
    .sort((a, b) => (b.command.startedAt ?? 0) - (a.command.startedAt ?? 0));
  const recent = rows.filter((r) => r.command.state !== 'running');
  const render = (row: TaskSummaryRecord) => (
    <TaskRow key={row.command.id} client={client} row={row} now={now} source={scope !== 'chat'} />
  );
  return (
    <>
      <h3>活动任务 · {live.length}</h3>
      {live.length ? live.map(render) : <p className="panelEmpty">此范围没有活动任务</p>}
      {!!recent.length && (
        <>
          <h3>最近结束</h3>
          {recent.map(render)}
        </>
      )}
    </>
  );
}

export function TaskPanel({
  close,
  scope,
  select,
  ...props
}: {
  client: ChatClient;
  chatId: string;
  projectId: string | undefined;
  events: EventTarget;
  close: () => void;
  scope: TaskQuery['scope'];
  select: (scope: TaskQuery['scope']) => void;
}) {
  return (
    <aside className="details taskPanel" aria-label="后台任务">
      <div className="row panelTop">
        <h2>后台任务</h2>
        <select
          aria-label="任务范围"
          value={scope}
          onChange={(event) => select(event.target.value as TaskQuery['scope'])}
        >
          <option value="chat">当前会话</option>
          {props.projectId && <option value="project">当前项目</option>}
          <option value="all">全部项目</option>
        </select>
        <button type="button" className="icon" aria-label="关闭后台任务" onClick={close}>
          <X />
        </button>
      </div>
      <TaskList key={scope} {...props} scope={scope} />
    </aside>
  );
}
