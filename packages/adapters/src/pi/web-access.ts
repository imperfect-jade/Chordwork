import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ChatError, type SessionOptions, type ToolTrace } from '@chordwork/core';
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

import {
  coverage,
  type Evidence,
  evidence,
  redactWebText,
  resultId,
  webError,
  webFailure,
} from './web-result.js';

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

type WebTrace = NonNullable<ToolTrace['mcp']>;
type Audit = (id: string, summary: () => WebTrace) => void;
function webArgs(params: Record<string, unknown>) {
  const args: WebTrace['args'] = {};
  for (const key of ['offset', 'limit', 'urlIndex', 'queryIndex', 'numResults'] as const) {
    const value = params[key];
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) args[key] = value;
  }
  if (params.query || params.queries)
    args.queries = Array.isArray(params.queries) ? params.queries.length : 1;
  if (params.url || params.urls) args.urls = Array.isArray(params.urls) ? params.urls.length : 1;
  if (params.findText !== undefined) args.findText = true;
  if (typeof params.fetchContent === 'boolean') args.fetchContent = params.fetchContent;
  if (params.mode === 'raw' || params.mode === 'answer' || params.mode === 'extract')
    args.mode = params.mode;
  for (const provider of ['exa', 'auto', 'brave', 'tavily', 'perplexity', 'gemini'] as const)
    if (params.provider === provider) args.provider = provider;
  return args;
}
function responseId(name: string, params: Record<string, unknown>, text: string) {
  if (name === 'get_search_content')
    return typeof params.responseId === 'string' && /^[a-z0-9]{14}$/.test(params.responseId)
      ? params.responseId
      : undefined;
  if (name === 'source_check') return resultId(text);
  const index = text.lastIndexOf('\n---\n');
  if (index < 0) return;
  const footer = text.slice(index + 5);
  return footer.match(
    /(?:stored as responseId "|get_search_content\(\{ responseId: ")([a-z0-9]{14})"/,
  )?.[1];
}

export function webTools(
  client: Pick<McpClient, 'callTool'>,
  tools: Tool[],
  active: () => boolean,
  grant: NonNullable<SessionOptions['webAccess']>,
  audit?: Audit,
): ToolDefinition[] {
  return tools.map((tool) => ({
    name: createMcpToolName('pi-web-access', tool.name),
    executionMode: 'sequential',
    label: `pi-web-access / ${tool.name}`,
    description:
      (tool.description || tool.name) +
      (tool.name === 'source_check'
        ? ' Chordwork defaults fetchContent to true. Set false for search only.'
        : ''),
    parameters: normalizeMcpInputSchema(tool.inputSchema) as ToolDefinition['parameters'],
    async execute(_id, args, signal) {
      if (!signal || signal.aborted || !active()) throw new Error('网页授权已结束');
      const params: Record<string, unknown> = { ...(args as Record<string, unknown>) };
      if (tool.name === 'source_check') params.fetchContent ??= true;
      const record = (extra: () => Omit<WebTrace, 'args'>) =>
        audit?.(_id, () => ({ args: webArgs(params), ...extra() }));
      record(() => ({}));
      signal = AbortSignal.any([signal, grant.signal]);
      const argsText = await safeText(JSON.stringify(params));
      await grant.authorize(tool.name, argsText, signal);
      signal.throwIfAborted();
      if (!active()) throw new Error('网页授权已结束');
      const result = await client.callTool(tool.name, params, { signal }).catch(() => {
        record(() => ({ error: 'MCP_ERROR' }));
        throw new Error('网页 MCP 调用未完成');
      });
      signal.throwIfAborted();
      const blocks = await toMcpModelContent('pi-web-access', result);
      const original = blocks.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');
      if (result.isError) {
        record(() => ({
          error: webFailure(original),
        }));
        throw new Error(webError(original));
      }
      await safeText(original);
      let stats: Evidence | undefined;
      let clean = redactWebText(original);
      if (tool.name === 'source_check') {
        const id = resultId(original);
        stats =
          id && tools.some((t) => t.name === 'get_search_content')
            ? await evidence(client, id, signal)
            : undefined;
        clean = `${coverage(params.fetchContent === true, stats)}\n${clean}`;
      }
      const raw = [
        { type: 'text' as const, text: clean },
        ...blocks.filter((b) => b.type !== 'text'),
      ];
      const { content } = await limitMcpContent(raw);
      const text = content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');
      await safeText(text);
      signal.throwIfAborted();
      if (!active()) throw new Error('网页授权已结束');
      record(() => ({
        responseId: responseId(tool.name, params, original),
        sha256: createHash('sha256').update(text).digest('hex'),
        evidence: stats,
      }));
      return { content, details: { truncation: { truncated: content !== raw } } };
    },
  }));
}

export async function openWebAccess(
  active: () => boolean,
  grant: NonNullable<SessionOptions['webAccess']>,
  audit?: Audit,
) {
  const web = await connect(grant.signal);
  const stop = () => void web.close().catch(() => {});
  grant.signal.addEventListener('abort', stop, { once: true });
  try {
    if (!web.tools.length)
      throw new ChatError(409, 'pi-web-access 未启用任何工具，请检查 web-search.json');
    grant.signal.throwIfAborted();
    return {
      tools: webTools(web.client, web.tools, active, grant, audit),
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
