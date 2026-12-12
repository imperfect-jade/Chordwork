import { openDirectSession } from './direct.js';

async function probe() {
  const args = process.argv.slice(2);
  if (args.length !== 1 || args[0] !== '--live') {
    console.error(
      '未发送请求。显式执行 npm run pi:probe -- --live 才会向指定端点发送一次可能计费的文本请求。',
    );
    return false;
  }
  const {
    CHORDWORK_PI_BASE_URL: baseUrl,
    CHORDWORK_PI_MODEL: model,
    CHORDWORK_PI_API_KEY: apiKey,
  } = process.env;
  if (!baseUrl || !model || !apiKey) {
    console.error('缺少 CHORDWORK_PI_BASE_URL、CHORDWORK_PI_MODEL 或 CHORDWORK_PI_API_KEY。');
    return false;
  }
  const session = await openDirectSession({
    // Pi 1.10 reserves 4096 tokens before sizing the answer, even for short prompts.
    connection: { baseUrl, model, apiKey, contextWindow: 8192, maxTokens: 64 },
    maxRequests: 1,
  });
  const timeout = setTimeout(() => void session.cancel(), 30000);
  try {
    let streamed = false;
    let usageReported = false;
    const result = await session.run('Reply with exactly CHORDWORK_OK.', (event) => {
      if (event.type === 'text' && event.delta) streamed = true;
      if (event.type === 'usage') usageReported = true;
    });
    const ok = result.status === 'completed' && result.text.trim() === 'CHORDWORK_OK' && streamed;
    console.log(
      JSON.stringify({
        ok,
        streamed,
        usageReported,
        status: result.status,
        ...(result.status === 'failed' ? { reason: result.reason } : {}),
      }),
    );
    return ok;
  } finally {
    clearTimeout(timeout);
    await session.close();
  }
}

try {
  if (!(await probe())) process.exitCode = 1;
} catch {
  console.error('Pi 验证未完成，请检查端点、模型与连接配置。');
  process.exitCode = 1;
}
