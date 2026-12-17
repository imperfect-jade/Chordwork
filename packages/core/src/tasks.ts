import type { Chat, ManagedTask, Turn } from '@chordwork/contracts';

type Patch = {
  revision: number;
  action: string;
  taskId?: number;
  goal?: string;
  constraints?: string[];
  acceptance?: string[];
  replace?: string;
  step?: string;
  state?: 'pending' | 'running' | 'blocked' | 'cancelled' | 'unverified';
  operation?: string;
};
export interface TaskTools {
  get(query: { taskId?: number; revision?: number; field?: string }): unknown;
  update(input: Patch): unknown;
}
export function taskTools(
  chat: Chat,
  turn: Turn,
  history: Turn[],
  check: () => void,
  save: () => void,
) {
  const records = history.slice(chat.contextStart ?? 0).flatMap((t) => t.taskUpdates ?? []);
  const latest = new Map(records.map((r) => [r.id, r]));
  let current = records.at(-1);
  const legacy = chat.task;
  if (!current && legacy) {
    const source = (text: string) => ({ text, turn: 0 });
    current = {
      id: 0,
      revision: chat.taskRevision ?? 0,
      state: 'active',
      goal: source(legacy.goal),
      constraints: legacy.constraints ? [source(legacy.constraints)] : [],
      acceptance: legacy.acceptance ? [source(legacy.acceptance)] : [],
      steps: legacy.pending ? [{ text: legacy.pending, state: 'pending' }] : [],
    };
    records.push(current);
    latest.set(0, current);
  }
  const tools: TaskTools = {
    get({ taskId, revision, field }) {
      check();
      if (field === 'list')
        return [...latest.values()].map(({ id, goal, revision }) => ({
          id,
          goal,
          revision,
          current: id === current?.id,
        }));
      const item =
        revision === undefined
          ? latest.get(taskId ?? current?.id ?? -1)
          : records.find(
              (r) => r.revision === revision && (taskId === undefined || taskId === r.id),
            );
      if (!item) return { revision: chat.taskRevision ?? 0, found: false };
      if (field && Object.hasOwn(item, field))
        return { revision: item.revision, [field]: item[field as keyof ManagedTask] };
      return item;
    },
    update(input) {
      check();
      if (input.revision !== (chat.taskRevision ?? 0))
        throw Error('Stale task revision. Call get_task.');
      const revision = input.revision + 1;
      const source = (text: string) => {
        if (
          !text.trim() ||
          !turn.input.includes(text) ||
          /^(继续|continue)[。.!！]?$/iu.test(text.trim())
        )
          throw Error('Quote an explicit requirement from this user message.');
        return { text, turn: chat.version };
      };
      const { action, goal, constraints = [], acceptance = [], replace } = input;
      let item = structuredClone(current);
      if (action === 'create') {
        if (!goal) throw Error('Missing goal');
        item = {
          id: revision,
          revision,
          goal: source(goal),
          constraints: constraints.map(source),
          acceptance: acceptance.map(source),
          steps: [],
          state: 'active',
        };
      } else if (action === 'restore') {
        item = structuredClone(latest.get(input.taskId ?? -1));
        if (item) item.state = 'active';
      } else if (item && item.state !== 'ended') {
        switch (action) {
          case 'amend': {
            if (goal) item.goal = source(goal);
            const key = constraints.length ? 'constraints' : 'acceptance';
            if (replace) {
              const index = item[key].findIndex((x) => x.text === replace);
              if (index < 0 || !(constraints.length || acceptance.length))
                throw Error('Unknown requirement');
              item[key].splice(index, 1);
            }
            item.constraints.push(...constraints.map(source));
            item.acceptance.push(...acceptance.map(source));
            break;
          }
          case 'step': {
            const { step, state, operation } = input;
            if (!step || !state) throw Error('Supply step and state');
            const next = { text: step, state, operation };
            const index = item.steps.findIndex((s) => s.text === step);
            if (index === -1) item.steps.push(next);
            else item.steps[index] = next;
            break;
          }
          case 'pause':
            item.state = 'paused';
            break;
          case 'resume':
            item.state = 'active';
            break;
          case 'end':
            item.state = 'ended';
            break;
          default:
            throw Error('Unknown action');
        }
      } else throw Error('Create or restore a task first');
      if (!item) throw Error('Unknown task');
      item.revision = revision;
      if (JSON.stringify(item).length > 24000) throw Error('Task too large');
      const previous = chat.taskRevision;
      chat.taskRevision = revision;
      turn.taskUpdates ??= [];
      turn.taskUpdates.push(item);
      try {
        save();
      } catch (error) {
        turn.taskUpdates.pop();
        chat.taskRevision = previous;
        throw error;
      }
      records.push(item);
      latest.set(item.id, item);
      current = item;
      return { id: item.id, revision, state: item.state };
    },
  };
  return {
    tools,
    context: () =>
      current?.state === 'ended' ? { revision: current.revision, state: current.state } : current,
  };
}
