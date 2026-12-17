import { type Chat, type ChatClient, pendingReviews, type Turn } from '@chordwork/client';
import { ListChecks } from 'lucide-react';
import { useRef, useState } from 'react';
import { explain } from './useChat.js';

const fields = [
  ['goal', '任务目标', 1000],
  ['constraints', '约束', 1500],
  ['acceptance', '验收标准', 1000],
  ['pending', '未完成事项', 1500],
  ['verified', '已核实的结果与依据', 1000],
] as const;

export function TaskPanel({
  client,
  chat,
  turns,
  binding,
  readable,
  disabled,
  prepareReview,
}: {
  client: ChatClient;
  chat: Chat;
  turns: Turn[];
  binding: number;
  readable: boolean;
  disabled: boolean;
  prepareReview: (() => void) | undefined;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [snapshot, setSnapshot] = useState<{ chat: Chat; binding: number }>();
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = pendingReviews(chat, turns);
  const stale =
    snapshot &&
    (snapshot.chat.version !== chat.version ||
      snapshot.chat.taskRevision !== chat.taskRevision ||
      snapshot.binding !== binding);
  async function save(data: FormData, clear: boolean) {
    if (!snapshot || busy || stale) return;
    const previous = snapshot.chat;
    const value = (key: string) => String(data.get(key) ?? '').trim();
    const task = clear
      ? null
      : {
          goal: value('goal'),
          constraints: value('constraints'),
          acceptance: value('acceptance'),
          pending: value('pending'),
          verified: value('verified'),
        };
    setBusy(true);
    try {
      await client.setTask({
        chatId: previous.id,
        bindingVersion: snapshot.binding,
        version: previous.version,
        revision: previous.taskRevision ?? 0,
        task,
        reviewed: data.has('reviewed'),
      });
      dialog.current?.close();
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <button
        type="button"
        className="transfer"
        disabled={disabled}
        aria-label="任务与接续"
        title={chat.task?.goal ?? '任务与接续'}
        onClick={() => {
          setError('');
          setDirty(false);
          setSnapshot({ chat, binding });
          dialog.current?.showModal();
        }}
      >
        <ListChecks />
        {pending.length ? (
          <b>待核实 {pending.length}</b>
        ) : (
          <span>{chat.task ? '当前任务' : '任务'}</span>
        )}
      </button>
      <dialog
        className="sheet taskPanel"
        ref={dialog}
        aria-label="任务与接续"
        onClose={() => setSnapshot(undefined)}
      >
        {snapshot && (
          <form
            onChange={() => setDirty(true)}
            onSubmit={(e) => {
              e.preventDefault();
              void save(
                new FormData(e.currentTarget),
                (e.nativeEvent as SubmitEvent).submitter?.id === 'clear-task',
              );
            }}
          >
            <div className="row">
              <h2>任务与接续</h2>
              <button type="button" disabled={busy} onClick={() => dialog.current?.close()}>
                关闭
              </button>
            </div>
            <p>
              仅此对话 ·{' '}
              {readable
                ? '每个有文件权限的回合会将任务发送给当前模型。'
                : '当前文件访问已关闭，任务暂不发送。'}{' '}
              保存不会调用模型。
            </p>
            {pending.length > 0 && (
              <section>
                <strong>中断后待核实</strong>
                <p>请核对文件差异和命令记录。记录数不能证明操作成功，系统不会自动重发。</p>
                {pending.map((r) => (
                  <details key={r.turn}>
                    <summary>
                      第 {r.turn} 轮 ·{' '}
                      {r.status === 'interrupted'
                        ? '中断'
                        : r.status === 'failed'
                          ? '失败'
                          : '取消'}{' '}
                      · {r.files} 个文件变更 · {r.commands} 条命令
                    </summary>
                    <p>{turns[r.turn - 1]?.input}</p>
                    {turns[r.turn - 1]?.changes?.map((change) => (
                      <div key={change.path}>{change.path}</div>
                    ))}
                    {turns[r.turn - 1]?.commands?.map((command) => (
                      <div key={command.id}>
                        {command.state} · {command.command}
                      </div>
                    ))}
                  </details>
                ))}
                {readable && !dirty && (
                  <button
                    className="secondary"
                    type="button"
                    disabled={!prepareReview || !!stale || busy}
                    onClick={() => {
                      prepareReview?.();
                      dialog.current?.close();
                    }}
                  >
                    {' '}
                    {prepareReview ? '填入核对请求（不发送）' : '请先处理输入框中的草稿'}
                  </button>
                )}
                <label>
                  <input type="checkbox" name="reviewed" />
                  我已核对以上全部回合
                </label>
              </section>
            )}
            {fields.map(([key, label, limit]) => (
              <label key={key}>
                {label}
                <textarea
                  rows={2}
                  name={key}
                  required={key === 'goal'}
                  maxLength={limit}
                  defaultValue={snapshot.chat.task?.[key] ?? ''}
                />
              </label>
            ))}
            {(stale || error) && (
              <p role="alert" className="error">
                {stale ? '对话已更新，请重新打开后核对。' : error}
              </p>
            )}
            <button className="primary" type="submit" disabled={disabled || busy || !!stale}>
              保存任务
            </button>
            {(snapshot.chat.task || pending.length > 0) && (
              <button
                className="secondary"
                type="submit"
                id="clear-task"
                formNoValidate
                disabled={disabled || busy || !!stale}
              >
                {snapshot.chat.task ? '结束并清除当前任务' : '仅保存核对状态'}
              </button>
            )}
          </form>
        )}
      </dialog>
    </>
  );
}
