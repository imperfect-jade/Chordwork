import {
  type CommandRecord,
  changeLabel,
  commandFileStatus,
  type RecoveryTarget,
  type Turn,
} from '@chordwork/client';
import { Check, Copy, FileDiff } from 'lucide-react';
import { memo, useState } from 'react';
import Markdown from 'react-markdown';
import gfm from 'remark-gfm';
import { Mark } from './Access.js';

const actions = {
  list: '列出文件',
  search: '搜索',
  read: '读取',
  edit: '修改文件',
  write: '写入文件',
  check: '检查',
};
const results = {
  completed: '成功',
  denied: '已拒绝',
  conflict: '版本冲突',
  failed: '失败',
  cancelled: '已取消',
};
const commandStates: Record<CommandRecord['state'], string> = {
  waiting: '等待批准',
  running: '正在运行',
  completed: '已完成',
  failed: '执行失败',
  denied: '已拒绝',
  cancelled: '已取消',
  'timed-out': '运行超时',
  interrupted: '服务中断',
};

function CommandCard({
  command,
  decide,
}: {
  command: CommandRecord;
  decide?: ((allow: boolean) => Promise<void>) | undefined;
}) {
  const [submitting, setSubmitting] = useState(false);
  async function submit(allow: boolean) {
    if (!decide) return;
    setSubmitting(true);
    try {
      await decide(allow);
    } finally {
      setSubmitting(false);
    }
  }
  return (
    <section className="commandCard" aria-label="PowerShell 命令">
      <strong>
        PowerShell · {commandStates[command.state]}
        {command.exitCode === undefined ? '' : ` · 退出码 ${command.exitCode}`}
      </strong>
      <div>
        完整命令 · {command.command.split('\n').length} 行 · {Array.from(command.command).length}{' '}
        字符
      </div>
      <pre dir="ltr">{command.command}</pre>
      <dl>
        <dt>工作目录</dt>
        <dd>{command.cwd}</dd>
        {command.toolchain && (
          <>
            <dt>开发工具</dt>
            <dd>
              {command.toolchain.map((tool) => (
                <div key={tool.name}>{tool.path}</div>
              ))}
              {command.toolchain.length
                ? '工具只读，可列出安装目录。项目脚本在同一沙箱运行。'
                : '未检测到支持的安装'}
            </dd>
          </>
        )}
        <dt>可写目录</dt>
        <dd>{command.outputDirectory ?? '项目只读'}</dd>
        <dt>运行限制</dt>
        <dd>网络已禁用 · {command.timeout} 秒</dd>
      </dl>
      {command.outputDirectory && command.state !== 'denied' && <p>{commandFileStatus(command)}</p>}
      {command.state === 'waiting' && decide && (
        <div className="commandActions">
          <button
            type="button"
            className="secondary"
            disabled={submitting}
            onClick={() => void submit(false)}
          >
            拒绝
          </button>
          <button
            type="button"
            className="primary"
            disabled={submitting}
            onClick={() => void submit(true)}
          >
            批准一次
          </button>
        </div>
      )}
      {command.error && <div role="status">{command.error}</div>}
      {command.output && (
        <details open={command.state === 'running' || undefined}>
          <summary>命令输出</summary>
          <pre>
            {command.outputStart > 0 && '［已省略较早的输出］\n'}
            {command.output}
          </pre>
        </details>
      )}
    </section>
  );
}
const Message = memo(function Message({
  turn,
  review,
  decideCommand,
  openRecovery,
  canCheckpoint,
}: {
  turn: Turn;
  review: (turnId: string, path: string) => void;
  decideCommand:
    | ((chatId: string, turnId: string, id: string, allow: boolean) => Promise<void>)
    | undefined;
  openRecovery: ((target: RecoveryTarget) => void) | undefined;
  canCheckpoint: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(false);
  const status = {
    running: '正在生成',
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
          {turn.commands?.map((command) => (
            <CommandCard
              key={command.id}
              command={command}
              decide={
                turn.status === 'running' && decideCommand
                  ? (allow) => decideCommand(turn.chatId, turn.id, command.id, allow)
                  : undefined
              }
            />
          ))}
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
