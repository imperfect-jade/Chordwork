import { ChatError, type TextFile } from '@chordwork/core';
import ignore from 'ignore';

export const skippedTrees = new Set(['node_modules', 'dist', 'build', 'target', '.cache', '.venv']);

// Cache the exclusion rules per turn. The contents of ignore files never go to Pi.
export class DirectoryRules {
  private cache = new Map<string, ignore.Ignore>();
  constructor(private read: (path: string) => TextFile) {}

  private rules(folder: string) {
    const cached = this.cache.get(folder);
    if (cached) return cached;
    const rules = ignore({ ignorecase: process.platform === 'win32' });
    try {
      rules.add(this.read(`${folder}.gitignore`).text);
    } catch (e) {
      if (!(e instanceof ChatError && e.status === 404)) throw e;
    }
    this.cache.set(folder, rules);
    return rules;
  }

  allows(path: string, directory: boolean) {
    if (!path) return directory;
    const parts = path.split('/');
    if (parts.some((part) => !part || part.startsWith('.') || skippedTrees.has(part.toLowerCase())))
      return false;
    let folder = '';
    for (const part of parts) {
      const rest = path.slice(folder.length) + (directory ? '/' : '');
      if (this.rules(folder).ignores(rest)) return false;
      folder += `${part}/`;
    }
    return true;
  }
}
