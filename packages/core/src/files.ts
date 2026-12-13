import type { FileChange, TextFile } from '@chordwork/contracts';
import { ChatError } from './error.js';
import type { FileEdit, ProjectSource, TaskWorkspace, WorkspaceFile } from './workspace.js';

export interface FileTask {
  workspace: TaskWorkspace;
  maxRequests: number;
}

function raw(file: TextFile) {
  return (
    (file.bom ? '\uFEFF' : '') +
    (file.eol === 'CRLF' ? file.text.replaceAll('\n', '\r\n') : file.text)
  );
}

// Every tool reads the live workspace. Keep versions for concurrency checks, not a second filesystem.
export function prepareFiles(
  project: ProjectSource,
  editable: boolean,
  turnId: string,
  record: (changes: FileChange[], edit: FileEdit) => void,
): TaskWorkspace {
  project.checkAvailable();
  const observed = new Map<string, string>();
  const changes = new Map<string, FileChange>();
  function open(path: string, mode: 'read' | 'edit' | 'write'): WorkspaceFile {
    if (!editable && mode !== 'read') throw new ChatError(403, '目录只读');
    const expected = observed.get(path);
    if (mode === 'edit' && !expected) throw new ChatError(403, '请先用 read 读取要编辑的文件');
    const create = mode === 'write' && !expected;
    if (create) project.checkNew(path);
    const file = create ? undefined : project.read(path);
    if (mode === 'read' && file)
      return {
        read: async () => file.text,
        confirmRead: () => observed.set(path, file.version),
      };
    if (expected !== file?.version) throw new ChatError(409, '磁盘文件已变化，请重新读取');
    if (file?.eol === 'mixed') throw new ChatError(403, '混合换行文件为只读');
    return {
      read: async () => file?.text ?? '',
      async replace({ before, after }, signal) {
        signal.throwIfAborted();
        const previous = changes.get(path);
        if (previous && previous.applied?.version !== expected)
          throw new ChatError(409, '本轮修改后文件又被外部改动，请核对后在下一轮继续');
        if (before !== (file?.text ?? '')) return 'conflict';
        if (file && before === after) return 'applied';
        const saved = project.save(path, after, expected ?? null);
        observed.set(path, saved.version);
        const version = previous ? previous.version : (expected ?? null);
        if (version === saved.version) changes.delete(path);
        else changes.set(path, { path, version, applied: { turnId, version: saved.version } });
        record([...changes.values()], { path, before: file ? raw(file) : null, after: raw(saved) });
        return 'applied';
      },
    };
  }

  return {
    editable,
    open,
    list: (path) => project.list(path),
    searchTarget: (path, allowFile) => project.searchTarget(path, allowFile),
  };
}
