import { sep } from 'node:path';
import type { CommandChanges } from '@chordwork/core';
import { containsSecret } from '../sensitive.js';
import type { ProjectFiles } from './files.js';
import { childPath } from './paths.js';

// Other Chordwork writers can modify this folder during a command. Do not
// attribute their writes to the command, including writes from nested projects.
const observers = new Set<{
  directory: string;
  overlap: boolean;
  observe(absolute: string): void;
}>();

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
      if (child) touched.add([path, child.split(sep).join('/')].filter(Boolean).join('/'));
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
    touched: (file: string) => observer.overlap || touched.has(file),
    close: () => observers.delete(observer),
    async finish(): Promise<CommandChanges | undefined> {
      if (!before || observer.overlap) return;
      const after = capture(files, path);
      if (!after) return;
      for (const [name, original] of before.directories) {
        if (after.directories.has(name) && after.directories.get(name) !== original) return;
      }
      // A missing path under an unfinished scan is not evidence of creation or deletion.
      function uncertain(name: string, missing: Set<string>) {
        if (!missing.size) return false;
        while (name) {
          if (missing.has(name)) return true;
          name = name.slice(0, Math.max(0, name.lastIndexOf('/')));
        }
        return missing.has('');
      }
      const result: CommandChanges = {
        partial: !!(before.incomplete.size || after.incomplete.size),
        files: [],
      };
      const removed = new Set<string>();
      for (const name of new Set([...before.directories.keys(), ...after.directories.keys()])) {
        const previous = before.directories.get(name) ?? null;
        const current = after.directories.get(name) ?? null;
        if (
          previous === current ||
          (previous === null && uncertain(name, before.incomplete)) ||
          (current === null && uncertain(name, after.incomplete))
        )
          continue;
        try {
          if (
            before.entries.has(name) ||
            after.entries.has(name) ||
            touched.has(name) ||
            name.length > 4096 ||
            /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name) ||
            (await containsSecret(name))
          ) {
            result.partial = true;
            continue;
          }
          if (current === null) removed.add(name);
          result.directories ??= [];
          result.directories.push({ path: name, before: previous, after: current });
        } catch {
          result.partial = true;
        }
      }
      for (const name of new Set([...before.entries.keys(), ...after.entries.keys()])) {
        const previous = before.entries.get(name);
        const current = after.entries.get(name);
        if (
          (previous === undefined && uncertain(name, before.incomplete)) ||
          (current === undefined && uncertain(name, after.incomplete)) ||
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
          files.verifyUndo(change.path, change.after?.version ?? null, removed);
          if (!touched.has(change.path)) return true;
        } catch {
          /* A changed or unavailable target cannot be safely restored. */
        }
        result.partial = true;
        return false;
      });
      for (const dir of result.directories ?? []) {
        try {
          if (touched.has(dir.path)) return;
          if (dir.after === null) files.verifyUndo(dir.path, null, removed);
          else if (files.directoryVersion(dir.path) !== dir.after) return;
        } catch {
          return;
        }
      }
      if (!observer.overlap) return result;
    },
  };
}
