import {
  type ChatClient,
  type CommandRecord,
  commandExit,
  commandPurpose,
  previewUrl,
  showInTaskPanel,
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

function TaskLog({
  client,
  turn,
  command,
}: {
  client: ChatClient;
  turn: Turn;
  command: CommandRecord;
}) {
  const [snapshot, setSnapshot] = useState<CommandRecord>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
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
  }, [client, turn.chatId, turn.id, command.id]);
  if (error) return <div role="alert">{error}</div>;
  if (!snapshot) return <small>正在读取日志…</small>;
  // The chat event stream continues to update the bounded tail after opening.
  const c =
    command.outputStart + command.output.length >= snapshot.outputStart + snapshot.output.length
      ? command
      : snapshot;
  return (
    <pre>
      {c.outputStart > 0 && '［已省略较早的输出］\n'}
      {c.output || '暂无输出'}
    </pre>
  );
}

function TaskRow({
  client,
  turn,
  command: c,
  now,
}: {
  client: ChatClient;
  turn: Turn;
  command: CommandRecord;
  now: number;
}) {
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
      {expanded && <TaskLog client={client} turn={turn} command={c} />}
    </article>
  );
}

export function TaskPanel({
  client,
  turns,
  close,
}: {
  client: ChatClient;
  turns: Turn[];
  close: () => void;
}) {
  const [, update] = useState(0);
  const now = Date.now();
  const all = tasks(turns);
  const running = all.some(
    ({ command: c }) => c.state === 'running' && (c.purpose !== 'temporary' || c.retained),
  );
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => update((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [running]);
  const visible = all.filter(({ command }) => showInTaskPanel(command, now));
  const live = visible.filter(({ command }) => command.state === 'running').reverse();
  const recent = visible
    .filter(({ command }) => command.state !== 'running')
    .sort((a, b) => (b.command.exitedAt ?? 0) - (a.command.exitedAt ?? 0))
    .slice(0, 10);
  const row = ({ turn, command }: (typeof all)[number]) => (
    <TaskRow key={command.id} client={client} turn={turn} command={command} now={now} />
  );
  return (
    <aside className="details taskPanel" aria-label="后台任务">
      <div className="row panelTop">
        <h2>后台任务</h2>
        <small>当前会话</small>
        <button type="button" className="icon" aria-label="关闭后台任务" onClick={close}>
          <X />
        </button>
      </div>
      <h3>活动任务 · {live.length}</h3>
      {live.length ? live.map(row) : <p className="panelEmpty">当前会话没有活动任务</p>}
      {!!recent.length && (
        <>
          <h3>最近结束</h3>
          {recent.map(row)}
        </>
      )}
    </aside>
  );
}
