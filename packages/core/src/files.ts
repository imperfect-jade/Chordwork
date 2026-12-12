import type { FileAccess, FileChange, TextFile } from '@chordwork/contracts';
import { ChatError } from './error.js';
import {
  type FileEdit,
  type ProjectSource,
  requireWritablePath,
  type TaskWorkspace,
  type WorkspaceFile,
} from './workspace.js';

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
  access: FileAccess,
  turnId: string,
  record: (changes: FileChange[], edit: FileEdit) => void,
): FileTask {
  const directory = access.directory && project.forAgent(access.directory.path);
  const source = directory ?? project;
  const observed = new Map<string, string>();
  const changes = new Map<string, FileChange>();
  const files = new Map<string, WorkspaceFile>();

  function open(path: string, mode: 'read' | 'edit' | 'write'): WorkspaceFile {
    const expected = observed.get(path);
    if (mode === 'edit' && !expected) throw new ChatError(403, '请先用 read 读取要编辑的文件');
    const create = mode === 'write' && !expected;
    if (create) directory?.checkNew(path);
    const file = create ? undefined : source.read(path);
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
        const saved = source.save(path, after, expected ?? null);
        observed.set(path, saved.version);
        const version = previous ? previous.version : (expected ?? null);
        if (version === saved.version) changes.delete(path);
        else changes.set(path, { path, version, applied: { turnId, version: saved.version } });
        record([...changes.values()], { path, before: file ? raw(file) : null, after: raw(saved) });
        return 'applied';
      },
    };
  }

  const workspace: TaskWorkspace = { files };
  if (directory && access.directory) {
    const { editable } = access.directory;
    if (editable) requireWritablePath(directory.path);
    workspace.directory = {
      path: directory.path,
      editable,
      list: directory.list,
      searchTarget: directory.searchTarget,
      open(path, mode) {
        if (!editable && mode !== 'read') throw new ChatError(403, '目录只读');
        return open(path, mode);
      },
    };
  } else {
    for (const { path, version, editable } of access.entries) {
      if (files.has(path)) throw new ChatError(400, '不能重复选择同一文件');
      if (editable) requireWritablePath(path);
      const file = project.read(path);
      if (file.version !== version) throw new ChatError(409, '所选文件已变化，请重新选择');
      if (editable && file.eol === 'mixed') throw new ChatError(415, '混合换行文件为只读');
      observed.set(path, version);
      const entry: WorkspaceFile = {
        async read() {
          const current = project.read(path);
          if (current.version !== observed.get(path))
            throw new ChatError(409, '所选文件已变化，请重新选择');
          return current.text;
        },
      };
      if (editable)
        entry.replace = async (change, signal) => {
          const target = open(path, 'edit');
          return target.replace?.(change, signal) ?? 'denied';
        };
      files.set(path, entry);
    }
  }
  return { workspace, maxRequests: access.maxRequests };
}
