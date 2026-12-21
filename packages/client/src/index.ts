export type { QuestionReply, Questions } from '@chordwork/contracts';
export {
  adjustQuota,
  available,
  blocked,
  effectiveLimit,
  inFileHistory,
  type LimitAction,
  type LimitBook,
  limitKey,
  matchesModelBinding,
  type QuotaDecision,
  type QuotaLine,
  resolveLimit,
} from '@chordwork/contracts';
export * from './chat.js';
export * from './questions.js';
export * from './quota.js';

import {
  type CommandRecord,
  type FileChange,
  type GitEdit,
  type GitPlan,
  type GitReceipt,
  HEALTH_PATH,
  parseServiceHealth,
  type RecoveryPreview,
  type ServiceHealth,
  type Turn,
} from '@chordwork/contracts';

export {
  automaticOutput,
  localAddress,
  MAX_REQUEST_LIMIT,
  type MemoryAction,
  type MemoryState,
  SERVER_PORT_FILE,
  type ServiceHealth,
} from '@chordwork/contracts';

export function gitSummary(plan: GitPlan) {
  const { edit, head, branch, target } = plan;
  const base = `${branch ?? '分离 HEAD'} · ${head?.slice(0, 8) ?? '尚无提交'}`;
  return [
    base,
    ...('branch' in edit ? [`→ ${edit.branch} · ${target?.slice(0, 8)}`] : []),
    ...(edit.action === 'commit' ? ['使用本机 Git 身份和签名设置', edit.message] : []),
  ]
    .filter(Boolean)
    .join('\n');
}
export function gitRows(plan: GitPlan) {
  const outside = new Set(plan.outside);
  return plan.entries?.map((e) =>
    [
      outside.has(e.path) ? '本轮未记录' : '',
      e.status,
      e.from ? `${e.from} → ${e.path}` : e.path,
      e.lines ? `+${e.lines.added} -${e.lines.removed}` : e.lines === null ? '二进制' : '',
    ]
      .filter(Boolean)
      .join('  '),
  );
}
export function gitResultLabel(result: GitReceipt) {
  return [
    result.branch ?? '分离 HEAD',
    result.head ?? '尚无提交',
    result.signed ? '含签名' : '',
    result.warning,
  ]
    .filter(Boolean)
    .join(' · ');
}
export function gitLabel(action: GitEdit['action']) {
  return {
    commit: '提交',
    create: '新建并切换分支',
    switch: '切换分支',
    init: '初始化仓库',
    stage: '暂存',
    unstage: '取消暂存',
  }[action];
}
export function fileApprovalDetail(file: NonNullable<Turn['fileApproval']>) {
  if (file.git) {
    const { edit, warning } = file.git;
    return {
      title: `确认${gitLabel(edit.action)}？`,
      summary: gitSummary(file.git),
      warning,
      rows: gitRows(file.git),
      unavailable: [],
    };
  }
  if (file.tree) {
    const files = file.tree.filter((item) => !item.directory);
    const missing = files.filter((item) =>
      ['oversized', 'sensitive', 'intermediate'].includes(item.backup),
    );
    const temporary = files.filter((item) => item.backup === 'temporary').length;
    const rows = file.tree.map((item) =>
      item.directory
        ? `${item.path}/`
        : `${item.path} · ${item.bytes.toLocaleString()} 字节 · ${
            {
              oversized: '超过 2 MiB，无法恢复',
              sensitive: '疑似凭据，无法恢复',
              temporary: '重启后失效',
              text: '可恢复',
              intermediate: '本轮中间版本无法恢复',
            }[item.backup]
          }`,
    );
    return {
      title: '确认删除整个目录？',
      summary: `${files.length} 个文件 · ${file.tree.length} 项 · ${file.bytes.toLocaleString()} 字节`,
      warning: [
        missing.length ? `${missing.length} 个文件的当前版本无法恢复。` : '',
        temporary ? `${temporary} 个临时副本将在服务重启后失效。` : '',
        !missing.length && !temporary ? '目录及已记录文件可从本轮历史恢复。' : '',
      ].join(''),
      unavailable: missing.map((item) => item.path),
      rows,
    };
  }
  const warning = {
    index: '仅更新本地 Git。',
    directory: '将删除目录及全部内容。',
    text: '原文将保存在本机文件历史，可撤销。',
    temporary: '仅本次服务运行期间可恢复，重启后临时副本失效。',
    oversized: '超过 2 MiB，不会保存副本。操作后无法通过 Chordwork 恢复原件。',
    sensitive: '疑似包含凭据，不会保存副本。操作后无法通过 Chordwork 恢复原件。',
  }[file.backup];
  return {
    title:
      file.operation === 'move'
        ? '确认移动并覆盖目标？'
        : file.operation === 'copy'
          ? '确认复制并覆盖目标？'
          : file.action === 'delete'
            ? '确认删除文件？'
            : '确认整体替换文件？',
    warning:
      file.earlier === 'created'
        ? '本轮新建的文件。只记录本轮净变化，当前内容不会单独备份。'
        : file.earlier === 'modified'
          ? '只记录本轮净变化，当前中间版本不会单独备份。'
          : warning,
  };
}

