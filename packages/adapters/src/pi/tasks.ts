import type { SessionOptions } from '@chordwork/core';
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type as T } from 'typebox';

type Tools = NonNullable<NonNullable<SessionOptions['workspace']>['tasks']>;
const number = T.Integer({ minimum: 0 });
const taskId = T.Integer({ minimum: 1 });
const quote = T.String({ minLength: 1, maxLength: 1500 });
const quotes = T.Optional(T.Array(quote, { maxItems: 20 }));
function result(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }], details: {} };
}
export function taskDefinitions(tasks: Tools, active: () => boolean): ToolDefinition[] {
  return [
    defineTool({
      name: 'get_task',
      label: '查询任务',
      description:
        'Read the current task or a specific taskId/revision. field=list for archived goals. For interruptions use field=operations to list pending turns, then supply turn to verify recorded files and inspect command outcomes. Exit codes apply only to historical runs. Missing evidence is unknown. Status questions never authorize execution. Only resume on explicit instruction. Never repeat uncertain submissions, deletions or paid requests. No task means revision 0.',
      parameters: T.Object(
        {
          turn: T.Optional(number),
          taskId: T.Optional(taskId),
          revision: T.Optional(number),
          field: T.Optional(
            T.String({
              enum: ['operations', 'list', 'goal', 'constraints', 'acceptance', 'steps'],
            }),
          ),
        },
        { additionalProperties: false },
      ),
      async execute(_, args, signal) {
        signal?.throwIfAborted();
        if (!active()) throw Error('Inactive');
        return result(tasks.get(args));
      },
    }),
    defineTool({
      name: 'update_task',
      label: '维护任务',
      description:
        'Track multi-step or continuing work only. Skip simple questions and temporary work. On plan changes, key results, blockers or user corrections, update only changed steps. Note why, what remains uncertain and the next check. Link operation IDs when available. Merge repeated failures. Follow applicable project evidence rules within granted permissions. Never resume paused work implicitly. Use current revision (initially 0). create archives prior goal only on explicit switch. Quote goal, constraints and acceptance verbatim from current user. amend replaces one exact old clause via replace, otherwise appends. step upserts by text. Use unverified for claimed completion. restore by taskId. Use conflict only for incompatible requirements requiring user guidance. Quote at least two current acceptance clauses in acceptance to halt. Ask if ambiguous. No permissions granted.',
      parameters: T.Object(
        {
          action: T.String({
            enum: ['create', 'amend', 'pause', 'resume', 'restore', 'end', 'step', 'conflict'],
          }),
          revision: number,
          taskId: T.Optional(taskId),
          goal: T.Optional(quote),
          constraints: quotes,
          acceptance: quotes,
          replace: T.Optional(quote),
          step: T.Optional(quote),
          operation: T.Optional(quote),
          state: T.Optional(
            T.Union(
              ['pending', 'running', 'blocked', 'cancelled', 'unverified'].map((x) => T.Literal(x)),
            ),
          ),
        },
        { additionalProperties: false },
      ),
      async execute(_, args, signal) {
        signal?.throwIfAborted();
        if (!active()) throw Error('Inactive');
        return result(tasks.update(args as Parameters<Tools['update']>[0]));
      },
    }),
  ];
}
