import { ChatError } from '@chordwork/core';
import { lintSource } from '@secretlint/core';
import { recommendedRules } from '@secretlint/core/builtin';
import { creator } from '@secretlint/core/builtin/rules/pattern';

// In-memory only. Project configuration and suppression comments are untrusted.
const rules = recommendedRules
  .filter((rule) => !rule.meta.id.endsWith('filter-comments'))
  .map((rule) => ({ id: rule.meta.id, rule }));
const patterns = [
  /(?:^|[^a-z0-9])(?:api[_-]?key|access[_-]?key(?:[_-]?id)?|token|password|passwd|secret(?:[_-]?(?:access[_-]?)?key)?)["']?\s*[:=]\s*["']?(?!process\.env\.|import\.meta\.env\.)[a-z0-9._+/=-]{8,}/gi,
  /\bBearer\s+[a-z0-9._+/=-]{12,}/gi,
  /\bsk-[a-z0-9_-]{20,}/gi,
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g,
].map((pattern) => pattern.toString());
const config = {
  rules: [
    ...rules,
    {
      id: creator.meta.id,
      rule: creator,
      options: { patterns: [{ name: 'credentials', patterns }] },
    },
  ],
};

export async function containsSecret(content: string) {
  if (!content) return false;
  try {
    const result = await lintSource({
      source: { filePath: 'source.txt', content, contentType: 'text' },
      options: { config, maskSecrets: true, noPhysicFilePath: true },
    });
    return result.messages.length > 0;
  } catch {
    // Neither rule diagnostics nor exceptions may cross the tool boundary.
    throw new ChatError(503, '无法完成敏感信息检查，已阻止传输');
  }
}

export async function safeText(content: string) {
  if (await containsSecret(content))
    throw new ChatError(403, '检测到疑似凭据，已阻止操作。请使用不含凭据的样本，不要尝试绕过检查');
  return content;
}
