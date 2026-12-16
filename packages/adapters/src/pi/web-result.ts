import { homedir } from 'node:os';
import type { McpClient } from '@earendil-works/pi-mcp';

const messages = {
  BLOCKED_ADDRESS: '目标解析到回环或内部地址，已阻止访问。请检查 hosts、DNS 和代理设置。',
  DNS: '域名解析失败，请检查 DNS 或网络连接。',
  TLS: '证书验证或 TLS 连接失败，请检查证书链、系统时间和代理设置。',
  TIMEOUT: '连接或读取超时。',
  EXTRACTION: '正文提取不完整，可对同一公开页面显式使用 raw 模式核对。',
  INVALID_ARGUMENTS: '参数不符合工具要求，请检查网址、查询或分页参数。',
  CACHE_MISS: '本轮未找到对应的缓存结果，请核对 responseId。',
  FETCH_FAILED: '网页抓取失败，无法确认具体网络原因。请检查目标站点和本机网络。',
  MCP_ERROR: '网页工具未能完成操作。',
};
export function webFailure(input: string) {
  const raw = input.split('Fallback options:', 1)[0] ?? '';
  if (/blocked (internal|private|loopback)|blocked.*address|ssrf|private ip/i.test(raw))
    return 'BLOCKED_ADDRESS';
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo|DNS lookup/i.test(raw)) return 'DNS';
  if (/certificate|cert_|unable_to_verify|tls|self.signed/i.test(raw)) return 'TLS';
  if (/timeout|timed out|ETIMEDOUT/i.test(raw)) return 'TIMEOUT';
  const http = raw.match(/\bHTTP(?: error| status)?[:\s]+([45]\d\d)\b/i);
  if (http) return `HTTP_${http[1]}` as `HTTP_${string}`;
  if (
    /extracted content appears incomplete|extract(?:ion|ing) failed|no readable content/i.test(raw)
  )
    return 'EXTRACTION';
  if (/invalid arguments|invalid url|must be|is required/i.test(raw)) return 'INVALID_ARGUMENTS';
  if (
    /no stored results for responseId|(?:responseId|artifact).*not found|not found.*responseId/i.test(
      raw,
    )
  )
    return 'CACHE_MISS';
  if (/fetch failed|fetch_content provider|ECONN|network error/i.test(raw)) return 'FETCH_FAILED';
  return 'MCP_ERROR';
}
export function webError(raw: string) {
  const code = webFailure(raw);
  return (
    '[' +
    code +
    '] ' +
    (code in messages ? messages[code as keyof typeof messages] : '目标服务器返回 HTTP 错误。')
  );
}

// 0.48.0 returns text even for mixed batches and cached research artifacts.
// Strip upstream guidance before Pi truncation so an orphaned tail cannot expose configuration.
export function redactWebText(text: string) {
  let safe = text
    .replace(
      /("(?:fetch_error|error)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi,
      (_, prefix: string) => `${prefix}"MCP_ERROR"`,
    )
    .replace(/^Fallback options:[^\n]*(?:\r?\n[ \t]*•[^\n]*)*/gim, '')
    .replace(/^(?:Search errors:|[^\n]{0,40}fallback failed:).*$/gim, '[MCP_ERROR]')
    .replace(
      /^([ \t]*-[ \t]+https?:\/\/[^\s]+:\s*Error - ).*$/gim,
      (_, prefix: string) => `${prefix}[FETCH_FAILED]`,
    )
    .replace(/^Error: .+$/gm, (line) => webError(line))
    .replace(
      /(?:•|\\u2022)\s*(?:Set|Enable|Add)\b(?=[^\n]*?(?:web-search\.json|fetchRouting\.|_API_KEY))[^\n]*?(?=\\n|\n|$)/gi,
      '',
    );
  for (const dir of [homedir(), process.env.PI_CODING_AGENT_DIR]) {
    if (!dir || dir.length < 3) continue;
    for (const path of [
      dir,
      dir.replaceAll('\\', '/'),
      dir.replaceAll('\\', '\\\\'),
      encodeURI(dir),
    ])
      safe = safe.replaceAll(path, '[local]');
  }
  return safe
    .replace(/(?:[a-z]:[\\/]+Users|\/home|\/Users)[\\/]+[^\\/\s"'<>]+/gi, '[local]')
    .replace(/(?:[a-z]:(?:%5c|%2f)Users|%2f(?:home|users))(?:%2f|%5c)[^\s"'<>]+/gi, '[local]')
    .replace(
      /\b[A-Z0-9_]+_(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|SECRET_KEY|UNLOCKER_ZONE)\b/g,
      '[credential]',
    )
    .replace(/(?:fetchRouting\.[\w.]+|web-search\.json|\b\w+ApiKey\b)/gi, '[config]')
    .replace(/Fallback options:/gi, '[config]');
}
export function resultId(text: string) {
  return text.match(
    /(?:^|\n)Artifact responseId: ([a-z0-9]{14})(?: \(retrievable via [\w-]+\))?\.\s*$/,
  )?.[1];
}

export type Evidence = {
  total: number;
  read: number;
  failed: number;
  passages: number;
  summary: boolean;
  errors: string[];
};
// Read only the in-process result cache. The stdio server omits structuredContent.
// Paged or malformed artifacts have unknown coverage, never infer zero from them.
export async function evidence(
  client: Pick<McpClient, 'callTool'>,
  id: string,
  signal: AbortSignal,
): Promise<Evidence | undefined> {
  try {
    const result = await client.callTool('get_search_content', { responseId: id }, { signal });
    const block = result.content[0];
    if (result.isError || block?.type !== 'text') return;
    const data = JSON.parse(block.text);
    if (
      data.type !== 'research' ||
      data.id !== id ||
      !Array.isArray(data.sources) ||
      !Array.isArray(data.passages)
    )
      return;
    const errors = new Set<string>();
    let read = 0,
      failed = 0;
    for (const s of data.sources) {
      if (s.fetched === true) read++;
      else if (typeof s.fetch_error === 'string') {
        failed++;
        errors.add(webFailure(s.fetch_error));
      }
    }
    return {
      total: data.sources.length,
      read,
      failed,
      passages: data.passages.length,
      summary: !!data.summary,
      errors: [...errors],
    };
  } catch {
    signal.throwIfAborted();
    return;
  }
}
export function coverage(requested: boolean, e?: Evidence) {
  const status = !requested
    ? '未请求正文'
    : !e
      ? '已请求正文，抓取统计不可用'
      : `已读取 ${e.read}，失败 ${e.failed}，未尝试 ${e.total - e.read - e.failed}`;
  return [
    status,
    e ? `证据片段 ${e.passages}` : undefined,
    e?.summary ? '含搜索摘要，摘要不能替代原文' : undefined,
    ...(e?.errors ?? []),
    '证据不足仅表示未取得足够片段，不能据此判定声明为假。',
  ]
    .filter(Boolean)
    .join(' · ');
}
