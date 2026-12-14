import type { Listing, TextFile } from '@chordwork/contracts';
import { ChatError } from './error.js';

// Relative to the registered project.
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

/** Host-only location for Pi. The model receives authorized relative paths only. */
export interface SearchTarget {
  root: string;
  prepare(signal: AbortSignal): Promise<{
    project: string;
    deniedPaths: string[];
    exclude: string[];
    verify(): void;
  }>;
  allows(relative: string, directory: boolean): boolean;
  readText(relative: string): string;
}

/** Operations resolve under the authorized root, including at the point of write. */
export interface ProjectSource {
  checkAvailable(): string;
  read(path: string): TextFile;
  save(path: string, text: string, version: string | null): TextFile;
  checkNew(path: string): void;
  list(path: string): Promise<Listing>;
  searchTarget(path: string, allowFile: boolean): SearchTarget;
}

/** Full snapshots. The Harness computes the patch before submitting it to the host. */
export interface FileReplacement {
  before: string;
  after: string;
}

/** A single authorized snapshot. A failed or out-of-range read cannot authorize editing. */
export interface WorkspaceFile {
  read(signal: AbortSignal): Promise<string>;
  confirmRead?(firstLine: number, count: number): void;
  checkEdit?(start: number, end: number): void;
  /** Host checks authorization and the current baseline immediately before applying a change. */
  replace?(
    change: FileReplacement,
    signal: AbortSignal,
  ): Promise<'applied' | 'denied' | 'conflict'>;
}
export interface TaskWorkspace extends Pick<ProjectSource, 'list' | 'searchTarget'> {
  /** Verified host root of this authorized project turn, absent for synthetic workspaces. */
  readonly cwd?: string;
  editable: boolean;
  open(path: string, mode: 'read' | 'edit' | 'write'): WorkspaceFile;
  /** Only a subsequent model response can act on previously returned pages. */
  acceptReads?(): void;
  /** Registered by the host. No model-supplied commands or arguments. */
  check?(signal: AbortSignal): Promise<string>;
  command?(request: CommandRequest, options: CommandOptions): Promise<CommandResult>;
}

export interface CommandRequest {
  command: string;
  outputDirectory?: string | undefined;
  timeout?: number | undefined;
}

export interface CommandOptions {
  signal: AbortSignal;
  onData(text: string): void;
}

export type CommandResult =
  { state: 'exited'; exitCode: number } | { state: 'cancelled' | 'timed-out' };

export interface PreparedCommand {
  cwd: string;
  outputDirectory?: string | undefined;
  run(options: CommandOptions): Promise<CommandResult>;
}

export type ToolEvent = {
  search?: { tool: 'find' | 'grep'; filtered: boolean; truncated: boolean };
  type: 'tool';
  id: string;
  action: 'list' | 'search' | 'read' | 'edit' | 'write' | 'check';
  state: 'started' | 'completed' | 'denied' | 'conflict' | 'failed' | 'cancelled';
  file?: string;
};
