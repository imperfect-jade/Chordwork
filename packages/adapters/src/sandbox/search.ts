import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { finished } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { ChatError, type SearchTarget } from '@chordwork/core';
import {
  type FindToolInput,
  type GrepToolInput,
  getAgentDir,
} from '@earendil-works/pi-coding-agent';
import { windowsForegroundAvailable } from './foreground.js';
import { configureContainerUi, inspectMxc, mxcBackend, offlineMxcRequest } from './mxc.js';

const worker = fileURLToPath(new URL('./search-bundle.mjs', import.meta.url));

type SearchRuntime = Pick<
  typeof import('@microsoft/mxc-sdk/v1'),
  'getPlatformSupport' | 'probe' | 'spawn'
>;
let supported: ReturnType<SearchRuntime['getPlatformSupport']> | undefined;

// Windows platform discovery is synchronous and can take several seconds.
// Reuse only platform availability. Each request still needs its own policy probe.
async function searchRuntime(): Promise<SearchRuntime> {
  const sdk = await import('@microsoft/mxc-sdk/v1');
  return {
    spawn: sdk.spawn,
    probe: sdk.probe,
    getPlatformSupport() {
      if (supported) return supported;
      const result = sdk.getPlatformSupport();
      const backend = mxcBackend();
      if (backend && result.isSupported && result.availableMethods.includes(backend))
        supported = result;
      return result;
    },
  };
}

// Locate without running a host-side --version probe or downloading anything.
async function searchBinary(tool: 'find' | 'grep', project: string) {
  const names = tool === 'find' ? ['fd', 'fdfind'] : ['rg'];
  const directories = [join(getAgentDir(), 'bin'), ...(process.env.PATH ?? '').split(delimiter)];
  for (const name of names)
    for (const dir of directories) {
      if (!isAbsolute(dir)) continue;
      try {
        const file = await realpath(join(dir, name + (process.platform === 'win32' ? '.exe' : '')));
        const rel = relative(project, file);
        if (!isAbsolute(rel) && !rel.startsWith(`..${sep}`)) continue;
        await access(file, constants.X_OK);
        if ((await stat(file)).isFile()) return file;
      } catch {
        /* Continue discovery. */
      }
    }
  throw new ChatError(503, `找不到项目外的 ${names[0]}，请预装到 Pi 的 bin 目录或 PATH`);
}

export async function prepareSearch(
  target: SearchTarget,
  tool: 'find' | 'grep',
  stop: AbortSignal,
) {
  stop.throwIfAborted();
  const backend = mxcBackend();
  if (
    !backend ||
    (backend === 'processcontainer' && (!windowsForegroundAvailable() || !process.env.SYSTEMROOT))
  )
    throw new ChatError(503, '当前主机不支持 MXC 隔离搜索');
  const scope = await target.prepare(stop);
  const binary = await searchBinary(tool, scope.project);
  await access(worker);
  const node = await realpath(process.execPath);
  const command = [node, worker]
    .map((path) =>
      backend === 'processcontainer' ? `"${path}"` : `'${path.replaceAll("'", "'\\''")}'`,
    )
    .join(' ');
  const request = offlineMxcRequest(
    backend,
    command,
    dirname(worker),
    {
      readonlyPaths: [node, worker, binary, scope.project],
      deniedPaths: scope.deniedPaths,
    },
    {
      PI_OFFLINE: '1',
      PI_PACKAGE_DIR: dirname(worker),
      PI_CODING_AGENT_DIR: dirname(worker),
      CW_SEARCH_BINARY: binary,
      ...(backend === 'processcontainer'
        ? { SYSTEMROOT: process.env.SYSTEMROOT, LOCALAPPDATA: dirname(worker) }
        : {}),
    },
  );
  if (backend === 'processcontainer') configureContainerUi(request);
  return { backend, request, scope } as const;
}

export async function sandboxSearch(
  target: SearchTarget,
  tool: 'find' | 'grep',
  args: FindToolInput | GrepToolInput,
  signal: AbortSignal,
  runtime?: SearchRuntime,
) {
  const deadline = AbortSignal.timeout(10000);
  const stop = AbortSignal.any([signal, deadline]);
  let killFailed = false;
  try {
    const { backend, request, scope } = await prepareSearch(target, tool, stop);
    const sdk = runtime ?? (await searchRuntime());
    if ((await inspectMxc(backend, request, sdk)).status !== 'detected')
      throw new ChatError(503, 'MXC 无法落实搜索隔离策略');
    stop.throwIfAborted();
    scope.verify();
    const child = await sdk.spawn(request);
    const kill = () => {
      try {
        child.kill();
      } catch {
        killFailed = true;
      }
    };
    stop.addEventListener('abort', kill, { once: true });
    try {
      const input = child.standardInput;
      const output = child.standardOutput;
      if (!input || !output) {
        kill();
        throw new ChatError(503, 'MXC 未提供搜索管道');
      }
      let text = '';
      output.setEncoding('utf8').on('data', (part: string) => {
        if (text.length <= 512 * 1024) text += part;
        if (text.length > 512 * 1024) kill();
      });
      const reading = finished(output, { cleanup: true });
      const writing = finished(input, { cleanup: true });
      if (stop.aborted) {
        kill();
        input.end();
      } else input.end(JSON.stringify({ root: target.root, tool, args, exclude: scope.exclude }));
      const [result] = await Promise.all([child.wait(), reading, writing]);
      stop.throwIfAborted();
      if (result.timedOut) throw new ChatError(504, 'MXC 搜索超时');
      if (result.exitCode === 2)
        throw new ChatError(400, `Pi ${tool} 搜索失败，请检查匹配表达式和目录访问权限`);
      if (result.exitCode !== 0 || text.length > 512 * 1024)
        throw new ChatError(503, 'MXC 搜索进程异常退出');
      const response = JSON.parse(text);
      if (typeof response.text !== 'string' || typeof response.truncated !== 'boolean')
        throw new Error();
      scope.verify();
      return {
        text: response.text as string,
        truncated: response.truncated as boolean,
        exclude: scope.exclude,
      };
    } finally {
      stop.removeEventListener('abort', kill);
      child.dispose();
    }
  } catch (error) {
    if (killFailed) throw new ChatError(503, 'MXC 未确认搜索进程停止');
    signal.throwIfAborted();
    if (deadline.aborted) throw new ChatError(504, 'MXC 搜索超时');
    if (error instanceof ChatError) throw error;
    throw new ChatError(503, '无法运行 MXC 隔离搜索，请检查构建和沙箱环境');
  }
}
