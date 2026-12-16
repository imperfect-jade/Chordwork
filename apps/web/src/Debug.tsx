import type {
  Chat,
  ChatClient,
  DebugAction,
  DebugTurn,
  Project,
  RequestTrace,
  ToolTrace,
} from '@chordwork/client';
import { Activity, ChevronRight, RefreshCw, Trash2, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { chartId } from './debug/ChartSlot.js';
import { input as inputTokens } from './debug/token-bar.js';
import {
  numberText,
  RequestTable,
  stateLabel,
  ToolAnalysis,
  TraceView,
  tokenCount,
} from './Trace.js';
import { explain } from './useChat.js';
import './debug.css';

// Set chartOptions to {} to ship the numeric view alone.
const chartOptions = {
  plugin: {
    id: chartId,
    load: () => import('./debug/TokenDistribution.js'),
  },
};
type Props = {
  client: ChatClient;
  chats: Chat[];
  projects: Project[];
  current: string;
  waiting: boolean;
  openChat: (chat: Chat) => void;
  close: () => void;
};
type Snapshot = {
  turns: DebugTurn[];
  requests: RequestTrace[];
  tools: ToolTrace[];
  selected: string;
};
async function snapshot(
  client: ChatClient,
  chatId: string,
  scope: string,
  signal: AbortSignal,
): Promise<Snapshot> {
  const turns: DebugTurn[] = [];
  const requests: RequestTrace[] = [];
  const tools: ToolTrace[] = [];
  for (;;) {
    const page = await client.debugPage({ chatId, offset: turns.length }, signal);
    turns.push(...page.turns);
    if (!page.more) break;
  }
  const selected = scope || turns.at(-1)?.id || '';
  const turn = turns.find((t) => t.id === selected);
  if (turn && turn.detail !== 'none') {
    for (;;) {
      const page = await client.debugPage(
        { chatId, turnId: selected, offset: requests.length + tools.length },
        signal,
      );
      for (const row of page.rows)
        if (row.kind === 'request') requests.push(row);
        else tools.push(row);
      if (!page.more) break;
    }
  }
  return { turns, requests, tools, selected };
}

export default function Debug({
  client,
  chats,
  current,
  projects,
  waiting,
  close,
  openChat,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [enabled, setEnabled] = useState<boolean>();
  const [chosen, choose] = useState(current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [revision, refresh] = useState(0);
  const [confirm, ask] = useState(false);
  const chat = chats.find((c) => c.id === chosen) ?? chats[0];
  useLayoutEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, []);
  useEffect(() => {
    let live = true;
    client
      .debugSettings()
      .then((s) => {
        if (live) {
          setEnabled(s.enabled);
          const recent = s.recent;
          if (recent) choose((old) => old || recent);
        }
      })
      .catch((e) => {
        if (live) setError(explain(e));
      });
    return () => {
      live = false;
    };
  }, [client]);
  async function changeSettings(action?: DebugAction) {
    if (action && 'enabled' in action) setEnabled(action.enabled);
    setBusy(true);
    setError('');
    try {
      const s = await client.debugSettings(action);
      setEnabled(s.enabled);
      ask(false);
      refresh((n) => n + 1);
    } catch (e) {
      setEnabled(enabled);
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <dialog className="debug" aria-label="调试" ref={dialog} onCancel={close}>
      <div className="debugTop">
        <h2>
          <Activity />
          调试
        </h2>
        <label title="适用于本地服务的所有对话，明细保留 7 天">
          <input
            type="checkbox"
            checked={!!enabled}
            disabled={busy || enabled === undefined}
            onChange={(e) => changeSettings({ enabled: e.target.checked })}
          />
          记录明细
        </label>
        <button
          type="button"
          disabled={busy || enabled === undefined}
          onClick={() => ask(!confirm)}
        >
          <Trash2 />
          清除明细
        </button>
        <button type="button" className="icon" aria-label="关闭调试" onClick={close}>
          <X />
        </button>
      </div>
      {confirm && (
        <div className="debugNotice" role="alert">
          清除所有对话已结束回合的明细？运行中回合、聊天记录和用量汇总将保留。
          <button type="button" disabled={busy} onClick={() => ask(false)}>
            取消
          </button>
          <button
            className="danger"
            type="button"
            disabled={busy}
            onClick={() => changeSettings({ clear: true })}
          >
            确认清除
          </button>
        </div>
      )}
      {error && (
        <div role="alert" className="debugNotice">
          {error}
        </div>
      )}
      {waiting && (
        <div className="debugNotice">
          当前聊天有待审批操作
          <button type="button" onClick={close}>
            返回处理
            <ChevronRight />
          </button>
        </div>
      )}
      <div className="debugBody">
        <div className="debugScope">
          <select
            aria-label="调试对话"
            value={chat?.id ?? ''}
            disabled={!chat}
            onChange={(e) => choose(e.target.value)}
          >
            {chats.map((c) => (
              <option key={c.id} value={c.id}>
                {projects.find((p) => p.id === c.projectId)?.name ?? '独立对话'} / {c.title}
              </option>
            ))}
          </select>
          <button
            type="button"
            title="刷新"
            aria-label="刷新调试"
            disabled={busy}
            onClick={() => changeSettings()}
          >
            <RefreshCw />
          </button>
          <small>{enabled === false ? '记录已关闭 · 不补录' : '本地明细保留 7 天'}</small>
        </div>
        {chat && (chosen || enabled !== undefined || error) ? (
          <Conversation
            key={chat.id}
            client={client}
            chat={chat}
            revision={revision}
            locate={
              current === chat.id
                ? (id) => {
                    close();
                    requestAnimationFrame(() =>
                      document.getElementById(`turn-${id}`)?.scrollIntoView({ block: 'start' }),
                    );
                  }
                : undefined
            }
            openPending={current === chat.id ? undefined : () => openChat(chat)}
          />
        ) : (
          <p className="debugEmpty">
            {chat ? '正在读取…' : '暂无对话，发送消息后可在这里查看用量。'}
          </p>
        )}
      </div>
    </dialog>
  );
}

function Conversation({
  client,
  chat,
  revision,
  openPending,
  locate,
}: {
  client: ChatClient;
  chat: Chat;
  revision: number;
  openPending: (() => void) | undefined;
  locate: ((id: string) => void) | undefined;
}) {
  const [scope, select] = useState('');
  const [data, setData] = useState<Snapshot>();
  const [error, setError] = useState('');
  const [tab, setTab] = useState('用量概览');
  const [focus, inspect] = useState('');
  const [sort, order] = useState('seq');
  const [pulse, tick] = useState(0);
  const { id, version, running } = chat;
  // Coalesce streaming notifications; always read once more when the turn finishes.
  const dirty = useRef(false);
  useEffect(() => {
    dirty.current = !!chat.running;
  }, [chat]);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => {
      if (dirty.current) {
        dirty.current = false;
        tick((n) => n + 1);
      }
    }, 750);
    return () => clearInterval(timer);
  }, [running]);
  const refreshKey = [version, running, revision, pulse].join('/');
  // biome-ignore lint/correctness/useExhaustiveDependencies: refreshKey invalidates the server snapshot after turn events and settings changes.
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setError('');
    snapshot(client, id, scope, AbortSignal.any([signal, AbortSignal.timeout(20000)]))
      .then((result) => {
        if (!signal.aborted) setData(result);
      })
      .catch((e) => {
        if (!signal.aborted) setError(explain(e));
      });
    return () => controller.abort();
  }, [client, id, scope, refreshKey]);
  function change(next: string) {
    select(next);
    setData(undefined);
    inspect('');
    setTab('用量概览');
  }
  function jump(key: string) {
    if (!scope && data) select(data.selected);
    setTab('调用追踪');
    inspect(key);
  }
  if (error)
    return (
      <p role="alert" className="debugEmpty">
        {error}
      </p>
    );
  if (!data)
    return (
      <p className="debugEmpty" role="status">
        正在读取…
      </p>
    );
  const { turns, requests, tools, selected } = data;
  const turn = turns.find((t) => t.id === selected);
  const all = selected === 'all';
  if (!turns.length) return <p className="debugEmpty">此对话还没有回合</p>;
  const rows = turn ? [turn] : turns;
  const context = rows.findLast((t) => t.contextUsage?.used != null);
  const tabs = all ? ['用量概览'] : ['用量概览', '调用追踪', '工具分析'];
  return (
    <>
      <div className="debugScope">
        <select aria-label="统计范围" value={scope} onChange={(e) => change(e.target.value)}>
          <option value="all">整个对话 · {turns.length} 轮</option>
          <option value="">最新回合 · 第 {turns.at(-1)?.seq} 轮</option>
          {turns.toReversed().map((t) => (
            <option key={t.id} value={t.id}>
              第 {t.seq} 轮 · {new Date(t.created).toLocaleString('zh-CN')}
            </option>
          ))}
        </select>
        {turn && <span className="debugStatus">{stateLabel(turn.status)}</span>}
        <small>{chat.model.name}</small>
        {turn && locate && (
          <button type="button" onClick={() => locate(turn.id)}>
            定位到对话
          </button>
        )}
        {turn && (
          <button type="button" onClick={() => change('all')}>
            整个对话
            <ChevronRight />
          </button>
        )}
      </div>
      <div className="debugTabs">
        {tabs.map((name) => (
          <button type="button" key={name} aria-pressed={tab === name} onClick={() => setTab(name)}>
            {name}
          </button>
        ))}
      </div>
      {openPending && turns.at(-1)?.waiting && (
        <div className="debugNotice">
          所选对话有待审批操作
          <button type="button" onClick={openPending}>
            前往对话处理
          </button>
        </div>
      )}
      <Metrics rows={rows} />
      {context && (
        <p className="debugNote">
          第 {context.seq} 轮上下文约 {numberText(context.contextUsage?.used)} /{' '}
          {numberText(context.contextUsage?.capacity)} Token
        </p>
      )}
      {turn?.compaction && (
        <p className="debugNote">
          压缩{stateLabel(turn.compaction.state)} · {turn.compaction.requests} 次请求 ·{' '}
          {numberText(tokenCount(turn.compaction.usage))} Token（已计入合计）
        </p>
      )}
      {turn?.detail === 'partial' && (
        <p className="debugNotice">明细不完整，以下仅展示已记录的事件。</p>
      )}
      {all ? (
        <TurnTable turns={turns} sort={sort} order={order} choose={change} />
      ) : turn?.detail === 'none' ? (
        <p className="debugEmpty">仅汇总 · 此回合没有可用明细</p>
      ) : (
        <>
          {tab === '用量概览' ? (
            <RequestTable {...chartOptions} requests={requests} jump={jump} />
          ) : tab === '调用追踪' ? (
            <TraceView
              requests={requests}
              tools={tools}
              focus={focus}
              jump={jump}
              live={() => inspect('')}
              running={turn?.status === 'running'}
            />
          ) : (
            <ToolAnalysis requests={requests} tools={tools} jump={jump} />
          )}
          <p className="debugNote">
            文本按 UTF-16 码元计。重复携带与缓存命中分别统计，工具字符数无法折算为精确 Token。
          </p>
        </>
      )}
    </>
  );
}

