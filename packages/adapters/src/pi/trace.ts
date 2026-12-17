import type { RequestTrace, ToolTrace, TraceSink } from '@chordwork/core';
import type { AssistantMessage } from '@earendil-works/pi-ai';

type Message = { role: string; content?: unknown; tool_call_id?: string };
function length(content: unknown): number {
  if (typeof content === 'string') return content.length;
  if (!Array.isArray(content)) return 0;
  return content.reduce(
    (sum, p) => sum + (p?.type === 'text' && typeof p.text === 'string' ? p.text.length : 0),
    0,
  );
}

export class PiTrace {
  private requests = 0;
  private calls = 0;
  private byId = new Map<string, ToolTrace | null>();
  private sent = new Set<number>();
  constructor(
    private sink: TraceSink,
    private names: Set<string>,
  ) {}
  private write(row: RequestTrace | ToolTrace) {
    try {
      this.sink({ ...row });
    } catch {
      // A diagnostic failure must never fail a provider request.
      this.sink = () => {};
    }
  }
  measure(
    payload: unknown,
  ): Pick<
    RequestTrace,
    'manifest' | 'system' | 'user' | 'assistant' | 'definitions' | 'toolNames' | 'tools'
  > {
    const { messages, tools } = payload as { messages: Message[]; tools?: unknown };
    const sizes = {
      system: 0,
      user: 0,
      assistant: 0,
      definitions: tools ? JSON.stringify(tools).length : 0,
      // Read the final provider payload, keeping only names registered by the host.
      toolNames: Array.isArray(tools)
        ? tools.map((tool) => {
            const name = tool?.function?.name;
            return typeof name === 'string' && this.names.has(name) ? name : 'unknown';
          })
        : [],
      tools: [] as RequestTrace['tools'],
    };
    for (const m of messages) {
      const n = length(m.content);
      switch (m.role) {
        case 'system':
        case 'developer':
          sizes.system += n;
          break;
        case 'assistant':
          sizes.assistant += n;
          break;
        case 'user':
          sizes.user += n;
          break;
        case 'tool': {
          const tool = m.tool_call_id ? this.byId.get(m.tool_call_id) : null;
          const call = tool?.end !== undefined ? tool.id : null;
          sizes.tools.push({ call, length: n, repeat: call === null ? null : this.sent.has(call) });
          break;
        }
      }
    }
    return sizes;
  }
  begin(sizes: ReturnType<PiTrace['measure']>, purpose: RequestTrace['purpose'], allowed: boolean) {
    const start = Date.now();
    const row: RequestTrace = {
      ...sizes,
      kind: 'request',
      id: ++this.requests,
      purpose,
      start,
      state: allowed ? 'running' : 'blocked',
    };
    if (!allowed) {
      row.end = start;
      row.tools = [];
      row.toolNames = [];
      row.system = row.user = row.assistant = row.definitions = 0;
    } else for (const { call } of row.tools) if (call !== null) this.sent.add(call);
    this.write(row);
    return allowed ? row : undefined;
  }
  finish(row: RequestTrace, message: AssistantMessage, cacheReported: boolean | undefined) {
    row.end = Date.now();
    row.state = message.stopReason;
    const { input, output, cacheRead, cacheWrite } = message.usage;
    if (cacheReported !== undefined || input + output + cacheRead + cacheWrite > 0) {
      row.usage = { input, output, cacheRead, cacheWrite };
      row.cacheReported = cacheReported === true;
    }
    this.write(row);
    let batch = 0;
    for (const part of message.content) {
      if (part.type !== 'toolCall') continue;
      const call: ToolTrace = {
        kind: 'tool',
        id: ++this.calls,
        request: row.id,
        batch: ++batch,
        name: this.names.has(part.name) ? part.name : 'unknown',
        state: 'pending',
      };
      this.byId.set(part.id, this.byId.has(part.id) ? null : call);
      this.write(call);
    }
  }
  start(id: string) {
    const call = this.byId.get(id);
    if (call) {
      call.start = Date.now();
      call.state = 'running';
      this.write(call);
    }
  }
  mcp(id: string, summary: () => NonNullable<ToolTrace['mcp']>) {
    const call = this.byId.get(id);
    if (call?.name.startsWith('mcp__pi_web_access__')) call.mcp = summary();
  }
  end(id: string, result: unknown, failed: boolean, cancelled: boolean) {
    const call = this.byId.get(id);
    if (!call) return;
    const data = result as {
      content?: unknown;
      details?: { truncation?: { truncated?: boolean } };
    };
    call.end = Date.now();
    call.state = cancelled ? 'cancelled' : failed ? 'failed' : 'completed';
    call.length = length(data?.content);
    const truncated = data?.details?.truncation?.truncated;
    if (typeof truncated === 'boolean') call.truncated = truncated;
    this.write(call);
  }
}
