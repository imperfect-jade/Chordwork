import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { CommandResult } from '@chordwork/core';
import {
  ChatError,
  type CommandRequest,
  type PreparedCommand,
  type ProjectAccess,
} from '@chordwork/core';
import {
  createLocalBashOperations,
  createLocalPowerShellOperations,
  getPowerShellConfig,
  getShellConfig,
  SHELL_COMMAND_ENV_VAR,
} from '@earendil-works/pi-coding-agent';
import { identityFilter } from '../identity.js';
import { containsSecret } from '../sensitive.js';
import { observeArtifact } from '../storage/command-changes.js';
import { ProjectFiles } from '../storage/files.js';
import { localFolders } from '../storage/folders.js';
import { contains } from '../storage/paths.js';
import { observeChanges } from './changes.js';
import { queryGit } from './git.js';
import { editGitIndex } from './git-edit.js';
import { prepareGitOperation } from './git-version.js';
import { configureContainerUi, offlineMxcRequest, windowsForegroundAvailable } from './mxc.js';
import { hostPreviewProbe } from './preview.js';
import { runMxc, UnconfirmedExit } from './process.js';
import { windowsToolchain } from './toolchain.js';

import { reserveWriter, trackPreview } from './writers.js';

class ShellUnavailable extends ChatError {}

// Capture $? inside the block as in Pi, but defer exit until the formatter
// finishes. Windows PowerShell 5.1 otherwise discards buffered table rows.
const exitStatus = [
  ';',
  'if ($?) { $global:chordworkExitCode = 0 }',
  'elseif ($LASTEXITCODE) { $global:chordworkExitCode = $LASTEXITCODE }',
  'elseif (($LASTEXITCODE -eq 0) -and ($Error[0].FullyQualifiedErrorId -like "NativeCommandError*")) { $global:chordworkExitCode = 0 }',
  'else { $global:chordworkExitCode = 1 }',
].join('\n');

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

export function projectAccess(files: ProjectFiles): ProjectAccess {
  if (process.platform !== 'win32') return { files };
  if (!process.env.SYSTEMROOT)
    return { files, selectShell: async () => ({ notice: '缺少 Windows 系统目录，命令不可用' }) };

  const mxc = windowsForegroundAvailable();
  return {
    files,
    ...(mxc && {
      prepareGitOperation: (edit, signal) => prepareGitOperation(files, edit, signal),
      editGitIndex: (edit, signal) => editGitIndex(files, edit, signal),
      git: (query, signal) => queryGit(files, query, signal),
    }),
    async selectShell(mode, signal, host) {
      if (!host && !mxc) return { notice: 'Windows MXC 运行环境不可用' };
      const failures: string[] = [];
      for (const kind of ['bash', 'powershell'] as const) {
        if (mode !== 'auto' && mode !== kind) continue;
        const name = kind === 'bash' ? 'Git Bash' : 'Windows PowerShell';
        try {
          const chain = windowsToolchain(files.checkAvailable(), kind === 'bash');
          if (kind === 'bash' && !chain.launcher)
            throw new ShellUnavailable(503, '未找到完整可信的安装与运行库');
          if (contains(files.checkAvailable(), await realpath(tmpdir())))
            throw new ChatError(403, '系统临时目录位于项目内');
          if (host) {
            if (!chain.launcher) chain.bindExecutable(hostPowerShell());
          } else await checkShell(chain, signal);
          const commandTools: string[] = chain.tools.map((t) => t.name);
          if (chain.npmScript) commandTools.push('npm');
          return {
            kind,
            commandTools,
            backgroundCommands: !host,
            ...(failures.length && { notice: `${failures.join('；')}。本轮使用 ${name}` }),
            prepareCommand: (request, execution) =>
              prepareWindowsCommand(files, request, chain, {
                host: execution === 'full' || execution === 'escalated',
                writable: execution === 'workspace-write',
              }),
          };
        } catch (error) {
          signal.throwIfAborted();
          failures.push(
            `${name} 不可用（${error instanceof ChatError ? error.message : '隔离环境准备失败'}）`,
          );
          if (!(error instanceof ShellUnavailable)) break;
        }
      }
      return { notice: `${host ? '宿主' : '沙箱'}命令不可用，${failures.join('；')}` };
    },
  };
}

