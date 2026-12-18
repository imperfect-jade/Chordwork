import { z } from 'zod';

const name = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .regex(/^[^\p{Cc}]+$/u);
const address = z.string().trim().min(1).max(2048);
const models = z
  .array(name)
  .min(1)
  .max(100)
  .refine((items) => new Set(items).size === items.length);
const protocol = z.enum(['chat-completions', 'responses', 'anthropic', 'gemini']).optional();
export function automaticOutput(
  windowSize: number,
  ceiling: number | undefined,
  knownWindow: boolean,
) {
  const target = knownWindow ? Math.min(16384, Math.max(2048, Math.floor(windowSize / 8))) : 4096;
  return Math.min(target, ceiling ?? target);
}
const windowSize = z.int().min(8192).max(10000000);
const outputSize = z.int().min(1).max(1000000);
const rate = z.number().finite().nonnegative();
export const manualPrice = z.strictObject({
  currency: z.string().regex(/^[A-Z]{3}$/),
  input: rate.optional(),
  output: rate.optional(),
  cacheRead: rate.optional(),
  cacheWrite: rate.optional(),
});
export const priceSchema = manualPrice.extend({
  source: z.enum(['manual', 'pi']),
  version: z.string(),
});
export type ModelPrice = z.infer<typeof priceSchema>;
const limits = z
  .array(
    z.strictObject({
      model: name,
      price: manualPrice.optional(),
      contextWindow: windowSize.optional(),
      maxTokens: outputSize.optional(),
    }),
  )
  .max(100);
export const limitQuery = z.strictObject({ baseUrl: address, protocol, models });
export const effectiveLimits = z.array(
  z.object({
    model: name,
    source: z.enum(['pi', 'estimate', 'endpoint']),
    price: priceSchema.optional(),
    capacity: windowSize.optional(),
    ceiling: outputSize.optional(),
    contextWindow: windowSize,
    maxTokens: outputSize,
  }),
);
const fields = {
  protocol,
  label: name,
  baseUrl: address,
  models,
  billing: z.enum(['metered', 'plan', 'local']),
  tokenField: z.enum(['auto', 'max_tokens', 'max_completion_tokens']),
};
export const profileRef = z.strictObject({ id: z.uuid(), revision: z.int().positive() });
export const saveServiceSchema = z.strictObject({
  ...fields,
  limits: limits.optional(),
  contextWindow: windowSize.optional(),
  maxTokens: outputSize.optional(),
  previous: profileRef.optional(),
  remember: z.boolean(),
  apiKey: z
    .string()
    .trim()
    .min(1)
    .max(4096)
    .regex(/^[\x21-\x7e]+$/)
    .optional(),
});
export const serviceActionSchema = profileRef.extend({
  action: z.enum(['enable', 'disable', 'remove']),
});
export const catalogSchema = z.strictObject({
  protocol,
  baseUrl: address,
  apiKey: saveServiceSchema.shape.apiKey,
});
export const checkServiceSchema = profileRef.extend({
  kind: z.literal('tools').optional(),
  model: name,
  confirm: z.literal(true),
});
export const reportSchema = z.object({
  kind: z.literal('tools').optional(),
  model: name,
  at: z.int(),
  elapsed: z.int(),
  ok: z.boolean(),
  text: z.boolean(),
  usage: z.boolean(),
  detail: z.string(),
});
export const accountProvider = z.enum(['openai', 'google-ai-ultra']);
export const serviceSchema = profileRef.extend({
  ...fields,
  limits,
  endpointLimits: z
    .array(z.object({ model: name, capacity: windowSize, ceiling: outputSize.optional() }))
    .max(100)
    .optional(),
  enabled: z.boolean(),
  accountProvider: accountProvider.optional(),
  source: z.enum(['session', 'keyring', 'environment', 'demo', 'legacy', 'anonymous', 'oauth']),
  checks: z.array(reportSchema),
});
export const serviceViewSchema = serviceSchema.extend({
  hasKey: z.boolean(),
  effective: effectiveLimits,
  contextWindow: windowSize,
  maxTokens: outputSize,
});
export const servicesSchema = z.array(serviceViewSchema);
export const discoveredSchema = z.array(name).max(1000);
export type ServiceRecord = z.infer<typeof serviceSchema>;
export type ServiceView = z.infer<typeof serviceViewSchema>;
export type SaveService = z.infer<typeof saveServiceSchema>;
export type ServiceAction = z.infer<typeof serviceActionSchema>;
export type ServiceCheck = z.infer<typeof checkServiceSchema>;
export type CheckReport = z.infer<typeof reportSchema>;

export const hostSchema = z.object({
  host: z.string(),
  platform: z.string(),
  folderPicker: z.boolean().optional(),
  checkedAt: z.int().nullable(),
  harnesses: z.array(
    z.object({
      name: z.string(),
      path: z.string().nullable(),
      version: z.string().nullable(),
      login: z.enum(['unchecked', 'signed-in', 'signed-out', 'unknown', 'api-key', 'builtin']),
    }),
  ),
});
export type HostInfo = z.infer<typeof hostSchema>;

export type AccountProvider = z.infer<typeof accountProvider>;
export const loginSchema = z.strictObject({ provider: accountProvider });
export const loginTicket = z.strictObject({ id: z.uuid(), url: z.url({ protocol: /^https$/ }) });
export const loginQuery = z.strictObject({ id: z.uuid(), cancel: z.boolean() });
export const loginResult = z.enum(['pending', 'connected', 'cancelled']);
