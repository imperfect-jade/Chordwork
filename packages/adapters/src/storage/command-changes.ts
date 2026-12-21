import { sep } from 'node:path';
import { childPath } from './paths.js';

// A concurrent application write must not certify a build artifact.
const observers = new Set<{
  directory: string;
  overlap: boolean;
  observe(absolute: string): void;
}>();

export function noteFileWrite(absolute: string) {
  for (const observer of observers) observer.observe(absolute);
}

export function observeArtifact(path: string, directory: string) {
  const touched = new Set<string>();
  const observer = {
    directory,
    overlap: false,
    observe(absolute: string) {
      const child = childPath(directory, absolute);
      if (child) touched.add([path, child.split(sep).join('/')].filter(Boolean).join('/'));
    },
  };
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
  };
}
