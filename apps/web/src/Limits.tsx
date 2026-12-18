import {
  type ChatIndex,
  effectiveLimit,
  type LimitAction,
  limitKey,
  MAX_REQUEST_LIMIT,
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
  return (
    <details className="limitSettings">
      <summary>
        额度 · {value === null ? '不限' : `${value} 次`}（{labels[source]}）
      </summary>
      <div>
        <strong>每轮模型请求上限</strong>
        <LimitSelect {...props} scope="global" />
        {project && <LimitSelect {...props} scope="project" target={project} />}
        {chat && <LimitSelect {...props} scope="chat" target={chat} />}
        <small>从下一轮生效，包含压缩与代审。未设消费上限，任务运行可能持续产生费用。</small>
      </div>
    </details>
  );
}
