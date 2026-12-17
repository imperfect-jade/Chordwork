import type { ChatClient, MemoryAction, MemoryState } from '@chordwork/client';
import { useEffect, useState } from 'react';
import { explain } from './useChat.js';

type Props = { client: ChatClient; chatId: string | undefined; projectId: string | undefined };
export function MemorySettings({ client, chatId, projectId }: Props) {
  const [state, setState] = useState<MemoryState>();
  const [projects, setProjects] = useState(new Map<string, string>());
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState('');
  const [kind, setKind] = useState('');
  const [clear, setClear] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [instructions, setInstructions] = useState('');
  useEffect(() => {
    let active = true;
    Promise.all([client.memory(), client.projects()])
      .then(([s, ps]) => {
        if (active) {
          setState(s);
          setInstructions(s.instructions);
          setProjects(new Map(ps.map((p) => [p.id, p.name])));
        }
      })
      .catch((e) => {
        if (active) setError(explain(e));
      });
    return () => {
      active = false;
    };
  }, [client]);
  useEffect(() => {
    const until = state?.undo?.until;
    if (!until) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, until - Date.now() + 5));
    return () => clearTimeout(timer);
  }, [state]);
  async function update(action: MemoryAction) {
    setBusy(true);
    setError('');
    try {
      setState(await client.memory(action));
      setClear(false);
    } catch (e) {
      setError(explain(e));
      setState(await client.memory());
    } finally {
      setBusy(false);
    }
  }
  if (!state) return <p role="status">{error || '正在读取个人设置…'}</p>;
  const { revision, items } = state;
  const local = chatId ? state.overrides[chatId] : undefined;
  const controls = [
    ['use', '使用个人记忆', '回答时参考适用的偏好。关闭后保留已保存内容。'],
    ['learn', '从对话中学习', '仅从你的发言识别偏好，不额外调用模型。'],
  ] as const;
  const shown = items.filter(
    (i) =>
      (!kind || kind === i.kind) &&
      [i.text, projects.get(i.projectId ?? '') ?? '']
        .join(' ')
        .toLowerCase()
        .includes(filter.toLowerCase()),
  );
  return (
    <section className="memorySettings" aria-label="个性化与记忆">
      <fieldset disabled={busy}>
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        <h3>自定义指令</h3>
        <small>用于普通对话，独立于下方两个开关。请勿填写凭据。</small>
        <textarea
          aria-label="自定义指令"
          maxLength={4000}
          placeholder="例如，解释公式时先给一个直观例子。"
          value={instructions}
          onChange={(e) => setInstructions(e.target.value)}
        />
        <button
          type="button"
          className="solid"
          disabled={instructions.trim() === state.instructions}
          onClick={() => void update({ action: 'settings', revision, instructions })}
        >
          保存指令
        </button>
        <h3>个人记忆</h3>
        {controls.map(([key, label, help]) => (
          <label className="memoryControl" key={key}>
            <span>
              {label}
              <small>{help}</small>
            </span>
            <input
              type="checkbox"
              aria-label={label}
              checked={state[key]}
              onChange={(e) =>
                void update({ action: 'settings', revision, [key]: e.target.checked })
              }
            />
          </label>
        ))}
        {chatId && (
          <details>
            <summary>当前对话 · {local ? '单独设置' : '跟随全局'}</summary>
            {controls.map(([key, label]) => (
              <label key={key} className="memoryControl">
                {label}
                <select
                  aria-label={`当前对话${label}`}
                  value={String(local?.[key] ?? 'default')}
                  onChange={(e) =>
                    void update({
                      action: 'override',
                      revision,
                      chatId,
                      ...local,
                      [key]: e.target.value === 'default' ? undefined : e.target.value === 'true',
                    })
                  }
                >
                  <option value="default">跟随全局（{state[key] ? '开' : '关'}）</option>
                  <option value="true">开启</option>
                  <option value="false">关闭</option>
                </select>
              </label>
            ))}
            <button
              type="button"
              onClick={() => void update({ action: 'override', revision, chatId })}
            >
              恢复跟随
            </button>
          </details>
        )}
        <h3>管理记忆 · {items.length}</h3>
        <div className="memorySearch">
          <input
            type="search"
            placeholder="搜索内容或项目"
            aria-label="搜索记忆"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          <select aria-label="来源筛选" value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="">全部来源</option>
            <option value="explicit">明确指定</option>
            <option value="learned">自动学习</option>
          </select>
        </div>
        {state.undo && state.undo.until > now && (
          <p role="status">
            已删除一条记忆。
            <button type="button" onClick={() => void update({ action: 'undo', revision })}>
              撤销删除
            </button>
          </p>
        )}
        {!shown.length && <p>暂无匹配的记忆。</p>}
        {shown.map((item) => (
          <details key={item.id + item.changed}>
            <summary>
              {item.text}
              <small>
                {item.kind === 'explicit'
                  ? '明确指定'
                  : item.sources.length < 3
                    ? '学习中 · 尚未使用'
                    : '自动学习'}{' '}
                · {item.projectId ? (projects.get(item.projectId) ?? '原项目') : '全局'} ·{' '}
                {item.sources.length} 条依据
              </small>
            </summary>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const data = new FormData(e.currentTarget);
                void update({
                  action: 'save',
                  revision,
                  id: item.id,
                  text: String(data.get('text')),
                  projectId: String(data.get('scope')) || undefined,
                });
              }}
            >
              <textarea
                name="text"
                required
                maxLength={500}
                aria-label="更正记忆"
                defaultValue={item.text}
              />
              <select name="scope" aria-label="适用范围" defaultValue={item.projectId ?? ''}>
                <option value="">全局</option>
                {item.projectId && item.projectId !== projectId && (
                  <option value={item.projectId}>{projects.get(item.projectId) ?? '原项目'}</option>
                )}
                {projectId && <option value={projectId}>仅当前项目</option>}
              </select>
              <button type="submit">保存更正</button>
              <button
                type="button"
                className="danger"
                onClick={() => void update({ action: 'delete', revision, id: item.id })}
              >
                删除
              </button>
            </form>
            {item.sources.map((s) => (
              <small key={s.turnId}>
                {s.projectId ? (projects.get(s.projectId) ?? '原项目') : '独立对话'} · 会话{' '}
                {s.chatId.slice(0, 8)} · 第 {s.sequence} 轮
              </small>
            ))}
          </details>
        ))}
        {items.some((i) => i.kind === 'learned') &&
          (clear ? (
            <div role="alert">
              将清除全部自动记录及学习依据，保留明确偏好、指令和原对话。
              <button type="button" onClick={() => setClear(false)}>
                取消
              </button>
              <button
                type="button"
                className="danger"
                onClick={() => void update({ action: 'clear', revision, confirm: true })}
              >
                确认清除
              </button>
            </div>
          ) : (
            <button type="button" className="danger" onClick={() => setClear(true)}>
              清除自动学习记录
            </button>
          ))}
      </fieldset>
    </section>
  );
}
