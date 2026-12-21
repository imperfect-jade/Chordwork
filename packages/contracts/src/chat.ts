import { z } from 'zod';
import { fileChangeSchema, fileRecoverySchema, fileVersion, toolRecordSchema } from './files.js';
import { gitPlanSchema } from './git.js';
import { approvalModeSchema, bindingVersionSchema, permissionSchema } from './projects.js';
import { priceSchema } from './services.js';

// Avoid dynamic evaluation when these schemas run under the local UI's CSP.
z.config({ jitless: true });

const id = z.uuid();
const count = z.int().nonnegative();
export const MAX_REQUEST_LIMIT = 100;
const maxRequests = z.int().min(1).max(MAX_REQUEST_LIMIT);
const limitSource = z.enum(['global', 'project', 'chat']);
const money = z.strictObject({
  currency: z.string().regex(/^[A-Z]{3}$/),
  nano: z.int().positive(),
});
const durationChange = z
  .union([z.int().positive().max(9007199254740), z.null(), z.literal('inherit')])
  .optional();
const limitSetting = z.strictObject({
  revision: count,
  replyMinutes: z.int().positive().optional(),
  requests: maxRequests.nullable().optional(),
  amount: money.nullable().optional(),
  commandSeconds: z.int().positive().optional().nullable(),
  seconds: z.int().positive().optional().nullable(),
});
const limitBook = z.record(z.string(), limitSetting);
export type LimitBook = z.infer<typeof limitBook>;
export const limitAction = z
  .strictObject({
    scope: limitSource,
    id: id.optional(),
    revision: count,
    replyMinutes: z.int().positive().max(35791).optional(),
    requests: z.union([maxRequests, z.null(), z.literal('inherit')]).optional(),
    seconds: durationChange,
    commandSeconds: durationChange,
    amount: z.union([money, z.null(), z.literal('inherit')]).optional(),
  })
  .refine(
    (a) =>
      [a.requests, a.amount, a.seconds, a.commandSeconds, a.replyMinutes].filter(
        (x) => x !== undefined,
      ).length === 1,
  )
  .refine((a) => a.replyMinutes === undefined || a.scope === 'global')
  .refine((a) => (a.scope === 'global' ? !a.id && !Object.values(a).includes('inherit') : !!a.id));
export type LimitAction = z.infer<typeof limitAction>;
export function limitKey(scope: LimitAction['scope'], id?: string) {
  return scope === 'global' ? scope : `${scope}:${id}`;
}
export function effectiveLimit(book: LimitBook = {}, projectId?: string, chatId?: string) {
  return resolveLimit(book, 'requests', projectId, chatId);
}
export function resolveLimit<K extends Exclude<keyof LimitBook[string], 'revision'>>(
  book: LimitBook = {},
  field: K,
  projectId?: string,
  chatId?: string,
) {
  for (const source of ['chat', 'project', 'global'] as const) {
    const target = source === 'chat' ? chatId : source === 'project' ? projectId : undefined;
    if (source !== 'global' && !target) continue;
    const value = book[limitKey(source, target)]?.[field];
    if (value !== undefined) return { source, value };
  }
  return { source: 'global' as const, value: null };
}
const usage = z.object({ input: count, output: count, cacheRead: count, cacheWrite: count });
const key = z.string().regex(/^[a-f0-9]{32}$/);
export const modelSchema = z.object({
  billing: z.enum(['local', 'plan', 'metered']).optional(),
  key,
  name: z.string(),
  endpoint: z.string(),
  service: z.string().optional(),
  label: z.string().optional(),
});
// Startup profiles get a fresh service ID on restart. Their fixed labels distinguish
// sources sharing an endpoint/model key. Saved profiles can be renamed in place.
export function matchesModelBinding(saved: ModelInfo, current: ModelInfo) {
  return (
    saved.key === current.key &&
    (saved.service === current.service || (!!saved.label && saved.label === current.label))
  );
}

