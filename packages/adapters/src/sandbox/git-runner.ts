import { copyFileSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ChatError } from '@chordwork/core';
import type { ProjectFiles } from '../storage/files.js';
import { contains } from '../storage/paths.js';
import { configureContainerUi, offlineMxcRequest, windowsForegroundAvailable } from './mxc.js';
import { runMxc } from './process.js';
import { windowsToolchain } from './toolchain.js';

export type RunGit = (args: string[], input?: string) => Promise<string>;
const damaged = () => new ChatError(409, 'Git 仓库元数据不完整，请检查 HEAD、引用和对象库');

// Give Git a private, read-only metadata directory. Keep the real object store and
// index read-only. Never load live repository configuration during status/diff.
async function metadata(
  files: ProjectFiles,
  scratch: string,
  branches: boolean,
  signal: AbortSignal,
) {
  const root = files.gitPath('.git');
  if (!root)
    throw new ChatError(
      404,
      '当前项目根目录未检测到 Git 仓库。可由用户确认初始化，或打开已有仓库根目录。未启用 Git 也可查看对话文件历史。',
    );
  if (
    !lstatSync(root).isDirectory() ||
    files.gitPath('.git/commondir') ||
    files.gitPath('.git/objects/info/alternates')
  )
    throw new ChatError(403, '工作树或共享对象库需要单独授权，请检查仓库范围');
  const objects = files.gitPath('.git/objects', true);
  if (!objects || !files.gitPath('.git/refs', true)) throw damaged();
  const watched = new Map<string, string>();
  function watch(path: string) {
    const full = files.gitPath(path);
    if (!full) return 'absent';
    const st = lstatSync(full, { bigint: true });
    return [st.dev, st.ino, st.isDirectory() ? 'dir' : st.ctimeNs].join(':');
  }
  function read(path: string) {
    watched.set(path, watch(path));
    return files.readForDiff(path);
  }
  for (const path of [
    '.git',
    '.git/objects',
    '.git/refs',
    '.git/index',
    '.git/commondir',
    '.git/objects/info/alternates',
  ])
    watched.set(path, watch(path));
  const head = read('.git/HEAD')?.trimEnd();
  if (!head) throw damaged();
  const branch = head.startsWith('ref: refs/heads/') ? head.slice(16) : null;
  if (branch === null && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) throw damaged();
  if (branch !== null) {
    if (
      !branch ||
      /[\p{C}\s~^:?*[\]\\]/u.test(branch) ||
      branch.includes('..') ||
      branch.includes('@{') ||
      branch.split('/').some((p) => !p || p.startsWith('.') || p.endsWith('.lock'))
    )
      throw damaged();
  }
  mkdirSync(join(scratch, 'refs'));
  mkdirSync(join(scratch, 'info'));
  writeFileSync(join(scratch, 'HEAD'), `${head}\n`);
  const mirror = (path: string) => {
    const text = read(`.git/${path}`);
    if (text !== null) writeFileSync(join(scratch, path), text);
  };
  mirror('shallow');
  if (branches) {
    // Git resolves packed/loose precedence. Only copy validated local heads.
    mirror('packed-refs');
    const pending = files.gitPath('.git/refs/heads', true) ? ['.git/refs/heads'] : [];
    while (pending.length) {
      signal.throwIfAborted();
      const dir = pending.pop();
      if (!dir) break;
      watched.set(dir, watch(dir));
      const listing = await files.list(dir);
      if (listing.skipped) throw damaged();
      for (const { path, directory } of listing.entries) {
        if (path.endsWith('.lock')) continue;
        if (directory) {
          pending.push(path);
          continue;
        }
        const value = read(path)?.trimEnd();
        if (!value || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)) throw damaged();
        const target = join(scratch, path.slice(5));
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, `${value}\n`);
      }
    }
  } else if (branch) {
    const ref = `refs/heads/${branch}`;
    const value = read(`.git/${ref}`);
    if (value === null) mirror('packed-refs');
    else {
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.trimEnd())) throw damaged();
      // Resolve a loose ref without recreating repository-controlled paths in scratch.
      writeFileSync(join(scratch, 'packed-refs'), `${value.trimEnd()} ${ref}\n`);
    }
  }
  mirror('info/exclude');
  mirror('info/attributes');
  const config = read('.git/config');
  return {
    objects,
    config,
    verify() {
      files.checkAvailable();
      for (const [path, stamp] of watched)
        if (watch(path) !== stamp) throw new ChatError(409, '仓库或暂存区已变化，请重新查询 Git');
    },
  };
}

