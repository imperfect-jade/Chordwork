import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { delimiter, extname, isAbsolute, join } from 'node:path';
import type { HostInfo } from '@chordwork/core';
import { PI_AI_VERSION } from '@earendil-works/pi-ai';

type Tool = HostInfo['harnesses'][number];
const commands = [
  ['Codex', 'codex'],
  ['Claude Code', 'claude'],
  ['DeepSeek Harness', 'dsh'],
  ['Antigravity', 'agy'],
] as const;
function find(command: string) {
  const override = process.env[`CHORDWORK_${command.toUpperCase()}_PATH`];
  const names =
    process.platform === 'win32'
      ? [`${command}.exe`, `${command}.cmd`, `${command}.bat`]
      : [command];
  const candidates = override
    ? [override]
    : (process.env.PATH ?? '')
        .split(delimiter)
        .filter((p) => isAbsolute(p))
        .flatMap((dir) => names.map((name) => join(dir, name)));
  for (const file of candidates) {
    if (!isAbsolute(file)) continue;
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch {
      /* Not installed in this directory. */
    }
  }
  return null;
}

// Only the host selects executables and arguments. Do not pass Chordwork or provider API secrets.
function run(path: string, args: string[]) {
  const env: NodeJS.ProcessEnv = {};
  for (const name of [
    'PATH',
    'HOME',
    'USERPROFILE',
    'SYSTEMROOT',
    'LOCALAPPDATA',
    'APPDATA',
    'TEMP',
    'TMP',
    'LANG',
    'CODEX_HOME',
    'CLAUDE_CONFIG_DIR',
    'XDG_CONFIG_HOME',
    'XDG_RUNTIME_DIR',
    'DBUS_SESSION_BUS_ADDRESS',
  ])
    env[name] = process.env[name];
  return new Promise<{ output: string; ok: boolean }>((resolve) => {
    const child = execFile(
      path,
      args,
      { env, cwd: homedir(), timeout: 3500, maxBuffer: 32768, windowsHide: true, shell: false },
      (err, stdout, stderr) => {
        resolve({ output: `${stdout}\n${stderr}`.trim(), ok: !err });
      },
    );
    child.stdin?.end();
  });
}

function loginStatus(command: string, result: { ok: boolean; output: string }): Tool['login'] {
  if (command === 'codex') {
    if (/not logged in/i.test(result.output)) return 'signed-out';
    if (result.ok && /logged in using an api key|logged in with api key/i.test(result.output))
      return 'api-key';
    if (result.ok && /logged in (using|with) chatgpt/i.test(result.output)) return 'signed-in';
  }
  if (command === 'claude') {
    try {
      const data = JSON.parse(result.output);
      if (data.loggedIn === false) return 'signed-out';
      if (result.ok && data.loggedIn === true) {
        if (/api.?key/i.test(data.authMethod)) return 'api-key';
        if (/claude.ai|oauth/i.test(data.authMethod)) return 'signed-in';
      }
    } catch {
      /* Unknown CLI output is never included in the response. */
    }
  }
  return 'unknown';
}

export async function inspectHost(refresh: boolean, host = { find, run }): Promise<HostInfo> {
  const tools = await Promise.all(
    commands.map(async ([name, command]): Promise<Tool> => {
      const path = host.find(command);
      const info: Tool = { name, path, version: null, login: 'unchecked' };
      if (!refresh || !path) return info;
      info.login = 'unknown';
      if (process.platform === 'win32' && extname(path).toLowerCase() !== '.exe') return info;
      const result = await host.run(path, ['--version']);
      if (result.ok) info.version = result.output.match(/\b\d+\.\d+\.\d+\b/)?.[0] ?? null;
      if (command === 'codex' || command === 'claude') {
        const args = command === 'codex' ? ['login', 'status'] : ['auth', 'status'];
        info.login = loginStatus(command, await host.run(path, args));
      }
      return info;
    }),
  );
  return {
    host: hostname(),
    platform: process.platform,
    checkedAt: refresh ? Date.now() : null,
    harnesses: [{ name: 'Pi', version: PI_AI_VERSION, path: null, login: 'builtin' }, ...tools],
  };
}
