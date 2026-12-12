import { ChatError, type TextFile } from '@chordwork/core';
import ignore from 'ignore';

// Search defaults never grant or deny access. File names can be useful even when
// their contents should stay out of an unrelated full-text search.
const trees = ['.git', 'node_modules/', 'dist/', 'build/', 'target/', '.cache/', '.venv/'];
const credentials = [
  '.env',
  '.env.*',
  '!.env.example',
  '!.env.sample',
  '!.env.template',
  '.ssh/',
  '.gnupg/',
  '.aws/',
  '.npmrc',
  '.pypirc',
  '*.pem',
  '*.key',
  '*.pfx',
  '*.token',
];

// A new search sees changes made to .gitignore earlier in the same turn.
export class SearchIgnore {
  private cache = new Map<string, ignore.Ignore>();
  private defaults = ignore().add(trees);
  constructor(
    private read: (path: string) => TextFile,
    text: boolean,
  ) {
    if (text) this.defaults.add(credentials);
  }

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

  ignores(path: string, directory: boolean) {
    const candidate = directory ? `${path}/` : path;
    if (this.defaults.ignores(candidate)) return true;
    let folder = '';
    for (const part of path.split('/')) {
      if (this.rules(folder).ignores(candidate.slice(folder.length))) return true;
      folder += `${part}/`;
    }
    return false;
  }
}
