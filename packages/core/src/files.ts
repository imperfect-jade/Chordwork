import type { CommandRecord, FileChange, TextFile, Turn } from '@chordwork/contracts';
import { ChatError } from './error.js';
import type { ruleScope } from './rules.js';
import type { RequestBudget } from './runtime.js';
import type {
  CommandChanges,
  DirectoryChange,
  FileBaseline,
  FileEdit,
  FileReview,
  ProjectSource,
  TaskWorkspace,
  TurnTracking,
  WorkspaceFile,
} from './workspace.js';

export interface FileTask {
  workspace: TaskWorkspace;
  budget: RequestBudget;
}

// Bind lookups to this chat and directory identity. Never accept a model-supplied storage ID.
export function prepareReview(
  project: ProjectSource,
  history: Turn[],
  current: Turn,
  contextStart: number,
  fileHistoryFrom: number,
  load: (turnId: string, path: string) => Pick<FileEdit, 'before' | 'after'> | undefined,
): FileReview {
  const currentTurn = history.length + 1;
  const turns = new Map<number, Turn>([[currentTurn, current]]);
  for (let i = history.length - 1; i >= contextStart; i--) {
    const prior = history[i];
    if (
      prior &&
      (prior.changes || prior.commands?.length) &&
      (prior.bindingVersion ?? 0) >= fileHistoryFrom
    )
      turns.set(i + 1, prior);
  }
  return {
    currentTurn,
    *entries(sequence, target) {
      project.checkAvailable();
      for (const [turn, source] of turns) {
        if (sequence !== undefined && turn !== sequence) continue;
        const commands = source.commands?.filter(
          (c) => c.outputDirectory && c.state !== 'denied' && c.state !== 'waiting',
        );
        // Coverage describes capture for the whole turn, independent of path filters and pagination.
        const missing = source.changes?.some(
          (c) => c.applied?.capture && c.applied.capture !== 'temporary',
        );
        const tracking = commands?.some((c) => !c.tracking || c.tracking.state === 'unavailable')
          ? 'unavailable'
          : missing || commands?.some((c) => c.tracking?.state === 'partial')
            ? 'partial'
            : 'tracked';
        const changes = source.changes?.filter((c) => c.applied) ?? [];
        const directories = changes.filter((c) => c.applied?.directory).length;
        const coverage: TurnTracking = {
          turn,
          tracking,
          complete: tracking === 'tracked',
          recordedFiles: changes.length - directories,
          ...(directories && { recordedDirectories: directories }),
        };
        let matched = false;
        for (const { path, version, applied } of changes) {
          if (!applied || (target !== undefined && path !== target)) continue;
          matched = true;
          yield {
            coverage,
            record: {
              turn,
              path,
              change:
                version === null ? 'created' : applied.version === null ? 'deleted' : 'modified',
              undone: !!applied.undone,
              ...(applied.directory && { directory: true }),
              ...(applied.source && { source: applied.source, operation: applied.operation }),
              ...(applied.movedTo && { movedTo: applied.movedTo }),
              ...(applied.opaque && { opaque: true }),
              ...(applied.command && { command: true }),
              ...(applied.capture && { capture: applied.capture }),
              ...(applied.undone && { recovery: applied.recovery }),
            },
            snapshot() {
              const edit = load(source.id, path);
              if (!edit) throw new ChatError(409, '缺少文件历史，无法核对差异');
              return edit;
            },
            // Bound to the authorized record. Never update the edit/read observations.
            disk: () => project.readForDiff(path),
          };
        }
        // A command can leave no recoverable text, even when its capture failed.
        if (
          !matched &&
          (sequence !== undefined ||
            !coverage.complete ||
            (commands?.length && target === undefined))
        )
          yield { coverage };
      }
    },
  };
}

function raw(file: TextFile) {
  return (
    (file.bom ? '\uFEFF' : '') +
    (file.eol === 'CRLF' ? file.text.replaceAll('\n', '\r\n') : file.text)
  );
}

interface Page {
  start: number;
  end: number;
}

interface Observation {
  version: string;
  pages: Page[];
  // A fully known edit can be followed by another exact edit, but write needs a fresh read.
  knownText: boolean;
}

// A final LF terminates the last line. The EOF sentinel also covers an empty file.
function lineStart(text: string, first: number, lines: number) {
  let position = first;
  for (let i = 0; i < lines; i++) {
    const newline = text.indexOf('\n', position);
    if (newline < 0 || newline === text.length - 1) return text.length + 1;
    position = newline + 1;
  }
  return position;
}

