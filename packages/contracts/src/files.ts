import { z } from 'zod';

const path = z.string().min(1).max(4096);
const projectId = z.uuid();
export const fileVersion = z.string().regex(/^[a-f0-9]{64}$/);
export const fileAccessSchema = z
  .strictObject({
    entries: z
      .array(z.strictObject({ path, version: fileVersion, editable: z.boolean() }))
      .default([]),
    directory: z.strictObject({ path: z.string().max(4096), editable: z.boolean() }).optional(),
    maxRequests: z.int().min(1).max(12),
  })
  .refine(({ entries, directory }) => (directory ? entries.length === 0 : entries.length > 0));
// Legacy proposals contain text. Direct edits reference their durable before/after images.
const changeBase = z.object({ path, version: fileVersion.nullable() });
export const fileChangeSchema = z.union([
  changeBase.extend({
    applied: z.object({ turnId: z.uuid(), version: fileVersion, undone: z.boolean().optional() }),
    text: z.never().optional(),
  }),
  changeBase.extend({ text: z.string(), applied: z.never().optional() }),
]);
export const editRefSchema = z.strictObject({
  turnId: z.uuid(),
  path,
  version: fileVersion.optional(),
});
export const toolRecordSchema = z.object({
  action: z.enum(['list', 'search', 'read', 'edit', 'write', 'check']),
  file: path.optional(),
  state: z.enum(['completed', 'denied', 'conflict', 'failed', 'cancelled']),
});
export type FileAccess = z.infer<typeof fileAccessSchema>;
export type FileChange = z.infer<typeof fileChangeSchema>;
const kind = z.enum(['path', 'text']);
export const fileRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list'), projectId, path: z.string().max(4096) }),
  z.strictObject({
    action: z.literal('search'),
    projectId,
    query: z.string().trim().min(1).max(256),
    kind,
  }),
  z.strictObject({ action: z.literal('read'), projectId, path }),
  z.strictObject({ action: z.literal('mkdir'), projectId, path }),
  z.strictObject({
    action: z.literal('save'),
    projectId,
    path,
    text: z.string(),
    version: fileVersion.nullable(),
  }),
]);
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
});
export type FileRequest = z.infer<typeof fileRequestSchema>;
export type FileEntry = z.infer<typeof fileEntrySchema>;
export type TextFile = z.infer<typeof textFileSchema>;
export type SearchResult = z.infer<typeof searchResultSchema>;
export type Listing = z.infer<typeof listingSchema>;
