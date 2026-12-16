import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { basename, delimiter, dirname, join } from 'node:path';
import { ChatError, type PreparedCommand } from '@chordwork/core';
import { contains } from '../storage/paths.js';

function identity(path: string, directory: boolean) {
  try {
    const stat = lstatSync(path, { bigint: true });
    if ((directory ? stat.isDirectory() : stat.isFile()) && realpathSync.native(path) === path)
      return [stat.dev, stat.ino, stat.size, stat.mtimeNs].join(':');
  } catch {
    // An absent or inaccessible installation is not a command capability.
  }
}

// Resolve the service runtime and Git for Windows without executing any host probes.
export function windowsToolchain(project: string) {
  const paths = new Map<string, { directory: boolean; stamp: string }>();
  const bins = new Set<string>();
  const tools: NonNullable<PreparedCommand['toolchain']> = [];
  function outsideProject(bin: string) {
    return (
      /^[a-z]:\\/i.test(bin) &&
      !/[;\p{Cc}\p{Cf}]/u.test(bin) &&
      dirname(bin) !== bin &&
      bin.toLowerCase() !== process.env.USERPROFILE?.toLowerCase() &&
      !contains(project, bin) &&
      !contains(bin, project)
    );
  }
  function grant(files: string[], directory?: string) {
    const group = new Map<string, { directory: boolean; stamp: string }>();
    if (directory) files.push(directory);
    for (const path of files) {
      const stamp = identity(path, path === directory);
      if (!stamp) return false;
      group.set(path, { directory: path === directory, stamp });
    }
    for (const [path, info] of group) paths.set(path, info);
    return true;
  }
  const node = process.execPath;
  if (
    basename(node).toLowerCase() === 'node.exe' &&
    outsideProject(dirname(node)) &&
    grant([node])
  ) {
    const bin = dirname(node);
    bins.add(bin);
    tools.push({ name: 'node', path: node });
    const npm = join(bin, 'node_modules', 'npm');
    const path = join(bin, 'npm.cmd');
    if (grant([path, join(npm, 'bin', 'npm-cli.js'), join(npm, 'bin', 'npm-prefix.js')], npm))
      tools.push({ name: 'npm.cmd', path });
  }
  for (const entry of (process.env.PATH ?? '').split(delimiter)) {
    if (
      !/^(cmd|bin)$/i.test(basename(entry)) ||
      !outsideProject(entry) ||
      !identity(join(entry, 'git.exe'), false)
    )
      continue;
    const bin = ['mingw64', 'ucrt64']
      .map((layout) => join(dirname(entry), layout, 'bin'))
      .find(
        (dir) =>
          outsideProject(dir) && identity(dir, true) && identity(join(dir, 'git.exe'), false),
      );
    if (!bin) continue;
    const path = join(bin, 'git.exe');
    // Grant the native binary and runtime libraries, leaving credential helpers out.
    let libraries: string[];
    try {
      libraries = readdirSync(bin)
        .filter((name) => /^(lib[\w+.-]+|zlib\d*)\.dll$/i.test(name))
        .map((name) => join(bin, name));
    } catch {
      continue;
    }
    if (!grant([path, ...libraries])) continue;
    bins.add(bin);
    tools.push({ name: 'git', path });
    break;
  }
  return {
    tools,
    enumeratePaths: [...bins],
    readonlyPaths: [...paths.keys()],
    verify() {
      for (const [path, expected] of paths) {
        if (identity(path, expected.directory) !== expected.stamp)
          throw new ChatError(409, '开发工具已变化，请重新申请命令');
      }
    },
    environment(systemRoot: string, scratch: string) {
      const system = join(systemRoot, 'System32');
      return {
        PATH: [system, ...bins].join(delimiter),
        PATHEXT: '.COM;.EXE;.BAT;.CMD',
        ComSpec: join(system, 'cmd.exe'),
        HOME: scratch,
        USERPROFILE: scratch,
        APPDATA: scratch,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: join(scratch, 'gitconfig'),
        GIT_TERMINAL_PROMPT: '0',
        GIT_OPTIONAL_LOCKS: '0',
        npm_config_cache: join(scratch, 'npm-cache'),
        npm_config_userconfig: join(scratch, 'npmrc'),
        npm_config_globalconfig: join(scratch, 'npmrc-global'),
        npm_config_offline: 'true',
        npm_config_update_notifier: 'false',
      };
    },
  };
}
