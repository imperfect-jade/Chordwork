import type { RequestTrace } from '@chordwork/core';
import { RequestBudget } from '@chordwork/core';
import {
  type FetchFunction,
  InMemoryCredentialStore,
  type SimpleStreamOptions,
} from '@earendil-works/pi-ai';
import { streamSimple as anthropic } from '@earendil-works/pi-ai/api/anthropic-messages';
import { streamSimple as gemini } from '@earendil-works/pi-ai/api/google-generative-ai';
import { streamSimple as interactions } from '@earendil-works/pi-ai/api/google-interactions';
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import { streamSimple as responses } from '@earendil-works/pi-ai/api/openai-responses';
import { estimateTokens, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { endpoints, type PiAccount } from './account.js';
import type { PiTrace } from './trace.js';
export interface PiConnection {
  billing?: 'metered' | 'local' | 'plan';
  price?: import('@chordwork/core').ModelPrice | undefined;
  anonymous?: boolean;
  account?: PiAccount;
  protocol?: 'chat-completions' | 'responses' | 'anthropic' | 'gemini' | undefined;
  baseUrl: string;
  apiKey: string;
  model: string;
  contextWindow: number;
  maxTokens: number;
  autoOutput?: boolean;
  tokenField?: 'auto' | 'max_tokens' | 'max_completion_tokens';
  onResponseStatus?: (status: number) => void;
  compaction?: { reserveTokens: number; keepRecentTokens: number };
}

export function validate(connection: PiConnection) {
  const { baseUrl, apiKey, model, contextWindow, maxTokens, compaction } = connection;
  const url = new URL(baseUrl);
  const local = url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (!local && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error('Expected an HTTPS or loopback API endpoint without credentials or query');
  }
  if (!apiKey.trim() || !model.trim()) throw new Error('Explicit model and API key required');
  if (connection.protocol === 'gemini' && !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(model))
    throw new Error('Invalid Gemini model ID');
  const limits = [contextWindow, maxTokens];
  if (compaction) limits.push(compaction.reserveTokens, compaction.keepRecentTokens);
  if (
    limits.some((n) => !Number.isSafeInteger(n) || n <= 0) ||
    maxTokens >= contextWindow ||
    (compaction && compaction.reserveTokens + compaction.keepRecentTokens >= contextWindow)
  ) {
    throw new RangeError('Invalid token limits');
  }
  return url.href.replace(/\/+$/, '');
}

// Pi normalizes an omitted cache counter to zero. Keep track of whether it was actually reported.
function reportsCache(data: unknown): boolean | undefined {
  if (!data || typeof data !== 'object') return;
  const chunk = data as {
    response?: { usage?: unknown };
    message?: { usage?: unknown };
    usageMetadata?: unknown;
    usage?: unknown;
    choices?: { usage?: unknown }[];
  };
  const usage = (chunk.usage ??
    chunk.response?.usage ??
    chunk.message?.usage ??
    chunk.usageMetadata ??
    chunk.choices?.[0]?.usage) as
    | {
        cache_read_input_tokens?: unknown;
        cachedContentTokenCount?: unknown;
        input_tokens_details?: { cached_tokens?: unknown };
        prompt_tokens_details?: { cached_tokens?: unknown } | null;
        prompt_cache_hit_tokens?: unknown;
        cached_tokens?: unknown;
      }
    | undefined;
  if (!usage) return;
  const read =
    usage.cache_read_input_tokens ??
    usage.cachedContentTokenCount ??
    usage.input_tokens_details?.cached_tokens ??
    usage.prompt_tokens_details?.cached_tokens ??
    usage.prompt_cache_hit_tokens ??
    usage.cached_tokens;
  return typeof read === 'number' && Number.isSafeInteger(read) && read >= 0;
}

export async function connect(
  config: PiConnection,
  active: () =>
    | {
        manifest?: RequestTrace['manifest'];
        trace?: PiTrace | undefined;
        compacting: boolean;
        forcedNotice?: string | undefined;
        reserve: () => boolean;
        usage: (
          usage: import('@earendil-works/pi-ai').Usage,
          purpose: RequestTrace['purpose'],
        ) => void;
      }
    | undefined,
  reportCache?: (usage: { input: number; read: number }) => void,
) {
  const { baseUrl, model: id, contextWindow, maxTokens, apiKey } = config;
  const { account } = config;
  if (account && (baseUrl !== endpoints[account.provider] || !account.models.includes(id)))
    throw new Error('Invalid account endpoint');
  const protocol = account
    ? account.provider === 'openai'
      ? 'responses'
      : 'interactions'
    : (config.protocol ?? 'chat-completions');
  const [api, path] = (
    {
      'chat-completions': ['openai-completions', '/chat/completions'],
      interactions: ['google-interactions', '/interactions:createPerUserQuota'],
      responses: ['openai-responses', '/responses'],
      anthropic: ['anthropic-messages', '/v1/messages?beta=true'],
      gemini: ['google-generative-ai', `/models/${id}:streamGenerateContent?alt=sse`],
    } as const
  )[protocol];
  const provider = 'chordwork';
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  });

  // Gate every physical request, including summary generation and provider retries.
  const send =
    (grant: () => boolean): FetchFunction =>
    async (input, init) => {
      const request = new Request(input, init);
      if (request.method !== 'POST' || request.url !== `${baseUrl}${path}`) {
        throw new Error('Unexpected model endpoint');
      }
      request.signal.throwIfAborted();
      account?.signal.throwIfAborted();
      const authorization = account ? await account.authorize() : undefined;
      request.signal.throwIfAborted();
      account?.signal.throwIfAborted();
      if (!grant()) throw new Error('No request grant');
      const response = await fetch(request, {
        signal: account ? AbortSignal.any([request.signal, account.signal]) : request.signal,
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          ...(config.anonymous
            ? {}
            : authorization
              ? { Authorization: authorization }
              : protocol === 'anthropic'
                ? {
                    'x-api-key': apiKey,
                    'anthropic-version': '2023-06-01',
                    ...(request.headers.has('anthropic-beta')
                      ? { 'anthropic-beta': request.headers.get('anthropic-beta') ?? '' }
                      : {}),
                  }
                : protocol === 'gemini'
                  ? { 'x-goog-api-key': apiKey }
                  : { Authorization: `Bearer ${apiKey}` }),
        },
      });
      config.onResponseStatus?.(response.status);
      return response;
    };
  modelRuntime.registerProvider(provider, {
    baseUrl,
    api,
    models: [
      {
        id,
        name: id,
        input: ['text'],
        reasoning: false,
        contextWindow,
        maxTokens,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
    streamSimple(model, context, options) {
      const turn = active();
      // Pi reapplies a forced standalone prompt after context_with_system, dropping its sections.
      const head = context.messages[0];
      if (turn?.forcedNotice && head?.role === 'system') {
        context = {
          ...context,
          messages: [
            { ...head, sections: { ...head.sections, request_budget: turn.forcedNotice } },
            ...context.messages.slice(1),
          ],
        };
      }
      const trace = turn?.trace;
      const purpose = turn?.compacting ? 'compaction' : 'chat';
      const manifest: RequestTrace['manifest'] = turn?.compacting
        ? {
            estimated: context.messages.reduce((n, m) => n + 8 + estimateTokens(m), 32),
            window: contextWindow,
            output: Math.min(options?.maxTokens ?? maxTokens, maxTokens),
            limit: 0,
            used: 0,
            included: ['compaction-history'],
            omitted: [],
          }
        : turn?.manifest;
      let sizes: ReturnType<PiTrace['measure']> | undefined;
      let row: RequestTrace | undefined;
      let cacheReported: boolean | undefined;
      const opts: SimpleStreamOptions = {
        ...options,
        ...(api === 'google-interactions' ? { headers: { Authorization: 'Bearer managed' } } : {}),
        apiKey,
        fetch: send(() => {
          const allowed = turn?.reserve() ?? false;
          if (trace && sizes) row = trace.begin({ ...sizes, manifest }, purpose, allowed);
          return allowed;
        }),
        ...(trace
          ? {
              onPayload: async (payload: unknown, m: typeof model) => {
                const replacement = await options?.onPayload?.(payload, m);
                const body = replacement ?? payload;
                sizes = trace.measure(body);
                const params = body as {
                  max_tokens?: number;
                  max_completion_tokens?: number;
                  max_output_tokens?: number;
                  generationConfig?: { maxOutputTokens?: number };
                };
                const actual =
                  params.max_tokens ??
                  params.max_completion_tokens ??
                  params.max_output_tokens ??
                  params.generationConfig?.maxOutputTokens;
                if (manifest && typeof actual === 'number' && Number.isSafeInteger(actual))
                  manifest.output = actual;
                return replacement;
              },
            }
          : {}),
        maxRetries: 0,
        cacheRetention: 'none',
        maxTokens: Math.min(options?.maxTokens ?? maxTokens, manifest?.output ?? maxTokens),
        ...(reportCache || trace
          ? {
              onProviderStreamEvent: (data, model) => {
                cacheReported = reportsCache(data) ?? cacheReported;
                return options?.onProviderStreamEvent?.(data, model);
              },
            }
          : {}),
      };
      const { compat: _compat, ...base } = model;
      const stream =
        api === 'google-interactions'
          ? interactions({ ...base, api }, context, opts)
          : api === 'openai-responses'
            ? responses({ ...base, api }, context, opts)
            : api === 'anthropic-messages'
              ? anthropic({ ...base, api }, context, opts)
              : api === 'google-generative-ai'
                ? gemini({ ...base, api }, context, opts)
                : streamSimple(
                    {
                      ...model,
                      api: 'openai-completions',
                      compat: {
                        supportsStore: false,
                        ...(config.tokenField && config.tokenField !== 'auto'
                          ? { maxTokensField: config.tokenField }
                          : {}),
                      },
                    },
                    context,
                    opts,
                  );
      void stream.result().then((message) => {
        const { usage } = message;
        if (row) trace?.finish(row, message, cacheReported);
        if (purpose === 'compaction') turn?.usage(usage, purpose);
        const input = usage.input + usage.cacheRead + usage.cacheWrite;
        if (cacheReported && input > 0 && usage.cacheRead <= input)
          reportCache?.({ input, read: usage.cacheRead });
      });
      return stream;
    },
  });
  await modelRuntime.setRuntimeApiKey(provider, apiKey);
  const model = modelRuntime.getModel(provider, id);
  if (!model) throw new Error('Selected model unavailable');
  return { modelRuntime, model };
}

// Only parse a model response. No Agent session or executable tools are registered.
export async function probeToolCall(config: PiConnection, signal: AbortSignal) {
  validate(config);
  const budget = new RequestBudget(1);
  const { modelRuntime, model } = await connect(config, () => ({
    compacting: false,
    reserve: () => budget.reserve(),
    usage: () => {},
  }));
  const message = await modelRuntime.completeSimple(
    model,
    {
      messages: [
        {
          role: 'user',
          content: 'Call chordwork_probe exactly once with value CHORDWORK_OK.',
          timestamp: Date.now(),
        },
      ],
      tools: [
        {
          name: 'chordwork_probe',
          description: 'Return a fixed test value',
          parameters: Type.Object({ value: Type.String() }, { additionalProperties: false }),
        },
      ],
    },
    { signal, maxTokens: Math.min(128, config.maxTokens) },
  );
  const calls = message.content.filter((part) => part.type === 'toolCall');
  const call = calls[0];
  return {
    ok:
      message.stopReason === 'toolUse' &&
      calls.length === 1 &&
      call?.name === 'chordwork_probe' &&
      call.arguments.value === 'CHORDWORK_OK' &&
      Object.keys(call.arguments).length === 1,
    usage: message.usage.totalTokens > 0,
  };
}
