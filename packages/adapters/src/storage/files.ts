import { createHash, randomUUID } from 'node:crypto';
import {
  accessSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { readdir } from 'node:fs/promises';
import { dirname, isAbsolute, join, posix, relative, sep } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import {
  ChatError,
  type DirectorySource,
  type FileEntry,
  type FileRequest,
  type Listing,
  type ProjectRecord,
  type SearchResult,
  type TextFile,
} from '@chordwork/core';
import { DirectoryRules, skippedTrees } from './agent-directory.js';
import { localFolders } from './folders.js';

const maxBytes = 1024 * 1024;
const hidden =
  /^(?:\.git|\.chordwork|\.ssh|\.gnupg|\.aws|\.env(?:\..*)?|\.npmrc|\.pypirc|\.cw-write-.*|.*\.(?:pem|key|pfx|token))$/i;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function validate(part: string) {
  if (
    !part ||
    part === '.' ||
    part === '..' ||
    /[\\:*?"<>|\p{Cc}]|[. ]$/u.test(part) ||
    /^(con|nul|aux|prn|com[1-9]|lpt[1-9])(\.|$)/i.test(part)
  )
    throw new ChatError(400, '请用 / 分隔项目内的相对路径，不允许空段、上级路径或设备名');
  if (hidden.test(part)) throw new ChatError(403, '受保护的项目路径');
}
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
    text: normalized,
    eol,
    bom,
    bytes: raw.length,
    version: createHash('sha256').update(raw).digest('hex'),
  };
}

// The registered root is the only source of absolute paths. Pi receives copies, never this object.
export class ProjectFiles {
  private readonly privateRoot: string | undefined;
  constructor(
    private readonly project: ProjectRecord,
    db: string,
  ) {
    this.privateRoot = db === ':memory:' ? undefined : realpathSync.native(dirname(db));
  }

  private protectedPath(full: string) {
    if (!this.privateRoot) return false;
    const rel = relative(this.privateRoot, full);
    return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  }

