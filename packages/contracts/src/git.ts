import { z } from 'zod';
import { bindingVersionSchema } from './projects.js';

const version = z.string().regex(/^[0-9a-f]{32}$/);
const path = z.string().min(1).max(4096);
const page = {
  offset: z.int().nonnegative().optional(),
  limit: z.int().min(1).max(500).optional(),
  version: version.optional(),
};
const oid = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const commit = z.strictObject({
  id: oid,
  time: z.int(),
  parents: z.array(oid),
  title: z.string().nullable(),
});
const selection = { path: path.optional(), snapshot: version.optional(), ...page };
const scope = z.enum(['unstaged', 'staged', 'head', 'untracked']);
export const gitQuerySchema = z.union([
  z.strictObject({ action: z.literal('status'), ...page }),
  z.strictObject({ action: z.literal('diff'), scope, ...selection }),
  z.strictObject({
    action: z.literal('diff'),
    scope: z.literal('branch'),
    base: path,
    ...selection,
  }),
  z.strictObject({ action: z.literal('branches'), ...page }),
  z.strictObject({ action: z.literal('log'), path: path.optional(), ...page }),
  z.strictObject({
    action: z.literal('show'),
    commit: oid,
    parent: z.int().positive().optional(),
    ...selection,
  }),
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
  scope: z.union([scope, z.enum(['status', 'branch', 'branches', 'log', 'show'])]),
  commits: z.array(commit).optional(),
  branches: z.array(z.strictObject({ name: path, id: oid })).optional(),
  comparison: z.strictObject({ from: oid.nullable(), to: oid, base: oid.optional() }).optional(),
  snapshot: version.optional(),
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
