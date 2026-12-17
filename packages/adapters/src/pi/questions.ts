import { questionsSchema, type SessionOptions } from '@chordwork/core';
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

export function questionTool(
  ask: NonNullable<SessionOptions['ask']>,
  steer: (message: string) => Promise<void>,
): ToolDefinition {
  const choice = Type.Object({
    id: Type.String(),
    label: Type.String(),
    hint: Type.Optional(Type.String()),
    recommended: Type.Optional(Type.Boolean()),
  });
  const item = Type.Object({
    id: Type.String(),
    title: Type.String(),
    short: Type.Optional(Type.String()),
    multi: Type.Optional(Type.Boolean()),
    choices: Type.Array(choice),
  });
  return defineTool({
    name: 'ask_user',
    label: '询问用户',
    exposure: 'model-only',
    executionMode: 'sequential',
    description:
      'Ask only for a necessary user decision missing from instructions and authorized sources. Explain tradeoffs. Do not ask for routine implementation details or delegated decisions. Group independent questions with unique ids and short tab labels. Use choices: [] for free text, multi for multiple choices. Ask dependent questions later. Call alone. A chat reply may be a follow-up: answer it and ask only unresolved questions. Never grants permissions, budget or workflow approval.',
    parameters: Type.Object({ questions: Type.Array(item, { minItems: 1 }) }),
    async execute(_id, args, signal) {
      const response = await ask(
        questionsSchema.parse(args.questions),
        signal ?? new AbortController().signal,
        steer,
      );
      const text = 'message' in response ? 'replied_in_chat' : JSON.stringify(response);
      return { content: [{ type: 'text', text }], details: {} };
    },
  });
}