// Git itself parses the file. Only scalar settings that affect comparisons are
// forwarded. The actual project config, includes and executable drivers stay out.
async function comparisonConfig(run: RunGit, config: string | null, warnings: string[]) {
  if (!config) return [];
  const output = await run(['config', '--no-includes', '--null', '--file', '-', '--list'], config);
  const settings: string[] = [];
  for (const item of output.split('\0')) {
    if (!item) continue;
    const split = item.indexOf('\n');
    const key = (split < 0 ? item : item.slice(0, split)).toLowerCase();
    const value = split < 0 ? 'true' : item.slice(split + 1).toLowerCase();
    if (
      /^core\.(filemode|ignorecase|symlinks|autocrlf|eol|precomposeunicode|trustctime|checkstat)$/.test(
        key,
      ) ||
      key === 'extensions.objectformat' ||
      key === 'core.repositoryformatversion'
    ) {
      if (
        !/^(true|false|on|off|yes|no|0|1|input|lf|crlf|native|default|minimal|sha1|sha256)$/.test(
          value,
        )
      )
        throw damaged();
      const [section, field] = key.split('.');
      settings.push(`[${section}]\n${field} = ${value}\n`);
    } else if (
      /^include(if)?\.|^filter\.|^diff\.|^core\.(attributesfile|excludesfile|sparsecheckout)$/.test(
        key,
      )
    ) {
      if (!warnings.length)
        warnings.push('未加载项目外部配置、转换程序或自定义过滤规则，结果可能不完整');
    } else if (
      key.startsWith('extensions.') ||
      key === 'core.worktree' ||
      (key === 'core.bare' && value !== 'false')
    ) {
      throw new ChatError(403, '该仓库使用扩展存储或独立工作树，需要核对授权范围');
    }
  }
  return settings;
}

