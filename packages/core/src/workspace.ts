/** Capabilities refer only to isolated, host-selected copies. Never resolve a model-supplied path. */
export interface WorkspaceFile {
  read(signal: AbortSignal): Promise<string>;
  /** Host checks authorization and the current baseline immediately before applying a change. */
  replace?(
    change: { before: string; after: string },
    signal: AbortSignal,
  ): Promise<'applied' | 'denied' | 'conflict'>;
}
export interface TaskWorkspace {
  files: ReadonlyMap<string, WorkspaceFile>;
  /** Registered by the host. No model-supplied commands or arguments. */
  check?(signal: AbortSignal): Promise<string>;
}

export type ToolEvent = {
  type: 'tool';
  id: string;
  action: 'list' | 'read' | 'edit' | 'check';
  state: 'started' | 'completed' | 'denied' | 'conflict' | 'failed' | 'cancelled';
  file?: string;
};