export function prepareWindowsCommand(
  files: ProjectFiles,
  input: CommandRequest,
  toolchain = windowsToolchain(files.checkAvailable()),
  { host = false, writable = false }: { host?: boolean; writable?: boolean } = {},
): PreparedCommand {
  const systemRoot = process.env.SYSTEMROOT;
  if ((!host && !windowsForegroundAvailable()) || !systemRoot)
    throw new ChatError(503, '当前主机缺少 Windows MXC 实时执行所需的运行环境');
  const { command } = input;
  if (!command.trim() || command.length > 8000 || command.includes('\0'))
    throw new ChatError(400, '命令为空或超出长度限制');
  const timeout = input.timeout;
  if (timeout !== undefined) {
    if (!Number.isSafeInteger(timeout * 1000) || !Number.isInteger(timeout) || timeout < 1)
      throw new ChatError(400, '命令时限需要正整数秒且能安全换算为毫秒');
    if (host && timeout * 1000 > 2147483647)
      throw new ChatError(400, 'Pi 宿主命令计时器最多支持 2147483 秒，请缩短时限或取消单条时限');
  }

  const scope = files.commandScope();
  if (input.artifact !== undefined && (!writable || host || !input.background || !input.artifact))
    throw new ChatError(403, '产物仅支持可写会话中的后台沙箱任务');
  const artifact = input.artifact ? files.artifactScope(input.artifact) : undefined;
  const outputDirectory = artifact?.full ?? (host || writable ? scope.cwd : undefined);
  for (const text of [command, scope.cwd, input.artifact ?? '']) {
    const visible = text.replaceAll('\r\n', '\n').replaceAll(/[\n\t]/g, '');
    if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(visible))
      throw new ChatError(400, '命令或目录含不可见控制字符，无法安全展示审批内容');
  }
  const powershell = host && !toolchain.launcher ? hostPowerShell() : powerShellPath(systemRoot);
  if (!toolchain.launcher) toolchain.bindExecutable(powershell);
  else if (!host && !toolchain.tools.some((tool) => tool.name === 'node'))
    throw new ShellUnavailable(503, '缺少容器启动所需的 Node');
  return {
    host,

    shell: toolchain.launcher
      ? { kind: 'bash', path: toolchain.launcher }
      : { kind: 'powershell', path: powershell },
    cwd: scope.cwd,
    toolchain: toolchain.tools,
    outputDirectory,
    artifact: input.artifact,
    async run({ signal, onData, onChanges, onStarted, onQueued, beforeStart, onReady }) {
      signal.throwIfAborted();
      const hostPreview = host && input.purpose === 'preview';
      const release = outputDirectory
        ? await reserveWriter(outputDirectory, signal, onQueued, hostPreview)
        : undefined;
      let unknown = false;
      let endPreview: (() => void) | undefined;
      try {
        signal.throwIfAborted();
        const base = await realpath(tmpdir());
        if (contains(scope.cwd, base))
          throw new ChatError(403, '系统临时目录位于项目内，无法为命令创建独立临时空间');
        const scratch = await mkdtemp(join(base, 'chordwork-command-'));
        try {
          const mask = identityFilter(scope.cwd, scratch);
          const emit = (text: string) => onData(mask(text));
          const finish =
            onChanges && outputDirectory && !hostPreview
              ? await observeChanges(files, artifact?.directory ?? '', signal)
              : undefined;
          let tracker: ReturnType<typeof observeArtifact> | undefined;
          try {
            function verify() {
              signal.throwIfAborted();
              toolchain.verify();
              scope.verify();
              artifact?.verify();
              beforeStart?.();
              if (input.purpose === 'preview') endPreview = trackPreview(scope.cwd);
              if (artifact) tracker = observeArtifact(artifact.directory, artifact.full);
            }
            let result: CommandResult;
            if (host) {
              verify();
              onStarted?.();
              const probe = hostPreview && onReady ? hostPreviewProbe(signal, onReady) : undefined;
              const start = () =>
                runHost(
                  toolchain.launcher,
                  powershell,
                  command,
                  scope.cwd,
                  timeout,
                  signal,
                  (text) => {
                    const filtered = mask(text);
                    onData(filtered);
                    probe?.output(filtered);
                  },
                );
              result = await (probe ? probe.run(start) : start());
            } else {
              const launch = toolchain.launcher
                ? bashLaunch(toolchain.launcher, command)
                : { line: powerShellLaunch(powershell, command, toolchain), env: {} };
              const deniedPaths = await scope.deniedPaths(signal);
              signal.throwIfAborted();
              const request = offlineMxcRequest(
                'processcontainer',
                launch.line,
                scope.cwd,
                {
                  readonlyPaths: [
                    ...(writable ? scope.metadata : []),
                    ...(!writable || artifact ? [scope.cwd] : []),
                    ...toolchain.readonlyPaths,
                  ],
                  readwritePaths: [scratch, ...(outputDirectory ? [outputDirectory] : [])],
                  deniedPaths,
                },
                {
                  SYSTEMROOT: systemRoot,
                  LOCALAPPDATA: scratch,
                  TEMP: scratch,
                  TMP: scratch,
                  ...toolchain.prepareEnvironment(systemRoot, scratch),
                  TMPDIR: scratch,
                  ...launch.env,
                },
              );
              configureContainerUi(request, toolchain.enumeratePaths);
              // offlineMxcRequest also serves short probes. Shell lifetimes are independent.
              if (timeout === undefined) delete request.timeoutMs;
              else request.timeoutMs = timeout * 1000;
              const publish = (stream: AsyncIterable<string>) => publishOutput(stream, emit);
              result = await runMxc({
                request,
                signal,
                verify,
                onStarted,
                stdout: publish,
                stderr: publish,
              });
            }
            const changes = await finish?.();
            if (changes) onChanges?.(changes);
            if (artifact && input.artifact && result.state === 'exited' && result.exitCode === 0) {
              try {
                const version = files.artifactVersion(input.artifact);
                if (
                  version &&
                  version !== artifact.original &&
                  artifact.unchangedDirectory() &&
                  !tracker?.touched(input.artifact)
                )
                  result.artifactVersion = version;
              } catch {
                // Preserve the actual process exit when output cannot be verified.
              }
            }
            return result;
          } catch (error) {
            if (error instanceof UnconfirmedExit) unknown = true;
            if (error instanceof ChatError) throw new ChatError(error.status, mask(error.message));
            throw error;
          } finally {
            tracker?.close();
          }
        } finally {
          if (dirname(scratch) === base) await rm(scratch, { recursive: true, force: true });
        }
      } finally {
        if (!unknown) endPreview?.();
        release?.(unknown);
      }
    },
  };
}

