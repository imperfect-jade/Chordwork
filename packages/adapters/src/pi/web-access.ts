import { fileURLToPath } from 'node:url';
import { ChatError, type SessionOptions } from '@chordwork/core';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import {
  createMcpToolName,
  limitMcpContent,
  McpClient,
  normalizeMcpInputSchema,
  StdioTransport,
  type Tool,
  toMcpModelContent,
} from '@earendil-works/pi-mcp';
import { safeText } from '../sensitive.js';

const version = '0.48.0';
const unavailable = '网页 MCP 不可用，请检查本机 Node.js 和 pi-web-access 依赖';

async function connect(signal?: AbortSignal) {
  signal?.throwIfAborted();
  const transport = new StdioTransport({
    command: process.execPath,
    args: [fileURLToPath(import.meta.resolve('pi-web-access/dist/mcp-cli.js'))],
  });
  const client = new McpClient({
    name: 'chordwork',
    version: '0.1.0',
    connectTimeoutMs: 15000,
    requestTimeoutMs: 110000,
  });
  const close = () => client.close();
  const stop = () => void client.close().catch(() => {});
  signal?.addEventListener('abort', stop, { once: true });
  try {
    await client.connect(transport);
    if (client.serverInfo?.name !== 'pi-web-access' || client.serverInfo.version !== version)
      throw new Error();
    const tools = await client.listTools(signal ? { signal } : {});
    const expected = ['web_search', 'fetch_content', 'get_search_content', 'source_check'];
    if (tools.some((tool) => !expected.includes(tool.name))) throw new Error();
    signal?.throwIfAborted();
    return { client, tools, close };
  } catch {
    await close();
    throw new ChatError(503, unavailable);
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}

export async function checkWebAccess(signal: AbortSignal) {
  const web = await connect(signal);
  try {
    return { version, tools: web.tools.map((t) => t.name) };
  } finally {
    await web.close();
  }
}

export function webTools(
  client: Pick<McpClient, 'callTool'>,
  tools: Tool[],
  active: () => boolean,
  grant: NonNullable<SessionOptions['webAccess']>,
): ToolDefinition[] {
  return tools.map((tool) => ({
    name: createMcpToolName('pi-web-access', tool.name),
    executionMode: 'sequential',
    label: `pi-web-access / ${tool.name}`,
    description: tool.description || tool.name,
    parameters: normalizeMcpInputSchema(tool.inputSchema) as ToolDefinition['parameters'],
    async execute(_id, args, signal) {
      if (!signal || signal.aborted || !active()) throw new Error('网页授权已结束');
      const params = args as Record<string, unknown>;
      signal = AbortSignal.any([signal, grant.signal]);
      const argsText = await safeText(JSON.stringify(params));
      await grant.authorize(tool.name, argsText, signal);
      signal.throwIfAborted();
      if (!active()) throw new Error('网页授权已结束');
      const result = await client.callTool(tool.name, params, { signal }).catch(() => {
        throw new Error('网页 MCP 调用未完成');
      });
      const raw = await toMcpModelContent('pi-web-access', result);
      const { content } = await limitMcpContent(raw);
      const text = content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');
      await safeText(text);
      signal.throwIfAborted();
      if (!active()) throw new Error('网页授权已结束');
      if (result.isError) throw new Error(text || '网页 MCP 调用失败');
      return { content, details: { truncation: { truncated: content !== raw } } };
    },
  }));
}

export async function openWebAccess(
  active: () => boolean,
  grant: NonNullable<SessionOptions['webAccess']>,
) {
  const web = await connect(grant.signal);
  const stop = () => void web.close().catch(() => {});
  grant.signal.addEventListener('abort', stop, { once: true });
  try {
    if (!web.tools.length)
      throw new ChatError(409, 'pi-web-access 未启用任何工具，请检查 web-search.json');
    grant.signal.throwIfAborted();
    return {
      tools: webTools(web.client, web.tools, active, grant),
      close: async () => {
        grant.signal.removeEventListener('abort', stop);
        await web.close();
      },
    };
  } catch (e) {
    await web.close();
    throw e;
  }
}
