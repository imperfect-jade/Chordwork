import { z } from 'zod';
import { bindingVersionSchema } from './projects.js';

const version = z.string().regex(/^[0-9a-f]{32}$/);
const path = z.string().min(1).max(4096);
const page = {
  offset: z.int().nonnegative().optional(),
  limit: z.int().min(1).max(500).optional(),
  version: version.optional(),
};
const scope = z.enum(['unstaged', 'staged', 'head', 'untracked']);
export const gitQuerySchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('status'), ...page }),
  z.strictObject({ action: z.literal('diff'), scope, path: path.optional(), ...page }),
]);
export const gitRequestSchema = z.strictObject({
  projectId: z.uuid(),
  bindingVersion: bindingVersionSchema,
  query: gitQuerySchema,
});
const entry = z.strictObject({
  path,
  from: path.optional(),
  status: z.string().min(1).max(5),
  modes: z.array(z.string()).optional(),
  lines: z
    .object({ added: z.int().nonnegative(), removed: z.int().nonnegative() })
    .nullable()
    .optional(),
});
export const gitResultSchema = z.strictObject({
  scope: z.union([scope, z.literal('status')]),
  branch: z.string().nullable(),
  head: z.string().nullable(),
  entries: z.array(entry),
  patch: z.string().optional(),
  warnings: z.array(z.string()),
  version,
  nextOffset: z.int().positive().optional(),
});
export type GitQuery = z.infer<typeof gitQuerySchema>;
export type GitResult = z.infer<typeof gitResultSchema>;
export type GitEntry = z.infer<typeof entry>;
