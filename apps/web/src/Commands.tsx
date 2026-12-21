import {
  type ChatClient,
  type CommandRecord,
  commandApproval,
  commandExit,
  commandFileStatus,
  commandPurpose,
  commandTimeout,
  fileApprovalDetail,
  gitLabel,
  previewUrl,
  runsOnHost,
  shellLabel,
  type TaskSummaryRecord,
  type Turn,
  waitingForWrite,
} from '@chordwork/client';
import { Terminal } from 'lucide-react';
import { useRef, useState } from 'react';

export const states = {
  reviewing: '独立审查中',
  waiting: '等待批准',
  running: '运行中',
  completed: '已完成',
  failed: '失败',
  denied: '已拒绝',
  cancelled: '已取消',
  'timed-out': '已超时',
  interrupted: '已中断',
};

function CommandDetail({ command: c }: { command: CommandRecord }) {
  const warning = commandFileStatus(c);
  return (
    <>
      <div className="commandScope">
        <span>
          {shellLabel(c)} {c.shell?.path}
        </span>
        <span>
          {c.command.split('\n').length} 行 · {Array.from(c.command).length} 字符
        </span>
        <span>{commandApproval(c)}</span>
        {c.purpose && <span>{commandPurpose(c)}</span>}
        <span>
          {!runsOnHost(c) && '禁用网络 · '}
          {commandTimeout(c)}
        </span>
        {runsOnHost(c) ? (
          <b>
            宿主执行 · {c.cwd}
            {c.outputDirectory && ` · 工作区 ${c.outputDirectory}`}
          </b>
        ) : c.outputDirectory ? (
          <b>可写目录 · {c.outputDirectory}</b>
        ) : (
          <span>项目只读 · {c.cwd}</span>
        )}
      </div>
      {warning && (
        <p className="commandWarning" style={{ whiteSpace: 'pre-wrap' }}>
          {warning}
        </p>
      )}
      <pre dir="ltr" className="commandSource">
        {c.command}
      </pre>
      {(c.outputDirectory || c.toolchain) && (
        <details className="commandEnv">
          <summary>
            {c.outputDirectory ? '工作目录与工具' : '开发工具'} ·{' '}
            {c.toolchain?.map((tool) => tool.name).join('、') || '未检测到'}
          </summary>
          {c.outputDirectory && <div>工作目录 · {c.cwd}</div>}
          {c.toolchain?.map((tool) => (
            <div key={tool.name}>{tool.path}</div>
          ))}
          {!runsOnHost(c) && !!c.toolchain?.length && (
            <div>工具只读，可列出安装目录。项目脚本在同一沙箱运行。</div>
          )}
        </details>
      )}
      {c.error && <div role="status">{c.error}</div>}
      {c.output && (
        <pre className="commandOutput">
          {c.outputStart > 0 && '［已省略较早的输出］\n'}
          {c.output}
        </pre>
      )}
    </>
  );
}

