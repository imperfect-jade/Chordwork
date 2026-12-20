import assert from 'node:assert/strict';
import test from 'node:test';
import { inFileHistory } from '@chordwork/client';
import { matchesProjectBinding, recentWork, requireProjectBinding } from '@chordwork/core';

const project = { id: 'p', status: 'ready', defaultPermission: 'read-only', fileHistoryFrom: 0 };
const chat = { projectId: 'p' };
const task = {
  id: 1,
  revision: 2,
  goal: { text: '修复阴影', turn: 1 },
  acceptance: [],
  steps: [{ state: 'blocked', text: '换构建', operation: 'run1' }],
};
const turn = {
  id: 't',
  created: 10,
  input: '更正材质',
  answer: '已构建',
  status: 'failed',
  permission: 'read-only',
  taskUpdates: [task],
  changes: [{ path: 'shadow', applied: { version: 'abc123' } }],
  commands: [1, 2, 3].map((n) => ({
    id: `run${n}`,
    command: 'test',
    state: 'failed',
    exitCode: 1,
    output: 'failure',
    at: 10 + n,
    baseline: [{ path: 'shadow', version: 'old' }],
  })),
};
test('T350–352 fold identical attempts, separate claims, versions and missing evidence', () => {
  const h = { chat, turns: [turn] };
  const s = recentWork(h, project).summary;
  for (const v of ['修复阴影', '更正材质', '换构建', '3 次', '待核实', 'abc123', 'Agent', '已构建'])
    assert.ok(s.includes(v), v);
  assert.ok(!s.includes('failure'));
  const d = recentWork(h, project, () => '+patch').details;
  for (const v of ['+patch', 'old', 'run1', 'run3', 'failure']) assert.ok(d.includes(v), v);
  const empty = recentWork(
    { chat, turns: [{ id: 't', created: 1, status: 'interrupted', input: '检查', answer: '' }] },
    project,
  );
  assert.match(empty.summary, /无.*说明/);
  assert.match(empty.summary, /待核实/);
  assert.equal(empty.details, undefined);
});
test('C2a a moved directory keeps history but invalidates prior operations', () => {
  assert.equal(matchesProjectBinding(undefined, undefined), false);
  for (const [bindingVersion, fileHistoryFrom, recorded, current, visible] of [
    [undefined, 0, undefined, true, true],
    [0, 0, undefined, true, true],
    [1, 0, undefined, false, true],
    [2, 2, 1, false, false],
    [2, 2, 2, true, true],
    [3, 2, 2, false, true],
    [3, 2, 3, true, true],
  ]) {
    const target = { ...project, bindingVersion, fileHistoryFrom };
    const entry = { ...turn, bindingVersion: recorded };
    assert.equal(matchesProjectBinding(target, recorded), current);
    if (current) requireProjectBinding(target, recorded);
    else assert.throws(() => requireProjectBinding(target, recorded), { status: 409 });
    assert.equal(inFileHistory(entry, fileHistoryFrom), visible);
    const patch = (touched) => {
      assert.ok(visible);
      assert.equal(touched, entry.id);
      return 'evidence';
    };
    const result = recentWork({ chat, turns: [entry] }, target, patch);
    assert.equal(result.hasEvidence, visible);
    assert.equal(result.details?.includes('evidence') ?? false, visible);
  }
  assert.equal(
    recentWork({ chat, turns: [turn] }, undefined, () => assert.fail()).hasEvidence,
    false,
  );
});

test('T354 scope changes redact summaries and skip reading evidence', () => {
  for (const overrides of [
    { defaultPermission: 'none' },
    { defaultPermission: undefined },
    { id: 'other' },
    { fileHistoryFrom: 1 },
    { status: 'missing' },
  ]) {
    const result = recentWork({ chat, turns: [turn] }, { ...project, ...overrides }, () =>
      assert.fail(),
    );
    assert.doesNotMatch(JSON.stringify(result), /阴影|shadow|failure|已构建|更正/);
    assert.equal(result.details, undefined);
  }
});

test('T351 restored task includes its earlier changes but excludes unrelated operations', () => {
  const unrelated = {
    ...turn,
    id: 'other',
    taskUpdates: [{ ...task, id: 2 }],
    commands: [],
    changes: [{ path: 'unrelated', applied: { version: 'wrong' } }],
  };
  const restored = {
    ...turn,
    id: 'latest',
    changes: [],
    commands: [],
    taskUpdates: [{ ...task, revision: 4 }],
  };
  const result = recentWork({ chat, turns: [turn, unrelated, restored] }, project, () => undefined);
  assert.match(result.details, /差异记录缺失/);
  assert.match(result.summary, /shadow/);
  assert.doesNotMatch(result.details, /unrelated|wrong/);
  const reset = recentWork(
    { chat: { ...chat, contextStart: 2 }, turns: [turn, unrelated, restored] },
    project,
    () => assert.fail(),
  );
  assert.doesNotMatch(reset.summary, /shadow/);
});
