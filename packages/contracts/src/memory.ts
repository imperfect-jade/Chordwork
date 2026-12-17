import { z } from 'zod';

const text = z.string().trim().min(1).max(500);
const revision = z.int().nonnegative();
const controls = z.strictObject({ use: z.boolean().optional(), learn: z.boolean().optional() });
const preference = z.object({
  id: z.uuid(),
  text,
  kind: z.enum(['explicit', 'learned']),
  projectId: z.uuid().optional(),
  sources: z.array(
    z.object({
      chatId: z.uuid(),
      turnId: z.uuid(),
      projectId: z.uuid().optional(),
      sequence: z.int(),
    }),
  ),
  changed: z.int(),
  topic: z.string().optional(),
});
export const memoryState = z.object({
  revision,
  instructions: z.string().max(4000),
  use: z.boolean(),
  learn: z.boolean(),
  overrides: z.record(z.uuid(), controls),
  items: z.array(preference),
  undo: z.object({ item: preference, until: z.int() }).optional(),
});
export const memoryAction = z.discriminatedUnion('action', [
  z.strictObject({
    revision,
    action: z.literal('settings'),
    use: z.boolean().optional(),
    learn: z.boolean().optional(),
    instructions: z.string().trim().max(4000).optional(),
  }),
  z.strictObject({ revision, action: z.literal('override'), chatId: z.uuid(), ...controls.shape }),
  z.strictObject({
    revision,
    action: z.literal('save'),
    id: z.uuid().optional(),
    text,
    projectId: z.uuid().optional(),
  }),
  z.strictObject({ revision, action: z.literal('delete'), id: z.uuid() }),
  z.strictObject({ revision, action: z.literal('undo') }),
  z.strictObject({ revision, action: z.literal('clear'), confirm: z.literal(true) }),
]);
export type MemoryState = z.infer<typeof memoryState>;
export type MemoryAction = z.infer<typeof memoryAction>;