export async function withGit<T>(
  files: ProjectFiles,
  signal: AbortSignal,
  query: (run: RunGit, warnings: string[], scratch: string, verify: () => void) => Promise<T>,
  branches = false,
  mode: 'read' | 'index' | 'init' = 'read',
) {
  const scope = files.commandScope();
  const system = process.env.SYSTEMROOT;
  if (!windowsForegroundAvailable() || !system)
    throw new ChatError(503, '当前主机不支持 Windows MXC Git 查询');
  const chain = windowsToolchain(scope.cwd);
  const exe = chain.tools.find((t) => t.name === 'git')?.path;
  if (!exe) throw new ChatError(503, '未找到可用的 Git for Windows，请检查服务 PATH');
  const base = await realpath(tmpdir());
  if (contains(scope.cwd, base))
    throw new ChatError(403, '系统临时目录位于项目中，无法隔离 Git 查询');
  const scratch = await mkdtemp(join(base, 'cw-git-'));
  const deadline = AbortSignal.timeout(30000);
  const stop = AbortSignal.any([signal, deadline]);
  try {
    const environment = chain.prepareEnvironment(system, scratch);
    const writable = mode !== 'read';
    const meta = mode === 'init' ? undefined : await metadata(files, scratch, branches, stop);
    const index = join(scope.cwd, '.git', 'index');
    const local = join(scratch, 'local');
    if (writable) mkdirSync(local);
    if (mode === 'index') {
      mkdirSync(join(local, 'objects'));
      if (files.gitPath('.git/index')) copyFileSync(index, join(local, 'index'));
    }
    const deniedPaths = await scope.deniedPaths(stop);
    const warnings: string[] = [];

    function verify() {
      scope.verify();
      chain.verify();
      meta?.verify();
      stop.throwIfAborted();
    }
    const run: RunGit = async (args, input) => {
      stop.throwIfAborted();
      const argv = [
        exe,
        '--no-pager',
        '--no-lazy-fetch',
        '--no-replace-objects',
        '--literal-pathspecs',
        '-c',
        'core.fsmonitor=false',
        ...args,
      ];
      // Direct CreateProcess arguments, never interpreted by cmd or PowerShell.
      if (argv.some((a) => /["\0\r\n]|\\$/.test(a))) throw new ChatError(400, 'Git 参数无效');
      const request = offlineMxcRequest(
        'processcontainer',
        argv.map((a) => `"${a}"`).join(' '),
        scope.cwd,
        {
          readonlyPaths: [scope.cwd, ...(!writable ? [scratch] : []), ...chain.readonlyPaths],
          ...(writable && { readwritePaths: [scratch] }),
          deniedPaths,
        },
        {
          SYSTEMROOT: system,
          LOCALAPPDATA: scratch,
          TEMP: scratch,
          TMP: scratch,
          ...environment,
          GIT_DIR: mode === 'init' ? join(local, '.git') : scratch,
          GIT_WORK_TREE: mode === 'init' ? local : scope.cwd,
          ...(meta && {
            GIT_INDEX_FILE: writable ? join(local, 'index') : index,
            GIT_OBJECT_DIRECTORY: writable ? join(local, 'objects') : meta.objects,
            ...(writable && {
              GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(meta.objects.replaceAll('\\', '/')),
            }),
          }),
          LC_ALL: 'C',
        },
      );
      configureContainerUi(request, chain.enumeratePaths);
      let out = '',
        err = '',
        overflow = false;
      const result = await runMxc({
        request,
        signal: stop,
        verify,
        ...(input !== undefined && { stdin: input }),
        async stdout(stream) {
          for await (const part of stream) {
            if (out.length + part.length > 4 * 1024 * 1024) {
              overflow = true;
              continue;
            }
            if (!overflow) out += part;
          }
        },
        async stderr(stream) {
          for await (const part of stream) if (err.length < 4096) err += part.slice(0, 4096);
        },
      });
      stop.throwIfAborted();
      verify();
      if (result.state !== 'exited') throw new ChatError(504, 'Git 查询超时');
      if (result.exitCode !== 0) {
        if (args[0] === 'apply') throw new ChatError(409, '差异块与当前暂存区不匹配，请刷新后重试');
        if (writable && args[0] === 'add')
          throw new ChatError(409, 'Git 无法暂存该文件，请检查忽略规则、权限和文件状态');
        if (args[0] === 'merge-base' && result.exitCode === 1)
          throw new ChatError(409, '没有可用的共同祖先，请检查分支或浅克隆边界');
        if (
          /missing|bad object|unable to read|could not read|not a valid object|invalid object/i.test(
            err,
          )
        )
          throw new ChatError(409, 'Git 本地对象缺失或不可读，未联网获取');
        throw new ChatError(409, 'Git 查询失败，请检查仓库、索引和访问权限');
      }
      if (overflow) throw new ChatError(413, 'Git 输出超限，无法提供完整结果，请缩小查询范围');
      if (out.includes('\ufffd')) throw new ChatError(415, 'Git 输出无法无损解码，结果不完整');
      if (err) warnings.push('Git 报告警告，查询结果可能不完整');
      return out;
    };
    const settings = await comparisonConfig(run, meta?.config ?? null, warnings);
    writeFileSync(join(scratch, 'config'), settings.join(''));
    const result = await query(run, warnings, local, verify);
    if (!writable) verify();
    return result;
  } catch (e) {
    signal.throwIfAborted();
    if (deadline.aborted) throw new ChatError(504, 'Git 查询超时');
    if (e instanceof ChatError) throw e;
    throw new ChatError(503, '无法在隔离环境中完成 Git 查询');
  } finally {
    await rm(scratch, { force: true, recursive: true, maxRetries: 3 });
  }
}
