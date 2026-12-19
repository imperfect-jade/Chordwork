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
  feedback?:
    | {
        observe: (batch: import('./loops.js').FeedbackBatch) => void;
        notice: () => string | undefined;
        checking: () => boolean;
      }
    | undefined;
  canRun?: (() => boolean) | undefined;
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
    private readonly allowed?: () => boolean,
  ) {
    if (limit !== null && (!Number.isSafeInteger(limit) || limit < 0))
      throw new RangeError('Invalid request limit');
    this.#remaining = limit ?? Number.POSITIVE_INFINITY;
  }

  get remaining() {
    return this.#remaining;
  }

  reserve(): boolean {
    if (
      this.allowed?.() === false ||
      this.#remaining === 0 ||
      (this.parent && !this.parent.reserve())
    )
      return false;
    this.#remaining--;
    return true;
  }
}

/** Amounts use billionths of one currency. Unknown outcomes retain their reservation. */
export class SpendingBudget {
  private readonly holds = new Map<string, number>();
  private readonly settled = new Set<string>();
  private used = 0;
  constructor(
    readonly currency: string,
    private cap: number,
  ) {
    if (!Number.isSafeInteger(cap) || cap < 0) throw new RangeError('Invalid spending limit');
  }
  get balance() {
    const reserved = [...this.holds.values()].reduce((a, b) => a + b, 0);
    return {
      limit: this.cap,
      used: this.used,
      reserved,
      available: this.cap - this.used - reserved,
    };
  }
  reserve(id: string, currency: string, upper: number | undefined) {
    if (
      !id ||
      this.holds.has(id) ||
      this.settled.has(id) ||
      currency !== this.currency ||
      upper === undefined ||
      !Number.isSafeInteger(upper) ||
      upper < 0 ||
      upper > this.balance.available
    )
      return false;
    this.holds.set(id, upper);
    return true;
  }
  settle(id: string, cost: number | undefined) {
    const held = this.holds.get(id);
    if (
      held === undefined ||
      cost === undefined ||
      !Number.isSafeInteger(cost) ||
      cost < 0 ||
      cost > held
    )
      return false;
    this.holds.delete(id);
    this.settled.add(id);
    this.used += cost;
    return true;
  }
  increase(delta: number) {
    if (!Number.isSafeInteger(delta) || delta <= 0 || !Number.isSafeInteger(this.cap + delta))
      throw new RangeError('Invalid increase');
    this.cap += delta;
  }
}