function powerShellPath(systemRoot: string) {
  return join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}
function powerShellLaunch(
  powershell: string,
  command: string,
  toolchain: ReturnType<typeof windowsToolchain>,
) {
  const body = command.endsWith('`') ? command : `${command}\n${exitStatus}`;
  const payload = Buffer.from(body, 'utf16le').toString('base64');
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
    ...(toolchain.tools.some((tool) => tool.name === 'npm.cmd') ? ['Set-Alias npm npm.cmd'] : []),
    `& ([ScriptBlock]::Create([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${payload}')))) | Out-String -Stream -Width 4096`,
    'if (!$? -and $null -eq $global:chordworkExitCode) { exit 1 }',
    'exit $global:chordworkExitCode',
  ].join('; ');
  return `"${powershell}" -NoLogo -NoProfile -NonInteractive -Command "${script}"`;
}

// Only trusted installation data and Pi's constant argv enter the bootstrap.
// MXC redirects TEMP per container, so create it inside the same process tree.
function bashLaunch(path: string, command: string) {
  const config = getShellConfig(path);
  if (config.commandTransport !== 'env' || config.shell !== path)
    throw new ShellUnavailable(503, 'Pi Bash 参数不兼容');
  const configData = Buffer.from(
    JSON.stringify([path, ['--noprofile', '--norc', ...config.args]]),
  ).toString('base64');
  const source = [
    "const fs=require('node:fs'),p=require('node:path'),tmp=require('node:os').tmpdir()",
    'const relative=p.relative(process.env.TMPDIR,tmp)',
    "if(p.isAbsolute(relative)||relative.split(p.sep)[0]==='..')throw Error('Invalid MXC temporary directory')",
    'fs.mkdirSync(tmp,{recursive:true})',
    `const [path,args]=JSON.parse(Buffer.from('${configData}','base64').toString())`,
    "const child=require('node:child_process').spawnSync(path,args,{stdio:'inherit'})",
    'if(child.error)throw child.error',
    'process.exitCode=child.status??1',
  ].join(';');
  return {
    line: `"${process.execPath}" -e "${source}"`,
    env: { [SHELL_COMMAND_ENV_VAR]: command },
  };
}

