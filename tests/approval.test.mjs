import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewCommand } from '@chordwork/adapters';
import { RequestBudget } from '@chordwork/core';
import { modelServer } from './support/model.mjs';

const action = {
  goal: 'build',
  command: 'npm run build',
  shell: 'bash',
  cwd: '/fixture',
  outputDirectory: '/fixture/dist',
  timeout: 30,
};
test('T120 independent review sends no tools, runs once and charges the shared request limit', async (t) => {
  const mock = await modelServer(() => ({
    parts: [JSON.stringify({ decision: 'allow', reason: '任务要求构建' })],
  }));
  t.after(() => mock.close());
  const usage = [];
  const budget = new RequestBudget(1);
  const review = () =>
    reviewCommand(mock.config, action, budget, AbortSignal.timeout(5000), (e) => usage.push(e));
  assert.deepEqual(await review(), { decision: 'allow', reason: '任务要求构建' });
  assert.equal(mock.requests[0].body.tools?.length ?? 0, 0);
  assert.equal(mock.requests[0].body.messages.filter((m) => m.role === 'user').length, 1);
  assert.equal(usage.filter((e) => e.type === 'usage').length, 1);
  assert.equal(budget.remaining, 0);
  assert.equal((await review()).decision, 'ask');
  assert.equal(mock.requests.length, 1);
});
test('T118 malformed reviews and credential-bearing materials never grant permission', async (t) => {
  const mock = await modelServer(() => ({ parts: ['allow'] }));
  t.after(() => mock.close());
  const review = (data) =>
    reviewCommand(mock.config, data, new RequestBudget(null), AbortSignal.timeout(5000), () => {});
  assert.equal((await review(action)).decision, 'ask');
  assert.equal(
    (await review({ ...action, goal: 'API_KEY=fixture-credential-only' })).decision,
    'ask',
  );
  assert.equal(mock.requests.length, 1);
});
