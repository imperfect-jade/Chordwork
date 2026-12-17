import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import type { PiConnection } from './connection.js';

const protocols = {
  'chat-completions': 'openai-completions',
  responses: 'openai-responses',
  anthropic: 'anthropic-messages',
  gemini: 'google-generative-ai',
};
const index = new Map<string, { capacity: number; ceiling: number }>();
function key(url: string, api: string, id: string) {
  return JSON.stringify([url, api, id]);
}
export function piLimits(url: string, protocol: PiConnection['protocol'], id: string) {
  if (!index.size) {
    for (const provider of builtinProviders())
      for (const m of provider.getModels()) {
        if (
          m.contextWindow >= 8192 &&
          m.contextWindow <= 10000000 &&
          m.maxTokens > 0 &&
          m.maxTokens <= 1000000
        )
          index.set(key(m.baseUrl.replace(/\/+$/, ''), m.api, m.id), {
            capacity: m.contextWindow,
            ceiling: m.maxTokens,
          });
      }
  }
  return index.get(
    key(
      url === 'https://api.deepseek.com/v1' ? 'https://api.deepseek.com' : url,
      protocols[protocol ?? 'chat-completions'],
      id,
    ),
  );
}
