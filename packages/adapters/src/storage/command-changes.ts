import { isAbsolute, relative, sep } from 'node:path';
import type { CommandChanges } from '@chordwork/core';
import { containsSecret } from '../sensitive.js';
import type { ProjectFiles } from './files.js';

// Other Chordwork writers can modify this folder during a command. Do not
// attribute their writes to the command, including writes from nested projects.
const observers = new Set<{
  directory: string;
  overlap: boolean;
  observe(absolute: string): void;
}>();

function childPath(directory: string, absolute: string) {
  const child = relative(directory, absolute);
  if (!isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`)) return child;
}

export function noteFileWrite(absolute: string) {
  for (const observer of observers) observer.observe(absolute);
}

function capture(files: ProjectFiles, path: string) {
  try {
    return files.outputSnapshot(path);
  } catch {
    // A snapshot failure must never cause the command to be replayed.
    return undefined;
  }
}

export function trackOutput(files: ProjectFiles, path: string, directory: string) {
  const before = capture(files, path);
  const touched = new Set<string>();
  const observer = {
    directory,
    overlap: false,
    observe(absolute: string) {
      const child = childPath(directory, absolute);
      if (child) touched.add(`${path}/${child.split(sep).join('/')}`);
    },
  };
  // Even a command without a usable baseline can write into another project's scope.
  for (const active of observers) {
    if (
      childPath(active.directory, directory) !== undefined ||
      childPath(directory, active.directory) !== undefined
    ) {
      active.overlap = true;
      observer.overlap = true;
    }
  }
  observers.add(observer);
  return {
    close: () => observers.delete(observer),
    async finish(): Promise<CommandChanges | undefined> {
      if (!before || observer.overlap) return;
      const after = capture(files, path);
      if (!after) return;
      for (const [name, original] of before.directories) {
        if (after.directories.has(name) && after.directories.get(name) !== original) return;
      }
      // Directories themselves never have a file edit that can restore them.
      const partial =
        before.directories.size !== after.directories.size ||
        [...before.directories.keys()].some((name) => !after.directories.has(name));
      const result: CommandChanges = { partial, files: [] };
      for (const name of new Set([...before.entries.keys(), ...after.entries.keys()])) {
        const previous = before.entries.get(name);
        const current = after.entries.get(name);
        if (
          previous === null ||
          current === null ||
          before.directories.has(name) ||
          after.directories.has(name)
        ) {
          result.partial = true;
          continue;
        }
        if (previous?.version === current?.version) continue;
        try {
          if (
            touched.has(name) ||
            /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name) ||
            (await containsSecret(name)) ||
            (await containsSecret(previous?.text ?? '')) ||
            (await containsSecret(current?.text ?? ''))
          ) {
            result.partial = true;
            continue;
          }
        } catch {
          result.partial = true;
          continue;
        }
        result.files.push({ path: name, before: previous ?? null, after: current ?? null });
      }
      // Screening is asynchronous. Recheck the live version before publication.
      result.files = result.files.filter((change) => {
        try {
          files.verifyUndo(change.path, change.after?.version ?? null);
          if (!touched.has(change.path)) return true;
        } catch {
          /* A changed or unavailable target cannot be safely restored. */
        }
        result.partial = true;
        return false;
      });
      if (!observer.overlap) return result;
    },
  };
}
