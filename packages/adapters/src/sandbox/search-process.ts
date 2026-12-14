import { spawnSync as check, type SpawnOptions, spawn as start } from 'node:child_process';
import { basename } from 'node:path';

// Build-time binding private to the single-use MXC worker. No runtime patches.
const executable = process.env.CW_SEARCH_BINARY ?? '';
const name = basename(executable).replace(/\.exe$/i, '');
export const exclusions: string[] = [];

// Pi checks PATH candidates with --version. Never resolve commands from a
// project, including Windows' implicit current-directory lookup.
export function spawnSync(command: string, args: string[]) {
  if (command !== name || args.length !== 1 || args[0] !== '--version')
    return { error: new Error('Unavailable') };
  return check(executable, args, { stdio: 'ignore' });
}

export function spawn(command: string, args: string[], options: SpawnOptions) {
  if (command !== name || args.at(-3) !== '--') throw new Error('Unexpected search invocation');
  // rg exits 2 on access denied, which discards unrelated matches in Pi.
  // Add literal exclusions after any caller glob. MXC enforces the boundary.
  if (name === 'rg' && exclusions.length) {
    const flags = exclusions.map((path) => `--glob=!/${path.replace(/[\\*?[\]{}]/g, '\\$&')}`);
    args.splice(-3, 0, ...flags);
  }
  return start(executable, args, { ...options, shell: false });
}
