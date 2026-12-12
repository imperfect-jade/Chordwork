import type { Listing, SearchResult, TextFile } from '@chordwork/contracts';

export interface DirectoryView {
  list(path: string): Promise<Listing>;
  read(path: string): Pick<TextFile, 'text' | 'bytes'>;
}

/** The host restricts every operation to a single project subtree. No disk writes. */
export interface DirectorySource {
  path: string;
  checkNew(path: string): void;
  read(path: string): TextFile;
  list(path: string): Promise<Listing>;
  search(
    path: string,
    query: string,
    kind: 'path' | 'text' | 'glob',
    signal: AbortSignal,
    offset: number,
    limit: number,
    view?: DirectoryView,
  ): Promise<SearchResult>;
}

/** Full snapshots. The Harness computes the patch before submitting it to the host. */
export interface FileReplacement {
  before: string;
  after: string;
}

export interface ProjectSource {
  read(path: string): TextFile;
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
export interface DirectoryWorkspace extends Pick<DirectorySource, 'path' | 'list' | 'search'> {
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