  private locate(path: string, kind: 'file' | 'directory' | 'new') {
    const root = this.project.root;
    if (localFolders.status(this.project) !== 'ready')
      throw new ChatError(409, '工作文件夹已失联或被替换，请先检查项目');
    if (this.protectedPath(root) || root.split(sep).some((p) => hidden.test(p)))
      throw new ChatError(403, '无法访问受保护的目录');
    if (!path && kind === 'directory') return root;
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
        throw new ChatError(404, '文件或目录不存在');
      }
      if (info.isSymbolicLink() || (!info.isDirectory() && (!info.isFile() || info.nlink !== 1)))
        throw new ChatError(403, '不支持链接、联接点和特殊文件');
      if (last && kind === 'new') throw new ChatError(409, '同名文件或目录已存在');
      if (info.isDirectory() !== (kind === 'directory' || !last))
        throw new ChatError(400, '文件与目录类型不匹配');
      if (realpathSync.native(full) !== full)
        throw new ChatError(403, '请使用目录中显示的实际路径');
    }
    return full;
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
    return { entries, skipped: items.length - entries.length };
  }

  private snapshot(path: string) {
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
      if (stat.size > maxBytes) throw new ChatError(413, '文本文件超过 1 MiB');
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
      return { full, stat, file: decode(path, buffer) };
    } finally {
      closeSync(fd);
    }
  }
  read(path: string) {
    try {
      return this.snapshot(path).file;
    } catch (e) {
      return ioError(e);
    }
  }

  // Keep compare and commit synchronous so two writes through this service cannot interleave.
  save(path: string, text: string, version: string | null) {
    try {
      return this.commit(path, text, version);
    } catch (error) {
      return ioError(error);
    }
  }

  undo(path: string, version: string, before: string | null) {
    try {
      if (before !== null) {
        this.commit(path, before, version, true);
        return;
      }
      const file = this.snapshot(path);
      if (file.file.version !== version) throw new ChatError(409, '文件已变化，无法撤销新建');
      unlinkSync(file.full);
    } catch (error) {
      return ioError(error);
    }
  }

  private commit(path: string, text: string, version: string | null, restore = false) {
    const old = version === null ? undefined : this.snapshot(path);
    if (old && old.file.version !== version)
      throw new ChatError(409, '文件已变化，保留当前编辑，请重新核对磁盘版本');
    if (old?.file.eol === 'mixed') throw new ChatError(415, '换行格式混合，当前只可预览');
    const full = old?.full ?? this.locate(path, 'new');
    if (old) accessSync(full, constants.W_OK);
    if (/[\uD800-\uDFFF\0]/u.test(text)) throw new ChatError(415, '请输入有效的 UTF-8 文本');
    const body =
      old && !restore ? text.replace(/\r?\n/g, old.file.eol === 'CRLF' ? '\r\n' : '\n') : text;
    const raw = Buffer.from((old?.file.bom && !restore ? '\uFEFF' : '') + body);
    if (raw.length > maxBytes) throw new ChatError(413, '文本文件超过 1 MiB');
    const saved = decode(path, raw);
    const tmp = join(dirname(full), `.cw-write-${randomUUID()}`);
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
        const latest = this.snapshot(path);
        if (
          latest.file.version !== version ||
          latest.stat.ino !== old.stat.ino ||
          latest.stat.dev !== old.stat.dev
        )
          throw new ChatError(409, '写入期间文件发生变化，已停止保存');
        renameSync(tmp, full);
        moved = true;
      } else {
        // Unlike rename, link fails if another writer has created the destination.
        linkSync(tmp, this.locate(path, 'new'));
      }
      return saved;
    } finally {
      if (!moved) unlinkSync(tmp);
    }
  }

  forAgent(path: string): DirectorySource {
    const root = this.locate(path, 'directory');
    const identity = lstatSync(root, { bigint: true });
    const rules = new DirectoryRules((name) => this.read(name));
    const check = (name: string, directory: boolean) => {
      if (path && name !== path && !name.startsWith(`${path}/`))
        throw new ChatError(403, '超出本轮授权目录');
      if (name) for (const part of name.split('/')) validate(part);
      const current = lstatSync(this.locate(path, 'directory'), { bigint: true });
      if (
        current.dev !== identity.dev ||
        current.ino !== identity.ino ||
        current.birthtimeNs !== identity.birthtimeNs
      )
        throw new ChatError(409, '授权目录已被替换');
      if (!rules.allows(name, directory)) throw new ChatError(403, '路径不在可探索范围');
    };
    check(path, true);
    const view: DirectorySource = {
      path,
      save: (name, text, version) => {
        check(name, false);
        return this.save(name, text, version);
      },
      checkNew: (name) => {
        check(name, false);
        this.locate(name, 'new');
      },
      read: (name) => {
        check(name, false);
        return this.read(name);
      },
      list: async (name) => {
        check(name, true);
        const listing = await this.list(name);
        check(name, true);
        const entries = listing.entries.filter((entry) =>
          rules.allows(entry.path, entry.directory),
        );
        return { entries, skipped: listing.skipped + listing.entries.length - entries.length };
      },
      search: (folder, query, kind, signal, offset, limit) =>
        this.search(query, kind, signal, view, folder, offset, limit),
    };
    return view;
  }

  private async search(
    query: string,
    kind: 'path' | 'text' | 'glob',
    signal: AbortSignal,
    source: Pick<DirectorySource, 'list' | 'read'> = this,
    start = '',
    offset = 0,
    limit = 200,
  ): Promise<SearchResult> {
    const result: SearchResult = { hits: [], skipped: 0, incomplete: false };
    const queue = [start];
    const term = query.toLowerCase();
    const pattern = query.includes('/') ? query : `**/${query}`;
    let visited = 0;
    let bytes = 0;
    while (queue.length) {
      signal.throwIfAborted();
      const folder = queue.pop() as string;
      const listing = await source.list(folder);
      result.skipped += listing.skipped;
      for (const entry of listing.entries) {
        if (++visited > 5000 || bytes >= 16 * maxBytes || result.hits.length >= limit) {
          result.incomplete = true;
          return result;
        }
        const { path, directory } = entry;
        if (directory) {
          if (skippedTrees.has(path.split('/').at(-1) ?? '')) result.skipped++;
          else queue.push(path);
        } else if (kind !== 'text') {
          const match =
            kind === 'glob'
              ? posix.matchesGlob(start ? path.slice(start.length + 1) : path, pattern)
              : path.toLowerCase().includes(term);
          if (match) {
            if (offset > 0) offset--;
            else result.hits.push({ path });
          }
        } else {
          if (visited % 16 === 0) {
            await setImmediate();
            signal.throwIfAborted();
          }
          let file: Pick<TextFile, 'text' | 'bytes'>;
          try {
            file = source.read(path);
          } catch (e) {
            if (e instanceof ChatError && [403, 404, 413, 415].includes(e.status)) {
              result.skipped++;
              continue;
            }
            throw e;
          }
          bytes += file.bytes;
          let number = 0;
          for (const line of file.text.split('\n')) {
            number++;
            const at = line.toLowerCase().indexOf(term);
            if (at < 0) continue;
            if (offset > 0) {
              offset--;
              continue;
            }
            result.hits.push({
              path,
              line: number,
              excerpt: line.slice(Math.max(0, at - 60), at + term.length + 100),
            });
            if (result.hits.length >= limit) {
              result.incomplete = true;
              return result;
            }
          }
        }
      }
    }
    return result;
  }

  async execute(input: FileRequest, signal: AbortSignal) {
    try {
      switch (input.action) {
        case 'list':
          return await this.list(input.path);
        case 'read':
          return this.read(input.path);
        case 'search':
          return await this.search(input.query, input.kind, signal);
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
