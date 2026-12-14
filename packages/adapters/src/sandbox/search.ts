import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ChatError, type SearchTarget } from '@chordwork/core';
import {
  type FindToolInput,
  type GrepToolInput,
  getAgentDir,
} from '@earendil-works/pi-coding-agent';
import {
  configureContainerUi,
  mxcBackend,
  offlineMxcRequest,
  windowsForegroundAvailable,
} from './mxc.js';
import { type MxcRuntime, runMxc } from './process.js';

const worker = fileURLToPath(new URL('./search-bundle.mjs', import.meta.url));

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
  return { request, scope };
}

export async function sandboxSearch(
  target: SearchTarget,
  tool: 'find' | 'grep',
  args: FindToolInput | GrepToolInput,
  signal: AbortSignal,
  runtime?: MxcRuntime,
) {
  const deadline = AbortSignal.timeout(10000);
  const stop = AbortSignal.any([signal, deadline]);
  try {
    const { request, scope } = await prepareSearch(target, tool, stop);
    let text = '';
    const result = await runMxc(
      {
        request,
        signal: stop,
        verify: scope.verify,
        stdin: JSON.stringify({ root: target.root, tool, args, exclude: scope.exclude }),
        async stdout(stream) {
          for await (const part of stream) {
            if (text.length + part.length > 512 * 1024)
              throw new Error('Oversized search response');
            text += part;
          }
        },
      },
      runtime,
    );
    stop.throwIfAborted();
    if (result.state !== 'exited') throw new ChatError(504, 'MXC 搜索超时');
    if (result.exitCode === 2)
      throw new ChatError(400, `Pi ${tool} 搜索失败，请检查匹配表达式和目录访问权限`);
    if (result.exitCode !== 0) throw new ChatError(503, 'MXC 搜索进程异常退出');
    const response = JSON.parse(text);
    if (typeof response.text !== 'string' || typeof response.truncated !== 'boolean')
      throw new Error();
    scope.verify();
    return {
      text: response.text as string,
      truncated: response.truncated as boolean,
      exclude: scope.exclude,
    };
  } catch (error) {
    if (error instanceof ChatError) throw error;
    signal.throwIfAborted();
    if (deadline.aborted) throw new ChatError(504, 'MXC 搜索超时');
    throw new ChatError(503, '无法运行 MXC 隔离搜索，请检查构建和沙箱环境');
  }
}
