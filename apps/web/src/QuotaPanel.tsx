import {
  adjustQuota,
  blocked,
  type ChatClient,
  type QuotaDecision,
  quotaDelta,
  quotaSummary,
  quotaUnit,
  quotaWarning,
  type Turn,
} from '@chordwork/client';
import { useState } from 'react';
import './quota.css';

export default function QuotaPanel({
  turn,
  client,
  disabled,
}: {
  turn: Turn;
  client: ChatClient;
  disabled: boolean;
}) {
  const [change, setChange] = useState<QuotaDecision['change']>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const quota = turn.quota;
  if (!quota?.offer)
    return quota?.log.at(-1)?.decision.change === 'end' ? <p>已结束任务，保留本次成果。</p> : null;
  const { lines, offer } = quota;
  const after = change ? adjustQuota(lines, change) : lines;
  async function confirm() {
    if (!change || !offer || busy) return;
    setBusy(true);
    try {
      await client.decideQuota({ chatId: turn.chatId, turnId: turn.id, offer, change });
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  }
  return (
    <fieldset className="quotaPanel" disabled={busy}>
      <legend>本次任务额度</legend>
      {lines.map((q) => (
        <div key={q.kind}>
          <div>{quotaSummary(q)}</div>
          {!change && blocked(q) && (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                try {
                  const add = quotaDelta(q, String(new FormData(event.currentTarget).get('add')));
                  const next = { kind: q.kind, add };
                  adjustQuota(lines, next);
                  setChange(next);
                  setError('');
                } catch (e) {
                  setError(String(e));
                }
              }}
            >
              <label>
                追加{' '}
                <input
                  name="add"
                  aria-label={`追加${quotaUnit(q)}`}
                  required
                  inputMode="decimal"
                  defaultValue={q.kind === 'requests' ? 5 : q.kind === 'seconds' ? 900 : 1}
                />{' '}
                {quotaUnit(q)}
              </label>
              <button type="submit" disabled={disabled}>
                预览调整
              </button>
              <button
                type="button"
                disabled={disabled}
                onClick={() => setChange({ kind: q.kind, add: null })}
              >
                本次不限
              </button>
            </form>
          )}
        </div>
      ))}
      {!change ? (
        <button type="button" onClick={() => setChange('end')}>
          结束任务
        </button>
      ) : (
        <>
          {change === 'end' ? (
            <p>结束后保留部分结果和撤销入口，关闭本次提额。</p>
          ) : (
            <>
              <strong>调整后 · 仅本任务生效</strong>
              {after.map((q) => (
                <div key={q.kind}>{quotaSummary(q)}</div>
              ))}
              {change.add === null && <p>{quotaWarning}</p>}
            </>
          )}
          <button
            type="button"
            className="primary"
            disabled={disabled && change !== 'end'}
            onClick={() => void confirm()}
          >
            {change === 'end'
              ? '确认结束'
              : after.some(blocked)
                ? '确认调整，暂不继续'
                : '确认并继续'}
          </button>
          <button
            type="button"
            onClick={() => {
              setChange(undefined);
              setError('');
            }}
          >
            取消
          </button>
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </fieldset>
  );
}
