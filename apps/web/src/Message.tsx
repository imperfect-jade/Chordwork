import {
  type ChatClient,
  pendingQuestion,
  type RecoveryTarget,
  type Turn,
} from '@chordwork/client';
import { Check, Copy } from 'lucide-react';
import { memo, useEffect, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import gfm from 'remark-gfm';
import { Mark } from './Access.js';
import { ChangeCard, type Review } from './Changes.js';
import { CommandHistory } from './Commands.js';
import { QuestionHistory } from './Questions.js';

const actions = {
  list: '列出文件',
  search: '搜索',
  read: '读取',
  edit: '修改文件',
  write: '写入文件',
  delete: '删除',
  mkdir: '创建目录',
  move: '移动文件',
  copy: '复制文件',
  check: '检查',
  history: '查询文件历史',
  git: 'Git 操作',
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
  client,
  turn,
  review,
  openRecovery,
  canCheckpoint,
}: {
  client: ChatClient;
  turn: Turn;
  review: Review;
  openRecovery: ((target: RecoveryTarget) => void) | undefined;
  canCheckpoint: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(false);
  const status = {
    running: pendingQuestion(turn)
      ? '等待你回答'
      : turn.fileApproval
        ? '等待你确认文件操作'
        : turn.commands?.some((cmd) => cmd.state === 'waiting')
          ? '等待你批准命令'
          : turn.commands?.some((c) => c.backgroundAt !== undefined && c.state === 'running')
            ? '后台命令运行中'
            : '正在生成',
    failed: turn.error ?? '生成失败',
    completed: '',
    cancelled: '已停止生成',
    interrupted: '服务中断，未自动重发',
    paused: '',
  }[turn.status];
  return (
    <article id={`turn-${turn.id}`}>
      <div className="user">
        {turn.webAccess && (
          <div>
            <small>MCP · pi-web-access</small>
          </div>
        )}
        {turn.skill && (
          <div>
            <small>Skill · {turn.skill.name}</small>
          </div>
        )}
        {turn.frameReport && (
          <div>
            <small>已启用帧时间分析 · {turn.frameReport.path}</small>
          </div>
        )}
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
          {[...(turn.questions ?? []), undefined].map((card, i) => {
            const start = turn.questions?.[i - 1]?.offset ?? 0;
            const text = turn.answer.slice(start, card?.offset);
            return (
              <div key={card?.id ?? 'tail'}>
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
                  {text}
                </Markdown>
                {card && card !== pendingQuestion(turn) && (
                  <QuestionHistory
                    card={card}
                    paused={turn.status === 'paused' && !card.response}
                  />
                )}
              </div>
            );
          })}
          {turn.handoff && <div className="handoff">{turn.handoff}</div>}
          {turn.shellNotice && <p role="status">{turn.shellNotice}</p>}
          <CommandHistory client={client} turn={turn} />
          {!!turn.changes?.length && (
            <ChangeCard
              turn={turn}
              review={review}
              undo={
                openRecovery &&
                (() => openRecovery({ chatId: turn.chatId, turnId: turn.id, mode: 'turn' }))
              }
            />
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
