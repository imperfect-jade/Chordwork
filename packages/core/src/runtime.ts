import type { TaskWorkspace, ToolEvent } from './workspace.js';

export interface ContextCheckpoint {
  summary: string;
  keepFrom: number;
  through: number;
  tokensBefore: number;
}

export interface ContextTurn {
  input: string;
  answer: string;
  sequence?: number;
}

// Only the host may construct a session. This interface is never an HTTP payload.
export interface SessionOptions {
  instructions: string;
  /** Rebuild from host-filtered context after a restart or change of permissions. */
  context?: string;
  history?: readonly ContextTurn[];
  checkpoint?: ContextCheckpoint;
  sequence?: number;
  budget: RequestBudget;
  compactionBudget?: RequestBudget;
  workspace?: TaskWorkspace;
}

export type RuntimeEvent =
  | ToolEvent
  | { type: 'request'; purpose: 'chat' | 'compaction' }
  | { type: 'text'; delta: string }
  | { type: 'thinking'; delta: string; start: boolean }
  | { type: 'activity' }
  | {
      type: 'usage';
      purpose: 'chat' | 'compaction';
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
    }
  | { type: 'compaction'; state: 'started' | 'completed' | 'failed' }
  | { type: 'cache-usage'; input: number; read: number }
  | { type: 'context-usage'; used: number | null; capacity: number }
  | { type: 'context-checkpoint'; checkpoint: ContextCheckpoint };

export type TurnResult =
  | { status: 'completed'; text: string }
  | { status: 'cancelled' }
  | { status: 'failed'; reason: 'budget' | 'provider' | 'truncated' | 'compaction' };

export interface RequestTrace {
  kind: 'request';
  id: number;
  purpose: 'chat' | 'compaction';
  start: number;
  end?: number;
  state:
    | 'running'
    | 'pending'
    | 'deferred'
    | 'blocked'
    | 'stop'
    | 'length'
    | 'toolUse'
    | 'error'
    | 'aborted';
  usage?: Pick<
    Extract<RuntimeEvent, { type: 'usage' }>,
    'input' | 'output' | 'cacheRead' | 'cacheWrite'
  >;
  cacheReported?: boolean;
  system: number;
  user: number;
  assistant: number;
  definitions: number;
  tools: { call: number | null; length: number; repeat: boolean | null }[];
}
export interface ToolTrace {
  kind: 'tool';
  id: number;
  request: number;
  batch: number;
  name: string;
  start?: number;
  end?: number;
  state: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
  length?: number;
  truncated?: boolean;
}
export type TraceSink = (record: RequestTrace | ToolTrace) => void;

export interface AgentSession {
  run(input: string, emit: (event: RuntimeEvent) => void, trace?: TraceSink): Promise<TurnResult>;
  followUp(input: string): Promise<void>;
  cancel(): Promise<void>;
  close(): Promise<void>;
}

export interface AgentRuntime {
  open(options: SessionOptions): Promise<AgentSession>;
}

/** Count network attempts, even if a response is lost. This is not a monetary limit. */
export class RequestBudget {
  #remaining: number;
  constructor(limit: number | null) {
    if (limit !== null && (!Number.isSafeInteger(limit) || limit < 0))
      throw new RangeError('Invalid request limit');
    this.#remaining = limit ?? Number.POSITIVE_INFINITY;
  }

  get remaining() {
    return this.#remaining;
  }

  reserve(): boolean {
    if (this.#remaining === 0) return false;
    this.#remaining--;
    return true;
  }
}
