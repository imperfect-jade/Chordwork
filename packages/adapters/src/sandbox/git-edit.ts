import { createHash, randomUUID } from 'node:crypto';
import {
  constants,
  copyFileSync,
  cpSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { ChatError, type GitEdit, type GitPlan, gitEditSchema } from '@chordwork/core';
import type { ProjectFiles } from '../storage/files.js';
import { inspectGit } from './git.js';
import { fingerprint } from './git-history.js';
import { parseDiff } from './git-output.js';
import { withGit } from './git-runner.js';

const stale = () => new ChatError(409, '项目、分支、索引或文件已变化，请重新预览');
const busy = () => new ChatError(409, 'Git 暂存区已锁定，请等待其他 Git 操作结束');
const writing = new Set<string>();

function stamp(files: ProjectFiles, path: string) {
  const full = files.gitPath(path);
  if (!full) return null;
  const s = lstatSync(full, { bigint: true });
  if (!s.isFile()) throw new ChatError(400, '请选择单个普通文件');
  return [s.dev, s.ino, s.size, s.ctimeNs, s.mtimeNs].join(':');
}

function installIndex(files: ProjectFiles, local: string, verify: () => void) {
  verify();
  const root = files.gitPath('.git', true);
  if (!root) throw stale();
  const lock = join(root, 'index.lock');
  try {
    copyFileSync(join(local, 'index'), lock, constants.COPYFILE_EXCL);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw busy();
    throw e;
  }
  let done = false;
  try {
    verify();
    // Git writes loose objects into the private object database. Never replace
    // existing objects or copy configuration, hooks or references.
    for (const prefix of readdirSync(join(local, 'objects'))) {
      if (!/^[0-9a-f]{2}$/.test(prefix)) continue;
      const dir = join(root, 'objects', prefix);
      if (!files.gitPath(`.git/objects/${prefix}`, true)) mkdirSync(dir);
      for (const name of readdirSync(join(local, 'objects', prefix))) {
        if (!/^(?:[a-f0-9]{38}|[a-f0-9]{62})$/.test(name)) throw stale();
        const dest = join(dir, name);
        if (!files.gitPath(`.git/objects/${prefix}/${name}`)) {
          const tmp = join(dir, `tmp_obj_${randomUUID()}`);
          copyFileSync(join(local, 'objects', prefix, name), tmp, constants.COPYFILE_EXCL);
          try {
            if (!files.gitPath(`.git/objects/${prefix}/${name}`)) renameSync(tmp, dest);
          } finally {
            rmSync(tmp, { force: true });
          }
        }
      }
    }
    verify();
    const index = join(root, 'index');
    if (
      !files.gitPath('.git/index.lock') ||
      !readFileSync(lock).equals(readFileSync(join(local, 'index')))
    )
      throw stale();
    renameSync(lock, index);
    done = true;
    if (
      !files.gitPath('.git/index') ||
      !readFileSync(index).equals(readFileSync(join(local, 'index')))
    )
      throw new ChatError(409, '写入后索引已变化，请刷新核对暂存区');
  } finally {
    if (!done) unlinkSync(lock);
  }
}

function selectPatch(patch: string | undefined, number: number | undefined, allowed: boolean) {
  const parts = allowed ? patch?.split(/(?<=\n)(?=@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)/) : undefined;
  const hunks = parts ? parts.length - 1 : 0;
  if (number !== undefined) {
    const selected = parts?.[number];
    if (!parts?.[0] || !selected) throw new ChatError(400, '该文件没有可独立应用的指定差异块');
    return { hunks, patch: parts[0] + selected };
  }
  return { hunks, patch };
}

async function trial(files: ProjectFiles, edit: GitEdit, signal: AbortSignal, expected?: string) {
  return withGit(
    files,
    signal,
    async (run, warnings, local, verify) => {
      const root = files.checkAvailable();
      const identity = files.directoryVersion('');
      if (edit.action === 'init') {
        if (files.gitPath('.git')) throw new ChatError(409, '已有 Git 元数据，不能重复初始化');
        const token = fingerprint(root, identity, edit);
        if (expected && token !== expected) throw stale();
        await run(['init', '--quiet', '--initial-branch=main', '--template=']);
        const source = join(local, '.git');
        if (readFileSync(join(source, 'HEAD'), 'utf8').trim() !== 'ref: refs/heads/main')
          throw stale();
        verify();
        if (expected) {
          const temp = join(root, `.cw-write-${randomUUID()}`);
          mkdirSync(temp);
          try {
            cpSync(source, join(temp, 'incoming'), {
              recursive: true,
              errorOnExist: true,
              force: false,
            });
            verify();
            if (files.gitPath('.git')) throw stale();
            renameSync(join(temp, 'incoming'), join(root, '.git'));
          } finally {
            rmSync(temp, { recursive: true, force: true });
          }
        }
        return {
          token,
          plan: {
            edit,
            head: null,
            branch: 'main',
            hunks: 0,
            warning: '将在项目根目录创建 .git，初始分支为 main。不会暂存文件、提交或连接远端。',
          } satisfies GitPlan,
        };
      }
      const { path, hunk } = edit;
      const reverse = edit.action === 'unstage';
      if (edit.scope && reverse !== (edit.scope === 'staged'))
        throw new ChatError(400, '所选范围与操作不匹配');
      if (files.gitPath('.git/index.lock')) throw busy();
      const index = files.gitPath('.git/index');
      const original = index
        ? createHash('sha256').update(readFileSync(index)).digest('hex')
        : null;
      const disk = stamp(files, path);
      const scope =
        edit.scope ??
        (reverse
          ? 'staged'
          : (await run(['ls-files', '--stage', '-z', '--', path]))
            ? 'unstaged'
            : 'untracked');
      const result = await inspectGit(
        files,
        { action: 'diff', scope, path, snapshot: edit.snapshot },
        run,
        warnings,
        signal,
        true,
      );
      const entry = result.entries[0];
      if (!entry || entry.path !== path || result.entries.length !== 1)
        throw new ChatError(409, '该范围没有可操作的文件变更，请刷新');
      if (entry.status === 'U' || entry.modes?.some((m) => ['120000', '160000'].includes(m)))
        throw new ChatError(409, '请先处理冲突、链接或子模块');
      const paths = entry.from ? [entry.from, path] : [path];
      const source = entry.from ? stamp(files, entry.from) : null;
      const same = () => {
        verify();
        if (stamp(files, path) !== disk || (entry.from && stamp(files, entry.from) !== source))
          throw stale();
      };
      const selected = selectPatch(
        result.patch,
        hunk,
        entry.status === 'M' && entry.modes?.[0] === entry.modes?.[1],
      );
      if (!reverse && disk) {
        const attr = await run(['check-attr', '-z', 'filter', '--', path]);
        if (!['unspecified', 'unset'].includes(attr.split('\0')[2] ?? ''))
          throw new ChatError(409, '该文件需要 Git 转换过滤器，请在受信任的本地 Git 中暂存');
      }
      // A literal pathspec can still remove another entry on a file/directory
      // collision. Compare all staged deltas, without rename inference.
      const listing = async () => {
        const rows = parseDiff(
          await run([
            'diff',
            '--cached',
            '--raw',
            '--no-abbrev',
            '--numstat',
            '-z',
            '--no-renames',
            '--no-ext-diff',
            '--no-textconv',
            '--ignore-submodules=dirty',
          ]),
        );
        return {
          selected: fingerprint(rows.filter(({ entry }) => paths.includes(entry.path))),
          other: fingerprint(rows.filter(({ entry }) => !paths.includes(entry.path))),
        };
      };
      const before = await listing();
      if (hunk !== undefined && selected.patch) {
        const args = [
          'apply',
          '--cached',
          '--whitespace=nowarn',
          ...(reverse ? ['--reverse'] : []),
        ];
        await run([...args, '--check'], selected.patch);
        await run(args, selected.patch);
      } else if (reverse) {
        if (result.head)
          await run(['restore', '--staged', `--source=${result.head}`, '--', ...paths]);
        else await run(['rm', '--cached', '-q', '-f', '--', ...paths]);
      } else await run(['add', '--', ...paths]);
      const after = await listing();
      if (before.other !== after.other)
        throw new ChatError(409, '操作还会影响其他路径，请检查同名文件和目录后重新预览');
      if (before.selected === after.selected) throw new ChatError(409, '暂存区没有发生预期变化');
      same();
      const token = fingerprint(
        root,
        identity,
        files.directoryVersion('.git'),
        stamp(files, '.git/index'),
        original,
        disk,
        source,
        edit,
        result.version,
        before,
        after,
        warnings,
      );
      const shown =
        selected.patch && Buffer.byteLength(selected.patch) <= 128 * 1024
          ? selected.patch
          : undefined;
      if (hunk && !shown) throw new ChatError(413, '所选差异块过大，无法完整预览');
      const plan: GitPlan = {
        edit,
        branch: result.branch,
        head: result.head,
        from: entry.from,
        patch: shown,
        hunks: selected.hunks,
        warning: [
          reverse ? '只从暂存区移除所选变更，磁盘内容保留。' : '所选变更将进入暂存区，不会提交。',
          hunk
            ? `仅操作第 ${hunk} 个差异块。`
            : '整文件操作包含该范围的全部修改，可能包含他人的改动。',
          !shown ? '二进制或超限，未展示补丁。' : '',
          ...result.warnings,
        ]
          .filter(Boolean)
          .join(' '),
      };
      if (expected) {
        if (expected !== token) throw stale();
        installIndex(files, local, same);
      }
      return { token, plan };
    },
    false,
    edit.action === 'init' ? 'init' : 'index',
  );
}

export async function prepareGitEdit(files: ProjectFiles, input: GitEdit, signal: AbortSignal) {
  const parsed = gitEditSchema.safeParse(input);
  if (!parsed.success) throw new ChatError(400, 'Git 操作参数无效');
  const { token, plan } = await trial(files, parsed.data, signal);
  const expires = Date.now() + 300000;
  let used = false;
  return {
    plan,
    async apply(signal: AbortSignal) {
      if (used || Date.now() > expires) throw new ChatError(409, 'Git 预览已失效，请重新预览');
      used = true;
      const root = files.checkAvailable();
      if (writing.has(root)) throw busy();
      writing.add(root);
      try {
        await trial(files, parsed.data, signal, token);
      } finally {
        writing.delete(root);
      }
    },
  };
}
