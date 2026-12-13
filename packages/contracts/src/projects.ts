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

export const permissionSchema = z.enum(['none', 'read-only', 'workspace-write']);
export const permissionChangeSchema = z.union([
  z.strictObject({ projectId: z.uuid(), mode: permissionSchema }),
  z.strictObject({ chatId: z.uuid(), mode: permissionSchema.or(z.literal('inherit')) }),
]);
export type Permission = z.infer<typeof permissionSchema>;
export type PermissionChange = z.infer<typeof permissionChangeSchema>;

export const createProjectSchema = z.strictObject({
  id: z.uuid(),
  name,
  root,
  defaultPermission: permissionSchema.optional(),
  createFolder: z.boolean(),
  chatId: z.uuid().optional(),
});
export const projectSchema = z.object({
  id: z.uuid(),
  name,
  root,
  defaultPermission: permissionSchema,
  host: z.string(),
  created: z.int().nonnegative(),
  status: z.enum(['ready', 'missing', 'changed']),
});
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
