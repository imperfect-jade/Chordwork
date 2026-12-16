import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  ChatError,
  type CommandRequest,
  type PreparedCommand,
  type ProjectAccess,
} from '@chordwork/core';
import { getShellConfig, SHELL_COMMAND_ENV_VAR } from '@earendil-works/pi-coding-agent';
import { containsSecret } from '../sensitive.js';
import { trackOutput } from '../storage/command-changes.js';
import { ProjectFiles } from '../storage/files.js';
import { localFolders } from '../storage/folders.js';
import { contains } from '../storage/paths.js';
import { queryGit } from './git.js';
import { editGitIndex } from './git-edit.js';
import { prepareGitOperation } from './git-version.js';
import { configureContainerUi, offlineMxcRequest, windowsForegroundAvailable } from './mxc.js';
import { runMxc } from './process.js';
import { windowsToolchain } from './toolchain.js';

const writing = new Set<string>();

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
  if (!windowsForegroundAvailable() || !process.env.SYSTEMROOT) return { files };
  const toolchain = windowsToolchain(files.checkAvailable());
  return {
    files,
    prepareGitOperation: (edit, signal) => prepareGitOperation(files, edit, signal),
    editGitIndex: (edit, signal) => editGitIndex(files, edit, signal),
    git: (query, signal) => queryGit(files, query, signal),
    commandTools: toolchain.tools.map((tool) => tool.name),
    prepareCommand: (request) => prepareWindowsCommand(files, request, toolchain),
  };
}

export function prepareWindowsCommand(
  files: ProjectFiles,
  input: CommandRequest,
  toolchain = windowsToolchain(files.checkAvailable()),
): PreparedCommand {
  const systemRoot = process.env.SYSTEMROOT;
  if (!windowsForegroundAvailable() || !systemRoot)
    throw new ChatError(503, '当前主机缺少 Windows MXC 实时执行所需的运行环境');
  const { command } = input;
  if (!command.trim() || command.length > 8000 || command.includes('\0'))
    throw new ChatError(400, '命令为空或超出长度限制');
  const timeout = input.timeout ?? 30;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 60)
    throw new ChatError(400, '前台命令时限需在 1 到 60 秒之间');

  const scope = files.commandScope(input.outputDirectory);
  for (const text of [command, scope.cwd, scope.outputDirectory ?? '']) {
    const visible = text.replaceAll('\r\n', '\n').replaceAll(/[\n\t]/g, '');
    if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(visible))
      throw new ChatError(400, '命令或目录含不可见控制字符，无法安全展示审批内容');
  }
  const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (!toolchain.launcher) toolchain.bindExecutable(powershell);
  else if (!toolchain.tools.some((tool) => tool.name === 'node'))
    throw new ChatError(503, '缺少容器启动所需的 Node');
  return {
    cwd: scope.cwd,
    toolchain: toolchain.tools,
    outputDirectory: scope.outputDirectory,
    async run({ signal, onData, onChanges }) {
      signal.throwIfAborted();
      // Two commands may inspect a project, but writes through the same project serialize.
      const key = scope.cwd.toLowerCase();
      if (scope.outputDirectory && writing.has(key))
        throw new ChatError(409, '此项目已有命令正在写入构建产物');
      if (scope.outputDirectory) writing.add(key);
      try {
        const base = await realpath(tmpdir());
        if (contains(scope.cwd, base))
          throw new ChatError(403, '系统临时目录位于项目内，无法为命令创建独立临时空间');
        const scratch = await mkdtemp(join(base, 'chordwork-command-'));
        try {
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
              readonlyPaths: [scope.cwd, ...toolchain.readonlyPaths],
              readwritePaths: [scratch, ...(scope.outputDirectory ? [scope.outputDirectory] : [])],
              deniedPaths,
            },
            {
              SYSTEMROOT: systemRoot,
              LOCALAPPDATA: scratch,
              TEMP: scratch,
              TMP: scratch,
              ...toolchain.environment(systemRoot, scratch),
              TMPDIR: scratch,
              ...launch.env,
            },
          );
          configureContainerUi(request, toolchain.enumeratePaths);
          request.timeoutMs = timeout * 1000;
          const publish = (stream: AsyncIterable<string>) => publishOutput(stream, onData);
          let tracker: ReturnType<typeof trackOutput> | undefined;
          try {
            const result = await runMxc({
              request,
              signal,
              verify() {
                toolchain.verify();
                scope.verify();
                if (onChanges && input.outputDirectory && scope.outputDirectory)
                  tracker = trackOutput(
                    files,
                    input.outputDirectory,
                    scope.outputDirectory,
                    scope.createsOutputDirectory,
                  );
              },
              stdout: publish,
              stderr: publish,
            });
            const changes = await tracker?.finish();
            if (changes) onChanges?.(changes);
            return result;
          } finally {
            tracker?.close();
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
    throw new ChatError(503, 'Pi Bash 参数不兼容');
  const source = `
 const fs=require('node:fs'),p=require('node:path'),tmp=require('node:os').tmpdir();
 const relative=p.relative(process.env.TMPDIR,tmp);
 if(p.isAbsolute(relative)||relative.split(p.sep)[0]==='..')throw Error('Invalid MXC temporary directory');
 fs.mkdirSync(tmp,{recursive:true});
 const child=require('node:child_process').spawnSync(${JSON.stringify(path)},${JSON.stringify(['--noprofile', '--norc', ...config.args])},{stdio:'inherit'});
 if(child.error)throw child.error;
 process.exitCode=child.status??1;`;
  const encoded = Buffer.from(source).toString('base64');
  return {
    line: `"${process.execPath}" -e "eval(Buffer.from('${encoded}','base64').toString())"`,
    env: { [SHELL_COMMAND_ENV_VAR]: command },
  };
}

export async function checkShell(chain: ReturnType<typeof windowsToolchain>, signal: AbortSignal) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'chordwork-shell-'));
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
      throw new ChatError(
        503,
        `命令、管道或临时目录检查失败（${result.state === 'exited' ? result.exitCode : result.state}）`,
      );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
