import { z } from 'zod';
import { bindingVersionSchema } from './projects.js';

const path = z.string().min(1).max(4096);
const projectId = z.uuid();
const projectBinding = { projectId, bindingVersion: bindingVersionSchema.optional() };
export const fileVersion = z.string().regex(/^[a-f0-9]{64}$/);
// Legacy proposals contain text. Direct edits reference their durable before/after images.
const changeBase = z.object({ path, version: fileVersion.nullable() });
export const fileChangeSchema = z.union([
  changeBase.extend({
    applied: z.object({
      turnId: z.uuid(),
      // Null represents a deleted file, distinct from the hash of empty text.
      version: fileVersion.nullable(),
      lines: z
        .object({ added: z.int().nonnegative(), removed: z.int().nonnegative() })
        .nullable()
        .optional(),
      command: z.boolean().optional(),
      directory: z.boolean().optional(),
      source: path.optional(),
      operation: z.enum(['move', 'copy']).optional(),
      movedTo: path.optional(),
      movedVersion: fileVersion.optional(),
      opaque: z.boolean().optional(),
      capture: z.enum(['temporary', 'expired', 'oversized', 'sensitive']).optional(),
      undone: z.boolean().optional(),
      recovery: z
        .object({
          mode: z.enum(['file', 'turn', 'checkpoint']),
          action: z.enum(['restore', 'delete', 'unchanged']),
          afterTurn: z.int().nonnegative(),
        })
        .optional(),
    }),
    text: z.never().optional(),
  }),
  changeBase.extend({ text: z.string(), applied: z.never().optional() }),
]);
export const editRefSchema = z.strictObject({
  turnId: z.uuid(),
  path,
  version: fileVersion.nullable().optional(),
  bindingVersion: bindingVersionSchema.optional(),
});
const recoveryMode = z.enum(['turn', 'checkpoint']);
const recoveryTarget = {
  chatId: z.uuid(),
  turnId: z.uuid(),
  mode: recoveryMode,
  paths: z.array(path).min(1).optional(),
  bindingVersion: bindingVersionSchema.optional(),
};
export const recoveryPreviewRequestSchema = z.strictObject(recoveryTarget);
export const recoveryApplyRequestSchema = z.strictObject({
  ...recoveryTarget,
  confirmation: fileVersion,
});
export const recoveryPreviewSchema = z.object({
  confirmation: fileVersion.nullable(),
  warning: z.string().optional(),
  entries: z.array(
    z.object({
      path,
      action: z.enum(['restore', 'delete', 'unchanged', 'conflict']),
      directory: z.boolean().optional(),
      reason: z.string().optional(),
    }),
  ),
});
export const fileRecoverySchema = z.object({
  id: z.uuid(),
  mode: recoveryMode,
  state: z.enum(['running', 'completed', 'partial', 'interrupted']),
  completed: z.array(path),
  pending: z.array(path),
  error: z.string().optional(),
});
export type RecoveryTarget = z.infer<typeof recoveryPreviewRequestSchema>;
export type RecoveryPreview = z.infer<typeof recoveryPreviewSchema>;
export type FileRecovery = z.infer<typeof fileRecoverySchema>;
export const toolRecordSchema = z.object({
  at: z.int().nonnegative().optional(),
  search: z
    .object({ tool: z.enum(['find', 'grep']), filtered: z.boolean(), truncated: z.boolean() })
    .optional(),
  action: z.enum([
    'list',
    'search',
    'read',
    'edit',
    'write',
    'delete',
    'mkdir',
    'move',
    'copy',
    'check',
    'history',
    'git',
    'diff',
  ]),
  file: path.optional(),
  state: z.enum(['completed', 'denied', 'conflict', 'failed', 'cancelled']),
});
export type FileChange = z.infer<typeof fileChangeSchema>;
const kind = z.enum(['path', 'text']);
export const fileRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('editor'),
    projectId,
    bindingVersion: bindingVersionSchema,
    path: z.string().max(4096),
  }),
  z.strictObject({ action: z.literal('list'), ...projectBinding, path: z.string().max(4096) }),
  z.strictObject({
    action: z.literal('search'),
    ...projectBinding,
    query: z.string().trim().min(1).max(256),
    kind,
  }),
  z.strictObject({ action: z.literal('read'), ...projectBinding, path }),
  z.strictObject({ action: z.literal('mkdir'), ...projectBinding, path }),
  z.strictObject({
    action: z.literal('save'),
    ...projectBinding,
    path,
    text: z.string(),
    version: fileVersion.nullable(),
  }),
]);
export const editorUriSchema = z.string().regex(/^vscode:\/\/file\/(?!\/)[^?#\s]+$/);
export const fileEntrySchema = z.object({ path, directory: z.boolean() });
export const listingSchema = z.object({
  readOnly: z.boolean().optional(),
  entries: z.array(fileEntrySchema),
  skipped: z.int().nonnegative(),
});
export const textFileSchema = z.object({
  path,
  readOnly: z.boolean().optional(),
  text: z.string(),
  version: fileVersion,
  bytes: z.int().nonnegative(),
  bom: z.boolean(),
  eol: z.enum(['LF', 'CRLF', 'mixed']),
});
export const searchResultSchema = z.object({
  hits: z.array(
    z.object({ path, line: z.int().positive().optional(), excerpt: z.string().optional() }),
  ),
  skipped: z.int().nonnegative(),
  incomplete: z.boolean(),
  truncated: z.boolean().optional(),
});
export type FileRequest = z.infer<typeof fileRequestSchema>;
export type FileEntry = z.infer<typeof fileEntrySchema>;
export type TextFile = z.infer<typeof textFileSchema>;
export type SearchResult = z.infer<typeof searchResultSchema>;
export type Listing = z.infer<typeof listingSchema>;
