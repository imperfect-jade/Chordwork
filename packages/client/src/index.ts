export * from './chat.js';

import {
  type CommandRecord,
  type FileChange,
  HEALTH_PATH,
  parseServiceHealth,
  type ServiceHealth,
  type Turn,
} from '@chordwork/contracts';

export {
  localAddress,
  MAX_REQUEST_LIMIT,
  SERVER_PORT_FILE,
  type ServiceHealth,
} from '@chordwork/contracts';

export function fileApprovalDetail(file: NonNullable<Turn['fileApproval']>) {
  const warning = {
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

export function commandFileStatus(command: CommandRecord) {
  if (!command.outputDirectory || command.state === 'denied') return '';
  if (command.state === 'waiting')
    return '可覆盖或删除目录内的已有文件。通过检查的文本变更将随会话保存在本机。敏感、二进制或超限内容等可能无法撤销。';
  if (command.state === 'running') return '正在跟踪输出目录，请避免同时编辑。';
  const tracking = command.tracking;
  if (!tracking || tracking.state === 'unavailable')
    return '没有可靠的命令文件记录，请手动核对输出目录。';
  const summary = `执行期间记录了 ${tracking.files} 个文件${tracking.directories ? `、${tracking.directories} 个目录` : ''}的变化。`;
  return tracking.state === 'partial' ? `${summary}部分内容未纳入撤销范围。` : summary;
}

export function changeLabel(change: FileChange) {
  if (!change.applied) return '建议';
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
