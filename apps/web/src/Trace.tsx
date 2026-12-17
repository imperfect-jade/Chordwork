import type { DebugTurn, RequestTrace, ToolTrace } from '@chordwork/client';
import { useEffect, useRef } from 'react';
import { type Chart, type ChartPlugin, ChartSlot } from './debug/ChartSlot.js';
import { input, scaleFor, tokenBar } from './debug/token-bar.js';

function groupTools<K>(tools: ToolTrace[], key: (t: ToolTrace) => K) {
  const map = new Map<K, ToolTrace[]>();
  for (const t of tools) {
    const k = key(t);
    const values = map.get(k) ?? [];
    values.push(t);
    map.set(k, values);
  }
  return map;
}
type Data = { requests: RequestTrace[]; tools: ToolTrace[]; jump: (key: string) => void };
type Row = RequestTrace | ToolTrace;
type Usage = DebugTurn['usage'] | undefined;
export const numberText = (n?: number | null) => (n == null ? '—' : n.toLocaleString('zh-CN'));
export const tokenCount = (u: Usage) =>
  u ? u.input + u.cacheRead + u.cacheWrite + u.output : undefined;
const labels: Record<string, string> = {
  completed: '已完成',
  started: '进行中',
  running: '进行中',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '已中断',
  pending: '待执行',
  deferred: '已延后',
  blocked: '预算拦截',
  stop: '已完成',
  length: '达到上限',
  toolUse: '调用工具',
  error: '失败',
  aborted: '已终止',
  denied: '已拒绝',
  approved: '已批准',
};
export const stateLabel = (state: string) => labels[state] ?? state;
const keyOf = (r: Row) => (r.kind === 'request' ? 'R' : '#') + r.id;
const purpose = (r: RequestTrace) => (r.purpose === 'chat' ? '对话' : '摘要');
const carried = (r: RequestTrace) => r.tools.reduce((n, t) => n + t.length, 0);
const elapsed = (start?: number, end?: number) =>
  start === undefined || end === undefined ? '—' : `${numberText(Math.max(0, end - start))} ms`;
const clock = (n?: number) =>
  n === undefined ? '—' : new Date(n).toLocaleTimeString('zh-CN', { hour12: false });
type TableProps = { turns?: DebugTurn[]; requests: RequestTrace[]; jump: Data['jump'] };
export function RequestTable({ plugin, ...props }: TableProps & { plugin?: ChartPlugin }) {
  if (!plugin || !(props.turns ?? props.requests).length) return <UsageTable {...props} />;
  return (
    <ChartSlot plugin={plugin}>{(chart) => <UsageTable {...props} chart={chart} />}</ChartSlot>
  );
}

