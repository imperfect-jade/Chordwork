import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { ChatError, type GitReceipt, type GitVersion } from '@chordwork/core';
import { safeText } from '../sensitive.js';
import type { ProjectFiles } from '../storage/files.js';
import { withGit } from './git-runner.js';
import { windowsToolchain } from './toolchain.js';

type Expected = {
  branch: string | null;
  head: string | null;
  tree: string;
  target?: string | undefined;
};
const stale = () => new ChatError(409, '分支、暂存内容或 Git 配置已变化，请重新预览');
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

async function treeChanges(files: ProjectFiles, tree: string, actual: string, signal: AbortSignal) {
  try {
    return await withGit(files, signal, async (run) => {
      const output = await run([
        'diff',
        '--name-only',
        '-z',
        '--no-ext-diff',
        '--no-textconv',
        '--no-renames',
        tree,
        actual,
        '--',
      ]);
      const paths = output.split('\0').filter(Boolean);
      const visible = [];
      for (const path of paths.slice(0, 20)) {
        if (/[\p{Cc}\p{Cf}]|^\.git(\/|$)/iu.test(path)) continue;
        files.gitPath(path);
        visible.push(await safeText(path));
      }
      return `与预览不同的路径共 ${paths.length} 个。${visible.join('、')}${paths.length > visible.length ? '（部分省略）' : ''}`;
    });
  } catch {
    return '无法安全列出完整变化路径，请在本机核对。';
  }
}