export function ApprovalCard({
  command,
  turn,
  online,
  decide,
  stop,
}: {
  command: CommandRecord | undefined;
  turn: Turn;
  online: boolean;
  decide: (chatId: string, turnId: string, id: string, allow: boolean) => Promise<void>;
  stop: (turn: Turn) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const preview = useRef<HTMLDialogElement>(null);
  const web = turn.webApproval;
  const file = turn.fileApproval;
  const detail = file && fileApprovalDetail(file);
  const id = web?.id ?? file?.id ?? command?.id;
  async function submit(allow: boolean) {
    if (busy || !online || !id) return;
    setBusy(true);
    try {
      await decide(turn.chatId, turn.id, id, allow);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section
      className="commandApproval"
      aria-label={web ? '联网审批' : file ? '文件审批' : '命令审批'}
    >
      {web ? (
        <>
          <strong role="status">允许 pi-web-access 联网吗？</strong>
          <div className="approvalBody">
            <p>{web.tool} · 查询和网址可能发送给第三方</p>
            <pre className="commandSource" dir="ltr">
              {web.args}
            </pre>
            <p className="commandWarning">
              {web.session
                ? '批准后，本会话后续网页搜索、读取和来源核查无需再次确认。可在 MCP 设置中撤销。'
                : '本次批准仅用于以上操作。'}
            </p>
          </div>
        </>
      ) : file && detail ? (
        <>
          <strong role="status">{detail.title}</strong>
          <div className="approvalBody">
            <pre className="commandSource" dir="ltr">
              {file.source && `来源 · ${file.source}\n目标 · `}
              {file.path}
            </pre>
            <span className={file.git ? 'commandScope gitSummary' : 'commandScope'}>
              {detail.summary ?? `原文件 ${file.bytes.toLocaleString()} 字节`}
              {file.newBytes !== undefined && ` → ${file.newBytes.toLocaleString()} 字节`}
            </span>
            <p className="commandWarning">{detail.warning}</p>
            {!!detail.unavailable?.length && (
              <p className="commandWarning">无法恢复 · {detail.unavailable.join('、')}</p>
            )}
            {detail.rows && (
              <details>
                <summary>{file.git ? `涉及 ${detail.rows.length} 个文件` : '查看删除清单'}</summary>
                <pre className="commandSource" dir="ltr">
                  {detail.rows.join('\n')}
                </pre>
              </details>
            )}
          </div>
        </>
      ) : (
        command && (
          <>
            <div className="approvalTitle">
              <strong role="status">
                <Terminal size={17} />
                {command.execution === 'escalated' ? '允许这一次在沙箱外运行' : '允许运行这条'}{' '}
                {shellLabel(command)} 命令吗？
              </strong>
              <button type="button" onClick={() => preview.current?.showModal()}>
                查看全文
              </button>
            </div>
            <dialog className="commandPreview" aria-label="完整命令" ref={preview}>
              <div className="approvalTitle">
                <strong>完整命令</strong>
                <button type="button" onClick={() => preview.current?.close()}>
                  关闭
                </button>
              </div>
              <pre dir="ltr" className="commandSource">
                {command.command}
              </pre>
            </dialog>
            <div className="approvalBody">
              <CommandDetail command={command} />
            </div>
          </>
        )
      )}
      <div className="commandActions">
        <button type="button" disabled={busy || !online} onClick={() => void stop(turn)}>
          停止任务
        </button>
        <button
          type="button"
          className="secondary"
          disabled={busy || !online}
          onClick={() => void submit(false)}
        >
          拒绝
        </button>
        <button
          type="button"
          className="primary"
          disabled={busy || !online}
          onClick={() => void submit(true)}
        >
          {web?.session
            ? '允许本会话联网'
            : file?.git
              ? gitLabel(file.git.edit.action)
              : file
                ? file.action === 'delete'
                  ? '确认删除'
                  : '确认替换'
                : '批准一次'}
        </button>
      </div>
    </section>
  );
}

export function ProcessActions({
  compact = false,
  client,
  turn,
  command,
}: {
  client: ChatClient;
  turn: TaskSummaryRecord['turn'];
  command: TaskSummaryRecord['command'];
  compact?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function act(action: 'background' | 'retain' | 'stop') {
    setBusy(true);
    setError('');
    try {
      await client.controlCommand({ action, chatId: turn.chatId, turnId: turn.id, id: command.id });
    } catch (e) {
      setError(e instanceof Error ? e.message : '命令状态已变化');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div>
      {compact ? (
        <span title={command.id}>
          #{command.id.slice(0, 8)} {command.stopRequestedAt !== undefined
            ? '正在停止'
            : '运行中'}{' '}
        </span>
      ) : (
        <>
          {command.stopRequestedAt !== undefined
            ? '正在停止'
            : command.startedAt === undefined
              ? '启动中'
              : command.backgroundAt !== undefined
                ? '后台运行中'
                : '前台运行中'}{' '}
          · <code>{command.id}</code>{' '}
        </>
      )}
      {command.stopRequestedAt === undefined && (
        <>
          {command.startedAt !== undefined && command.backgroundAt === undefined && (
            <button disabled={busy} type="button" onClick={() => void act('background')}>
              转入后台
            </button>
          )}
          {command.retained ? (
            <span>{compact ? '已保留' : '本轮结束后继续运行'}</span>
          ) : (
            command.backgroundAt !== undefined &&
            command.execution === 'read-only' &&
            turn.status === 'running' && (
              <button type="button" disabled={busy} onClick={() => void act('retain')}>
                本轮结束后保留
              </button>
            )
          )}
          <button disabled={busy} type="button" onClick={() => void act('stop')}>
            停止命令
          </button>
        </>
      )}
      {error && <span role="alert">{error}</span>}
    </div>
  );
}
export function CommandHistory({ client, turn }: { client: ChatClient; turn: Turn }) {
  const commands = turn.commands ?? [];
  const records = commands.filter((c) => c.state !== 'waiting');
  if (!records.length) return null;
  const failed = records.filter((c) =>
    ['failed', 'timed-out', 'interrupted'].includes(c.state),
  ).length;
  const paths = [...new Set(records.flatMap((c) => c.observation?.paths ?? []))];
  const partial = records.some(
    (c) =>
      c.outputDirectory &&
      c.state !== 'denied' &&
      c.state !== 'running' &&
      (!c.observation || c.observation.partial),
  );
  return (
    <>
      {records.map((c) => {
        const url = previewUrl(c);
        if (c.purpose !== 'preview' || c.state !== 'running' || c.stopRequestedAt !== undefined)
          return null;
        return (
          <div key={c.id} className="commandScope">
            {url ? (
              <a href={url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
                打开本机预览 · {url}
              </a>
            ) : runsOnHost(c) ? (
              '预览进程运行中 · 尚未确认访问地址'
            ) : (
              '离线预览 · 宿主浏览器不可达'
            )}
          </div>
        );
      })}
      {paths.length > 0 && (
        <details className="commandHistory">
          <summary>
            命令期间变化 · {paths.length} 个路径{partial && ' · 范围有限'}
          </summary>
          <p>可能包含外部编辑或随后已还原的变化。命令修改不纳入撤销。</p>
          <ul>
            {paths.map((path) => (
              <li key={path}>
                <code>{path}</code>
              </li>
            ))}
          </ul>
        </details>
      )}
      <details className="commandHistory">
        <summary>
          {records.some((c) => c.state === 'reviewing') && '独立审查中 · '}命令记录 ·{' '}
          {records.length} 条{records.some(waitingForWrite) && ' · 等待写入'}
          {records.some((c) => c.state === 'running' && !waitingForWrite(c)) && ' · 运行中'}
          {failed > 0 && ` · ${failed} 条异常`}
          {partial && ' · 部分输出需核对'}
        </summary>
        {records.map((c) => (
          <details key={c.id}>
            <summary>
              <span className="commandTitle">
                <span>
                  {shellLabel(c)} · {c.command.split('\n')[0]}
                </span>
                <span>
                  {c.backgroundAt !== undefined ? '后台 · ' : ''}
                  {waitingForWrite(c) ? '等待写入' : states[c.state]}
                  {commandExit(c)}
                </span>
              </span>
            </summary>
            {c.managed && c.state === 'running' && (
              <ProcessActions client={client} turn={turn} command={c} />
            )}
            <CommandDetail command={c} />
          </details>
        ))}
      </details>
    </>
  );
}
