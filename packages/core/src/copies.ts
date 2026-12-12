import type { FileAccess, FileChange, TextFile } from '@chordwork/contracts';
import { ChatError } from './error.js';
import type { DirectorySource, TaskWorkspace, WorkspaceFile } from './workspace.js';

export interface FileTask {
  workspace: TaskWorkspace;
  maxRequests: number;
  changes(): FileChange[];
}

const encoder = new TextEncoder();
const bytes = (text: string) => encoder.encode(text).length;

function checkedText(text: string) {
  const normalized = text.replaceAll('\r\n', '\n');
  if (/[\uD800-\uDFFF\0\r]/u.test(normalized)) throw new ChatError(400, '替换内容必须是有效文本');
  return normalized;
}

export function prepareDirectory(
  source: DirectorySource,
  editable: boolean,
  maxRequests: number,
): FileTask {
  const changes = new Map<string, FileChange>();
  const observed = new Map<string, string | null>();

  function current(path: string, create = false) {
    const change = changes.get(path);
    if (create || change?.version === null) {
      source.checkNew(path);
      const text = change?.text ?? '';
      return { version: null, original: null, text, bytes: bytes(text), eol: 'LF', bom: false };
    }
    const file = source.read(path);
    if (change && change.version !== file.version)
      throw new ChatError(409, '磁盘文件已变化，本轮副本已过期');
    return {
      ...file,
      original: file.text,
      ...(change ? { text: change.text, bytes: bytes(change.text) } : {}),
    };
  }

  // Listing, search and direct tools share the same view, including pending creations.
  async function list(folder: string) {
    const listing = await source.list(folder);
    for (const { path, version } of changes.values()) {
      if (version !== null || path.split('/').slice(0, -1).join('/') !== folder) continue;
      source.checkNew(path);
      listing.entries.push({ path, directory: false });
    }
    return listing;
  }

  const directory: NonNullable<TaskWorkspace['directory']> = {
    path: source.path,
    list,
    search: (path, query, kind, signal, offset, limit) =>
      source.search(path, query, kind, signal, offset, limit, { list, read: current }),
    editable,
    open(path, mode) {
      if (mode !== 'read' && !editable) throw new ChatError(403, '目录为只读');
      if (mode === 'edit' && !observed.has(path))
        throw new ChatError(403, '请先使用 read 读取要修改的文件');
      const create = mode === 'write' && !observed.has(path);
      const file = current(path, create);
      const { version, text: snapshot } = file;
      if (mode === 'read')
        return {
          read: async () => snapshot,
          confirmRead: () => observed.set(path, version),
        };
      if (!create && observed.get(path) !== version)
        throw new ChatError(409, '磁盘文件已变化，请重新读取');
      if (file.eol === 'mixed') throw new ChatError(403, '混合换行文件为只读');
      return {
        read: async () => snapshot,
        async replace({ before, after }, signal) {
          signal.throwIfAborted();
          const latest = current(path, create);
          if (latest.version !== version || latest.text !== before) return 'conflict';
          const text = checkedText(after);
          if (text === file.original) {
            changes.delete(path);
            return 'applied';
          }
          if (!changes.has(path) && changes.size >= 8)
            throw new ChatError(403, '本轮最多修改 8 份文件');
          const size =
            bytes(file.eol === 'CRLF' ? text.replaceAll('\n', '\r\n') : text) + (file.bom ? 3 : 0);
          if (size > 1024 * 1024) throw new ChatError(403, '修改后单个文件超过 1 MiB');
          changes.set(path, { path, version, text });
          return 'applied';
        },
      };
    },
  };
  return {
    workspace: { files: new Map(), directory },
    maxRequests,
    changes: () => Array.from(changes.values()),
  };
}

export function prepareCopies(access: FileAccess, read: (path: string) => TextFile): FileTask {
  const files = new Map<string, WorkspaceFile>();
  const changes = new Map<string, FileChange>();
  let size = 0;
  const limit = 64 * 1024;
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
      copy.replace = async (patch, signal) => {
        signal.throwIfAborted();
        if (text !== patch.before) return 'conflict';
        const next = checkedText(patch.after);
        const nextSize = size - bytes(text) + bytes(next);
        if (nextSize > limit) return 'denied';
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
