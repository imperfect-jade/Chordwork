import type {
  AgentRuntime,
  AgentSession,
  RuntimeEvent,
  SessionOptions,
  TurnResult,
} from '@chordwork/core';
import type { Usage } from '@earendil-works/pi-ai';
import {
  createAgentSession,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { connect, type PiConnection, validate } from './connection.js';
import { resources } from './resources.js';
import { workspaceTools } from './tools.js';

export type { PiConnection } from './connection.js';

export function createPiRuntime(connection: PiConnection): AgentRuntime {
  const config = {
    ...connection,
    ...(connection.compaction ? { compaction: { ...connection.compaction } } : {}),
  };
  config.baseUrl = validate(config);
  return { open: (options) => open(config, options) };
}

async function open(config: PiConnection, options: SessionOptions): Promise<AgentSession> {
  const { instructions, context, budget } = options;
  if (!instructions.trim()) throw new Error('Instructions required');
  let current: Turn | undefined;
  let pending: Promise<TurnResult> | undefined;
  let closed = false;
  const connection = await connect(config, () => current?.reserve(budget) ?? false);
  // Keep host paths out of the session. Only scoped tools receive resolved search targets.
  const cwd = '/chordwork';
  const customTools = options.workspace
    ? workspaceTools(
        cwd,
        options.workspace,
        (event) => current?.emit(event),
        () => !!current && !current.cancelled && !current.failure,
      )
    : [];
  const sessionManager = SessionManager.inMemory(cwd);
  // Rebuild text roles only. Do not re-execute tools, restore failed turns or charge old usage.
  for (const { input, answer } of options.history ?? []) {
    const timestamp = Date.now();
    sessionManager.appendMessage({ role: 'user', content: input, timestamp });
    const { api, provider, id: model } = connection.model;
    const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    sessionManager.appendMessage({
      role: 'assistant',
      content: [{ type: 'text', text: answer }],
      api,
      provider,
      model,
      stopReason: 'stop',
      timestamp,
      usage: { ...tokens, totalTokens: 0, cost: { ...tokens, total: 0 } },
    });
  }
  if (context) sessionManager.appendCustomMessageEntry('authorized-context', context, false);
  const { session } = await createAgentSession({
    ...connection,
    cwd,
    agentDir: cwd,
    sessionManager,
    thinkingLevel: 'off',
    resourceLoader: resources(instructions),
    tools: customTools.map((tool) => tool.name),
    customTools,
    settingsManager: SettingsManager.inMemory({
      cacheWarming: 'off',
      retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } },
      compaction: config.compaction ? { enabled: true, ...config.compaction } : { enabled: false },
    }),
  });
  const unsubscribe = session.subscribe((event) => {
    if (!current) return;
    if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
      current.emit({ type: 'text', delta: event.assistantMessageEvent.delta });
    } else if (event.type === 'message_end' && event.message.role === 'assistant') {
      const message = event.message;
      current.usage(message.usage, 'chat');
      current.answer = message.content
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('');
      if (message.stopReason === 'length') current.failure = 'truncated';
      if (message.stopReason === 'error' || message.stopReason === 'aborted')
        current.failure ??= 'provider';
    } else if (event.type === 'compaction_start') {
      current.compacting = true;
      current.emit({ type: 'compaction', state: 'started' });
    } else if (event.type === 'compaction_end') {
      current.compacting = false;
      if (!event.result) current.failure ??= 'compaction';
      if (event.result?.usage) current.usage(event.result.usage, 'compaction');
      current.emit({ type: 'compaction', state: event.result ? 'completed' : 'failed' });
    }
  });

  async function cancel() {
    if (!current) return;
    current.cancelled = true;
    session.clearQueue();
    await session.abort();
    await pending;
  }

  return {
    async run(input, emit) {
      if (closed || current) throw new Error(closed ? 'Session closed' : 'Session busy');
      if (!input.trim()) throw new Error('Input required');
      const turn = new Turn(emit);
      current = turn;
      pending = session
        .prompt(input, { expandPromptTemplates: false })
        .catch(() => {
          turn.failure ??= 'provider';
        })
        .then(() => turn.result())
        .finally(() => {
          session.clearQueue();
          current = undefined;
          pending = undefined;
        });
      return pending;
    },
    async followUp(input) {
      if (!input.trim() || closed || !current || current.cancelled || !session.isStreaming) {
        throw new Error('No active turn for follow-up');
      }
      await session.followUp(input);
    },
    cancel,
    async close() {
      if (closed) return;
      closed = true;
      await cancel();
      unsubscribe();
      session.dispose();
    },
  };
}

class Turn {
  cancelled = false;
  compacting = false;
  answer: string | undefined;
  failure: Extract<TurnResult, { status: 'failed' }>['reason'] | undefined;
  constructor(readonly emit: (event: RuntimeEvent) => void) {}

  reserve(budget: SessionOptions['budget']) {
    if (this.cancelled || this.failure) return false;
    if (!budget.reserve()) {
      this.failure = 'budget';
      return false;
    }
    this.emit({ type: 'request', purpose: this.compacting ? 'compaction' : 'chat' });
    return !this.cancelled;
  }

  usage({ input, output, cacheRead, cacheWrite }: Usage, purpose: 'chat' | 'compaction') {
    if (input + output + cacheRead + cacheWrite > 0)
      this.emit({ type: 'usage', purpose, input, output, cacheRead, cacheWrite });
  }

  result(): TurnResult {
    if (this.cancelled) return { status: 'cancelled' };
    if (this.failure || !this.answer)
      return { status: 'failed', reason: this.failure ?? 'provider' };
    return { status: 'completed', text: this.answer };
  }
}