function UsageTable({ turns, requests, jump, chart }: TableProps & { chart?: Chart | undefined }) {
  const rows = turns ?? requests;
  const max = chart ? scaleFor(rows) : 1;
  return (
    <>
      {chart && <chart.Legend />}
      <div className="debugTable">
        <table>
          <thead>
            <tr>
              <th>{turns ? '回合' : '请求'}</th>
              <th>状态</th>
              {chart && <th>Token 分布</th>}
              <th>输入</th>
              <th>缓存读取</th>
              <th>输出</th>
              <th>合计</th>
              <th>{turns ? '请求次数' : '工具字符'}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const turn = 'seq' in r;
              const bar = tokenBar(r, max);
              return (
                <tr key={r.id}>
                  <td>
                    <button type="button" onClick={() => jump(turn ? r.id : keyOf(r))}>
                      {turn ? `第 ${r.seq} 轮` : `${keyOf(r)} ${purpose(r)}`}
                    </button>
                  </td>
                  <td>
                    {turn
                      ? r.detail === 'none'
                        ? '仅汇总'
                        : r.detail === 'partial'
                          ? '明细不完整'
                          : stateLabel(r.status)
                      : stateLabel(r.state)}
                  </td>
                  {chart && (
                    <td>
                      <chart.Bars {...bar} />
                    </td>
                  )}
                  <td>{numberText(bar.input)}</td>
                  <td>{numberText(bar.cacheRead)}</td>
                  <td>{numberText(bar.output)}</td>
                  <td>{numberText(tokenCount(r.usage))}</td>
                  <td>
                    {numberText(turn ? r.requests : r.state === 'blocked' ? undefined : carried(r))}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {!rows.length && <p className="debugEmpty">暂无请求记录</p>}
    </>
  );
}
export function TraceView({
  requests,
  tools,
  jump,
  focus,
  live,
  running,
}: Data & { focus: string; live: () => void; running: boolean }) {
  const list = useRef<HTMLDivElement>(null);
  const rows: Row[] = [];
  const batches = groupTools(tools, (t) => t.request);
  for (const r of requests) rows.push(r, ...(batches.get(r.id) ?? []));
  const selected = rows.find((r) => keyOf(r) === focus) ?? rows.at(-1);
  const key = selected && keyOf(selected);
  useEffect(() => {
    if (key)
      list.current?.querySelector('[aria-pressed=true]')?.scrollIntoView({ block: 'nearest' });
  }, [key]);
  if (!selected) return <p className="debugEmpty">暂无调用</p>;
  return (
    <>
      <div className="debugScope">
        <strong>调用顺序</strong>
        {running && (
          <button type="button" disabled={!focus} onClick={live}>
            {focus ? '恢复实时跟随' : '实时跟随中'}
          </button>
        )}
      </div>
      <div className="debugSplit">
        <div className="debugTimeline" ref={list}>
          {rows.map((r) => (
            <button
              key={keyOf(r)}
              type="button"
              aria-pressed={r === selected}
              onClick={() => jump(keyOf(r))}
            >
              <span>
                {keyOf(r)} {r.kind === 'request' ? purpose(r) : r.name}
              </span>
              <small>
                {clock(r.start)} · {elapsed(r.start, r.end)}
              </small>
              <span>
                {r.kind === 'tool' && r.approval && !r.approval.end
                  ? '等待审批'
                  : stateLabel(r.state)}
              </span>
            </button>
          ))}
        </div>
        <div className="debugInspector">
          <h3>
            {key} {selected.kind === 'request' ? purpose(selected) : selected.name} ·{' '}
            {stateLabel(selected.state)}
          </h3>
          <p>
            {clock(selected.start)} — {clock(selected.end)} ·{' '}
            {elapsed(selected.start, selected.end)}
          </p>
          {selected.kind === 'request' ? (
            <RequestDetail row={selected} tools={tools} jump={jump} />
          ) : (
            <ToolDetail row={selected} requests={requests} jump={jump} />
          )}
        </div>
      </div>
    </>
  );
}
function RequestDetail({
  row: r,
  tools,
  jump,
}: {
  row: RequestTrace;
  tools: ToolTrace[];
  jump: Data['jump'];
}) {
  const made = tools.filter((t) => t.request === r.id);
  const sum = (repeat: boolean | null) =>
    r.tools.reduce((s, t) => s + (t.repeat === repeat ? t.length : 0), 0);
  if (r.state === 'blocked')
    return (
      <>
        <p>未发送，不计入请求次数。</p>
        {r.manifest && (
          <p>
            窗口 {r.manifest.window} · 输入估算 {r.manifest.estimated} · 输出预留{' '}
            {r.manifest.output} ·{' '}
            {r.manifest.shortfall
              ? `扣除安全余量后还差 ${r.manifest.shortfall} Token`
              : '请求预算不足或已停止'}
          </p>
        )}
      </>
    );
  return (
    <>
      <h4>Token 用量</h4>
      <p>
        输入 {numberText(input(r.usage))} · 输出 {numberText(r.usage?.output)} · 合计{' '}
        {numberText(tokenCount(r.usage))}
      </p>
      <p>
        缓存读取 {r.cacheReported ? numberText(r.usage?.cacheRead) : '未报告'} · 写入{' '}
        {numberText(r.usage?.cacheWrite)}
      </p>
      <h4>出站文本 · 字符</h4>
      <p>
        系统 {numberText(r.system)} · 用户 {numberText(r.user)} · 助手 {numberText(r.assistant)}
      </p>
      <p>
        工具结果 {numberText(carried(r))} · 工具定义 JSON {numberText(r.definitions)}
      </p>
      {r.manifest && (
        <details>
          <summary>上下文来源与预算</summary>
          {r.manifest.beforeCompression !== undefined && (
            <p>压缩前估算 {r.manifest.beforeCompression} Token</p>
          )}
          {r.manifest.requested !== undefined && (
            <p>
              {r.manifest.automatic ? '自动' : '手动'}输出上限 {r.manifest.requested} · 实际请求{' '}
              {r.manifest.output}
              {r.manifest.output < r.manifest.requested ? '（按剩余空间调降）' : ''}
            </p>
          )}
          <p>
            必选估算 {r.manifest.estimated} · 输出预留 {r.manifest.output} · 窗口{' '}
            {r.manifest.window} Token
          </p>
          <p>
            可选估算 {r.manifest.used} / {r.manifest.limit} · 任务修订 {r.manifest.revision ?? '无'}{' '}
            · 规则 {r.manifest.rules?.slice(0, 12) ?? '无'}
          </p>
          <p>已携带 {r.manifest.included.join(' · ')}</p>
          <p>已省略 {r.manifest.omitted.join(' · ') || '无'}</p>
        </details>
      )}
      <h4>本次请求的工具表</h4>
      <p style={{ overflowWrap: 'anywhere' }}>
        {r.toolNames === undefined
          ? '旧记录未保存工具名'
          : r.toolNames.length
            ? r.toolNames.join(' · ')
            : '未发送工具定义'}
      </p>
      {!!r.tools.length && (
        <>
          <h4>
            首次 {numberText(sum(false))} · 再次 {numberText(sum(true))} · 未知{' '}
            {numberText(sum(null))}
          </h4>
          {r.tools.map((t) =>
            t.call === null ? null : (
              <button type="button" key={t.call} onClick={() => jump(`#${t.call}`)}>
                #{t.call} {tools.find((tool) => tool.id === t.call)?.name} · {numberText(t.length)}
              </button>
            ),
          )}
        </>
      )}
      {!!made.length && (
        <>
          <h4>发起调用</h4>
          {made.map((t) => (
            <button key={t.id} type="button" onClick={() => jump(keyOf(t))}>
              #{t.id} {t.name}
            </button>
          ))}
        </>
      )}
    </>
  );
}
function WebDetail({ data }: { data: NonNullable<ToolTrace['mcp']> }) {
  const e = data.evidence;
  const labels: Record<keyof typeof data.args, string> = {
    queries: '查询数',
    urls: '网址数',
    mode: '模式',
    provider: '指定提供方',
    numResults: '请求条数',
    offset: '偏移',
    limit: '上限',
    urlIndex: '网址索引',
    queryIndex: '查询索引',
    findText: '页内检索',
    fetchContent: '抓取正文',
  };
  const args = Object.entries(data.args).map(([key, v]) =>
    [labels[key as keyof typeof labels], typeof v === 'boolean' ? (v ? '是' : '否') : v].join(' '),
  );
  return (
    <>
      <h4>网页 MCP</h4>
      {args.length > 0 && <p>{args.join(' · ')}</p>}
      {data.error && (
        <p>
          错误分类 <code>{data.error}</code>
        </p>
      )}
      {data.responseId && (
        <p>
          responseId <code>{data.responseId}</code>
        </p>
      )}
      {e && (
        <p>
          已读 {e.read} · 失败 {e.failed} · 未尝试 {e.total - e.read - e.failed} · 证据片段{' '}
          {e.passages}
          {e.summary ? ' · 含搜索摘要' : ''}
          {e.errors.length > 0 && ` · ${e.errors.join(' / ')}`}
        </p>
      )}
      {data.sha256 && (
        <details>
          <summary>返回文本 SHA-256</summary>
          <code style={{ overflowWrap: 'anywhere' }}>{data.sha256}</code>
        </details>
      )}
    </>
  );
}
function ToolDetail({
  row: t,
  requests,
  jump,
}: {
  row: ToolTrace;
  requests: RequestTrace[];
  jump: Data['jump'];
}) {
  const used = requests.filter((r) => r.tools.some((ref) => ref.call === t.id));
  return (
    <>
      <h4>来源与执行</h4>
      <button type="button" onClick={() => jump(`R${t.request}`)}>
        R{t.request} · 同批第 {t.batch} 个
      </button>
      {t.approval && (
        <p>
          审批{t.approval.decision ? stateLabel(t.approval.decision) : '等待中'} ·{' '}
          {elapsed(t.approval.start, t.approval.end)}
        </p>
      )}
      <p>
        结果 {numberText(t.length)} 字符 ·{' '}
        {t.truncated == null ? '截断未知' : t.truncated ? '已截断' : '未截断'}
      </p>
      {t.mcp && <WebDetail data={t.mcp} />}
      <h4>携带结果的请求</h4>
      {used.map((r) => (
        <button key={r.id} type="button" onClick={() => jump(keyOf(r))}>
          R{r.id} · {numberText(r.tools.find((x) => x.call === t.id)?.length)} 字符
        </button>
      ))}
      {!used.length && '未观测到携带'}
    </>
  );
}
export function ToolAnalysis({ requests, tools, jump }: Data) {
  const stats = new Map<number, { first: number; repeat: number; count: number }>();
  let unknown = 0;
  for (const r of requests)
    for (const ref of r.tools) {
      if (ref.call === null) {
        unknown += ref.length;
        continue;
      }
      const info = stats.get(ref.call) ?? { first: 0, repeat: 0, count: 0 };
      info[ref.repeat ? 'repeat' : 'first'] += ref.length;
      info.count++;
      stats.set(ref.call, info);
    }
  const groups = Array.from(
    groupTools(tools, (t) => t.name),
    ([name, calls]) => {
      let first = 0,
        repeat = 0;
      for (const t of calls) {
        const info = stats.get(t.id);
        first += info?.first ?? 0;
        repeat += info?.repeat ?? 0;
      }
      return { name, calls, first, repeat, total: first + repeat };
    },
  ).sort((a, b) => b.total - a.total);
  if (!groups.length && !unknown) return <p className="debugEmpty">未记录工具调用</p>;
  return (
    <>
      <h3>工具结果携带量 · 字符</h3>
      <div className="debugTable">
        <table>
          <thead>
            <tr>
              {[
                '工具 / 调用',
                '次数',
                '失败',
                '已知截断',
                '未携带结果',
                '首次',
                '再次',
                '累计',
              ].map((s) => (
                <th key={s}>{s}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {groups.map((g) => (
              <tr key={g.name}>
                <td>
                  <details>
                    <summary>{g.name}</summary>
                    {g.calls.map((t) => (
                      <button key={t.id} type="button" onClick={() => jump(keyOf(t))}>
                        #{t.id} · {stats.get(t.id)?.count ?? 0} 次携带
                      </button>
                    ))}
                  </details>
                </td>
                <td>{g.calls.length}</td>
                <td>{g.calls.filter((t) => t.state === 'failed').length}</td>
                <td>
                  {g.calls.some((t) => t.truncated !== undefined)
                    ? g.calls.filter((t) => t.truncated).length
                    : '—'}
                </td>
                <td>{g.calls.filter((t) => t.length !== undefined && !stats.has(t.id)).length}</td>
                <td>{numberText(g.first)}</td>
                <td>{numberText(g.repeat)}</td>
                <td>{numberText(g.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="debugNote">
        来源未知 {numberText(unknown)} 字符 · 展开工具名查看调用，点击编号查看关联请求。
      </p>
    </>
  );
}
