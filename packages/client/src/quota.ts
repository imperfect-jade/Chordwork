import { available, blocked, type QuotaLine } from '@chordwork/contracts';

export function quotaUnit(q: QuotaLine) {
  return q.kind === 'seconds' ? '秒' : q.kind === 'amount' ? (q.currency ?? '') : '次';
}
export function quotaDelta(q: QuotaLine, text: string) {
  if (text === 'unlimited') return null;
  const digits = q.kind === 'amount' ? 9 : 0;
  const [whole, fraction = ''] = text.split('.');
  if (!/^\d+(?:\.\d+)?$/.test(text) || fraction.length > digits)
    throw new Error('请核对追加数量和单位');
  const amount = Number(whole + fraction.padEnd(digits, '0')) * (q.kind === 'seconds' ? 1000 : 1);
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('请输入有效的正数');
  return amount;
}
export function quotaSummary(q: QuotaLine) {
  const name = { seconds: '执行时长', requests: '模型请求', amount: '消费金额' }[q.kind];
  const scale = q.kind === 'seconds' ? 1000 : q.kind === 'amount' ? 1e9 : 1;
  const show = (n: number | null) =>
    n === null || n === Infinity ? '不限' : String(n / scale) + quotaUnit(q);
  return [
    name,
    `上限 ${show(q.limit)}`,
    `已用 ${show(q.used)}`,
    q.kind === 'amount' ? `未结 ${show(q.reserved)}` : '',
    `可用 ${show(available(q))}`,
    blocked(q) ? `不足（至少需 ${show(q.required)}）` : '',
  ]
    .filter(Boolean)
    .join(' · ');
}
export const quotaWarning = '本次解除限制可能产生额外费用或持续占用资源，其他限制仍然有效。';