// At most one successful installation per Shell. Never cache project permissions.
const verified = new Map<string, string>();
export async function checkShell(chain: ReturnType<typeof windowsToolchain>, signal: AbortSignal) {
  signal.throwIfAborted();
  const base = await realpath(tmpdir());
  const systemRoot = process.env.SYSTEMROOT;
  if (!systemRoot) throw new ChatError(503, '缺少 Windows 系统目录');
  const kind = chain.launcher ? 'bash' : 'powershell';
  if (!chain.launcher) chain.bindExecutable(powerShellPath(systemRoot));
  const key = JSON.stringify([base, systemRoot, chain.fingerprint()]);
  if (verified.get(kind) === key) return;
  verified.delete(kind);
  const root = await mkdtemp(join(base, 'chordwork-shell-'));
  try {
    const files = new ProjectFiles(localFolders.bind(root, false, []), ':memory:');
    const command = chain.launcher
      ? "printf '%s' '验证' | cat > /tmp/check && cat /tmp/check && exit 37"
      : "'验证' | Set-Content (Join-Path $env:TEMP check); Get-Content (Join-Path $env:TEMP check); exit 37";
    let output = '';
    const result = await prepareWindowsCommand(files, { command, timeout: 10 }, chain).run({
      signal,
      onData: (text) => {
        output += text;
      },
    });
    signal.throwIfAborted();
    if (result.state !== 'exited' || result.exitCode !== 37 || output.trim() !== '验证')
      throw new ShellUnavailable(
        503,
        `命令、管道或临时目录检查失败（${result.state === 'exited' ? result.exitCode : result.state}）`,
      );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  verified.set(kind, key);
}

function hostPowerShell() {
  const path = getPowerShellConfig().shell;
  const trusted = [
    powerShellPath(process.env.SYSTEMROOT ?? ''),
    join(process.env.ProgramFiles ?? '', 'PowerShell', '7', 'pwsh.exe'),
  ];
  const apps = process.env.ProgramFiles && join(process.env.ProgramFiles, 'WindowsApps');
  if (
    !(apps && contains(apps, path)) &&
    !trusted.some((p) => p.toLowerCase() === path.toLowerCase())
  )
    throw new ChatError(503, '无法验证宿主 PowerShell 来源');
  return path;
}

async function runHost(
  bash: string | undefined,
  powershell: string,
  command: string,
  cwd: string,
  timeout: number | undefined,
  signal: AbortSignal,
  onData: (s: string) => void,
): Promise<CommandResult> {
  if (!bash && hostPowerShell() !== powershell) throw new ChatError(409, '宿主解释器已变化');
  const operations = bash
    ? createLocalBashOperations({ shellPath: bash })
    : createLocalPowerShellOperations();
  const output = new PassThrough();
  output.setEncoding('utf8');
  const drained = publishOutput(output, onData);
  // Do not inherit the service's API credentials or Pi session variables.
  const env: Record<string, string> = {};
  for (const name of [
    'PATH',
    'PATHEXT',
    'SystemRoot',
    'ComSpec',
    'TEMP',
    'TMP',
    'USERPROFILE',
    'HOME',
    'LOCALAPPDATA',
    'APPDATA',
    'ProgramFiles',
    'ProgramFiles(x86)',
    'ProgramData',
    'HOMEDRIVE',
    'HOMEPATH',
    'USERNAME',
  ]) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  try {
    const { exitCode } = await operations.exec(command, cwd, {
      signal,
      ...(timeout !== undefined && { timeout }),
      env,
      onData: (data) => {
        output.write(data);
      },
    });
    if (exitCode === null) throw new ChatError(503, '宿主命令未返回退出码');
    return { state: 'exited', exitCode };
  } catch (error) {
    if (signal.aborted) return { state: 'cancelled' };
    if (error instanceof Error && error.message === `timeout:${timeout}`)
      return { state: 'timed-out' };
    if (error instanceof ChatError) throw error;
    throw new ChatError(503, '宿主命令执行失败');
  } finally {
    output.end();
    await drained;
  }
}
