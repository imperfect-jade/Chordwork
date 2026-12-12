import { start } from '../apps/server/dist/start.js';
import { modelServer } from '../tests/support/model.mjs';

const mock = await modelServer((body) => {
  const turns = body.messages.filter((m) => m.role === 'user');
  const content = turns.at(-1)?.content;
  const input = typeof content === 'string' ? content : content?.[0]?.text;
  return {
    parts: [
      `这是本机模拟模型的第 ${turns.length} 轮回复。`,
      '\n\n你输入了「',
      String(input).slice(0, 180),
      '」。',
      '\n\n可以继续输入、停止生成，或在终端接续这段对话。',
    ],
    delay: 180,
  };
});
try {
  console.log('演示模式 · 模拟模型只回显输入，无需密钥。');
  const { baseUrl, apiKey } = mock.config;
  start({ baseUrl, apiKey, model: '本机演示 · 回显' }, mock);
} catch (error) {
  mock.close();
  throw error;
}
