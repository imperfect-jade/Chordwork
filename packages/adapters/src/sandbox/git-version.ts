import { lstatSync } from 'node:fs';
import {
  ChatError,
  type GitEntry,
  type GitPlan,
  type GitReceipt,
  type GitReviewed,
  type GitVersion,
  gitVersionSchema,
} from '@chordwork/core';
import { safeText } from '../sensitive.js';
import type { ProjectFiles } from '../storage/files.js';
import { pendingGit, prepareGitInit } from './git-edit.js';
import { fingerprint, heads } from './git-history.js';
import { approvedGit } from './git-host.js';
import { parseDiff, parseStatus } from './git-output.js';
import { withGit } from './git-runner.js';
import { reviewSwitch } from './writers.js';

const stale = () => new ChatError(409, '仓库或目标已变化，请刷新后重新预览');
const interrupted = [
  'index.lock',
  'HEAD.lock',
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'rebase-apply',
  'rebase-merge',
  'sequencer',
];
function checkState(files: ProjectFiles) {
  if (interrupted.some((path) => files.gitPath(`.git/${path}`)))
    throw new ChatError(409, '仓库已锁定或正在进行其他 Git 操作，请先处理');
}
function stamp(files: ProjectFiles, path: string) {
  const full = files.gitPath(path);
  if (!full) return null;
  const stat = lstatSync(full, { bigint: true });
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(':');
}

// Keep unsigned object creation (write-tree) and all unapproved diff inspection
// inside the same private Git metadata directory as staging.
export async function snapshot(files: ProjectFiles, edit: GitVersion, signal: AbortSignal) {
  return withGit(
    files,
    signal,
    async (run, warnings, _local, verify) => {
      checkState(files);
      const {
        head,
        branch,
        entries: changes,
      } = parseStatus(
        await run([
          'status',
          '--porcelain=v2',
          '--branch',
          '--untracked-files=no',
          '--ignore-submodules=dirty',
          '-z',
        ]),
      );
      if (branch) await safeText(branch);
      if (changes.some((e) => e.status.includes('U') || ['AA', 'DD'].includes(e.status)))
        throw new ChatError(409, '请先处理合并冲突');
      let target: string | undefined;
      let entries: GitEntry[] = [];
      const diff = [
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--no-relative',
        '--raw',
        '--no-abbrev',
        '--numstat',
        '--ignore-submodules=dirty',
        '-z',
      ];
      if (edit.action === 'commit') {
        await safeText(edit.message);
        entries = parseDiff(await run([...diff, '--cached', '--find-renames'])).map((d) => d.entry);
        if (!entries.length) throw new ChatError(409, '暂存区没有可提交的变更，请先暂存');
      } else {
        if (!head) throw new ChatError(409, '请先创建首次提交');
        await safeText(edit.branch);
        if ((await run(['check-ref-format', '--branch', edit.branch])).trimEnd() !== edit.branch)
          throw new ChatError(400, '本地分支名无效');
        const known = (await heads(run, warnings)).find((b) => b.name === edit.branch);
        if (edit.action === 'create') {
          if (known) throw new ChatError(409, '本地分支已存在');
          target = head;
        } else {
          if (!known) throw new ChatError(404, '未找到本地分支');
          if (edit.branch === branch) throw new ChatError(409, '已经在该分支上');
          target = known.id;
          entries = parseDiff(await run([...diff, '--no-renames', head, target, '--'])).map(
            (d) => d.entry,
          );
        }
      }
      const paths = entries.flatMap((e) => (e.from ? [e.from, e.path] : [e.path]));
      for (const path of paths) {
        signal.throwIfAborted();
        if (/[\p{Cc}\p{Cf}]|^\.git(\/|$)/iu.test(path))
          throw new ChatError(403, '无法安全展示完整清单');
        await safeText(path);
        files.gitPath(path);
      }
      const tree = (await run(['write-tree'])).trim();
      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tree)) throw stale();
      verify();
      const token = fingerprint(
        files.checkAvailable(),
        files.directoryVersion(''),
        files.directoryVersion('.git'),
        stamp(files, '.git/config'),
        stamp(files, '.git/index'),
        tree,
        branch,
        head,
        edit,
        target,
        entries,
        edit.action === 'switch' ? paths.map((p) => stamp(files, p)) : [],
      );
      return { tree, token, branch, head, target, entries, warnings: [...new Set(warnings)] };
    },
    edit.action !== 'commit',
    'index',
  );
}
export async function prepareGitOperation(
  files: ProjectFiles,
  input: GitReviewed,
  signal: AbortSignal,
) {
  if (input.action === 'init') return prepareGitInit(files, signal);
  const parsed = gitVersionSchema.safeParse(input);
  if (!parsed.success) throw new ChatError(400, '本地 Git 操作参数无效');
  const edit = parsed.data;
  const original = await snapshot(files, edit, signal);
  const { branch, head, target, entries, warnings } = original;
  const host = approvedGit(files);
  const impact = edit.action === 'switch' ? reviewSwitch(files.checkAvailable()) : undefined;
  const plan: GitPlan = {
    edit,
    branch,
    head,
    target,
    entries,
    warning: [
      ...(impact?.warning ? [impact.warning] : []),
      edit.action === 'commit'
        ? '将提交全部暂存内容，可能包含其他人的修改。项目钩子也可能修改提交内容。'
        : '切换可能更新工作区文件，保留可兼容的本地改动。',
      '确认后使用本机 Git 和本机配置。仓库钩子、过滤器和签名程序将以你的账户运行，可访问主机文件和网络。仅批准受信任的仓库。',
      ...warnings,
    ].join(' '),
  };
  const execute = async (signal: AbortSignal, expires: number): Promise<GitReceipt> => {
    const current = await snapshot(files, edit, signal);
    if (Date.now() > expires || current.token !== original.token) throw stale();
    checkState(files);
    return host(edit, current, signal);
  };
  return pendingGit(files, plan, (signal, expires) =>
    impact ? impact.apply(signal, () => execute(signal, expires)) : execute(signal, expires),
  );
}
