import type { Listing, SearchResult, TextFile } from '@chordwork/contracts';
import type { readSlice } from './lines.js';

/** The host restricts every operation to a single project subtree. No disk writes. */
export interface DirectorySource {
  path: string;
  read(path: string): TextFile;
  list(path: string): Promise<Listing>;
  search(
    path: string,
    query: string,
    kind: 'path' | 'text',
    signal: AbortSignal,
    offset: number,
    limit: number,
    view?: (file: TextFile) => TextFile,
  ): Promise<SearchResult>;
}

export interface TextEdit {
  before: string;
  after: string;
  line?: number | undefined;
}

export interface ProjectSource {
  read(path: string): TextFile;
  forAgent(path: string): DirectorySource;
}

/** An explicitly selected file copy. */
export interface WorkspaceFile {
  read(signal: AbortSignal): Promise<string>;
  /** Host checks authorization and the current baseline immediately before applying a change. */
  replace?(change: TextEdit, signal: AbortSignal): Promise<'applied' | 'denied' | 'conflict'>;
}
export interface DirectoryWorkspace extends Pick<DirectorySource, 'path' | 'list' | 'search'> {
  read(path: string, start: number, count: number, column: number): ReturnType<typeof readSlice>;
  edit?(name: string, patch: TextEdit): void;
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
  action: 'list' | 'search' | 'read' | 'edit' | 'check';
  state: 'started' | 'completed' | 'denied' | 'conflict' | 'failed' | 'cancelled';
  file?: string;
};
