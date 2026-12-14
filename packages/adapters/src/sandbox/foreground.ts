import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { ChatError, type CommandRequest, type PreparedCommand } from '@chordwork/core';
import { containsSecret } from '../sensitive.js';
import type { ProjectFiles } from '../storage/files.js';
import { configureContainerUi, inspectMxc, offlineMxcRequest } from './mxc.js';

export function windowsForegroundAvailable() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  return (
    process.platform === 'win32' &&
    ((major === 24 && (minor ?? 0) >= 21) ||
      (major === 26 && (minor ?? 0) >= 8) ||
      (major ?? 0) > 26)
  );
}

const writing = new Set<string>();

// The event stream, SQLite history and Pi must only receive checked output.
// Drain a blocked stream to EOF so the child cannot stall on a full pipe.
async function publishOutput(stream: AsyncIterable<string>, onData: (text: string) => void) {
  let pending = '';
  let hidden = false;
  async function publish(text: string) {
    if (text.length > 65536) {
      hidden = true;
      onData('［输出行过长，已隐藏此流的后续输出］\n');
      return;
    }
    try {
      hidden = await containsSecret(text);
    } catch {
      hidden = true;
      onData('［敏感信息检查失败，已隐藏此流的后续输出］\n');
      return;
    }
    onData(hidden ? '［检测到疑似凭据，已隐藏此流的后续输出］\n' : text);
  }
  for await (const chunk of stream) {
    if (hidden) continue;
    pending += chunk;
    const end = pending.lastIndexOf('\n') + 1;
    if (end) {
      await publish(pending.slice(0, end));
      pending = pending.slice(end);
    }
    if (!hidden && pending.length > 65536) await publish(pending);
  }
  if (!hidden && pending) await publish(pending);
}

export function prepareWindowsCommand(files: ProjectFiles, input: CommandRequest): PreparedCommand {
  const systemRoot = process.env.SYSTEMROOT;
  if (!windowsForegroundAvailable() || !systemRoot)
    throw new ChatError(503, '当前主机缺少 Windows MXC 实时执行所需的运行环境');
  const { command } = input;
  if (!command.trim() || command.length > 8000 || command.includes('\0'))
    throw new ChatError(400, 'PowerShell 命令为空或超出长度限制');
  const timeout = input.timeout ?? 30;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 60)
    throw new ChatError(400, 'PowerShell 前台命令时限需在 1 到 60 秒之间');

  const scope = files.commandScope(input.outputDirectory);
  for (const text of [command, scope.cwd, scope.outputDirectory ?? '']) {
    const visible = text.replaceAll('\r\n', '\n').replaceAll(/[\n\t]/g, '');
    if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(visible))
      throw new ChatError(400, '命令或目录含不可见控制字符，无法安全展示审批内容');
  }
  const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return {
    cwd: scope.cwd,
    outputDirectory: scope.outputDirectory,
    async run({ signal, onData }) {
      signal.throwIfAborted();
      // Two commands may inspect a project, but writes through the same project serialize.
      const key = scope.cwd.toLowerCase();
      if (scope.outputDirectory && writing.has(key))
        throw new ChatError(409, '此项目已有命令正在写入构建产物');
      if (scope.outputDirectory) writing.add(key);
      try {
        const base = await realpath(tmpdir());
        const tempFromProject = relative(scope.cwd, base);
        if (
          !isAbsolute(tempFromProject) &&
          tempFromProject !== '..' &&
          !tempFromProject.startsWith(`..${sep}`)
        )
          throw new ChatError(403, '系统临时目录位于项目内，无法为命令创建独立临时空间');
        const scratch = await mkdtemp(join(base, 'chordwork-command-'));
        try {
          const payload = Buffer.from(command, 'utf16le').toString('base64');
          const script = [
            '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
            '$OutputEncoding = [Console]::OutputEncoding',
            // Windows PowerShell 5.1 treats file encoding separately from
            // console encoding. Defaults apply only to this foreground process.
            "$PSDefaultParameterValues['Get-Content:Encoding'] = 'utf8'",
            "$PSDefaultParameterValues['Set-Content:Encoding'] = 'utf8'",
            "$PSDefaultParameterValues['Add-Content:Encoding'] = 'utf8'",
            "$PSDefaultParameterValues['Out-File:Encoding'] = 'utf8'",
            "$ProgressPreference = 'SilentlyContinue'",
            `& ([ScriptBlock]::Create([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${payload}'))))`,
            'if ($?) { exit 0 }',
            'if ($LASTEXITCODE) { exit $LASTEXITCODE }',
            'exit 1',
          ].join('; ');
          const deniedPaths = await scope.deniedPaths(signal);
          signal.throwIfAborted();
          const request = offlineMxcRequest(
            'processcontainer',
            `"${powershell}" -NoLogo -NoProfile -NonInteractive -Command "${script}"`,
            scope.cwd,
            {
              readonlyPaths: [scope.cwd, powershell],
              readwritePaths: [scratch, ...(scope.outputDirectory ? [scope.outputDirectory] : [])],
              deniedPaths,
            },
            {
              SYSTEMROOT: systemRoot,
              LOCALAPPDATA: scratch,
              TEMP: scratch,
              TMP: scratch,
              PATH: join(systemRoot, 'System32'),
            },
          );
          configureContainerUi(request);
          request.timeoutMs = timeout * 1000;
          const sdk = await import('@microsoft/mxc-sdk/v1');
          if ((await inspectMxc('processcontainer', request, sdk)).status !== 'detected')
            throw new ChatError(503, 'MXC 无法落实这条命令所需的隔离策略');
          signal.throwIfAborted();
          scope.verify();
          const child = await sdk.spawn(request).catch(() => {
            throw new ChatError(503, 'MXC 无法启动 PowerShell');
          });
          let terminationFailed = false;
          function cancel() {
            try {
              child.kill();
            } catch {
              terminationFailed = true;
            }
          }
          signal.addEventListener('abort', cancel, { once: true });
          try {
            const streams = [child.standardOutput, child.standardError].filter((s) => s !== null);
            const output = streams.map((stream) =>
              publishOutput(stream.setEncoding('utf8'), onData),
            );
            if (signal.aborted) cancel();
            const [result] = await Promise.all([child.wait(), ...output]);
            if (terminationFailed) throw new ChatError(503, 'MXC 报告终止请求失败');
            if (signal.aborted) return { state: 'cancelled' };
            if (result.timedOut) return { state: 'timed-out' };
            return { state: 'exited', exitCode: result.exitCode };
          } finally {
            signal.removeEventListener('abort', cancel);
            child.dispose();
          }
        } finally {
          if (dirname(scratch) === base) await rm(scratch, { recursive: true, force: true });
        }
      } finally {
        if (scope.outputDirectory) writing.delete(key);
      }
    },
  };
}
