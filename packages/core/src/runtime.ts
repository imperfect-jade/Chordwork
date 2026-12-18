import type { RequestTrace, ToolTrace } from '@chordwork/contracts';

export type { DebugQuery, DebugTurn, RequestTrace, ToolTrace } from '@chordwork/contracts';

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
  memory?: import('./memory.js').PersonalContext | undefined;
  ask?:
    | ((
        items: import('@chordwork/contracts').Questions,
        signal: AbortSignal,
        steer: (message: string) => Promise<void>,
      ) => Promise<import('@chordwork/contracts').QuestionReply['response']>)
    | undefined;
  instructions: string;
  skillBody?: string | undefined;
  webAccess?:
    | {
        signal: AbortSignal;
        authorize: (tool: string, args: string, signal: AbortSignal) => Promise<void>;
      }
    | undefined;
  /** Rebuild from host-filtered context after a restart or change of permissions. */
  context?: string;
  history?: readonly ContextTurn[];
  checkpoint?: ContextCheckpoint;
  sequence?: number;
  budget: RequestBudget;
  workspace?: TaskWorkspace;
}

export type RuntimeEvent =
  | ToolEvent
  | {
      type: 'request';
      cost?: NonNullable<import('@chordwork/contracts').Turn['costs']>[number];
      purpose: 'chat' | 'compaction';
      memoryRefs?: string[];
    }
  | { type: 'text'; delta: string }
  | { type: 'thinking'; delta: string; start: boolean }
  | { type: 'activity' }
  | {
      type: 'usage';
      estimateNano?: number | undefined;
      purpose: 'chat' | 'compaction';
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
    }
  | { type: 'compaction'; state: 'started' | 'completed' | 'failed' }
  | { type: 'cache-usage'; input: number; read: number }
  | {
      type: 'context-blocked';
      estimated: number;
      window: number;
      output: number;
      shortfall: number;
      automatic: boolean;
    }
  | { type: 'context-usage'; used: number | null; capacity: number }
  | { type: 'context-checkpoint'; checkpoint: ContextCheckpoint };

export type TurnResult =
  | { status: 'completed'; text: string }
  | { status: 'cancelled' }
  | {
      status: 'failed';
      reason:
        | 'budget'
        | 'provider'
        | 'truncated'
        | 'compaction'
        | 'context'
        | 'memory'
        | 'dependency'
        | 'rules'
        | 'provider-context'
        | 'compression-budget';
    };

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
  constructor(
    limit: number | null,
    private readonly parent?: RequestBudget,
  ) {
    if (limit !== null && (!Number.isSafeInteger(limit) || limit < 0))
      throw new RangeError('Invalid request limit');
    this.#remaining = limit ?? Number.POSITIVE_INFINITY;
  }

  get remaining() {
    return this.#remaining;
  }

  reserve(): boolean {
    if (this.#remaining === 0 || (this.parent && !this.parent.reserve())) return false;
    this.#remaining--;
    return true;
  }
}
