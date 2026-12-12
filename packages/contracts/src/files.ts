import { z } from 'zod';

const path = z.string().min(1).max(4096);
const projectId = z.uuid();
export const fileVersion = z.string().regex(/^[a-f0-9]{64}$/);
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
  entries: z.array(fileEntrySchema),
  skipped: z.int().nonnegative(),
});
export const textFileSchema = z.object({
  path,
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
