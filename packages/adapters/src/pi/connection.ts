import { type FetchFunction, InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';

export interface PiConnection {
  baseUrl: string;
  apiKey: string;
  model: string;
  contextWindow: number;
  maxTokens: number;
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

export async function connect(config: PiConnection, reserve: () => boolean) {
  const { baseUrl, model: id, contextWindow, maxTokens, apiKey } = config;
  const provider = 'chordwork';
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  });

  // Gate every physical request, including summary generation and provider retries.
  const send: FetchFunction = async (input, init) => {
    const request = new Request(input, init);
    if (request.method !== 'POST' || request.url !== `${baseUrl}/chat/completions`) {
      throw new Error('Unexpected model endpoint');
    }
    request.signal.throwIfAborted();
    if (!reserve()) throw new Error('No request grant');
    const response = await fetch(request, {
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Authorization: `Bearer ${apiKey}`,
      },
    });
    config.onResponseStatus?.(response.status);
    return response;
  };
  modelRuntime.registerProvider(provider, {
    baseUrl,
    api: 'openai-completions',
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
      return streamSimple(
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
        {
          ...options,
          apiKey,
          fetch: send,
          maxRetries: 0,
          cacheRetention: 'none',
          maxTokens: Math.min(options?.maxTokens ?? maxTokens, maxTokens),
        },
      );
    },
  });
  await modelRuntime.setRuntimeApiKey(provider, apiKey);
  const model = modelRuntime.getModel(provider, id);
  if (!model) throw new Error('Selected model unavailable');
  return { modelRuntime, model };
}
