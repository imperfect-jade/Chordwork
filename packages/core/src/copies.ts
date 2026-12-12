import type { FileAccess, FileChange, TextFile } from '@chordwork/contracts';
import { ChatError } from './error.js';
import type { TaskWorkspace, WorkspaceFile } from './workspace.js';

export interface FileTask {
  workspace: TaskWorkspace;
  maxRequests: number;
  changes(): FileChange[];
}

export function prepareCopies(access: FileAccess, read: (path: string) => TextFile): FileTask {
  const files = new Map<string, WorkspaceFile>();
  const changes = new Map<string, FileChange>();
  let size = 0;
  const limit = 64 * 1024;
  const bytes = (text: string) => new TextEncoder().encode(text).length;
  for (const { path, version, editable } of access.entries) {
    if (files.has(path)) throw new ChatError(400, '不能重复选择同一文件');
    const source = read(path);
    if (source.version !== version) throw new ChatError(409, `${path} 已变化，请重新选择`);
    if (editable && source.eol === 'mixed') throw new ChatError(415, '换行格式混合，仅支持只读');
    let text = source.text;
    size += bytes(text);
    if (size > limit) throw new ChatError(413, '本轮所选文本合计超过 64 KiB');
    const copy: WorkspaceFile = {
      async read() {
        return text;
      },
    };
    if (editable)
      copy.replace = async ({ before, after }, signal) => {
        signal.throwIfAborted();
        if (before !== text) return 'conflict';
        const next = after.replaceAll('\r\n', '\n');
        const nextSize = size - bytes(text) + bytes(next);
        if (nextSize > limit || /[\uD800-\uDFFF\0\r]/u.test(next)) return 'denied';
        text = next;
        size = nextSize;
        if (text === source.text) changes.delete(path);
        else changes.set(path, { path, version, text });
        return 'applied';
      };
    files.set(path, copy);
  }
  return {
    workspace: { files },
    maxRequests: access.maxRequests,
    changes: () => Array.from(changes.values()),
  };
}
