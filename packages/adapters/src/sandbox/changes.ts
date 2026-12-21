import type { CommandChanges } from '@chordwork/core';
import type { ProjectFiles } from '../storage/files.js';
import { readStatus, visible } from './git.js';
import { type RunGit, withGit } from './git-runner.js';

type Sample = {
  source: CommandChanges['source'];
  entries: Map<string, string>;
  head?: string | null;
  branch?: string | null;
  partial: boolean;
};

// Git reports the same XY flags for successive edits to a dirty file.
// Compare index IDs and bounded content digests, never persist either.
export async function sampleGit(
  files: ProjectFiles,
  run: RunGit,
  signal: AbortSignal,
): Promise<Sample> {
  const index = new Map<string, string>();
  const status = await readStatus(run, true, index);
  const budget = { remaining: 8 * 1024 * 1024 };
  const entries = new Map<string, string>();
  if (status.entries.length > 512) throw new Error('Git observation limit');
  let partial = false;
  for (const entry of status.entries) {
    signal.throwIfAborted();
    const { path, from } = entry;
    if (!(await visible(files, path)) || (from && !(await visible(files, from)))) {
      partial = true;
      continue;
    }
    let digest: string | undefined;
    try {
      if (files.gitPath(path)) digest = files.dirtyVersion(path, budget);
    } catch {
      partial = true;
    }
    entries.set(path, JSON.stringify([entry, index.get(path), digest]));
    if (from) entries.set(from, JSON.stringify(['from', path]));
  }
  return { source: 'git', entries, head: status.head, branch: status.branch, partial };
}

export async function compareSamples(
  files: ProjectFiles,
  before: Sample,
  after: Sample,
  output: string,
) {
  if (before.source !== after.source || before.branch !== after.branch) return;
  const result: CommandChanges = {
    source: before.source,
    partial: before.partial || after.partial || before.head !== after.head,
    paths: [],
  };
  for (const path of new Set([...before.entries.keys(), ...after.entries.keys()])) {
    if (output && !path.startsWith(`${output}/`)) continue;
    if (before.entries.get(path) === after.entries.get(path)) continue;
    if (path.length > 4096 || result.paths.length >= 128 || !(await visible(files, path))) {
      result.partial = true;
      continue;
    }
    result.paths.push(path);
  }
  return result;
}

export async function observeChanges(files: ProjectFiles, output: string, signal: AbortSignal) {
  async function sample(stop: AbortSignal, baseline?: Sample): Promise<Sample | undefined> {
    if (files.gitPath('.git')) {
      const deadline = AbortSignal.any([stop, AbortSignal.timeout(5000)]);
      return withGit(files, deadline, async (run) => {
        const current = await sampleGit(files, run, deadline);
        if (
          baseline &&
          current.head &&
          baseline.head !== current.head &&
          baseline.branch === current.branch
        ) {
          // A clean worktree can hide a change committed during the interval.
          const names = await run(
            baseline.head
              ? [
                  'diff',
                  '--name-only',
                  '--no-renames',
                  '--no-ext-diff',
                  '--no-textconv',
                  '-z',
                  baseline.head,
                  current.head,
                  '--',
                ]
              : ['ls-tree', '-r', '--name-only', '-z', current.head],
          );
          if (names && !names.endsWith('\0')) return;
          for (const name of names.split('\0')) {
            if (current.entries.size >= 512) break;
            if (name) current.entries.set(name, 'committed');
          }
        }
        return current;
      });
    }
    const entries = files.outputMetadata(output);
    if (entries) return { source: 'metadata', entries, partial: true };
  }
  // A failed observation cannot authorize, cancel or replay the user's command.
  const before = await sample(signal).catch(() => undefined);
  if (!before) return;
  return async () => {
    try {
      const after = await sample(AbortSignal.timeout(5000), before);
      if (after) return await compareSamples(files, before, after, output);
    } catch {
      return;
    }
  };
}
