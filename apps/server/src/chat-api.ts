import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ChatStore, createPiRuntime, type PiConnection } from '@chordwork/adapters';
import {
  type ChatEvent,
  type ConnectionInput,
  cancelSchema,
  connectionSchema,
  type ModelInfo,
  pairingSchema,
  sendSchema,
} from '@chordwork/contracts';
import { ChatError, Conversations } from '@chordwork/core';
import { openDirectSession } from './direct.js';

function reply(res: ServerResponse, data: unknown, status = 200) {
  res
    .writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
    .end(JSON.stringify(data));
}

async function body(req: IncomingMessage): Promise<unknown> {
  if (req.headers['content-type'] !== 'application/json')
    throw new ChatError(415, '需要 JSON 请求');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 65536) throw new ChatError(413, '请求过大');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    throw new ChatError(400, 'JSON 无效');
  }
}

function parse<T>(
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
  value: unknown,
): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new ChatError(400, '请检查输入内容和长度');
  return result.data;
}

export class ChatApi {
  readonly cliToken = randomBytes(32).toString('hex');
  private tokens = new Set<string>();
  private code = '';
  private expires = 0;
  private streams = new Set<ServerResponse>();
  private connections = new Map<string, { info: ModelInfo; config: PiConnection }>();
  private store: ChatStore;
  private engine: Conversations;

  constructor(path: string, initial?: ConnectionInput, demo = false) {
    if (initial) this.configure(parse(connectionSchema, initial), demo);
    this.store = new ChatStore(path);
    this.engine = new Conversations(
      this.store,
      async (key, history) => {
        const selected = this.connections.get(key);
        if (!selected) throw new ChatError(409, '模型不可用');
        return openDirectSession({ connection: selected.config, maxRequests: 1, history });
      },
      (e) => this.broadcast(e),
    );
  }

  issueCode() {
    this.code = randomBytes(6).toString('hex');
    this.expires = Date.now() + 300000;
    return this.code;
  }

  private configure(input: ConnectionInput, demo = false) {
    try {
      const url = new URL(input.baseUrl);
      const baseUrl = url.href.replace(/\/+$/, '');
      const config = { ...input, baseUrl, contextWindow: 32768, maxTokens: 4096 };
      createPiRuntime(config);
      const key = createHash('sha256')
        .update(demo ? 'chordwork:local-demo' : JSON.stringify([baseUrl, input.model]))
        .digest('hex')
        .slice(0, 32);
      const info = { key, name: input.model, endpoint: demo ? '本机模拟' : url.origin };
      this.connections.set(key, { info, config });
      return info;
    } catch {
      throw new ChatError(400, '请使用 HTTPS 或本机回环地址，不要在地址中包含密钥或查询参数');
    }
  }

  private broadcast(event: ChatEvent) {
    const line = `${JSON.stringify(event)}\n`;
    for (const stream of this.streams) {
      if (stream.writableLength > 1024 * 1024) stream.destroy();
      else stream.write(line);
    }
  }

  private async route(req: IncomingMessage, res: ServerResponse, path: string) {
    const post = req.method === 'POST';
    if (post && path === '/v1/pair') {
      const { code } = parse(pairingSchema, await body(req));
      if (code !== this.code || Date.now() >= this.expires)
        throw new ChatError(403, '配对码无效或已过期');
      this.code = '';
      const token = randomBytes(32).toString('hex');
      this.tokens.add(token);
      return reply(res, { token });
    }
    const auth = req.headers.authorization ?? '';
    const cli = auth === `Bearer ${this.cliToken}`;
    if (!cli && (!auth.startsWith('Bearer ') || !this.tokens.has(auth.slice(7))))
      throw new ChatError(401, '请重新配对本地服务');
    if (post) {
      const data = await body(req);
      if (path === '/v1/pairing-code' && cli) return reply(res, { code: this.issueCode() });
      if (path === '/v1/models') {
        const model = this.configure(parse(connectionSchema, data));
        this.broadcast({ type: 'models' });
        return reply(res, model);
      }
      if (path === '/v1/messages') {
        const input = parse(sendSchema, data);
        return reply(res, this.engine.send(input, this.connections.get(input.modelKey)?.info));
      }
      if (path === '/v1/cancel') {
        const { chatId, id } = parse(cancelSchema, data);
        return reply(res, await this.engine.cancel(chatId, id));
      }
    } else if (req.method === 'GET') {
      if (path === '/v1/conversations')
        return reply(res, {
          chats: this.store.list(),
          models: Array.from(this.connections.values(), (c) => c.info),
        });
      if (path.startsWith('/v1/conversations/')) {
        const history = this.store.history(path.slice('/v1/conversations/'.length));
        if (history) return reply(res, history);
      }
      if (path === '/v1/events') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        this.streams.add(res);
        res.write('{"type":"ready"}\n');
        const heartbeat = setInterval(() => res.write('\n'), 15000);
        res.once('close', () => {
          clearInterval(heartbeat);
          this.streams.delete(res);
        });
        return;
      }
    }
    throw new ChatError(404, '未找到请求的资源');
  }

  handle(req: IncomingMessage, res: ServerResponse, path: string) {
    this.route(req, res, path).catch((err) => {
      if (res.headersSent) return res.destroy();
      if (err instanceof ChatError) reply(res, { error: err.message }, err.status);
      else reply(res, { error: '服务未能完成操作' }, 500);
    });
  }

  async close() {
    for (const stream of this.streams) stream.end();
    await this.engine.close();
    this.store.close();
  }
}
