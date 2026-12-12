import { start } from './start.js';

try {
  const {
    CHORDWORK_PI_BASE_URL: baseUrl,
    CHORDWORK_PI_API_KEY: apiKey,
    CHORDWORK_PI_MODEL: model,
  } = process.env;
  if ((baseUrl || model || apiKey) && !(baseUrl && model && apiKey))
    throw new Error('请同时设置 CHORDWORK_PI_BASE_URL、CHORDWORK_PI_MODEL 和 CHORDWORK_PI_API_KEY');
  start(baseUrl && model && apiKey ? { baseUrl, model, apiKey } : undefined);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
