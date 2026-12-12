import type { Listing, TextFile } from '@chordwork/contracts';
import { ChatError } from './error.js';

// Relative to the registered project, even when a turn is scoped to a subdirectory.
export function isWorkspaceMetadata(path: string) {
  return /^\.(git|agents|codex|aws)(\/|$)/i.test(path);
}

export function requireWritablePath(path: string) {
  if (isWorkspaceMetadata(path)) throw new ChatError(403, '工作区元数据为只读');
}

export interface FileEdit {
  path: string;
  before: string | null;
  after: string;
}

export interface WritableFiles {
  read(path: string): TextFile;
  save(path: string, text: string, version: string | null): TextFile;
}

/** Host-only location for Pi. The model receives authorized relative paths only. */
export interface SearchTarget {
  root: string;
  allows(relative: string, directory: boolean): boolean;
}

/** Operations resolve under the authorized root, including at the point of write. */
export interface DirectorySource extends WritableFiles {
  path: string;
  checkNew(path: string): void;
  list(path: string): Promise<Listing>;
  searchTarget(path: string, allowFile: boolean): SearchTarget;
}

/** Full snapshots. The Harness computes the patch before submitting it to the host. */
export interface FileReplacement {
  before: string;
  after: string;
}

export interface ProjectSource extends WritableFiles {
  forAgent(path: string): DirectorySource;
}

/** A single authorized snapshot. A failed or out-of-range read cannot authorize editing. */
export interface WorkspaceFile {
  read(signal: AbortSignal): Promise<string>;
  confirmRead?(): void;
  /** Host checks authorization and the current baseline immediately before applying a change. */
  replace?(
    change: FileReplacement,
    signal: AbortSignal,
  ): Promise<'applied' | 'denied' | 'conflict'>;
}
export interface DirectoryWorkspace
  extends Pick<DirectorySource, 'path' | 'list' | 'searchTarget'> {
  editable: boolean;
  open(path: string, mode: 'read' | 'edit' | 'write'): WorkspaceFile;
}
export interface TaskWorkspace {
  files: ReadonlyMap<string, WorkspaceFile>;
  directory?: DirectoryWorkspace;
  /** Registered by the host. No model-supplied commands or arguments. */
  check?(signal: AbortSignal): Promise<string>;
}

export type ToolEvent = {
  type: 'tool';
  id: string;
  action: 'list' | 'search' | 'read' | 'edit' | 'write' | 'check';
  state: 'started' | 'completed' | 'denied' | 'conflict' | 'failed' | 'cancelled';
  file?: string;
};
