import { costSummary, type Turn } from '@chordwork/client';

const compact = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1 });
const exact = new Intl.NumberFormat('zh-CN');
const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 });

export default function UsageStrip({
  turns,
  context,
}: {
  turns: Turn[];
  context: Turn['contextUsage'];
}) {
  let total = 0;
  let inspected = 0;
  let hits = 0;
  for (const { usage, cacheUsage } of turns) {
    if (usage) total += usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
    if (cacheUsage) {
      inspected += cacheUsage.input;
      hits += cacheUsage.read;
    }
  }
  const used = context?.used;
  const latest = turns.at(-1);
  const occupancy = context && used != null ? used / context.capacity : undefined;
  return (
    <fieldset className="usageStrip" aria-label="对话用量">
      {latest?.executedMs !== undefined &&
        (latest.seconds || latest.costs?.[0]?.billing === 'local') && (
          <span>
            执行 {Math.floor(latest.executedMs / 1000)}
            {latest.seconds ? ` / ${latest.seconds}` : ''} 秒
          </span>
        )}
      {latest && costSummary(latest) && <span>{costSummary(latest)}</span>}
      {latest?.requests !== undefined && (
        <span title="含摘要请求，每次请求可能计费">
          {latest.continuedFrom ? '任务累计请求 ' : '本轮请求 '}
          <strong>
            {latest.requests} / {latest.maxRequests ?? '不限'}
          </strong>
        </span>
      )}
      <span
        title={total ? `本对话累计已报告 ${exact.format(total)} Token` : '暂无已报告的 Token 用量'}
      >
        Token <strong>{total ? compact.format(total) : '—'}</strong>
      </span>
      <span
        title={
          inspected
            ? `已报告缓存数据的输入中，命中 ${exact.format(hits)} / ${exact.format(inspected)} Token`
            : '暂无供应商报告的缓存命中数据'
        }
      >
        缓存命中 <strong>{inspected ? percent.format(hits / inspected) : '—'}</strong>
      </span>
      <span
        title={
          context && used != null
            ? `约 ${exact.format(used)} / ${exact.format(context.capacity)} Token`
            : '当前上下文占用未知'
        }
      >
        上下文 <strong>{occupancy === undefined ? '—' : `约 ${percent.format(occupancy)}`}</strong>
      </span>
    </fieldset>
  );
}
