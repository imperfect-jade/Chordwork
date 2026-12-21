import assert from 'node:assert/strict';
import test from 'node:test';
import { taskMenu } from '../apps/cli/dist/tasks.js';

function row(id) {
  return {
    visibleAt: 0,
    projectName: 'p',
    chatTitle: 'title',
    turn: { chatId: `chat-${id}`, id: `turn-${id}` },
    command: { id, state: 'running', command: 'same', purpose: 'preview' },
  };
}

test('B8c T389 T391 terminal scopes keep stable numbers and never target a missing row', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const queries = [],
    actions = [];
  const lines = ['project', 'all', 'r', 'r', 'stop 1', 'stop 2', 'q'];
  const client = {
    async listTasks(query) {
      queries.push(query);
      if (queries.length === 1) return [row('a'), row('b')];
      if (queries.length === 2) return [row('b'), row('a')];
      return [row('b')];
    },
    async *events() {
      yield { type: 'ready' };
    },
    async controlCommand(action) {
      actions.push(action);
      return { command: { state: 'cancelled', exitCode: 1 } };
    },
  };
  await taskMenu(client, 'new', undefined, async () => lines.shift(), AbortSignal.timeout(3000));
  assert.ok(queries.every((q) => q.scope === 'all'));
  assert.deepEqual(actions, [
    { chatId: 'chat-b', turnId: 'turn-b', id: 'b', action: 'stop', offset: 0 },
  ]);
  assert.ok(!log.mock.calls.some((c) => c.arguments[0].includes('project 当前项目')));
});

test('B8c T377 T383 terminal reads only the chosen log, advances UTF-16 offsets and marks gaps', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const offsets = [];
  const lines = ['log 1', 'q'];
  const client = {
    async listTasks() {
      return [row('a')];
    },
    async *events() {
      yield { type: 'ready' };
      yield { type: 'command-updated', turnId: 'turn-b', id: 'b' };
      yield { type: 'command-updated', turnId: 'turn-a', id: 'a' };
    },
    async controlCommand({ action, id, offset }) {
      assert.equal(action, 'read');
      assert.equal(id, 'a');
      offsets.push(offset);
      return {
        command:
          offset === 0
            ? { state: 'running', outputStart: 10, output: '🎵' }
            : { state: 'completed', exitCode: 0, outputStart: 12, output: '\x1b[31mend\x1b[0m' },
      };
    },
  };
  await taskMenu(
    client,
    'chat-a',
    'p',
    async (prompt, signal) => {
      if (prompt.startsWith('按 Enter'))
        return new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      return lines.shift();
    },
    AbortSignal.timeout(3000),
  );
  assert.deepEqual(offsets, [0, 12]);
  const printed = log.mock.calls.map((c) => c.arguments[0]);
  assert.equal(printed.filter((c) => c.includes('已省略')).length, 1);
  assert.ok(printed.includes('end'));
});
