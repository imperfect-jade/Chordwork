import type { FileAccess, FileChange, TextFile } from '@chordwork/contracts';
import { ChatError } from './error.js';
import { readSlice } from './lines.js';
import type { DirectorySource, TaskWorkspace, TextEdit, WorkspaceFile } from './workspace.js';

export interface FileTask {
  workspace: TaskWorkspace;
  maxRequests: number;
  changes(): FileChange[];
}

const encoder = new TextEncoder();
const bytes = (text: string) => encoder.encode(text).length;

// Match an exact fragment once. A line narrows the possible starting positions only.
function patchText(text: string, patch: TextEdit) {
  const before = patch.before.replaceAll('\r\n', '\n');
  const after = patch.after.replaceAll('\r\n', '\n');
  if (/[\uD800-\uDFFF\0\r]/u.test(after)) throw new ChatError(400, '替换内容必须是有效文本');
  if (!before && !text && (patch.line ?? 1) === 1) return after;
  if (!before) throw new ChatError(409, '请提供要替换的原文，插入内容时带上相邻文本');
  let start = 0;
  let end = text.length;
  if (patch.line !== undefined) {
    for (let i = 1; i < patch.line; i++) {
      start = text.indexOf('\n', start) + 1;
      if (!start) throw new ChatError(409, '指定行不存在，请重新读取');
    }
    const newline = text.indexOf('\n', start);
    if (newline !== -1) end = newline;
  }
  const at = text.indexOf(before, start);
  if (at < 0 || at > end) throw new ChatError(409, '原文不匹配，请重新读取当前副本');
  const duplicate = text.indexOf(before, at + 1);
  if (duplicate !== -1 && duplicate <= end)
    throw new ChatError(409, '原文不唯一，请指定起始行或提供更多相邻文本');
  return text.slice(0, at) + after + text.slice(at + before.length);
}

export function prepareDirectory(
  source: DirectorySource,
  editable: boolean,
  maxRequests: number,
): FileTask {
  const changes = new Map<string, FileChange>();
  const observed = new Map<string, string>();
  const current = (file: TextFile) => {
    const change = changes.get(file.path);
    if (!change) return file;
    if (change.version !== file.version) throw new ChatError(409, '磁盘文件已变化，本轮副本已过期');
    return { ...file, text: change.text };
  };

  const directory: NonNullable<TaskWorkspace['directory']> = {
    path: source.path,
    list: source.list,
    search: (path, query, kind, signal, offset, limit) =>
      source.search(path, query, kind, signal, offset, limit, current),
    read(path, start, count, column) {
      const file = current(source.read(path));
      const part = readSlice(file.text, start, count, column);
      observed.set(path, file.version);
      return part;
    },
  };
  if (editable)
    directory.edit = (path, patch) => {
      const version = observed.get(path);
      if (!version) throw new ChatError(403, '请先使用 cw_read 读取要修改的文件');
      const file = source.read(path);
      if (file.version !== version) throw new ChatError(409, '磁盘文件已变化，请重新读取');
      if (file.eol === 'mixed') throw new ChatError(403, '混合换行文件为只读');
      const text = patchText(current(file).text, patch);
      if (text === file.text) {
        changes.delete(path);
        return;
      }
      if (!changes.has(path) && changes.size >= 8)
        throw new ChatError(403, '本轮最多修改 8 份文件');
      const size =
        bytes(file.eol === 'CRLF' ? text.replaceAll('\n', '\r\n') : text) + (file.bom ? 3 : 0);
      if (size > 1024 * 1024) throw new ChatError(403, '修改后单个文件超过 1 MiB');
      changes.set(path, { path, version, text });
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
        const next = patchText(text, patch);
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