export function previewUrl(command: CommandRecord) {
  if (
    command.purpose === 'preview' &&
    command.state === 'running' &&
    command.stopRequestedAt === undefined &&
    command.execution === 'escalated' &&
    command.approval === 'user' &&
    command.retained
  )
    return command.preview?.url;
}

export function commandPurpose(command: CommandRecord) {
  if (!command.purpose) return '';
  return { task: '工作任务', temporary: '临时验证', preview: '用户预览' }[command.purpose];
}
export const taskPanelDelayMs = 60000;
export function showInTaskPanel(command: CommandRecord, now = Date.now()) {
  if (!command.managed || command.startedAt === undefined) return false;
  if (command.retained || command.purpose === 'preview') return true;
  if (command.purpose === 'temporary') return false;
  return (
    !!command.userRequest ||
    (command.exitedAt ?? (command.state === 'running' ? now : (command.at ?? command.startedAt))) -
      command.startedAt >=
      taskPanelDelayMs
  );
}
export function commandTimeout(command: CommandRecord) {
  const labels = {
    agent: 'Agent 指定',
    default: '默认',
    global: '全局上限',
    project: '项目上限',
    chat: '会话上限',
  };
  const source = command.timeoutSource ? `${labels[command.timeoutSource]} ` : '';
  const limit = command.timeout === undefined ? '未设进程时限' : `${source}${command.timeout} 秒`;
  return command.taskRemainingMs === undefined
    ? limit
    : `${limit} · 提出命令时任务剩余 ${Math.ceil(command.taskRemainingMs / 1000)} 秒${command.timeout === undefined ? '' : '，先到者生效'}`;
}

export function commandExit(command: CommandRecord) {
  if (command.state === 'running' && command.stopRequestedAt !== undefined) return ' · 正在停止';
  if (command.exitCode !== undefined) return ` · 退出码 ${command.exitCode}`;
  if (
    command.state === 'interrupted' ||
    (command.dispatchedAt !== undefined && command.state !== 'running')
  )
    return ' · 进程状态未知';
  return '';
}

export function shellLabel(command: CommandRecord) {
  return !command.shell
    ? 'PowerShell（历史记录）'
    : command.shell.kind === 'bash'
      ? 'Git Bash'
      : 'Windows PowerShell';
}
export const approvalNames = { ask: '询问我', review: '帮我批准', full: '完全访问' };
export const fullWarning =
  '完全访问允许宿主命令直接联网、读写、覆盖或删除当前账户可访问的文件，项目外修改可能无法撤销。仅对可信项目开启。';
export function runsOnHost(command: CommandRecord) {
  return command.execution === 'escalated' || command.approval === 'full';
}
export function commandApproval(command: CommandRecord) {
  const review = command.review;
  const source =
    command.approval === 'full'
      ? '完全访问 · 宿主文件和网络'
      : command.approval === 'policy'
        ? '授权内直接执行'
        : command.approval === 'reviewer'
          ? '独立审查'
          : command.state === 'reviewing'
            ? '审查中'
            : '本人审批';
  const scope =
    command.execution === 'escalated'
      ? `单次提权 · ${command.justification ?? ''} · ${source}`
      : command.execution === 'workspace-write'
        ? `可写沙箱 · ${source}`
        : source;
  if (!review) return scope;
  const model = review.model;
  const usage = review.usage;
  return [
    scope,
    review.reason,
    model && `${model.label ?? model.endpoint} / ${model.name}`,
    usage && `审查输入 ${usage.input} · 输出 ${usage.output}`,
    review.sent === false
      ? '未发送代审请求'
      : review.sent || usage
        ? model?.billing === 'local'
          ? '本地审查'
          : model?.billing === 'plan'
            ? '套餐余量未知'
            : review.currency && review.estimateNano !== undefined
              ? `估算 ${review.currency} ${review.estimateNano / 1e9}`
              : '费用未知'
        : undefined,
  ]
    .filter(Boolean)
    .join(' · ');
}

export function waitingForWrite(command: CommandRecord) {
  return (
    command.state === 'running' && command.queuedAt !== undefined && command.startedAt === undefined
  );
}