// Capture the executable at preview. No host process runs until the user's
// one-shot approval. Never expose host stdout/stderr or identity to Pi.
export function approvedGit(files: ProjectFiles) {
  const root = files.checkAvailable();
  const chain = windowsToolchain(root);
  const exe = chain.tools.find((tool) => tool.name === 'git')?.path;
  if (!exe) throw new ChatError(503, '未找到 Git for Windows');
  return async (edit: GitVersion, expected: Expected, signal: AbortSignal): Promise<GitReceipt> => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (/^GIT_/i.test(key) && !/^GIT_CONFIG_(GLOBAL|SYSTEM|NOSYSTEM)$/i.test(key))
        delete env[key];
    }
    env.GIT_TERMINAL_PROMPT = '0';
    env.GIT_OPTIONAL_LOCKS = '0';
    env.LC_ALL = 'C';
    const deadline = AbortSignal.timeout(90000);
    const stop = AbortSignal.any([signal, deadline]);
    const run = async (args: string[], input?: string) => {
      stop.throwIfAborted();
      chain.verify();
      if (files.checkAvailable() !== root || !files.gitPath('.git', true)) throw stale();
      return new Promise<{ code: number; out: string }>((resolve, reject) => {
        const child = execFile(
          exe,
          [
            '--no-pager',
            '--no-lazy-fetch',
            '--no-replace-objects',
            '--literal-pathspecs',
            `--git-dir=${join(root, '.git')}`,
            `--work-tree=${root}`,
            '-c',
            'user.useConfigOnly=true',
            ...args,
          ],
          {
            env,
            cwd: root,
            windowsHide: true,
            signal: stop,
            maxBuffer: 4 * 1024 * 1024,
            encoding: 'utf8',
          },
          (error, stdout) => {
            if (error && typeof error.code !== 'number')
              return reject(
                new ChatError(409, '本机 Git 已中断或输出超限，请核对实际状态，不要重复执行'),
              );
            resolve({ code: error ? Number(error.code) : 0, out: stdout.trimEnd() });
          },
        );
        child.stdin?.on('error', () => {}).end(input);
      });
    };
    const checked = async (args: string[]) => {
      const { code, out } = await run(args);
      if (code) throw stale();
      return out;
    };
    const ref = async () => {
      const sym = await run(['symbolic-ref', '-q', 'HEAD']);
      if (sym.code > 1 || (!sym.code && !sym.out.startsWith('refs/heads/'))) throw stale();
      const rev = await run(['rev-parse', '--verify', '--quiet', 'HEAD']);
      if (rev.code > 1 || (!rev.code && !oid.test(rev.out))) throw stale();
      return { branch: sym.code ? null : sym.out.slice(11), head: rev.code ? null : rev.out };
    };
    const commit = edit.action === 'commit';
    let signing = false;
    if (commit) {
      for (const key of ['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT']) {
        const ident = await run(['var', key]);
        if (ident.code || !/^.+ <[^<>]+> \d+ [+-]\d+$/.test(ident.out))
          throw new ChatError(409, 'Git 身份缺失，请在本机配置 user.name 和 user.email 后重试');
      }
      signing =
        (await checked(['config', '--type=bool', '--default=false', '--get', 'commit.gpgSign'])) ===
        'true';
    } else if (edit.action === 'switch') {
      if (
        (await checked(['rev-parse', '--verify', `refs/heads/${edit.branch}`])) !== expected.target
      )
        throw stale();
    }
    const before = await ref();
    if (before.branch !== expected.branch || before.head !== expected.head) throw stale();
    if (files.gitPath('.git/index.lock')) throw stale();
    if (commit && (await checked(['write-tree'])) !== expected.tree) throw stale();
    const operation = commit
      ? await run(['commit', '--quiet', '--file=-'], `${edit.message}\n`)
      : await run([
          'switch',
          '--quiet',
          '--no-guess',
          '--no-overwrite-ignore',
          '--no-recurse-submodules',
          ...(edit.action === 'create'
            ? ['--create', edit.branch, expected.head ?? 'HEAD']
            : [edit.branch]),
        ]);
    let actual: Awaited<ReturnType<typeof ref>>;
    try {
      actual = await ref();
    } catch {
      throw new ChatError(409, '操作后无法确认 HEAD，请核对本地 Git 状态，不要重复执行');
    }
    const changed = actual.head !== before.head || actual.branch !== before.branch;
    if (operation.code) {
      if (changed)
        throw new ChatError(
          409,
          `Git 返回失败，但 HEAD 已变化到 ${actual.head ?? '未知'}。请检查钩子和实际状态，不要重复执行`,
        );
      if (!commit)
        throw new ChatError(409, '切换分支失败，请检查本地改动、其他工作树或项目钩子。未强制覆盖');
      throw new ChatError(
        409,
        signing
          ? 'Git 提交失败，请检查签名密钥、签名程序和项目检查'
          : 'Git 提交失败，请核对项目检查、提交说明和本地配置',
      );
    }
    if (!commit) {
      if (actual.head !== expected.target || actual.branch !== edit.branch)
        throw new ChatError(409, '切换后 HEAD 与预览不一致，请核对当前分支和文件');
      return { head: actual.head, branch: edit.branch };
    }
    if (!actual.head || actual.branch !== expected.branch || !changed)
      throw new ChatError(409, '提交后分支或 HEAD 异常，请核对提交历史，不要重复执行');
    const raw = await run(['cat-file', 'commit', actual.head]);
    const header = raw.out.split('\n\n', 1)[0] ?? '';
    const parents = [...header.matchAll(/^parent ([0-9a-f]+)$/gm)].map((m) => m[1]);
    const signed = /^gpgsig(?:-sha256)? /m.test(header);
    if (
      raw.code ||
      !/^tree (?:[0-9a-f]{40}|[0-9a-f]{64})\n/.test(header) ||
      parents.join(' ') !== (before.head ?? '') ||
      (signing && !signed)
    ) {
      throw new ChatError(
        409,
        `已产生提交 ${actual.head}，但文件树、父提交或签名与预期不符，请检查本地提交，不要重复执行`,
      );
    }
    const warnings = [];
    if (!header.startsWith(`tree ${expected.tree}\n`)) {
      warnings.push(
        '已提交，但项目钩子或并发操作改变了提交内容。',
        await treeChanges(files, expected.tree, actual.head, signal),
      );
    }
    if (
      raw.out.slice(header.length + 2).replaceAll('\r\n', '\n') !==
      edit.message.replaceAll('\r\n', '\n')
    ) {
      warnings.push('实际提交说明与预览不同。');
    }
    return {
      head: actual.head,
      branch: expected.branch,
      signed,
      ...(warnings.length && { warning: warnings.join(' ') }),
    };
  };
}
