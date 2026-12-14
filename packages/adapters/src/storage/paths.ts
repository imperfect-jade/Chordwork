import { isAbsolute, relative, sep } from 'node:path';

// Compare resolved paths. Callers still validate file identity and link policy.
export function childPath(directory: string, absolute: string) {
  const child = relative(directory, absolute);
  if (!isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`)) return child;
}

export function contains(root: string, path: string) {
  return childPath(root, path) !== undefined;
}