function addPage(seen: Observation, page: Page, length: number) {
  seen.pages = seen.pages.filter((other) => {
    if (other.end < page.start || other.start > page.end) return true;
    page.start = Math.min(other.start, page.start);
    page.end = Math.max(other.end, page.end);
    return false;
  });
  seen.pages.push(page);
  if (page.start === 0 && page.end > length) seen.knownText = true;
}

function replacesAll(text: string, ranges: Page[]) {
  let cursor = 0;
  for (const { start, end } of ranges.sort((a, b) => a.start - b.start)) {
    if (text.slice(cursor, start).trim()) return false;
    cursor = end;
  }
  return !text.slice(cursor).trim();
}

// Every tool reads the live workspace. Keep versions for concurrency checks, not a second filesystem.
export function prepareFiles(
  project: ProjectSource,
  editable: boolean,
  turnId: string,
  record: (changes: FileChange[], edits: FileEdit[]) => void,
  confirm?: (
    request: Omit<NonNullable<Turn['fileApproval']>, 'id'>,
    signal: AbortSignal,
  ) => Promise<void>,
  capture?: (version: string, bytes: Uint8Array) => void,
  scope?: ReturnType<typeof ruleScope>,
) {
  const cwd = project.checkAvailable();
  const observed = new Map<string, Observation>();
  const pending = new Map<string, { version: string; length: number; pages: Page[] }>();
  const changes = new Map<string, FileChange>();
  // Both writers preserve the first baseline and the final version for each
  // path. SQLite stores the diff text. A null version records absence.
  function merge(
    path: string,
    before: TextFile | null,
    after: TextFile | null,
    command: boolean,
  ): FileEdit {
    const prior = changes.get(path);
    const version = prior ? prior.version : (before?.version ?? null);
    const final = after?.version ?? null;
    if (version === final) changes.delete(path);
    else
      changes.set(path, {
        path,
        version,
        applied: {
          turnId,
          version: final,
          ...((command || prior?.applied?.command) && { command: true }),
          ...(prior?.applied?.capture && { capture: prior.applied.capture }),
          ...(prior?.applied?.source && {
            source: prior.applied.source,
            operation: prior.applied.operation,
          }),
        },
      });
    return { path, before: before ? raw(before) : null, after: after ? raw(after) : '' };
  }

  function directory({ path, before, after }: DirectoryChange, command: boolean) {
    const prior = changes.get(path);
    if (prior && (!prior.applied?.directory || prior.applied.version !== before))
      throw new ChatError(409, '本轮目录已变化，请核对历史');
    const version = prior ? prior.version : before;
    if (version === after) changes.delete(path);
    else
      changes.set(path, {
        path,
        version,
        applied: {
          turnId,
          version: after,
          directory: true,
          ...((command || prior?.applied?.command) && { command: true }),
        },
      });
    return { path, before: null, after: '' };
  }

  function recordCommand(entry: CommandRecord, batch: CommandChanges) {
    const edits: FileEdit[] = [];
    let partial = batch.partial;
    for (const { path, before, after } of batch.files) {
      pending.delete(path);
      observed.delete(path);
      const prior = changes.get(path);
      if (prior && prior.applied?.version !== (before?.version ?? null)) {
        partial = true;
        continue;
      }
      edits.push(merge(path, before, after, true));
    }
    const files = edits.length;
    for (const dir of batch.directories ?? []) {
      try {
        edits.push(directory(dir, true));
      } catch (error) {
        if (!(error instanceof ChatError)) throw error;
        partial = true;
      }
    }
    const directories = edits.length - files;
    entry.tracking = {
      state: partial ? 'partial' : 'tracked',
      files,
      ...(directories && { directories }),
    };
    record([...changes.values()], edits);
  }
  function open(path: string, mode: 'read' | 'edit' | 'write'): WorkspaceFile {
    if (!editable && mode !== 'read') throw new ChatError(403, '目录只读');
    scope?.check([path], mode !== 'read');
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
          const start = lineStart(file.text, 0, firstLine - 1);
          if (start > file.text.length || count < 1) return;
          let batch = pending.get(path);
          if (batch?.version !== file.version) {
            batch = { version: file.version, length: file.text.length, pages: [] };
            pending.set(path, batch);
          }
          batch.pages.push({ start, end: lineStart(file.text, start, count) });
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
    const ranges: { start: number; end: number }[] = [];
    return {
      read: async () => file?.text ?? '',
      checkEdit(start, end) {
        if (!seen?.knownText && !seen?.pages.some((page) => page.start <= start && end < page.end))
          throw new ChatError(403, '请先用 read 读取本次 edit 涉及的全部原文');
        ranges.push({ start, end });
      },
      async replace({ before, after }, signal) {
        signal.throwIfAborted();
        const previous = changes.get(path);
        if (previous && previous.applied?.version !== (expected ?? null))
          throw new ChatError(409, '本轮修改后文件又被外部改动，请核对后在下一轮继续');
        if (before !== (file?.text ?? '')) return 'conflict';
        if (file && before === after) return 'applied';
        let identity: string | undefined;
        if (file && (mode === 'write' || !after.trim() || replacesAll(before, ranges))) {
          if (!confirm) throw new ChatError(403, '整文件操作须由用户本人确认');
          identity = project.verifyUndo(path, file.version);
          const newBytes = new TextEncoder().encode(
            raw({ ...file, text: after.replaceAll('\r\n', '\n') }),
          ).byteLength;
          await confirm(
            {
              path,
              action: 'replace',
              bytes: file.bytes,
              backup: 'text',
              newBytes,
              ...(previous && { earlier: previous.version === null ? 'created' : 'modified' }),
            },
            signal,
          );
          signal.throwIfAborted();
        }
        scope?.check([path]);
        const saved = project.save(path, after, expected ?? null, identity);
        pending.delete(path);
        observed.set(path, {
          version: saved.version,
          pages: [],
          knownText: mode === 'write' || !!seen?.knownText,
        });
        const edit = merge(path, file ?? null, saved, false);
        record([...changes.values()], [edit]);
        return 'applied';
      },
    };
  }

  const workspace: TaskWorkspace = {
    cwd,
    editable,
    recordedChange: (path) => changes.get(path),
    open,
    acceptReads() {
      for (const [path, batch] of pending) {
        const current = observed.get(path);
        const record =
          current?.version === batch.version
            ? current
            : { version: batch.version, pages: [], knownText: false };
        for (const page of batch.pages) addPage(record, page, batch.length);
        observed.set(path, record);
      }
      pending.clear();
    },
    list: (path) => project.list(path),
    searchTarget: (path, allowFile) => project.searchTarget(path, allowFile),
  };
  if (editable)
    workspace.mkdir = (path, signal) => {
      signal.throwIfAborted();
      scope?.check([path]);
      project.ensureDirectory(path, (change) => {
        const edit = directory(change, false);
        record([...changes.values()], [edit]);
      });
    };
  function verifyBaseline(path: string, baseline?: FileBaseline) {
    const previous = changes.get(path);
    if (
      previous &&
      (previous.applied?.directory || previous.applied?.version !== (baseline?.version ?? null))
    )
      throw new ChatError(409, '本轮修改后文件已变化，请重新核对');
    return previous;
  }
  function publishFile(
    path: string,
    baseline: FileBaseline | undefined,
    version: string | null,
    after: string | null,
    metadata: Partial<NonNullable<FileChange['applied']>> = {},
    batch?: FileEdit[],
  ) {
    const prior = changes.get(path);
    const initial = prior ? prior.version : (baseline?.version ?? null);
    const backup = prior ? prior.applied?.capture : baseline?.backup;
    pending.delete(path);
    observed.delete(path);
    if (initial === version) changes.delete(path);
    else
      changes.set(path, {
        path,
        version: initial,
        applied: {
          turnId,
          version,
          ...(prior?.applied?.command && { command: true }),
          ...(backup && backup !== 'text' && { capture: backup }),
          ...(version && after === null && { opaque: true }),
          ...metadata,
        },
      });
    const edit = { path, before: baseline?.original ?? null, after: after ?? '' };
    if (batch) batch.push(edit);
    else record([...changes.values()], [edit]);
  }
  if (editable && confirm && capture) {
    workspace.transfer = async (operation, source, destination, signal) => {
      signal.throwIfAborted();
      scope?.check([source, destination]);
      const move = operation === 'move';
      const transfer = await project.prepareTransfer(source, destination, move);
      const { source: input, target } = transfer;
      const previous = verifyBaseline(destination, target);
      const previousSource = move ? verifyBaseline(source, input) : undefined;
      if (target) {
        await confirm(
          {
            path: destination,
            source,
            operation,
            action: 'replace',
            bytes: target.bytes,
            newBytes: input.bytes,
            backup: target.backup,
            ...(previous && { earlier: previous.version === null ? 'created' : 'modified' }),
          },
          signal,
        );
      }
      signal.throwIfAborted();
      scope?.check([source, destination]);
      input.verify();
      target?.verify();
      const parent = destination.slice(0, Math.max(0, destination.lastIndexOf('/')));
      if (parent) workspace.mkdir?.(parent, signal);
      if (!previous && target?.copy) capture(target.version, target.copy);
      if (move && !previousSource && input.copy) capture(input.version, input.copy);
      const version = transfer.publish();
      publishFile(destination, target, version, input.original, { source, operation });
      if (move) {
        try {
          input.remove();
        } catch {
          throw new ChatError(409, '目标已写入，源文件未移除，请核对两处路径');
        }
        // Only the original baseline may be recovered from a moved file. When a
        // destination is moved again, its overwritten baseline is a different file.
        let origin = source;
        for (const change of changes.values()) {
          const prior = change.applied;
          if (prior?.movedTo !== source || prior.movedVersion !== input.version) continue;
          prior.movedTo = destination;
          prior.movedVersion = version;
          origin = change.path;
        }
        const final = changes.get(destination)?.applied;
        if (final?.operation === 'move') final.source = origin;
        publishFile(
          source,
          input,
          null,
          null,
          previousSource ? {} : { movedTo: destination, movedVersion: version },
        );
      }
      return move
        ? 'File moved. Use file_history for net changes.'
        : 'File copied. Use file_history for net changes.';
    };
    workspace.remove = async (path, signal) => {
      signal.throwIfAborted();
      const tree = project.deletionTree(path);
      const affected = tree
        ? [path, ...tree.files, ...tree.directories.map((d) => d.path)]
        : [path];
      scope?.check(affected);
      if (tree) {
        const manifest: NonNullable<NonNullable<Turn['fileApproval']>['tree']> = [];
        const originals = new Map<string, FileBaseline>();
        let bytes = 0;
        for (const dir of tree.directories) {
          const prior = changes.get(dir.path);
          if (prior && (!prior.applied?.directory || prior.applied.version !== dir.version))
            throw new ChatError(409, '本轮目录已变化，请核对');
          manifest.push({ directory: true, path: dir.path });
        }
        for (const child of tree.files) {
          signal.throwIfAborted();
          const file = await project.prepareDeletion(child);
          const previous = verifyBaseline(child, file);
          originals.set(child, file);
          bytes += file.bytes;
          manifest.push({
            directory: false,
            path: child,
            bytes: file.bytes,
            backup: previous ? 'intermediate' : file.backup,
          });
        }
        await confirm(
          { path, action: 'delete', bytes, backup: 'directory', tree: manifest },
          signal,
        );
        signal.throwIfAborted();
        scope?.check(affected);
        tree.verify();
        for (const file of originals.values()) file.verify();
        for (const [child, file] of originals) {
          if (file.copy && !changes.has(child)) capture(file.version, file.copy);
        }
        const edits: FileEdit[] = [];
        try {
          for (const [child, file] of originals) {
            file.remove();
            publishFile(child, file, null, null, {}, edits);
          }
          for (const dir of tree.directories.reverse()) {
            project.removeEmptyDirectory(dir.path, dir.version);
            edits.push(directory({ path: dir.path, before: dir.version, after: null }, false));
          }
        } catch (error) {
          if (edits.length)
            throw new ChatError(409, '目录仅部分删除，已记录完成的项目，请核对历史');
          throw error;
        } finally {
          if (edits.length) record([...changes.values()], edits);
        }
        return `Directory removed (${originals.size} files, ${tree.directories.length} directories). See file_history for net changes and missing backups.`;
      }
      const deletion = await project.prepareDeletion(path);
      const previous = verifyBaseline(path, deletion);
      const { version, bytes, backup, copy } = deletion;
      await confirm(
        {
          path,
          action: 'delete',
          bytes,
          backup,
          ...(previous && { earlier: previous.version === null ? 'created' : 'modified' }),
        },
        signal,
      );
      signal.throwIfAborted();
      if (copy && !previous) capture(version, copy);
      scope?.check(affected);
      deletion.remove();
      publishFile(path, deletion, null, null);
      return changes.has(path)
        ? `File deleted. Original turn baseline: ${changes.get(path)?.applied?.capture ?? 'text'}.`
        : 'File deleted. No net change this turn.';
    };
  }
  return { workspace, recordCommand };
}
