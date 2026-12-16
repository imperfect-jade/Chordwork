import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { ChatError } from '@chordwork/core';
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
const unavailable = '网页 MCP 不可用，请检查 Docker 和本地 chordwork/pi-web-access:0.48.0 镜像';
const docker = process.platform === 'win32' ? 'docker.exe' : 'docker';
const run = promisify(execFile);

// Only the host constructs the process invocation. No workspace, Pi home, secrets or arbitrary mcp.json.
async function connect(online: boolean, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const name = `cw-web-${randomUUID()}`;
  const transport = new StdioTransport({
    command: docker,
    cwd: homedir(),
    args: [
      'run',
      '--rm',
      '--pull=never',
      '--name',
      name,
      '-i',
      '--read-only',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--user=1000:1000',
      '--memory=384m',
      '--cpus=1',
      '--pids-limit=48',
      '--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=32m',
      '--env=HOME=/tmp',
      ...['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'].flatMap((key) => [
        `--env=${key}=`,
        `--env=${key.toUpperCase()}=`,
      ]),
      '--network',
      online ? 'bridge' : 'none',
      `chordwork/pi-web-access:${version}`,
    ],
  });
  const client = new McpClient({
    name: 'chordwork',
    version: '0.1.0',
    connectTimeoutMs: 15000,
    requestTimeoutMs: 110000,
  });
  async function close() {
    await client.close().catch(() => {});
    // The Docker daemon can outlive the CLI on cancellation. Target only our unique container.
    await run(docker, ['rm', '-f', name], {
      cwd: homedir(),
      windowsHide: true,
      timeout: 5000,
    }).catch(() => {});
  }
  const stop = () => void client.close().catch(() => {});
  signal?.addEventListener('abort', stop, { once: true });
  try {
    await client.connect(transport);
    if (client.serverInfo?.name !== 'pi-web-access' || client.serverInfo.version !== version)
      throw new Error();
    const tools = await client.listTools(signal ? { signal } : {});
    const expected = ['web_search', 'fetch_content', 'get_search_content', 'source_check'];
    if (
      tools.length !== expected.length ||
      !expected.every((name) => tools.some((t) => t.name === name))
    )
      throw new Error();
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
  const web = await connect(false, signal);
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
): ToolDefinition[] {
  return tools.map((tool) => ({
    name: createMcpToolName('pi-web-access', tool.name),
    label: `pi-web-access / ${tool.name}`,
    description: tool.description || tool.name,
    parameters: normalizeMcpInputSchema(tool.inputSchema) as ToolDefinition['parameters'],
    async execute(_id, args, signal) {
      if (!signal || signal.aborted || !active()) throw new Error('网页授权已结束');
      const params = args as Record<string, unknown>;
      await safeText(JSON.stringify(params));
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

export async function openWebAccess(active: () => boolean) {
  const web = await connect(true);
  try {
    return { tools: webTools(web.client, web.tools, active), close: web.close };
  } catch (e) {
    await web.close();
    throw e;
  }
}
