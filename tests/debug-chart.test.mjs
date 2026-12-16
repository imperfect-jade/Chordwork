import assert from 'node:assert/strict';
import test from 'node:test';
import { scaleFor, tokenBar } from '../apps/web/src/debug/token-bar.ts';

const request = (tokens, output, cached) => ({
  kind: 'request',
  id: 7,
  tools: [{ content: 'secret' }],
  purpose: 'chat',
  state: 'stop',
  usage: { input: tokens - (cached ?? 0), output, cacheRead: cached ?? 0, cacheWrite: 0 },
  cacheReported: cached !== undefined,
});

test('T215 T266 token chart exposes only numeric display values and preserves cache coverage', () => {
  for (const [cache, rate] of [
    [[0, 1800, 4900], 532],
    [[undefined, 1800, 4900], 632],
    [[], null],
  ]) {
    const rows = [
      request(2000, 120, cache[0]),
      request(5000, 80, cache[1]),
      request(5600, 400, cache[2]),
    ];
    const max = scaleFor(rows);
    const bars = rows.map((row) => tokenBar(row, max));
    assert.deepEqual(bars[0], {
      input: 2000,
      output: 120,
      cacheRead: cache[0] ?? null,
      reportedInput: cache[0] === 0 ? 2000 : null,
      scaleMax: 5600,
    });
    assert.equal(
      bars.reduce((s, b) => s + b.input + b.output, 0),
      13200,
    );
    const sum = (k) => bars.reduce((s, b) => s + (b[k] ?? 0), 0);
    const covered = sum('reportedInput');
    assert.equal(covered ? Math.round((1000 * sum('cacheRead')) / covered) : null, rate);
  }
});
test('T258 turn coverage, compaction, cache writes, blocked and zero input', () => {
  const turn = {
    seq: 1,
    id: 'private',
    usage: { input: 60, cacheRead: 20, cacheWrite: 10, output: 120 },
    cacheUsage: { input: 40, read: 20 },
    compaction: { usage: { input: 10 } },
  };
  assert.deepEqual(tokenBar(turn, scaleFor([turn])), {
    input: 90,
    output: 120,
    cacheRead: 20,
    reportedInput: 40,
    scaleMax: 120,
  });
  const blocked = { kind: 'request', state: 'blocked' };
  assert.deepEqual(tokenBar(blocked, scaleFor([blocked])), {
    input: null,
    output: null,
    cacheRead: null,
    reportedInput: null,
    scaleMax: 1,
  });
  assert.equal(tokenBar(request(0, 0, 0), 1).reportedInput, 0);
});
