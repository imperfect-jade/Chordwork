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

interface Observation {
  version: string;
  pages: { start: number; end: number }[];
  // A fully known edit can be followed by another exact edit, but write needs a fresh read.
  knownText: boolean;
}

// Positions are in the same normalized string Pi receives, including the final empty line.
function lineStart(text: string, first: number, lines: number) {
  let position = first;
  for (let i = 0; i < lines; i++) {
    const newline = text.indexOf('\n', position);
    if (newline < 0) return text.length + 1;
    position = newline + 1;
  }
  return position;
}

function addPage(seen: Observation, text: string, firstLine: number, count: number) {
  const start = lineStart(text, 0, firstLine - 1);
  if (start > text.length || count < 1) return;
  const page = { start, end: lineStart(text, start, count) };
  seen.pages = seen.pages.filter((other) => {
    if (other.end < page.start || other.start > page.end) return true;
    page.start = Math.min(other.start, page.start);
    page.end = Math.max(other.end, page.end);
    return false;
  });
  seen.pages.push(page);
  if (page.start === 0 && page.end > text.length) seen.knownText = true;
}

// Every tool reads the live workspace. Keep versions for concurrency checks, not a second filesystem.
export function prepareFiles(
  project: ProjectSource,
  editable: boolean,
  turnId: string,
  record: (changes: FileChange[], edit: FileEdit) => void,
): TaskWorkspace {
  project.checkAvailable();
  const observed = new Map<string, Observation>();
  const changes = new Map<string, FileChange>();
  function open(path: string, mode: 'read' | 'edit' | 'write'): WorkspaceFile {
    if (!editable && mode !== 'read') throw new ChatError(403, '目录只读');
    const seen = observed.get(path);
    const expected = seen?.version;
    if (mode === 'edit' && !expected) throw new ChatError(403, '请先用 read 读取要编辑的文件');
    const create = mode === 'write' && !expected;
    if (create) project.checkNew(path);
    const file = create ? undefined : project.read(path);
    if (mode === 'read' && file)
      return {
        read: async () => file.text,
        confirmRead(firstLine, count) {
          const current = observed.get(path);
          const record =
            current?.version === file.version
              ? current
              : { version: file.version, pages: [], knownText: false };
          addPage(record, file.text, firstLine, count);
          observed.set(path, record);
        },
      };
    if (expected !== file?.version) throw new ChatError(409, '磁盘文件已变化，请重新读取');
    if (
      mode === 'write' &&
      file &&
      !seen?.pages.some((page) => page.start === 0 && page.end > file.text.length)
    )
      throw new ChatError(403, '整体重写前必须用 read 完整读取当前版本，局部修改请用 edit');
    if (file?.eol === 'mixed') throw new ChatError(403, '混合换行文件为只读');
    return {
      read: async () => file?.text ?? '',
      checkEdit(start, end) {
        if (!seen?.knownText && !seen?.pages.some((page) => page.start <= start && end < page.end))
          throw new ChatError(403, '请先用 read 读取本次 edit 涉及的全部原文');
      },
      async replace({ before, after }, signal) {
        signal.throwIfAborted();
        const previous = changes.get(path);
        if (previous && previous.applied?.version !== expected)
          throw new ChatError(409, '本轮修改后文件又被外部改动，请核对后在下一轮继续');
        if (before !== (file?.text ?? '')) return 'conflict';
        if (file && before === after) return 'applied';
        const saved = project.save(path, after, expected ?? null);
        observed.set(path, {
          version: saved.version,
          pages: [],
          knownText: mode === 'write' || !!seen?.knownText,
        });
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