export function commandFileStatus(command: CommandRecord) {
  if (!command.outputDirectory || command.state === 'denied') return '';
  if (command.execution === 'escalated' && command.purpose === 'preview') {
    if (command.state === 'waiting')
      return '将以当前用户权限在沙箱外启动预览，能访问账户文件和网络。本轮完成或终止后仍会运行，请在命令记录中单独停止。服务产生的文件修改不纳入本轮撤销。';
    return '宿主预览的文件修改不纳入本轮撤销。';
  }
  if (command.artifact && command.state === 'waiting')
    return `后台构建将获得整个输出子目录的写入权限，可覆盖或删除其中的文件。预期产物为 ${command.artifact.path}。本轮停止时清理进程。`;
  if (command.execution === 'escalated' && command.state === 'waiting')
    return '仅此一次离开沙箱。该命令及子进程可读写、删除账户可访问的文件并联网。项目外修改无法撤销。';
  if (command.state === 'reviewing') return '审查结果只对本次命令生效。';
  if (command.state === 'waiting')
    return '可覆盖或删除目录内的已有文件。通过检查的文本变更将随会话保存在本机。敏感、二进制或超限内容等可能无法撤销。';
  if (waitingForWrite(command)) return '等待重叠目录的写入结束，命令尚未启动。终止本轮可取消等待。';
  if (command.state === 'running') return '正在跟踪命令变更，请避免同时编辑。';
  if (
    command.queuedAt !== undefined &&
    command.startedAt === undefined &&
    command.state !== 'interrupted'
  )
    return '等待结束，命令未启动。';
  const tracking = command.tracking;
  if (!tracking || tracking.state === 'unavailable')
    return '没有可靠的命令文件记录，请手动核对工作区。';
  const summary = `执行期间记录了 ${tracking.files} 个文件${tracking.directories ? `、${tracking.directories} 个目录` : ''}的变化。`;
  const artifact = command.artifact
    ? `产物 ${command.artifact.path} · ${command.artifact.verifiedAt ? '交付时核验通过' : '未核验通过'}。`
    : '';
  return artifact + (tracking.state === 'partial' ? `${summary}部分内容未纳入撤销范围。` : summary);
}

export function recoveryLabel(entry: RecoveryPreview['entries'][number]) {
  return {
    restore: entry.directory ? '重建目录' : '恢复原内容',
    delete: entry.directory ? '移除新建目录' : '删除新建文件',
    unchanged: '已处于目标版本',
    conflict: '有冲突',
  }[entry.action];
}

export function changeLabel(change: FileChange) {
  if (change.applied.undone) return '已撤销';
  if (change.applied.movedTo) return '移出';
  if (change.applied.source) return change.applied.operation === 'move' ? '移入' : '复制';
  if (change.applied.directory)
    return change.version === null
      ? '新建目录'
      : change.applied.version === null
        ? '删除目录'
        : '替换目录';
  if (change.applied.version === null) return '删除';
  return change.version === null ? '新增' : '修改';
}

export async function getHealth(origin: string, signal?: AbortSignal): Promise<ServiceHealth> {
  const response = await fetch(new URL(HEALTH_PATH, origin), {
    redirect: 'error',
    signal: signal ?? AbortSignal.timeout(4000),
  });
  if (!response.ok) throw new Error(`服务返回 HTTP ${response.status}`);
  return parseServiceHealth(await response.json());
}
/** Count the still-applied paths of one turn, never command totals or prior turns. */
export function summarizeChanges(turn: Turn) {
  let files = 0;
  let directories = 0;
  let added = 0;
  let removed = 0;
  let unknown = 0;
  for (const { applied } of turn.changes ?? []) {
    if (applied.undone) continue;
    if (applied.directory) directories++;
    else {
      files++;
      if (!applied.lines) unknown++;
      else {
        added += applied.lines.added;
        removed += applied.lines.removed;
      }
    }
  }
  const incomplete = !!turn.commands?.some(
    (cmd) =>
      cmd.outputDirectory &&
      cmd.state !== 'waiting' &&
      cmd.state !== 'denied' &&
      cmd.tracking?.state !== 'tracked',
  );
  return { files, directories, added, removed, unknown, incomplete };
}

export function costSummary(turn: Turn) {
  const costs = turn.costs ?? [];
  if (!costs.length) return '';
  const labels = new Set<string>();
  const totals = new Map<string, number>();
  for (const { billing, price, estimateNano } of costs) {
    if (billing === 'plan') labels.add('套餐余量未知');
    else if (billing === 'metered') {
      if (!price || estimateNano === undefined) labels.add('费用未知');
      else totals.set(price.currency, (totals.get(price.currency) ?? 0) + estimateNano);
    }
  }
  return [
    ...Array.from(totals, ([currency, total]) => `估算 ${currency} ${total / 1e9}`),
    ...labels,
  ].join(' · ');
}
