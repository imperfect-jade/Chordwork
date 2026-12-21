import type {
  CommandRecord,
  FileChange,
  GitEdit,
  GitIndexEdit,
  GitPlan,
  GitQuery,
  GitReceipt,
  GitResult,
  GitReviewed,
  Listing,
  TextFile,
  Turn,
} from '@chordwork/contracts';
import { ChatError } from './error.js';

// Only for the model's confirmed turn. User file actions and one-time
// command approvals are separate authorities.
export function workspacePermissions(permission: Turn['permission']) {
  const write = permission === 'workspace-write';
  return { read: write || permission === 'read-only', write };
}

// Relative to the registered project.
export const workspaceMetadata = Object.freeze(['.git', '.agents', '.codex', '.aws']);
export function isWorkspaceMetadata(path: string) {
  return workspaceMetadata.includes(path.split('/', 1)[0]?.toLowerCase() ?? '');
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
export interface FileBaseline {
  version: string;
  bytes: number;
  backup: Exclude<NonNullable<Turn['fileApproval']>['backup'], 'directory' | 'index'>;
  original: string | null;
  copy?: Uint8Array;
  verify(): void;
  remove(): void;
}
export interface ProjectRules {
  content: string;
  version: string;
}
export interface ProjectSource {
  artifactVersion?(path: string): string | null;
  projectRules?(path?: string): ProjectRules | undefined;
  deletionTree(path: string):
    | {
        files: string[];
        directories: { path: string; version: string }[];
        verify(): void;
      }
    | undefined;
  removeEmptyDirectory(path: string, version: string): void;
  ensureDirectory(path: string, created: (change: DirectoryChange) => void): void;
  prepareDeletion(path: string): Promise<FileBaseline>;
  prepareTransfer(
    source: string,
    destination: string,
    move: boolean,
  ): Promise<{
    source: FileBaseline;
    target?: FileBaseline;
    publish(): string;
  }>;
  checkAvailable(): string;
  read(path: string): TextFile;
  readForDiff(path: string): string | null;
  verifyUndo(path: string, version: string | null): string;
  save(path: string, text: string, version: string | null, identity?: string): TextFile;
  checkNew(path: string): void;
  list(path: string): Promise<Listing>;
  searchTarget(path: string, allowFile: boolean): SearchTarget;
}

/** Files and command preparation must refer to the same project binding. */
export interface ProjectAccess {
  files: ProjectSource;
  selectShell?(
    mode: 'auto' | 'bash' | 'powershell',
    signal: AbortSignal,
    host: boolean,
  ): Promise<{
    notice?: string;
    kind?: 'bash' | 'powershell';
    backgroundCommands?: boolean;
    commandTools?: string[];
    prepareCommand?: (
      request: CommandRequest,
      execution: NonNullable<CommandRecord['execution']>,
    ) => PreparedCommand;
  }>;
  editGitIndex?(edit: GitIndexEdit, signal: AbortSignal): Promise<void>;
  prepareGitOperation?(
    edit: GitReviewed,
    signal: AbortSignal,
  ): Promise<{ plan: GitPlan; apply(signal: AbortSignal): Promise<GitReceipt> }>;
  git?(query: GitQuery, signal: AbortSignal): Promise<GitResult>;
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
export interface RecordedChange {
  source?: string;
  operation?: 'move' | 'copy' | undefined;
  movedTo?: string;
  opaque?: boolean;
  directory?: boolean;
  capture?: NonNullable<FileChange['applied']>['capture'];
  turn: number;
  path: string;
  change: 'created' | 'modified' | 'deleted';
  undone: boolean;
  command?: boolean;
  recovery?: NonNullable<FileChange['applied']>['recovery'];
}

export type RevertedChange = RecordedChange & { undone: true };

export interface TurnTracking {
  turn: number;
  tracking: NonNullable<CommandRecord['tracking']>['state'];
  complete: boolean;
  recordedFiles: number;
  recordedDirectories?: number;
}

type ReviewEntry = { coverage: TurnTracking } & (
  | {
      record: RecordedChange;
      snapshot(): Pick<FileEdit, 'before' | 'after'>;
      disk(): string | null;
    }
  | { record?: never; snapshot?: never; disk?: never }
);

export interface FileReview {
  currentTurn: number;
  entries(turn?: number, path?: string): Iterable<ReviewEntry>;
}

export interface FrameReportGrant {
  readonly ref: string;
  read(ref: string, signal: AbortSignal): readonly number[];
}
export interface KnowledgeTools {
  search(
    query: string,
    offset?: number,
  ): { items: { id: string; version: number; title: string }[]; next: number | undefined };
  get(id: string, version: number, field?: string): unknown;
  update(input: {
    title: string;
    id?: string;
    version?: number;
    path?: string;
    text?: string;
    revoke?: boolean;
  }): Promise<unknown>;
  hints(): { ref: string; text: string }[];
  valid(): boolean;
  readonly used: boolean;
}
export interface TaskWorkspace extends Pick<ProjectSource, 'list' | 'searchTarget'> {
  frameReport?: FrameReportGrant;
  shell?: 'bash' | 'powershell';
  hostOnly?: boolean;
  sandboxRequired?: boolean;
  approvalMode?: 'ask' | 'review' | 'full';
  transfer?(
    operation: 'move' | 'copy',
    source: string,
    destination: string,
    signal: AbortSignal,
  ): Promise<string>;
  mkdir?(path: string, signal: AbortSignal): void;
  remove?(path: string, signal: AbortSignal): Promise<string>;
  fileHistory?: RevertedChange[];
  review?: FileReview;
  recordedChange?(path: string): FileChange | undefined;
  editGit?(edit: GitEdit, signal: AbortSignal): Promise<GitReceipt | undefined>;
  git?: ProjectAccess['git'];
  /** Verified host root of this authorized project turn, absent for synthetic workspaces. */
  readonly cwd?: string;
  projectRules?: ProjectRules;
  knowledge?: KnowledgeTools;
  scopedRules?: ReturnType<typeof import('./rules.js').ruleScope>;
  taskContext?: () => {
    required: string | undefined;
    revision: number | undefined;
    optional: { ref: string; text: string }[];
  };
  tasks?: import('./tasks.js').TaskTools;
  editable: boolean;
  open(path: string, mode: 'read' | 'edit' | 'write'): WorkspaceFile;
  /** Only a subsequent model response can act on previously returned pages. */
  acceptReads?(): void;
  /** Registered by the host. No model-supplied commands or arguments. */
  check?(signal: AbortSignal): Promise<string>;
  backgroundCommands?: boolean;
  commandTools?: string[];
  results?: {
    stop(id: string): Promise<string>;
    notice(): string | undefined;
    received(): void;
    wait(ids: string[], mode: 'any' | 'all' | 'ready', signal: AbortSignal): Promise<string>;
    log(id: string, offset: number, length: number): string;
  };
  command?(
    request: CommandRequest,
    options: CommandOptions,
  ): Promise<CommandResult | RunningCommand>;
}

export type RunningCommand = { state: 'running'; id: string };
export interface CommandRequest {
  purpose?: CommandRecord['purpose'];
  userRequest?: string | undefined;
  requiresArtifact?: string | undefined;
  artifact?: string | undefined;
  inputs?: string[] | undefined;
  background?: boolean | undefined;
  command: string;
  sandbox_permissions?: 'use_default' | 'require_escalated' | undefined;
  justification?: string | undefined;
  timeout?: number | undefined;
}

export interface CommandOptions {
  signal: AbortSignal;
  onData(text: string): void;
}

export type CommandResult =
  | { state: 'exited'; exitCode: number; artifactVersion?: string }
  | { state: 'cancelled' | 'timed-out'; exitCode?: number; timeout?: number | undefined };

// Host only. File contents never travel in the command result sent to Pi.
export interface DirectoryChange {
  path: string;
  before: string | null;
  after: string | null;
}
export interface CommandChanges {
  directories?: DirectoryChange[];
  partial: boolean;
  files: { path: string; before: TextFile | null; after: TextFile | null }[];
}

export interface PreparedCommand {
  artifact?: string | undefined;
  host?: boolean;
  shell: NonNullable<CommandRecord['shell']>;
  cwd: string;
  toolchain?: CommandRecord['toolchain'];
  outputDirectory?: string | undefined;
  run(
    options: CommandOptions & {
      beforeStart?(): void;
      onReady?(url: string, recheck: (signal: AbortSignal) => Promise<boolean>): void;
      onQueued?(): void;
      onStarted?(): void;
      onChanges?(changes: CommandChanges): void;
    },
  ): Promise<CommandResult>;
}

export type ToolEvent = {
  search?: { tool: 'find' | 'grep'; filtered: boolean; truncated: boolean };
  type: 'tool';
  id: string;
  action:
    | 'list'
    | 'search'
    | 'read'
    | 'edit'
    | 'write'
    | 'delete'
    | 'mkdir'
    | 'move'
    | 'copy'
    | 'check'
    | 'history'
    | 'git'
    | 'diff';
  state: 'started' | 'completed' | 'denied' | 'conflict' | 'failed' | 'cancelled';
  file?: string;
};