export const connectionSchema = z.strictObject({
  baseUrl: z.string().trim().min(1).max(2048),
  model: z.string().trim().min(1).max(160),
  apiKey: z.string().trim().min(1).max(4096),
});
export const reviewerSchema = z.strictObject({ key: key.nullable() });
const preference = z.enum(['auto', 'bash', 'powershell']);
export const shellChangeSchema = z.strictObject({ chatId: id, mode: preference });
export type ShellChange = z.infer<typeof shellChangeSchema>;
export const resourceQuerySchema = z.union([
  z.strictObject({ projectId: id, bindingVersion: bindingVersionSchema }),
  z.strictObject({}),
]);
const skillRef = z.object({
  id: fileVersion,
  name: z.string(),
  scope: z.enum(['user', 'project']),
});
export const webSettingSchema = z.union([
  z.strictObject({ enabled: z.boolean() }),
  z.strictObject({ revoke: id }),
]);
export const webCheckSchema = z.object({ version: z.string(), tools: z.array(z.string()) });
export const mcpPreviewSchema = z.array(
  z.strictObject({
    scope: z.enum(['user', 'project']),
    entries: z.array(
      z.strictObject({
        name: z.string(),
        kind: z.enum(['stdio', 'http', 'override', 'unknown']),
        enabled: z.boolean().optional(),
      }),
    ),
    invalid: z.boolean(),
  }),
);
export const resourceListSchema = z.array(
  skillRef.extend({
    kind: z.enum(['extensions', 'skills', 'prompts', 'themes']),
    source: z.string(),
  }),
);
export type ResourceEntry = z.infer<typeof resourceListSchema>[number];
const reportPath = z.string().min(1).max(4096);
export const sendSchema = z.strictObject({
  id,
  chatId: id,
  projectId: id.optional(),
  bindingVersion: bindingVersionSchema.optional(),
  version: count,
  modelKey: key,
  permission: permissionSchema.optional(),
  initialPermission: permissionSchema.optional(),
  initialShell: preference.optional(),
  approvalMode: approvalModeSchema.optional(),
  initialApproval: approvalModeSchema.optional(),
  confirmFull: z.literal(true).optional(),
  skillId: fileVersion.optional(),
  frameReport: reportPath.optional(),
  maxRequests: maxRequests.optional(),
  input: z.string().trim().min(1).max(8000),
});
export const cancelSchema = z.strictObject({ chatId: id, id });
export const commandDecisionSchema = z.strictObject({
  chatId: id,
  turnId: id,
  id,
  allow: z.boolean(),
});
export const reviewTakeoverSchema = commandDecisionSchema.omit({ allow: true });
export const recentQuery = z.strictObject({ chatId: id, id, details: z.boolean() });
export const recentSchema = z.object({
  summary: z.string(),
  hasEvidence: z.boolean(),
  details: z.string().optional(),
});
const commandSchema = z.object({
  at: count.optional(),
  id,
  inputs: z
    .array(z.object({ path: z.string(), version: fileVersion }))
    .max(16)
    .optional(),
  baseline: z.array(z.object({ path: z.string(), version: fileVersion })).optional(),
  taskRevision: count.optional(),
  command: z.string(),
  execution: z.enum(['read-only', 'workspace-write', 'escalated', 'full']).optional(),
  justification: z.string().optional(),
  approval: z.enum(['user', 'policy', 'reviewer', 'full']).optional(),
  review: z
    .object({
      model: modelSchema.optional(),
      sent: z.boolean().optional(),
      currency: z.string().optional(),
      estimateNano: count.optional(),
      decision: z.enum(['allow', 'deny', 'ask', 'pending']),
      reason: z.string(),
      usage: usage.nullable(),
    })
    .optional(),
  cwd: z.string(),
  shell: z.object({ kind: z.enum(['bash', 'powershell']), path: z.string().min(1) }).optional(),
  toolchain: z
    .array(z.object({ name: z.enum(['node', 'npm.cmd', 'git']), path: z.string() }))
    .optional(),
  outputDirectory: z.string().optional(),
  observation: z
    .object({
      source: z.enum(['git', 'metadata']),
      paths: z.array(z.string().max(4096)).max(128),
      partial: z.boolean(),
    })
    .optional(),
  state: z.enum([
    'reviewing',
    'waiting',
    'running',
    'completed',
    'failed',
    'denied',
    'cancelled',
    'timed-out',
    'interrupted',
  ]),
  output: z.string(),
  outputStart: count,
  projectId: id.optional(),
  dispatchedAt: count.optional(),
  startedAt: count.optional(),
  stopRequestedAt: count.optional(),
  stopReason: z.enum(['turn', 'agent', 'user', 'shutdown']).optional(),
  retained: z.boolean().optional(),
  managed: z.literal(true).optional(),
  purpose: z.enum(['task', 'temporary', 'preview']).optional(),
  userRequest: z.string().max(500).optional(),
  artifact: z
    .object({ path: z.string(), version: fileVersion.optional(), verifiedAt: count.optional() })
    .optional(),
  requiresArtifact: id.optional(),
  queuedAt: count.optional(),
  preview: z
    .object({
      url: z
        .string()
        .max(2048)
        .regex(/^http:\/\/(?:127\.0\.0\.1|\[::1\]):\d+\/[^\s?#]*$/),
      at: count,
    })
    .optional(),
  backgroundAt: count.optional(),
  exitedAt: count.optional(),
  delivery: z.enum(['pending', 'sending', 'delivered']).optional(),
  timeout: z.int().positive().optional(),
  timeoutSource: z.enum(['agent', 'default', ...limitSource.options]).optional(),
  taskRemainingMs: count.optional(),
  exitCode: z.int().optional(),
  error: z.string().optional(),
});
export const commandControlSchema = reviewTakeoverSchema.extend({
  action: z.enum(['read', 'background', 'retain', 'stop']),
  offset: count.optional(),
});
export type CommandControl = z.infer<typeof commandControlSchema>;
export const commandSnapshotSchema = z.object({
  command: commandSchema,
  actions: z.array(z.enum(['background', 'retain', 'stop'])),
});
export type CommandDecision = z.infer<typeof commandDecisionSchema>;
export type CommandRecord = z.infer<typeof commandSchema>;
export const pairingSchema = z.strictObject({ code: z.string().trim().length(12) });
export const tokenSchema = z.object({ token: z.string().min(32) });
const source = z.object({ text: z.string(), turn: count });
const managedTask = z.object({
  id: z.int().positive(),
  revision: count,
  goal: source,
  constraints: z.array(source),
  acceptance: z.array(source),
  state: z.enum(['active', 'paused', 'ended']),
  steps: z.array(
    z.object({
      text: z.string(),
      state: z.enum(['pending', 'running', 'blocked', 'unverified', 'cancelled', 'done']),
      operation: z.string().optional(),
    }),
  ),
});
export type ManagedTask = z.infer<typeof managedTask>;
export const chatSchema = z.object({
  id,
  projectId: id.optional(),
  permission: permissionSchema.optional(),
  shellPreference: preference.optional(),
  approval: approvalModeSchema.optional(),
  contextStart: count.optional(),
  taskRevision: count.optional(),
  workflow: z.object({ id, stage: z.literal('discussion') }).optional(),
  title: z.string(),
  model: modelSchema,
  updated: count,
  version: count,
  running: z.boolean(),
  awaitingReply: z.literal(true).optional(),
});
const questionId = z.string().trim().min(1);
const uniqueIds = (items: { id: string }[]) =>
  new Set(items.map((x) => x.id)).size === items.length;
export const questionsSchema = z
  .array(
    z.strictObject({
      id: questionId,
      title: questionId,
      short: questionId.optional(),
      multi: z.boolean().optional(),
      choices: z
        .array(
          z.strictObject({
            id: questionId,
            label: questionId,
            hint: questionId.optional(),
            recommended: z.boolean().optional(),
          }),
        )
        .refine(uniqueIds),
    }),
  )
  .min(1)
  .refine(uniqueIds);
const answersSchema = z
  .array(
    z
      .strictObject({
        id: questionId,
        ids: z.array(questionId).refine((ids) => new Set(ids).size === ids.length),
        text: z.string(),
      })
      .refine((a) => a.ids.length > 0 || !!a.text.trim()),
  )
  .min(1)
  .refine(uniqueIds);
const responseSchema = z.union([
  z.strictObject({ answers: answersSchema }),
  z.strictObject({ message: z.string().refine((s) => !!s.trim()) }),
]);
export const questionReplySchema = z.strictObject({
  chatId: id,
  turnId: id,
  id,
  response: responseSchema,
});
export type QuestionReply = z.infer<typeof questionReplySchema>;
export type Questions = z.infer<typeof questionsSchema>;
const quotaKind = z.enum(['requests', 'seconds', 'amount']);
const quotaLine = z.strictObject({
  kind: quotaKind,
  limit: count.nullable(),
  used: count,
  reserved: count,
  required: z.int().positive(),
  currency: z.string().optional(),
});
export type QuotaLine = z.infer<typeof quotaLine>;
export const quotaDecision = z.strictObject({
  chatId: id,
  turnId: id,
  offer: id,
  change: z.union([
    z.literal('end'),
    z.strictObject({ kind: quotaKind, add: z.int().positive().nullable() }),
  ]),
});
export type QuotaDecision = z.infer<typeof quotaDecision>;
const quotaRecord = z.object({
  offer: id.optional(),
  lines: z.array(quotaLine),
  log: z.array(
    z.object({
      decision: quotaDecision,
      at: count,
      actor: z.literal('owner'),
      before: z.array(quotaLine),
    }),
  ),
});
export function available(q: QuotaLine) {
  return q.limit === null ? Infinity : Math.max(0, q.limit - q.used - q.reserved);
}
export function blocked(q: QuotaLine) {
  return available(q) < q.required;
}
export function adjustQuota(lines: QuotaLine[], change: QuotaDecision['change']) {
  if (change === 'end') return lines;
  const line = lines.find((q) => q.kind === change.kind);
  if (!line || line.limit === null || !blocked(line)) throw new Error('该项无需追加');
  if (change.kind === 'seconds' && change.add !== null && change.add % 1000 !== 0)
    throw new Error('请按整秒延长执行时长');
  const limit = change.add === null ? null : line.limit + change.add;
  if (limit !== null && (!Number.isSafeInteger(limit) || limit <= line.limit))
    throw new Error('无效增量');
  return lines.map((q) => (q === line ? { ...q, limit } : q));
}
export const loopGuidance = z.strictObject({
  chatId: id,
  turnId: id,
  input: z.string().trim().min(1).max(8000),
});
export type LoopGuidance = z.infer<typeof loopGuidance>;
export const loopDecision = z.strictObject({
  chatId: id,
  turnId: id,
  id,
  choice: z.enum(['normal', 'intervene']),
});
export type LoopDecision = z.infer<typeof loopDecision>;
export const turnSchema = z.object({
  id,
  chatId: id,
  input: z.string(),
  answer: z.string(),
  handoff: z.string().optional(),
  loop: z
    .object({
      id,
      state: z.enum([
        'warn',
        'stop',
        'suspect',
        'paused',
        'resolved',
        'normal',
        'intervene',
        'conflict',
        'closed',
      ]),
      period: count,
      tools: z.array(z.string()),
      checks: count,
      reason: z.string(),
      at: count,
    })
    .optional(),
  quota: quotaRecord.optional(),
  continuedFrom: id.optional(),
  questions: z
    .array(
      z.object({
        id,
        offset: count,
        items: questionsSchema,
        response: responseSchema.optional(),
        askedAt: count.optional(),
        deadline: count.optional(),
        waitedMs: count.optional(),
      }),
    )
    .optional(),
  thinking: z.string().optional(),
  webAccess: z.literal(true).optional(),
  webApproval: z
    .object({ id, tool: z.string(), args: z.string(), session: z.boolean() })
    .optional(),
  skill: skillRef.optional(),
  memoryRefs: z.array(z.string()).optional(),
  seconds: count.optional(),
  timeSource: limitSource.optional(),
  executedMs: count.optional(),
  amountLimit: money.optional(),
  amountSource: limitSource.optional(),
  limitSource: z.union([limitSource, z.literal('turn')]).optional(),
  costs: z
    .array(
      z.object({
        model: z.string(),
        billing: z.enum(['metered', 'plan', 'local']),
        purpose: z.enum(['chat', 'compaction', 'review']),
        price: priceSchema.optional(),
        estimateNano: count.optional(),
      }),
    )
    .optional(),
  requests: count.optional(),
  frameReport: z
    .object({ path: reportPath, version: fileVersion, pluginVersion: z.string() })
    .optional(),
  created: count,
  bindingVersion: bindingVersionSchema.optional(),
  omitted: count,
  permission: permissionSchema.optional(),
  initialPermission: permissionSchema.optional(),
  initialShell: preference.optional(),
  approvalMode: approvalModeSchema.optional(),
  initialApproval: approvalModeSchema.optional(),
  confirmFull: z.literal(true).optional(),
  maxRequests: z.int().positive().optional(),
  tools: z.array(toolRecordSchema).optional(),
  shellNotice: z.string().optional(),
  commands: z.array(commandSchema).optional(),
  fileApproval: z
    .object({
      id,
      path: z.string(),
      action: z.enum(['replace', 'delete', 'git']),
      git: gitPlanSchema.optional(),
      source: z.string().optional(),
      operation: z.enum(['move', 'copy']).optional(),
      bytes: count,
      backup: z.enum(['text', 'temporary', 'oversized', 'sensitive', 'directory', 'index']),
      tree: z
        .array(
          z.discriminatedUnion('directory', [
            z.object({ path: z.string(), directory: z.literal(true) }),
            z.object({
              path: z.string(),
              directory: z.literal(false),
              bytes: count,
              backup: z.enum(['text', 'temporary', 'oversized', 'sensitive', 'intermediate']),
            }),
          ]),
        )
        .optional(),
      earlier: z.enum(['created', 'modified']).optional(),
      newBytes: count.optional(),
    })
    .optional(),
  reconciled: z.array(z.string()).optional(),
  taskUpdates: z.array(managedTask).optional(),
  changes: z.array(fileChangeSchema).optional(),
  recoveries: z.array(fileRecoverySchema).optional(),
  status: z.enum(['running', 'completed', 'failed', 'cancelled', 'interrupted', 'paused']),
  error: z.string().nullable(),
  usage: usage.nullable(),
  cacheUsage: z.object({ input: count, read: count }).optional(),
  contextUsage: z.object({ used: count.nullable(), capacity: z.int().positive() }).optional(),
  compaction: z
    .object({
      state: z.enum(['started', 'completed', 'failed']),
      requests: count,
      usage: usage.nullable(),
    })
    .optional(),
});
export const taskQuerySchema = z.discriminatedUnion('scope', [
  z.strictObject({ scope: z.literal('chat'), chatId: id }),
  z.strictObject({ scope: z.literal('project'), projectId: id }),
  z.strictObject({ scope: z.literal('all') }),
]);
export type TaskQuery = z.infer<typeof taskQuerySchema>;
export const taskCommandSchema = commandSchema.pick({
  id: true,
  command: true,
  state: true,
  at: true,
  managed: true,
  startedAt: true,
  backgroundAt: true,
  exitedAt: true,
  dispatchedAt: true,
  stopRequestedAt: true,
  exitCode: true,
  purpose: true,
  retained: true,
  preview: true,
  execution: true,
  approval: true,
});
export const taskListSchema = z.array(
  z.object({
    turn: turnSchema.pick({ id: true, chatId: true, status: true }),
    chatTitle: z.string(),
    projectName: z.string(),
    command: taskCommandSchema,
    visibleAt: count,
    outputSize: count,
  }),
);
export type TaskSummaryRecord = z.infer<typeof taskListSchema>[number];
export const taskPanelDelayMs = 60000;
export function approvedHostPreview(
  command: Pick<CommandRecord, 'execution' | 'approval' | 'purpose'>,
) {
  return (
    command.purpose === 'preview' &&
    ((command.execution === 'escalated' && command.approval === 'user') ||
      (command.execution === 'full' && command.approval === 'full'))
  );
}

export function taskVisibleAt(command: Omit<CommandRecord, 'output'>) {
  if (!command.managed || command.startedAt === undefined) return Infinity;
  if (command.retained || command.purpose === 'preview') return 0;
  if (command.purpose === 'temporary') return Infinity;
  if (command.userRequest) return 0;
  const at = command.startedAt + taskPanelDelayMs;
  if (command.state === 'running') return at;
  return (command.exitedAt ?? command.at ?? command.startedAt) >= at ? 0 : Infinity;
}
export const historySchema = z.object({ chat: chatSchema, turns: z.array(turnSchema) });
export const indexSchema = z.object({
  limits: limitBook.optional(),
  webEnabled: z.boolean().optional(),
  webSessions: z.array(id).optional(),
  reviewer: key.optional(),
  chats: z.array(chatSchema),
  models: z.array(modelSchema),
});
export const eventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready') }),
  reviewTakeoverSchema.extend({ type: z.literal('command-updated') }),
  z.object({ type: z.literal('models') }),
  z.object({ type: z.literal('mcp') }),
  z.object({ type: z.literal('projects') }),
  z.object({ type: z.literal('edit-undone'), chatId: id, turnId: id, path: z.string() }),
  z.object({ type: z.literal('files-recovered'), chatId: id }),
  z.object({ type: z.literal('turn'), chat: chatSchema, turn: turnSchema }),
]);
export type ModelInfo = z.infer<typeof modelSchema>;
export type ConnectionInput = z.infer<typeof connectionSchema>;
export type SendInput = z.infer<typeof sendSchema>;
export type Chat = z.infer<typeof chatSchema>;
export type Turn = z.infer<typeof turnSchema>;
export type History = z.infer<typeof historySchema>;
export type ChatIndex = z.infer<typeof indexSchema>;
export type ChatEvent = z.infer<typeof eventSchema>;
