import { type PiConnection, probeToolCall } from '@chordwork/adapters';
import { type CheckReport, discoveredSchema, type ServiceRecord } from '@chordwork/contracts';
import { ChatError } from '@chordwork/core';
import { openDirectSession } from './direct.js';

export async function listRemoteModels(
  baseUrl: string,
  secret: string | undefined,
  protocol?: PiConnection['protocol'],
) {
  try {
    const response = await fetch(`${baseUrl}${protocol === 'anthropic' ? '/v1' : ''}/models`, {
      headers: !secret
        ? {}
        : protocol === 'anthropic'
          ? { 'x-api-key': secret, 'anthropic-version': '2023-06-01' }
          : protocol === 'gemini'
            ? { 'x-goog-api-key': secret }
            : { Authorization: `Bearer ${secret}` },
      signal: AbortSignal.timeout(9000),
      redirect: 'error',
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new ChatError(502, `HTTP ${response.status} · 无法列出模型，请检查凭据或手动填写 ID`);
    }
    const buffers: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > 2097152) throw new Error();
      buffers.push(chunk);
    }
    const payload: unknown = JSON.parse(Buffer.concat(buffers).toString());
    const data =
      protocol === 'gemini'
        ? (payload as { models?: unknown }).models
        : (payload as { data?: unknown }).data;
    if (!Array.isArray(data)) throw new Error();
    const ids = discoveredSchema.parse(
      data.map((m) => (protocol === 'gemini' ? m?.name?.replace(/^models\//, '') : m?.id)),
    );
    const models = [...new Set(ids.filter((id) => !secret || !id.includes(secret)))].sort();
    const limits: NonNullable<ServiceRecord['endpointLimits']> = [];
    for (const [i, row] of data.entries()) {
      const model = ids[i];
      const capacity = row.context_window ?? row.context_length;
      const ceiling = row.max_output_tokens ?? row.top_provider?.max_completion_tokens;
      if (
        !model ||
        !models.includes(model) ||
        !Number.isSafeInteger(capacity) ||
        capacity < 8192 ||
        capacity > 10000000
      )
        continue;
      limits.push({
        model,
        capacity,
        ...(Number.isSafeInteger(ceiling) && ceiling > 0 && ceiling <= 1000000 ? { ceiling } : {}),
      });
    }
    return { models, limits };
  } catch (error) {
    if (error instanceof ChatError) throw error;
    throw new ChatError(502, '无法读取模型列表，可手动填写模型 ID');
  }
}

function diagnostic(status: number) {
  if (status === 401) return '认证失败，请检查 API 密钥';
  if (status === 403) return '服务拒绝访问，请检查权限和地域';
  if (status === 404) return '未找到模型或接口，请核对模型 ID 与根地址';
  if (status === 429) return '触发限流或额度不足';
  if (status >= 500) return '服务端暂时不可用';
  if (status >= 400) return '请求被拒绝，请检查模型和参数兼容性';
  return '未获得完整的流式文本，请核对端点、网络和协议';
}

// Never attach a conversation, workspace, prior messages or arbitrary user data to this request.
export async function testConnection(config: PiConnection): Promise<CheckReport> {
  const start = Date.now();
  let status = 0;
  let text = false;
  let usage = false;
  let ok = false;
  let timedOut = false;
  const session = await openDirectSession({
    connection: {
      ...config,
      maxTokens: Math.min(config.maxTokens, 64),
      onResponseStatus: (value) => {
        status = value;
      },
    },
    maxRequests: 1,
  });
  const timer = setTimeout(() => {
    timedOut = true;
    void session.cancel();
  }, 30000);
  try {
    const result = await session.run('Reply with exactly CHORDWORK_OK.', (event) => {
      if (event.type === 'text' && event.delta.trim()) text = true;
      if (event.type === 'usage') usage = true;
    });
    ok = result.status === 'completed' && text && result.text.trim() === 'CHORDWORK_OK';
  } finally {
    clearTimeout(timer);
    await session.close();
  }
  const detail = ok
    ? '固定短句验证通过'
    : timedOut
      ? '请求超时'
      : text
        ? '已收到文本，但未完整返回约定短句'
        : diagnostic(status);
  return {
    model: config.model,
    at: Date.now(),
    elapsed: Date.now() - start,
    ok,
    text,
    usage,
    detail: status && !ok ? `HTTP ${status} · ${detail}` : detail,
  };
}

export async function testTools(config: PiConnection): Promise<CheckReport> {
  const start = Date.now();
  let status = 0;
  const signal = AbortSignal.timeout(30000);
  const { ok, usage } = await probeToolCall(
    {
      ...config,
      onResponseStatus: (value) => {
        status = value;
      },
    },
    signal,
  ).catch(() => ({ ok: false, usage: false }));
  return {
    kind: 'tools',
    model: config.model,
    at: Date.now(),
    elapsed: Date.now() - start,
    ok,
    usage,
    text: false,
    detail: ok
      ? '工具调用格式验证通过'
      : signal.aborted
        ? '工具测试超时'
        : status >= 400
          ? diagnostic(status)
          : '未收到符合要求的工具调用',
  };
}
