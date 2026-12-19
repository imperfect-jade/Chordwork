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
  get(query: { taskId?: number; revision?: number; field?: string; turn?: number }): unknown;
  update(input: Patch): unknown;
}
export function taskTools(
  chat: Chat,
  turn: Turn,
  history: Turn[],
  check: () => void,
  save: () => void,
  versionOf: (path: string) => string,
  conflict?: (clauses: string[]) => void,
) {
  const records = history.slice(chat.contextStart ?? 0).flatMap((t) => t.taskUpdates ?? []);
  const latest = new Map(records.map((r) => [r.id, r]));
  let current = records.at(-1);
  const legacy = chat.task;
  if (legacy) {
    const source = (text: string) => ({ text, turn: 0 });
    const original: ManagedTask = {
      id: 0,
      revision: chat.taskRevision ?? 0,
      state: 'active',
      goal: source(legacy.goal),
      constraints: legacy.constraints ? [source(legacy.constraints)] : [],
      acceptance: legacy.acceptance ? [source(legacy.acceptance)] : [],
      steps: legacy.pending ? [{ text: legacy.pending, state: 'pending' }] : [],
    };
    current ??= original;
    if (!latest.has(0)) latest.set(0, original);
  }
  const checked = new Set(history.slice(chat.contextStart ?? 0).flatMap((t) => t.reconciled ?? []));
  const pending = new Map<number, Turn>();
  for (let i = chat.contextStart ?? 0; i < history.length; i++) {
    const t = history[i];
    if (!t?.permission || t.permission === 'none') continue;
    if (
      t.status === 'interrupted' ||
      (['failed', 'cancelled'].includes(t.status) && (t.changes?.length || t.commands?.length))
    )
      pending.set(i + 1, t);
  }
  function operations(n: number, verify: boolean) {
    const t = pending.get(n);
    if (!t) throw Error('No interrupted turn in scope');
    const rows = [];
    for (const [index, c] of (t.changes ?? []).entries()) {
      const id = `${t.id}/${index}`;
      let matches: boolean | undefined;
      if (
        verify &&
        c.applied &&
        !c.applied.opaque &&
        !c.applied.directory &&
        !c.applied.movedTo &&
        c.applied.version
      ) {
        try {
          matches = versionOf(c.path) === c.applied.version;
        } catch {
          matches = undefined;
        }
      }
      rows.push({
        id,
        path: c.path,
        recorded: c.applied?.version,
        matches,
        known: matches === true,
      });
    }
    for (const c of t.commands ?? []) {
      const matches =
        verify && c.baseline?.length
          ? c.baseline.every((b) => {
              try {
                return versionOf(b.path) === b.version;
              } catch {
                return false;
              }
            })
          : undefined;
      rows.push({
        id: c.id,
        baselineMatches: matches,
        command: c.command,
        state: c.state,
        exitCode: c.exitCode,
        known: c.state === 'denied' || c.exitCode !== undefined,
        scope: 'historical only',
      });
    }
    if (!rows.length) rows.push({ id: t.id, known: false });
    return rows;
  }
  function reviews() {
    return [...pending].flatMap(([n, t]) => {
      const remaining = operations(n, false).filter((op) => !checked.has(op.id));
      return remaining.length
        ? [
            {
              turn: n,
              status: t.status,
              unknown: remaining.length,
              legacyReviewed: n <= (chat.reviewedThrough ?? 0),
            },
          ]
        : [];
    });
  }
  const tools: TaskTools = {
    get({ taskId, revision, field, turn: n }) {
      check();
      if (field === 'operations') {
        if (!n) return reviews();
        const rows = operations(n, true);
        const ids = rows.filter((op) => op.known && !checked.has(op.id)).map((op) => op.id);
        if (ids.length) {
          const prior = turn.reconciled;
          turn.reconciled = [...(prior ?? []), ...ids];
          try {
            save();
          } catch (error) {
            turn.reconciled = prior;
            throw error;
          }
          for (const id of ids) checked.add(id);
        }
        return rows;
      }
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
          case 'conflict': {
            if (
              !conflict ||
              new Set(acceptance).size < 2 ||
              !acceptance.every((text) => item?.acceptance.some((x) => x.text === text))
            )
              throw Error('Quote at least two distinct current acceptance clauses.');
            conflict(acceptance);
            return { state: 'blocked' };
          }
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
            if (
              operation &&
              !checked.has(operation) &&
              !turn.commands?.some((c) => c.id === operation)
            )
              throw Error('No matching operation');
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
    reviews,
    context: () =>
      current?.state === 'ended' ? { revision: current.revision, state: current.state } : current,
  };
}