function Metrics({ rows }: { rows: DebugTurn[] }) {
  const sum = (get: (t: DebugTurn) => number | undefined) =>
    rows.reduce((n, t) => n + (get(t) ?? 0), 0);
  const input = sum((t) => inputTokens(t.usage) ?? 0);
  const output = sum((t) => t.usage?.output);
  const covered = sum((t) => t.cacheUsage?.input);
  const hits = sum((t) => t.cacheUsage?.read);
  const has = rows.some((t) => t.usage);
  const requests = rows.every((t) => t.requests !== undefined) ? sum((t) => t.requests) : undefined;
  const full = rows.every((t) => t.detail === 'complete' || t.detail === 'active');
  const coverage = full && requests !== undefined;
  return (
    <div className="debugMetrics">
      <div>
        已报告 Token<strong>{numberText(has ? input + output : null)}</strong>
        <small>
          输入 {numberText(has ? input : null)} · 输出 {numberText(has ? output : null)}
        </small>
      </div>
      <div>
        缓存命中率<strong>{covered ? `${((100 * hits) / covered).toFixed(1)}%` : '未知'}</strong>
        <small>
          {coverage ? `报告 ${sum((t) => t.cached)} / ${requests}` : '覆盖未知'} · 读取{' '}
          {numberText(covered ? hits : null)}
        </small>
      </div>
      <div>
        模型请求<strong>{numberText(requests)}</strong>
        <small>
          {coverage ? `用量报告 ${sum((t) => t.reported)} / ${requests}` : '报告覆盖未知'}
        </small>
      </div>
      <div>
        工具调用<strong>{numberText(full ? sum((t) => t.calls) : null)}</strong>
        <small>{full ? '按调用计数' : '部分明细缺失'}</small>
      </div>
    </div>
  );
}

function TurnTable({
  turns,
  sort,
  order,
  choose,
}: {
  turns: DebugTurn[];
  sort: string;
  order: (v: string) => void;
  choose: (id: string) => void;
}) {
  const score = (t: DebugTurn) =>
    sort === 'seq'
      ? t.seq
      : sort === 'total'
        ? (tokenCount(t.usage) ?? -1)
        : sort === 'output'
          ? (t.usage?.output ?? -1)
          : (t.requests ?? -1);
  const sorted = turns.toSorted((a, b) => score(b) - score(a));
  return (
    <>
      <div className="debugScope">
        <strong>各回合用量</strong>
        <select aria-label="回合排序" value={sort} onChange={(e) => order(e.target.value)}>
          <option value="seq">最新优先</option>
          <option value="total">总量降序</option>
          <option value="output">输出降序</option>
          <option value="requests">请求次数降序</option>
        </select>
      </div>
      <RequestTable {...chartOptions} turns={sorted} requests={[]} jump={choose} />
    </>
  );
}
