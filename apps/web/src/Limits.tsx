import {
  type ChatIndex,
  effectiveLimit,
  type LimitAction,
  limitKey,
  MAX_REQUEST_LIMIT,
  resolveLimit,
} from '@chordwork/client';

const labels = { global: '全局', project: '项目', chat: '会话' };
export function LimitSelect({
  index,
  scope,
  target,
  change,
  disabled,
}: {
  index: ChatIndex;
  scope: LimitAction['scope'];
  target?: string;
  disabled: boolean;
  change: (
    scope: LimitAction['scope'],
    id: string | undefined,
    value: LimitAction['requests'],
    extra?: Partial<Pick<LimitAction, 'amount' | 'seconds' | 'commandSeconds' | 'replyMinutes'>>,
  ) => Promise<void>;
}) {
  const selected = index.limits?.[limitKey(scope, target)]?.requests;
  return (
    <label>
      {labels[scope]}{' '}
      <select
        disabled={disabled}
        aria-label={`${labels[scope]}每轮请求上限`}
        value={selected === undefined && scope !== 'global' ? 'inherit' : (selected ?? 0)}
        onChange={(e) =>
          void change(
            scope,
            target,
            e.target.value === 'inherit' ? 'inherit' : Number(e.target.value) || null,
          )
        }
      >
        {scope !== 'global' && <option value="inherit">跟随上级</option>}
        <option value="0">不限次数</option>
        {Array.from({ length: MAX_REQUEST_LIMIT }, (_, i) => i + 1).map((value) => (
          <option key={value} value={value}>
            {value} 次
          </option>
        ))}
      </select>
    </label>
  );
}
export function Limits({
  chat,
  project,
  index,
  change,
  disabled,
}: {
  chat: string;
  project: string | undefined;
  index: ChatIndex;
  change: Parameters<typeof LimitSelect>[0]['change'];
  disabled: boolean;
}) {
  const { value, source } = effectiveLimit(index.limits, project, chat);
  const props = { index, change, disabled };

  const amount = resolveLimit(index.limits, 'amount', project, chat);
  const targets = [
    ['global', undefined],
    ['project', project],
    ['chat', chat],
  ] as const;
  return (
    <details className="limitSettings">
      <summary>
        额度 · {value === null ? '不限' : `${value} 次`}（{labels[source]}）
      </summary>
      <div>
        <form
          key={index.limits?.global?.replyMinutes ?? 5}
          onSubmit={(e) => {
            e.preventDefault();
            void change('global', undefined, undefined, {
              replyMinutes: Number(new FormData(e.currentTarget).get('minutes')),
            });
          }}
        >
          <label>
            用户回复等待时间
            <input
              name="minutes"
              type="number"
              required
              min={1}
              max={35791}
              defaultValue={index.limits?.global?.replyMinutes ?? 5}
            />{' '}
            分钟
          </label>
          <button type="submit" disabled={disabled}>
            保存
          </button>
        </form>
        <small>全局设置。新问题到时未答，将保留成果并结束本轮，下一轮回复即可继续。</small>
        <strong>每轮模型请求上限</strong>
        <LimitSelect {...props} scope="global" />
        {project && <LimitSelect {...props} scope="project" target={project} />}
        {chat && <LimitSelect {...props} scope="chat" target={chat} />}
        {(['seconds', 'commandSeconds'] as const).map((field) => {
          const duration = resolveLimit(index.limits, field, project, chat);
          const perCommand = field === 'commandSeconds';
          return (
            <details key={field}>
              <summary>
                {perCommand ? '单条命令时限' : '执行时长'} ·{' '}
                {duration.value === null ? '不限' : `${duration.value} 秒`}（
                {labels[duration.source]}）
              </summary>
              <small>
                {perCommand
                  ? '新回合生效。命令启动后计时，Agent 只能缩短时限。'
                  : '纯人工等待停计。'}
                输入秒数，0 表示不限，留空跟随上级。
              </small>
              {targets.map(([scope, id]) => {
                if (scope !== 'global' && !id) return null;
                const row = index.limits?.[limitKey(scope, id)];
                return (
                  <form
                    key={`${scope}-${id}-${row?.revision}`}
                    onSubmit={(e) => {
                      e.preventDefault();
                      const raw = new FormData(e.currentTarget).get(field);
                      void change(scope, id, undefined, {
                        [field]: !raw && scope !== 'global' ? 'inherit' : Number(raw) || null,
                      });
                    }}
                  >
                    {labels[scope]}{' '}
                    <input
                      type="number"
                      min={0}
                      name={field}
                      aria-label={`${labels[scope]}${perCommand ? '命令' : '执行'}秒数`}
                      defaultValue={
                        row?.[field] ?? (row?.[field] === null || scope === 'global' ? 0 : '')
                      }
                      placeholder="跟随"
                    />{' '}
                    秒
                    <button type="submit" disabled={disabled}>
                      保存
                    </button>
                  </form>
                );
              })}
            </details>
          );
        })}
        <details>
          <summary>
            消费上限 ·{' '}
            {amount.value ? `${amount.value.currency} ${amount.value.nano / 1e9}` : '不限'}（
            {labels[amount.source]}）
          </summary>
          <small>当前按量连接无法证明费用上界，设置上限会阻止按量请求。</small>
          {targets.map(([scope, id]) => {
            if (scope !== 'global' && !id) return null;
            const saved = index.limits?.[limitKey(scope, id)];
            const current = saved?.amount;
            return (
              <form
                key={`${scope}-${id}-${saved?.revision}`}
                onSubmit={(e) => {
                  e.preventDefault();
                  const data = new FormData(e.currentTarget);
                  const currency = String(data.get('currency'));
                  const nano = Math.round(Number(data.get('amount')) * 1e9);
                  void change(scope, id, undefined, {
                    amount:
                      currency === 'inherit'
                        ? 'inherit'
                        : currency === 'none'
                          ? null
                          : { currency, nano },
                  });
                }}
              >
                {labels[scope]}{' '}
                <select
                  name="currency"
                  defaultValue={
                    current?.currency ??
                    (current === null || scope === 'global' ? 'none' : 'inherit')
                  }
                >
                  {scope !== 'global' && <option value="inherit">跟随</option>}
                  <option value="none">不限</option>
                  <option>USD</option>
                  <option>CNY</option>
                  {current && !['USD', 'CNY'].includes(current.currency) && (
                    <option>{current.currency}</option>
                  )}
                </select>
                <input
                  aria-label={`${labels[scope]}消费金额`}
                  name="amount"
                  type="number"
                  step="any"
                  min="0"
                  defaultValue={current ? current.nano / 1e9 : ''}
                />
                <button disabled={disabled} type="submit">
                  保存
                </button>
              </form>
            );
          })}
        </details>
        <small>
          从下一轮生效，包含压缩与代审。
          {!amount.value && '未设消费上限，任务运行可能持续产生费用。'}
        </small>
      </div>
    </details>
  );
}
