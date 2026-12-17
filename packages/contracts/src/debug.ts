import { z } from 'zod';
import { turnSchema } from './chat.js';

const count = z.int().nonnegative();
const id = z.int().positive();
const request = z.object({
  kind: z.literal('request'),
  id,
  purpose: z.enum(['chat', 'compaction']),
  start: count,
  end: count.optional(),
  state: z.enum([
    'running',
    'pending',
    'deferred',
    'blocked',
    'stop',
    'length',
    'toolUse',
    'error',
    'aborted',
  ]),
  usage: turnSchema.shape.usage.unwrap().optional(),
  cacheReported: z.boolean().optional(),
  manifest: z
    .object({
      estimated: count,
      room: count.optional(),
      requested: count.optional(),
      automatic: z.boolean().optional(),
      beforeCompression: count.optional(),
      shortfall: count.optional(),
      output: count,
      window: count,
      limit: count,
      used: count,
      revision: count.optional(),
      rules: z.string().optional(),
      included: z.array(z.string()),
      omitted: z.array(z.string()),
    })
    .optional(),
  system: count,
  user: count,
  assistant: count,
  definitions: count,
  toolNames: z.array(z.string().max(128)).optional(),
  tools: z.array(z.object({ call: id.nullable(), length: count, repeat: z.boolean().nullable() })),
});
const webError = z
  .string()
  .regex(
    /^(?:BLOCKED_ADDRESS|DNS|TLS|TIMEOUT|EXTRACTION|INVALID_ARGUMENTS|CACHE_MISS|FETCH_FAILED|MCP_ERROR|HTTP_[45]\d\d)$/,
  );
const webTrace = z.object({
  args: z.object({
    queries: count.optional(),
    urls: count.optional(),
    numResults: count.optional(),
    offset: count.optional(),
    limit: count.optional(),
    urlIndex: count.optional(),
    queryIndex: count.optional(),
    findText: z.boolean().optional(),
    fetchContent: z.boolean().optional(),
    mode: z.enum(['raw', 'answer', 'extract']).optional(),
    provider: z.enum(['exa', 'auto', 'brave', 'tavily', 'perplexity', 'gemini']).optional(),
  }),
  responseId: z
    .string()
    .regex(/^[a-z0-9]{14}$/)
    .optional(),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  error: webError.optional(),
  evidence: z
    .object({
      total: count,
      read: count,
      failed: count,
      passages: count,
      summary: z.boolean(),
      errors: z.array(webError),
    })
    .optional(),
});
const tool = z.object({
  kind: z.literal('tool'),
  id,
  request: id,
  batch: id,
  name: z.string().max(128),
  start: count.optional(),
  end: count.optional(),
  state: z.enum(['pending', 'running', 'completed', 'failed', 'cancelled', 'denied']),
  length: count.optional(),
  truncated: z.boolean().optional(),
  mcp: webTrace.optional(),
  approval: z
    .object({
      start: count,
      end: count.optional(),
      decision: z.enum(['approved', 'denied', 'cancelled']).optional(),
    })
    .optional(),
});
export const debugRowSchema = z.discriminatedUnion('kind', [request, tool]);
export type RequestTrace = z.infer<typeof request>;
export type ToolTrace = z.infer<typeof tool>;
export const debugQuerySchema = z.strictObject({
  chatId: z.uuid(),
  turnId: z.uuid().optional(),
  offset: count.max(2147483647).optional(),
});
export type DebugQuery = z.infer<typeof debugQuerySchema>;
const summary = turnSchema
  .pick({
    id: true,
    created: true,
    status: true,
    usage: true,
    cacheUsage: true,
    contextUsage: true,
    compaction: true,
    requests: true,
  })
  .extend({
    seq: count,
    detail: z.enum(['none', 'partial', 'active', 'complete']),
    calls: count.optional(),
    reported: count.optional(),
    cached: count.optional(),
    waiting: z.boolean(),
  });
export type DebugTurn = z.infer<typeof summary>;
export const debugPageSchema = z.object({
  turns: z.array(summary),
  rows: z.array(debugRowSchema),
  more: z.boolean(),
});
export const debugActionSchema = z.union([
  z.strictObject({ enabled: z.boolean() }),
  z.strictObject({ clear: z.literal(true) }),
]);
export type DebugAction = z.infer<typeof debugActionSchema>;
export const debugSettingsSchema = z.object({ enabled: z.boolean(), recent: z.uuid().optional() });
