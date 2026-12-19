import assert from 'node:assert/strict';
import test from 'node:test';
import { adjustQuota, available, blocked } from '@chordwork/contracts';
import { SpendingBudget } from '@chordwork/core';

test('T330/T339 concurrent requests share a single balance, unknown charges stay reserved', async () => {
  const b = new SpendingBudget('USD', 2000000000);
  assert.equal(b.reserve('paid', 'USD', 2000000000), true);
  assert.equal(b.settle('paid', 1900000000), true);
  assert.equal(b.settle('paid', 0), false);
  assert.equal(b.reserve('missing', 'USD', undefined), false);
  assert.equal(b.reserve('foreign', 'CNY', 1), false);
  const results = await Promise.all(['a', 'b'].map(async (id) => b.reserve(id, 'USD', 100000000)));
  assert.deepEqual(results, [true, false]);
  assert.equal(b.settle('a', undefined), false);
  assert.equal(b.balance.available, 0);
  const original = [
    { kind: 'amount', currency: 'USD', ...b.balance, required: 1 },
    { kind: 'requests', limit: 20, used: 20, reserved: 0, required: 1 },
  ];
  const partial = adjustQuota(original, { kind: 'amount', add: 1000000000 });
  assert.equal(partial[0].limit, 3000000000);
  assert.equal(available(partial[0]), 1000000000);
  assert.equal(partial.some(blocked), true);
  assert.equal(adjustQuota(partial, { kind: 'requests', add: 5 }).some(blocked), false);
  assert.equal(original[0].limit, 2000000000);
  b.increase(1000000000);
  assert.deepEqual(b.balance, {
    limit: 3000000000,
    used: 1900000000,
    reserved: 100000000,
    available: 1000000000,
  });
  assert.equal(b.reserve('a', 'USD', 1), false);
  assert.equal(b.settle('a', 90000000), true);
  assert.equal(b.balance.available, 1010000000);
});
