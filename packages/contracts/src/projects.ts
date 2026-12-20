import { z } from 'zod';

const name = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\p{Cc}]+$/u);
const root = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .regex(/^[^\p{Cc}]+$/u);

export const approvalModeSchema = z.enum(['ask', 'review', 'full']);
export type ApprovalMode = z.infer<typeof approvalModeSchema>;
export const permissionSchema = z.enum(['none', 'read-only', 'workspace-write']);
export const bindingVersionSchema = z.int().nonnegative();

// A move can change the operation binding while retaining earlier file history.
// Callers still check project identity, permissions and context boundaries.
export function inFileHistory(
  turn: { bindingVersion?: number | undefined },
  fileHistoryFrom: number,
) {
  return (turn.bindingVersion ?? 0) >= fileHistoryFrom;
}
export const approvalChangeSchema = z.union([
  z.strictObject({
    projectId: z.uuid(),
    bindingVersion: bindingVersionSchema,
    mode: approvalModeSchema,
    confirmFull: z.literal(true).optional(),
  }),
  z.strictObject({
    chatId: z.uuid(),
    bindingVersion: bindingVersionSchema,
    mode: approvalModeSchema.or(z.literal('inherit')),
    confirmFull: z.literal(true).optional(),
  }),
]);
export type ApprovalChange = z.infer<typeof approvalChangeSchema>;
export const permissionChangeSchema = z.union([
  z.strictObject({
    projectId: z.uuid(),
    mode: permissionSchema,
    bindingVersion: bindingVersionSchema.optional(),
  }),
  z.strictObject({
    chatId: z.uuid(),
    mode: permissionSchema.or(z.literal('inherit')),
    bindingVersion: bindingVersionSchema.optional(),
  }),
]);
export type Permission = z.infer<typeof permissionSchema>;
export type PermissionChange = z.infer<typeof permissionChangeSchema>;

export const createProjectSchema = z.strictObject({
  id: z.uuid(),
  name,
  root,
  defaultPermission: permissionSchema.optional(),
  sandboxRequired: z.boolean().optional(),
  createFolder: z.boolean(),
  chatId: z.uuid().optional(),
});
export const projectSchema = z.object({
  id: z.uuid(),
  name,
  root,
  defaultPermission: permissionSchema,
  defaultApproval: approvalModeSchema.optional(),
  sandboxRequired: z.boolean().optional(),
  host: z.string(),
  created: z.int().nonnegative(),
  bindingVersion: bindingVersionSchema.default(0),
  fileHistoryFrom: bindingVersionSchema.default(0),
  status: z.enum(['ready', 'missing', 'changed']),
});
const rebindTarget = {
  projectId: z.uuid(),
  root,
  bindingVersion: bindingVersionSchema,
};
export const rebindPreviewRequestSchema = z.strictObject(rebindTarget);
export const rebindApplySchema = z.strictObject({
  ...rebindTarget,
  confirmation: z.string().regex(/^[a-f0-9]{64}$/),
});
export const rebindPreviewSchema = z.object({
  previousRoot: z.string(),
  root: z.string(),
  host: z.string(),
  sameDirectory: z.boolean(),
  confirmation: z.string().regex(/^[a-f0-9]{64}$/),
});
export type RebindTarget = z.infer<typeof rebindPreviewRequestSchema>;
export type RebindPreview = z.infer<typeof rebindPreviewSchema>;
export const projectsSchema = z.array(projectSchema);
export const folderSelectionSchema = z.object({ root: root.nullable() });
export const transferSchema = z.strictObject({ chatId: z.uuid(), projectId: z.uuid() });
export const discussionSchema = z.strictObject({
  id: z.uuid(),
  projectId: z.uuid(),
  name,
  modelKey: z.string().regex(/^[a-f0-9]{32}$/),
});
export type CreateProject = z.infer<typeof createProjectSchema>;
export type Project = z.infer<typeof projectSchema>;
export type Discussion = z.infer<typeof discussionSchema>;
