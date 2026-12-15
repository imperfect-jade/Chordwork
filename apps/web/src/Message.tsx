import { changeLabel, type RecoveryTarget, type Turn } from '@chordwork/client';
import { Check, Copy, FileDiff } from 'lucide-react';
import { memo, useEffect, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import gfm from 'remark-gfm';
import { Mark } from './Access.js';
import { CommandHistory } from './Commands.js';

const actions = {
  list: '列出文件',
  search: '搜索',
  read: '读取',
  edit: '修改文件',
  write: '写入文件',
  delete: '删除文件',
  mkdir: '创建目录',
  move: '移动文件',
  copy: '复制文件',
  check: '检查',
  history: '查询文件历史',
  diff: '查看修改差异',
};
const results = {
  completed: '成功',
  denied: '已拒绝',
  conflict: '版本冲突',
  failed: '失败',
  cancelled: '已取消',
};
function Thinking({ text, running }: { text: string; running: boolean }) {
  const content = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: keep the latest streamed text visible
  useEffect(() => {
    const el = content.current;
    if (running && el && follow.current) el.scrollTop = el.scrollHeight;
  }, [running, text]);
  return (
    <details key={running ? 'live' : 'history'} className="thinking" open={running}>
      <summary>模型思考</summary>
      <div
        ref={content}
        onScroll={(e) => {
          const el = e.currentTarget;
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
        }}
      >
        {text}
      </div>
    </details>
  );
}

const Message = memo(function Message({
  turn,
  review,
  openRecovery,
  canCheckpoint,
}: {
  turn: Turn;
  review: (turnId: string, path: string) => void;
  openRecovery: ((target: RecoveryTarget) => void) | undefined;
  canCheckpoint: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(false);
  const status = {
    running: turn.fileApproval
      ? '等待你确认文件操作'
      : turn.commands?.some((cmd) => cmd.state === 'waiting')
        ? '等待你批准命令'
        : '正在生成',
    failed: turn.error ?? '生成失败',
    completed: '',
    cancelled: '已停止生成',
    interrupted: '服务中断，未自动重发',
  }[turn.status];
  return (
    <article>
      <div className="user">
        {turn.input}
        {openRecovery && canCheckpoint && (
          <button
            type="button"
            className="linkButton recoveryLink"
            onClick={() =>
              openRecovery({ chatId: turn.chatId, turnId: turn.id, mode: 'checkpoint' })
            }
          >
            将文件恢复到本轮之前
          </button>
        )}
      </div>
      <div className="assistant">
        <Mark />
        <div className="markdown">
          {turn.thinking && <Thinking text={turn.thinking} running={turn.status === 'running'} />}
          {turn.tools?.length ? (
            <details className="fileTrace">
              <summary>{turn.tools.length} 次工具操作</summary>
              <div>
                {turn.tools
                  ?.map(
                    (t, i) =>
                      `${i + 1}. ${t.search?.tool ?? actions[t.action]} ${t.file ?? ''} · ${results[t.state]}${t.search?.filtered ? ' · 有过滤项' : ''}${t.search?.truncated ? ' · 已截断' : ''}`,
                  )
                  .join('\n')}
              </div>
            </details>
          ) : null}
          {turn.omitted > 0 && <small>本轮有 {turn.omitted} 轮历史未纳入模型上下文</small>}
          <Markdown
            remarkPlugins={[gfm]}
            skipHtml
            components={{
              img: ({ alt }) => <span>[图片 · {alt}]</span>,
              a: ({ href, children }) =>
                href && /^https?:\/\//i.test(href) ? (
                  <a href={href} rel="noopener noreferrer" target="_blank">
                    {children}
                  </a>
                ) : (
                  <span>{children}</span>
                ),
            }}
          >
            {turn.answer}
          </Markdown>
          <CommandHistory commands={turn.commands ?? []} />
          {turn.changes?.map((change) => (
            <div key={change.path}>
              <button
                type="button"
                className="reviewFile"
                onClick={() => review(turn.id, change.path)}
              >
                <FileDiff />
                {change.applied?.undone
                  ? '已撤销 · 查看差异'
                  : change.applied
                    ? `${changeLabel(change)} · 查看差异`
                    : change.version === null
                      ? '查看新建建议'
                      : '查看修改建议'}{' '}
                · {change.path}
              </button>
            </div>
          ))}
          {openRecovery &&
            turn.changes?.some((change) => change.applied && !change.applied.undone) && (
              <button
                type="button"
                className="linkButton"
                onClick={() => openRecovery({ chatId: turn.chatId, turnId: turn.id, mode: 'turn' })}
              >
                撤销本轮
              </button>
            )}
          {turn.recoveries?.map((recovery) => (
            <details className="fileTrace" key={recovery.id}>
              <summary>
                {recovery.mode === 'turn' ? '撤销本轮' : '恢复历史检查点'} · 已处理{' '}
                {recovery.completed.length} 个文件
                {recovery.pending.length > 0 && ` · ${recovery.pending.length} 个待核对`}
              </summary>
              {recovery.completed.length > 0 && <div>{recovery.completed.join('、')}</div>}
              {recovery.pending.length > 0 && <div>待核对 · {recovery.pending.join('、')}</div>}
              {recovery.error && <div>{recovery.error}</div>}
            </details>
          ))}
          {turn.compaction && (
            <small className="status" role="status">
              {turn.compaction.state === 'started'
                ? '正在压缩上下文…'
                : turn.compaction.state === 'completed'
                  ? '已压缩上下文，聊天历史仍可查看'
                  : '上下文压缩未完成，聊天历史已保留'}
            </small>
          )}
          {status && !(turn.status === 'running' && turn.compaction?.state === 'started') && (
            <small className={turn.status === 'failed' ? 'error' : 'status'}>
              {status}
              {turn.status === 'running' ? '…' : ''}
            </small>
          )}
          {turn.status !== 'running' && turn.answer && (
            <button
              type="button"
              title="复制回复"
              aria-label="复制回复"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(turn.answer);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1600);
                } catch {
                  setCopyError(true);
                }
              }}
            >
              {copied ? <Check size={15} /> : <Copy size={15} />}
              {copyError && '请手动复制'}
            </button>
          )}
        </div>
      </div>
    </article>
  );
});

export default Message;
