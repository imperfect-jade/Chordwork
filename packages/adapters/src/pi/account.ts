import { InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
export const endpoints = {
  openai: 'https://api.openai.com/v1',
  'google-ai-ultra': 'https://generativelanguage.googleapis.com/v1beta',
};
export type PiAccount = Awaited<ReturnType<typeof loginAccount>>;

export async function loginAccount(
  provider: keyof typeof endpoints,
  getDeviceId: () => string,
  signal: AbortSignal,
  show: (url: string) => void,
) {
  if (process.env.PI_OAUTH_CALLBACK_HOST && process.env.PI_OAUTH_CALLBACK_HOST !== '127.0.0.1')
    throw new Error('Loopback callback required');
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  signal.throwIfAborted();
  await runtime.login(
    provider,
    'oauth',
    {
      signal,
      notify(event) {
        if (event.type === 'auth_url') {
          const url = new URL(event.url);
          if (
            url.origin !==
            (provider === 'openai' ? 'https://auth.openai.com' : 'https://accounts.google.com')
          )
            throw new Error('Unexpected login origin');
          show(url.href);
        }
      },
      // Use Pi's loopback callback only. Never collect pasted credentials.
      prompt(prompt) {
        return new Promise<string>((_, reject) => {
          const stop = prompt.signal ?? signal;
          if (stop.aborted) reject(stop.reason);
          else stop.addEventListener('abort', () => reject(stop.reason), { once: true });
        });
      },
    },
    { agentName: 'Chordwork', getDeviceId },
  );
  signal.throwIfAborted();
  const baseUrl = endpoints[provider];
  const models = runtime
    .getModels(provider)
    .filter(
      (m) =>
        m.baseUrl === baseUrl &&
        m.api === (provider === 'openai' ? 'openai-responses' : 'google-interactions'),
    )
    .map((m) => m.id);
  if (!models.length) throw new Error('No subscription models');
  return {
    provider,
    baseUrl,
    models,
    signal,
    async authorize() {
      signal.throwIfAborted();
      const result = await runtime.getAuth(provider, { signal });
      signal.throwIfAborted();
      if (result?.source === 'OAuth') {
        const header =
          provider === 'openai' && result.auth.apiKey
            ? `Bearer ${result.auth.apiKey}`
            : result.auth.headers?.Authorization;
        if (typeof header === 'string' && header.startsWith('Bearer ')) return header;
      }
      throw new Error('Account unavailable');
    },
  };
}
