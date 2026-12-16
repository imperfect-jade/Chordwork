import { createHash, randomUUID } from 'node:crypto';
import {
  accessSync,
  type BigIntStats,
  closeSync,
  constants,
  copyFileSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import {
  ChatError,
  type DirectoryChange,
  type FileBaseline,
  type FileEntry,
  type FileRequest,
  isWorkspaceMetadata,
  type Listing,
  type ProjectRecord,
  requireWritablePath,
  type SearchTarget,
  type TextFile,
} from '@chordwork/core';
import { searchProject } from '../pi/search.js';
import { containsSecret } from '../sensitive.js';
import { noteFileWrite } from './command-changes.js';
import { localFolders } from './folders.js';
import { contains } from './paths.js';

const maxBytes = 1024 * 1024;
const captureLimit = 2 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function identity(stat: { dev: bigint; ino: bigint; birthtimeNs: bigint }) {
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
}
function fingerprint(stat: BigIntStats) {
  return [identity(stat), stat.size, stat.ctimeNs, stat.mtimeNs].join(':');
}
function digest(data: string | Uint8Array) {
  return createHash('sha256').update(data).digest('hex');
}

const temporaryPrefix = '.cw-write-';
function restrictedEntry(info: Stats) {
  return info.isSymbolicLink() || (!info.isDirectory() && (!info.isFile() || info.nlink !== 1));
}

function validate(part: string) {
  if (
    !part ||
    part === '.' ||
    part === '..' ||
    /[\\:*?"<>|\p{Cc}]|[. ]$/u.test(part) ||
    /^(con|nul|aux|prn|com[1-9]|lpt[1-9])(\.|$)/i.test(part)
  )
    throw new ChatError(400, '请用 / 分隔项目内的相对路径，不允许空段、上级路径或设备名');
  if (part.startsWith(temporaryPrefix)) throw new ChatError(403, '不能访问写入中的临时文件');
}
// Only a missing component under a verified root is an absent side of a diff.
class MissingPath extends ChatError {}

function ioError(error: unknown): never {
  switch ((error as NodeJS.ErrnoException).code) {
    case 'ENOENT':
    case 'ENOTDIR':
      throw new ChatError(404, '文件或目录不存在');
    case 'EEXIST':
      throw new ChatError(409, '同名文件或目录已存在');
    case 'EPERM':
    case 'EACCES':
      throw new ChatError(403, '没有访问该文件或目录的权限');
    case 'EBUSY':
      throw new ChatError(409, '文件被占用');
    case 'ENOSPC':
      throw new ChatError(507, '磁盘空间不足');
    default:
      throw error;
  }
}

function decode(path: string, raw: Buffer): TextFile {
  let text: string;
  try {
    text = decoder.decode(raw);
  } catch {
    throw new ChatError(415, '仅支持 UTF-8 文本');
  }
  if (text.includes('\0')) throw new ChatError(415, '不能按文本打开二进制文件');
  const bom = text.startsWith('\uFEFF');
  if (bom) text = text.slice(1);
  const normalized = text.replaceAll('\r\n', '\n');
  const eol =
    normalized.includes('\r') || (normalized !== text && /(^|[^\r])\n/.test(text))
      ? 'mixed'
      : normalized === text
        ? 'LF'
        : 'CRLF';
  return {
    path,
    ...(isWorkspaceMetadata(path) && { readOnly: true }),
    text: normalized,
    eol,
    bom,
    bytes: raw.length,
    version: createHash('sha256').update(raw).digest('hex'),
  };
}

// Only the registered project can resolve a host path for Pi's native search tools.
export class ProjectFiles {
  private readonly privateRoot: string | undefined;
  constructor(
    private readonly project: Pick<ProjectRecord, 'host' | 'identity' | 'root'>,
    db: string,
    private readonly verifyBinding?: () => void,
  ) {
    this.privateRoot = db === ':memory:' ? undefined : realpathSync.native(dirname(db));
  }

  private protectedPath(full: string) {
    return !!this.privateRoot && contains(this.privateRoot, full);
  }

  commandScope(output?: string) {
    const cwd = this.checkAvailable();
    if (output === undefined)
      return {
        cwd,
        deniedPaths: (signal: AbortSignal) => this.sandboxDeniedPaths(cwd, signal),
        verify: () => this.checkAvailable(),
      };
    const parts = output.split('/');
    for (const part of parts) {
      validate(part);
      requireWritablePath(part);
    }
    const parent = this.locate(parts.slice(0, -1).join('/'), 'directory');
    const target = join(cwd, ...parts);
    if (this.protectedPath(target) || (this.privateRoot && contains(target, this.privateRoot)))
      throw new ChatError(403, '输出目录不能包含应用数据');
    const parentIdentity = identity(lstatSync(parent, { bigint: true }));
    const initial = lstatSync(target, { bigint: true, throwIfNoEntry: false });
    if (initial) this.locate(output, 'directory');
    return {
      cwd,
      outputDirectory: target,
      createsOutputDirectory: !initial,
      deniedPaths: (signal: AbortSignal) => this.sandboxDeniedPaths(cwd, signal, target),
      verify: () => {
        const currentParent = this.locate(parts.slice(0, -1).join('/'), 'directory');
        const current = lstatSync(target, { bigint: true, throwIfNoEntry: false });
        if (
          parentIdentity !== identity(lstatSync(currentParent, { bigint: true })) ||
          (initial ? !current || identity(initial) !== identity(current) : current)
        )
          throw new ChatError(409, '输出目录在审批期间发生变化');
        if (!current) mkdirSync(this.locate(output, 'new'));
        this.locate(output, 'directory');
      },
    };
  }

  private async sandboxDeniedPaths(cwd: string, signal: AbortSignal, output?: string) {
    this.locate('', 'directory');
    const denied = this.privateRoot ? [this.privateRoot] : [];
    const directories = [cwd];
    try {
      while (directories.length) {
        signal.throwIfAborted();
        const directory = directories.pop();
        if (!directory || !(await lstat(directory)).isDirectory()) continue;
        const writable = !!output && contains(output, directory);
        const entries = await readdir(directory);
        // Bound pending filesystem calls even for very large directories.
        for (let i = 0; i < entries.length; i += 32) {
          signal.throwIfAborted();
          await Promise.all(
            entries.slice(i, i + 32).map(async (name) => {
              const child = join(directory, name);
              if (this.protectedPath(child)) return;
              if (writable) requireWritablePath(name);
              const stat = await lstat(child);
              if (writable && !stat.isDirectory() && !stat.isFile())
                throw new ChatError(403, '输出目录含目录联接、符号链接或特殊文件');
              if (restrictedEntry(stat) || name.startsWith(temporaryPrefix)) denied.push(child);
              else if (stat.isDirectory()) directories.push(child);
            }),
          );
        }
      }
    } catch (error) {
      if (error instanceof ChatError || signal.aborted) throw error;
      ioError(error);
    }
    return denied;
  }

  private locate(path: string, kind: 'file' | 'directory' | 'new' | 'search') {
    this.verifyBinding?.();
    const root = this.project.root;
    if (localFolders.status(this.project) !== 'ready')
      throw new ChatError(409, '工作文件夹已失联或被替换，请先检查项目');
    if (this.protectedPath(root)) throw new ChatError(403, '不能访问应用数据目录');
    if (kind === 'new') requireWritablePath(path);
    if (!path && (kind === 'directory' || kind === 'search')) return root;
    const parts = path.split('/');
    for (const part of parts) validate(part);
    let full = root;
    for (const [i, part] of parts.entries()) {
      full = join(full, part);
      if (this.protectedPath(full)) throw new ChatError(403, '不能访问应用数据目录');
      const last = i === parts.length - 1;
      const info = lstatSync(full, { throwIfNoEntry: false });
      if (!info) {
        if (last && kind === 'new') return full;
        throw new MissingPath(404, '文件或目录不存在');
      }
      if (restrictedEntry(info)) throw new ChatError(403, '不支持链接、联接点和特殊文件');
      if (last && kind === 'new') throw new ChatError(409, '同名文件或目录已存在');
      const expected = last ? kind : 'directory';
      if (expected !== 'search' && info.isDirectory() !== (expected === 'directory'))
        throw new ChatError(400, '文件与目录类型不匹配');
      if (realpathSync.native(full) !== full)
        throw new ChatError(403, '请使用目录中显示的实际路径');
    }
    return full;
  }

  // Deleted paths are valid Git results. Never accept a restricted component, even for history.
  gitPath(path: string, directory = false) {
    try {
      return this.locate(path, directory ? 'directory' : 'search');
    } catch (error) {
      if (error instanceof MissingPath) return undefined;
      throw error;
    }
  }

  async list(path: string): Promise<Listing> {
    const dir = this.locate(path, 'directory');
    const items = await readdir(dir, { withFileTypes: true });
    this.locate(path, 'directory');
    const entries: FileEntry[] = [];
    for (const item of items) {
      if (!item.isDirectory() && !item.isFile()) continue;
      try {
        validate(item.name);
      } catch (e) {
        if (e instanceof ChatError) continue;
        throw e;
      }
      if (this.protectedPath(join(dir, item.name))) continue;
      entries.push({
        path: path ? `${path}/${item.name}` : item.name,
        directory: item.isDirectory(),
      });
    }
    entries.sort(
      (a, b) => Number(b.directory) - Number(a.directory) || a.path.localeCompare(b.path),
    );
    return {
      entries,
      skipped: items.length - entries.length,
      ...(isWorkspaceMetadata(path) && { readOnly: true }),
    };
  }

  private readBytes(path: string, budget?: { remaining: number }, limit = maxBytes) {
    const full = this.locate(path, 'file');
    const fd = openSync(
      full,
      constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW),
    );
    try {
      const stat = fstatSync(fd, { bigint: true });
      const current = lstatSync(this.locate(path, 'file'), { bigint: true });
      if (stat.dev !== current.dev || stat.ino !== current.ino)
        throw new ChatError(409, '读取时文件已被替换');
      if (stat.size > limit)
        throw new ChatError(
          413,
          limit === maxBytes ? '文本文件超过 1 MiB' : '准备删除时文件大小已变化',
        );
      if (budget) {
        if (stat.size > budget.remaining) throw new ChatError(413, '超出本次命令的文本记录上限');
        // Count bytes even when decoding later rejects the file.
        budget.remaining -= Number(stat.size);
      }
      const buffer = Buffer.alloc(Number(stat.size));
      let offset = 0;
      while (offset < buffer.length) {
        const count = readSync(fd, buffer, offset, buffer.length - offset, offset);
        if (!count) break;
        offset += count;
      }
      const end = fstatSync(fd, { bigint: true });
      if (offset !== buffer.length || end.size !== stat.size || end.mtimeNs !== stat.mtimeNs)
        throw new ChatError(409, '读取时文件发生变化');
      return { full, stat, buffer };
    } finally {
      closeSync(fd);
    }
  }
  private snapshot(path: string, budget?: { remaining: number }) {
    const data = this.readBytes(path, budget);
    return { ...data, file: decode(path, data.buffer) };
  }

  private currentVersion(path: string) {
    const full = this.locate(path, 'file');
    const stat = lstatSync(full, { bigint: true });
    if (stat.size > captureLimit) return { full, stat, version: digest(fingerprint(stat)) };
    const data = this.readBytes(path, undefined, captureLimit);
    return { full, stat: data.stat, version: digest(data.buffer) };
  }

  async prepareDeletion(path: string, readOnly = false): Promise<FileBaseline> {
    try {
      if (!readOnly) requireWritablePath(path);
      if (/\p{Cf}/u.test(path)) throw new ChatError(400, '审批路径不能含不可见格式字符');
      const full = this.locate(path, 'file');
      const stat = lstatSync(full, { bigint: true });
      const bytes = Number(stat.size);
      const expected = fingerprint(stat);
      const verify = () => {
        const current = lstatSync(this.locate(path, 'file'), { bigint: true });
        if (fingerprint(current) !== expected)
          throw new ChatError(409, '操作期间文件已变化，请核对');
      };
      const remove = () => {
        try {
          requireWritablePath(path);
          verify();
          unlinkSync(full);
          noteFileWrite(full);
        } catch (error) {
          ioError(error);
        }
      };
      if (bytes > captureLimit) {
        // A metadata token for lineage only. Never read a large file to discard its contents.
        return {
          version: digest(expected),
          bytes,
          backup: 'oversized',
          original: null,
          verify,
          remove,
        };
      }
      const data = this.readBytes(path, undefined, captureLimit);
      if (fingerprint(data.stat) !== expected) throw new ChatError(409, '准备删除时文件已变化');
      const copy = data.buffer;
      const version = digest(copy);
      const original = copy.toString('utf8');
      if (await containsSecret(original))
        return { version, bytes, backup: 'sensitive', original: null, verify, remove };
      if (bytes <= maxBytes) {
        try {
          if (decode(path, copy).eol !== 'mixed')
            return { version, bytes, backup: 'text', original, verify, remove };
        } catch (error) {
          if (!(error instanceof ChatError && error.status === 415)) throw error;
        }
      }
      return { version, bytes, backup: 'temporary', original: null, copy, verify, remove };
    } catch (error) {
      return ioError(error);
    }
  }
  deletionTree(path: string) {
    requireWritablePath(path);
    validate(path.split('/')[0] ?? '');
    if (lstatSync(this.locate(path, 'search')).isFile()) return;
    // Never use a filtered listing for a destructive operation.
    const scan = () => {
      const pending = [path];
      const directories: { path: string; version: string }[] = [];
      const files: string[] = [];
      for (const current of pending) {
        if (current.length > 4096 || /[\p{Cf}\p{Zl}\p{Zp}]/u.test(current))
          throw new ChatError(400, '目录内存在无法在审批中完整显示的路径');
        const full = this.locate(current, 'search');
        if (lstatSync(full).isFile()) files.push(current);
        else {
          directories.push({ path: current, version: this.directoryVersion(current) });
          for (const child of readdirSync(full).sort()) pending.push(`${current}/${child}`);
        }
      }
      return { files, directories };
    };
    try {
      const snapshot = scan();
      return {
        ...snapshot,
        verify: () => {
          if (JSON.stringify(snapshot) !== JSON.stringify(scan()))
            throw new ChatError(409, '目录清单已变化，请重新确认');
        },
      };
    } catch (error) {
      return ioError(error);
    }
  }

  async prepareTransfer(source: string, destination: string, move: boolean) {
    requireWritablePath(destination);
    if (source === destination) throw new ChatError(409, '来源与目标相同');
    for (const part of destination.split('/')) validate(part);
    const input = await this.prepareDeletion(source, !move);
    let target: FileBaseline | undefined;
    try {
      target = await this.prepareDeletion(destination);
    } catch (error) {
      if (!(error instanceof MissingPath)) throw error;
    }
    return {
      source: input,
      ...(target && { target }),
      publish: () => {
        input.verify();
        return this.copyVerified(source, destination, input.version, target);
      },
    };
  }

  copyVerified(source: string, destination: string, version: string, target?: FileBaseline) {
    try {
      requireWritablePath(destination);
      const from = this.currentVersion(source);
      if (from.version !== version) throw new ChatError(409, '来源已变化');
      const to = this.locate(destination, target ? 'file' : 'new');
      const tmp = join(dirname(to), temporaryPrefix + randomUUID());
      copyFileSync(from.full, tmp, constants.COPYFILE_EXCL);
      let moved = false;
      try {
        const latest = this.currentVersion(source);
        if (latest.version !== version || identity(latest.stat) !== identity(from.stat))
          throw new ChatError(409, '复制期间来源已变化');
        if (target) {
          target.verify();
          renameSync(tmp, to);
          moved = true;
        } else linkSync(tmp, this.locate(destination, 'new'));
      } finally {
        if (!moved) unlinkSync(tmp);
      }
      noteFileWrite(to);
      return this.currentVersion(destination).version;
    } catch (error) {
      return ioError(error);
    }
  }
  read(path: string) {
    try {
      return this.snapshot(path).file;
    } catch (e) {
      return ioError(e);
    }
  }

  readForDiff(path: string): string | null {
    try {
      // snapshot validates UTF-8 and size. Preserve exact BOM and even mixed line endings.
      return this.snapshot(path).buffer.toString('utf8');
    } catch (error) {
      if (error instanceof MissingPath) {
        this.checkAvailable();
        return null;
      }
      return ioError(error);
    }
  }

  // Keep compare and commit synchronous so two writes through this service cannot interleave.
  save(path: string, text: string, version: string | null, expectedIdentity?: string) {
    try {
      return this.commit(path, text, version, false, expectedIdentity);
    } catch (error) {
      return ioError(error);
    }
  }

  verifyUndo(path: string, version: string | null, restoring?: ReadonlySet<string>) {
    try {
      requireWritablePath(path);
      if (version === null) {
        const parentPath = path.slice(0, Math.max(0, path.lastIndexOf('/')));
        if (restoring?.has(parentPath)) {
          validate(path.slice(parentPath.length + 1));
          return 'pending-parent';
        }
        const parent = dirname(this.locate(path, 'new'));
        accessSync(parent, constants.W_OK | constants.X_OK);
        return identity(lstatSync(parent, { bigint: true }));
      }
      const file = this.currentVersion(path);
      if (file.version !== version) throw new ChatError(409, '磁盘文件已变化');
      accessSync(file.full, constants.W_OK);
      accessSync(dirname(file.full), constants.W_OK | constants.X_OK);
      return identity(file.stat);
    } catch (error) {
      return ioError(error);
    }
  }

  undo(
    path: string,
    version: string | null,
    before: string | Uint8Array | null,
    expectedIdentity: string,
  ) {
    try {
      if (this.verifyUndo(path, version) !== expectedIdentity)
        throw new ChatError(409, '文件已被替换，请重新预览');
      if (before !== null) this.commit(path, before, version, true, expectedIdentity);
      else if (version !== null) {
        const full = this.locate(path, 'file');
        unlinkSync(full);
        noteFileWrite(full);
      }
    } catch (error) {
      return ioError(error);
    }
  }

  private commit(
    path: string,
    text: string,
    version: string | null,
    restore: false,
    expectedIdentity?: string,
  ): TextFile;
  private commit(
    path: string,
    text: string | Uint8Array,
    version: string | null,
    restore: true,
    expectedIdentity: string,
  ): void;
  private commit(
    path: string,
    text: string | Uint8Array,
    version: string | null,
    restore = false,
    expectedIdentity?: string,
  ) {
    requireWritablePath(path);
    const textFile = version !== null && !restore ? this.snapshot(path) : undefined;
    const old =
      version === null
        ? undefined
        : textFile
          ? { ...textFile, version: textFile.file.version }
          : this.currentVersion(path);
    if (old && old.version !== version)
      throw new ChatError(409, '文件已变化，保留当前编辑，请重新核对磁盘版本');
    if (old && expectedIdentity && identity(old.stat) !== expectedIdentity)
      throw new ChatError(409, '文件已被替换，请重新预览');
    if (textFile?.file.eol === 'mixed') throw new ChatError(415, '换行格式混合，当前只可预览');
    const full = old?.full ?? this.locate(path, 'new');
    if (old) accessSync(full, constants.W_OK);
    let saved: TextFile | undefined;
    let raw: Uint8Array;
    if (typeof text === 'string') {
      if (/[\uD800-\uDFFF\0]/u.test(text)) throw new ChatError(415, '请输入有效的 UTF-8 文本');
      const body = textFile
        ? text.replace(/\r?\n/g, textFile.file.eol === 'CRLF' ? '\r\n' : '\n')
        : text;
      const buffer = Buffer.from((textFile?.file.bom ? '\uFEFF' : '') + body);
      if (buffer.length > maxBytes) throw new ChatError(413, '文本文件超过 1 MiB');
      saved = decode(path, buffer);
      raw = buffer;
    } else raw = text;
    const tmp = join(dirname(full), `${temporaryPrefix}${randomUUID()}`);
    const fd = openSync(tmp, 'wx', 0o600);
    let moved = false;
    try {
      try {
        writeFileSync(fd, raw);
        if (old && process.platform !== 'win32') fchmodSync(fd, Number(old.stat.mode) & 0o777);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      if (old) {
        const latest = this.currentVersion(path);
        if (
          latest.version !== version ||
          latest.stat.ino !== old.stat.ino ||
          latest.stat.dev !== old.stat.dev
        )
          throw new ChatError(409, '写入期间文件发生变化，已停止保存');
        renameSync(tmp, full);
        moved = true;
      } else {
        // Unlike rename, link fails if another writer has created the destination.
        const target = this.locate(path, 'new');
        if (
          expectedIdentity &&
          identity(lstatSync(dirname(target), { bigint: true })) !== expectedIdentity
        )
          throw new ChatError(409, '父目录已被替换，请重新预览');
        linkSync(tmp, target);
      }
      noteFileWrite(full);
      return saved;
    } finally {
      if (!moved) unlinkSync(tmp);
    }
  }

  checkAvailable() {
    return this.locate('', 'directory');
  }

  checkNew(path: string) {
    for (const part of path.split('/')) validate(part);
    try {
      this.locate(path, 'new');
    } catch (error) {
      if (!(error instanceof MissingPath)) throw error;
    }
  }

  directoryVersion(path: string) {
    return createHash('sha256')
      .update(identity(lstatSync(this.locate(path, 'directory'), { bigint: true })))
      .digest('hex');
  }

  ensureDirectory(path: string, created: (change: DirectoryChange) => void) {
    requireWritablePath(path);
    const parts = path.split('/');
    for (const part of parts) validate(part);
    let current = '';
    try {
      for (const part of parts) {
        current = current ? `${current}/${part}` : part;
        try {
          this.locate(current, 'directory');
          continue;
        } catch (error) {
          if (!(error instanceof MissingPath)) throw error;
        }
        const full = this.locate(current, 'new');
        mkdirSync(full, { mode: 0o700 });
        noteFileWrite(full);
        created({ path: current, before: null, after: this.directoryVersion(current) });
      }
    } catch (error) {
      ioError(error);
    }
  }

  verifyDirectoryRemoval(path: string, version: string, removing: ReadonlySet<string>) {
    try {
      requireWritablePath(path);
      if (this.directoryVersion(path) !== version) throw new ChatError(409, '目录已被替换，请核对');
      const full = this.locate(path, 'directory');
      if (readdirSync(full).some((name) => !removing.has(`${path}/${name}`)))
        throw new ChatError(409, '目录含有恢复范围外的内容');
      accessSync(dirname(full), constants.W_OK | constants.X_OK);
      return version;
    } catch (error) {
      return ioError(error);
    }
  }

  removeEmptyDirectory(path: string, version: string) {
    try {
      this.verifyDirectoryRemoval(path, version, new Set());
      const full = this.locate(path, 'directory');
      rmdirSync(full);
      noteFileWrite(full);
    } catch (error) {
      ioError(error);
    }
  }

  undoDirectory(path: string, version: string | null, expected: string) {
    try {
      if (version === null) {
        if (this.verifyUndo(path, null) !== expected) throw new ChatError(409, '父目录已被替换');
        const full = this.locate(path, 'new');
        mkdirSync(full, { mode: 0o700 });
        noteFileWrite(full);
      } else {
        this.removeEmptyDirectory(path, version);
      }
    } catch (error) {
      ioError(error);
    }
  }

  // Only called after approval. Do not infer deletion from an incomplete walk.
  // Null marks a known but unsupported file, never an absent one.
  outputSnapshot(output: string) {
    const directories = new Map<string, string>();
    const entries = new Map<string, TextFile | null>();
    const pending = [output];
    const budget = { remaining: 8 * maxBytes };
    let remaining = 512;
    while (pending.length) {
      const path = pending.pop() as string;
      const directory = this.locate(path, 'directory');
      directories.set(path, this.directoryVersion(path));
      const dir = opendirSync(directory);
      try {
        for (let item = dir.readSync(); item; item = dir.readSync()) {
          if (--remaining < 0) return;
          const name = `${path}/${item.name}`;
          if (item.isDirectory() && !item.isSymbolicLink()) {
            pending.push(name);
            continue;
          }
          let text: TextFile | null = null;
          if (item.isFile() && name.length <= 4096) {
            try {
              const { file } = this.snapshot(name, budget);
              if (file.eol !== 'mixed' && !file.readOnly) text = file;
            } catch (error) {
              if (!(error instanceof ChatError) || error.status >= 500) throw error;
            }
          }
          entries.set(name, text);
        }
      } finally {
        dir.closeSync();
      }
    }
    for (const [path, expected] of directories) {
      if (this.directoryVersion(path) !== expected) return;
    }
    return { directories, entries };
  }

  searchTarget(path: string, allowFile: boolean): SearchTarget {
    const root = this.locate(path, allowFile ? 'search' : 'directory');
    const initial = lstatSync(root, { bigint: true });
    const file = allowFile && initial.isFile();
    const resolveName = (relative: string) =>
      file ? path : path ? `${path}/${relative}` : relative;
    return {
      root,
      prepare: async (signal) => {
        const project = this.checkAvailable();
        const deniedPaths = await this.sandboxDeniedPaths(project, signal);
        const exclude = deniedPaths
          .filter((name) => contains(root, name))
          .map((name) => relative(root, name).split(sep).join('/'));
        return {
          project,
          deniedPaths,
          exclude,
          verify: () => {
            this.locate(path, file ? 'file' : 'directory');
            if (identity(lstatSync(root, { bigint: true })) !== identity(initial))
              throw new ChatError(409, '搜索目标已变化，请重新搜索');
          },
        };
      },
      readText: (relative) => this.read(resolveName(relative)).text,
      allows: (relative, directory) => {
        const name = resolveName(relative);
        try {
          this.locate(name, directory ? 'directory' : 'file');
          return true;
        } catch (e) {
          if (e instanceof ChatError && [400, 403, 404].includes(e.status)) return false;
          throw e;
        }
      },
    };
  }

  async execute(input: FileRequest, signal: AbortSignal) {
    try {
      switch (input.action) {
        case 'list':
          return await this.list(input.path);
        case 'read':
          return this.read(input.path);
        case 'search': {
          const result = await searchProject(
            this.searchTarget('', false),
            input.query,
            input.kind,
            signal,
          );
          // Filtering excerpts is asynchronous and can outlive a manual rebind.
          this.checkAvailable();
          return result;
        }
        case 'mkdir':
          mkdirSync(this.locate(input.path, 'new'), { mode: 0o700 });
          return { path: input.path, directory: true };
        case 'save':
          return this.save(input.path, input.text, input.version);
      }
    } catch (e) {
      return ioError(e);
    }
  }
}
