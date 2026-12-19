import assert from 'node:assert/strict';
import test from 'node:test';
import { LoopMonitor } from '@chordwork/core';

const read = (action, result = 'same', kind = 'observation') => ({
  tools: ['read'],
  action,
  result,
  kind,
});
const failed = (n) => read('test', String(n), 'failure');
test('T342/T343 replay complete periods 1 to 5, one report per batch', () => {
  for (let size = 1; size <= 5; size++) {
    const detector = new LoopMonitor();
    const signals = [];
    for (let i = 0; i < size * 5; i++) {
      const s = detector.observe({ ...read(String(i % size)), tools: ['read', 'read'] });
      if (s) signals.push([i + 1, s.state]);
    }
    assert.deepEqual(signals, [
      [size * 3, 'warn'],
      [size * 5, 'stop'],
    ]);
  }
  const detector = new LoopMonitor();
  for (let i = 0; i < 40; i++) {
    assert.equal(detector.observe(read('a', String(i))), undefined);
    assert.equal(detector.observe(failed(i)), undefined);
    assert.equal(detector.observe(read('edit', 'new', 'progress')), undefined);
  }
});
test('T344/T348/T349 changing failure evidence, acknowledgment, progress and confirmed stop', () => {
  for (const outcome of ['ack', 'pause', 'resolve']) {
    const d = new LoopMonitor();
    const feed = (n) => d.observe(failed(n));
    feed(1);
    feed(2);
    assert.equal(feed(3).state, 'suspect');
    if (outcome === 'ack') {
      d.acknowledge();
      for (let i = 4; i < 10; i++) assert.equal(feed(i), undefined);
      feed(9);
      assert.equal(feed(9).state, 'warn');
      feed(9);
      assert.equal(feed(9).state, 'stop');
    } else {
      assert.equal(feed(4).checks, 1);
      assert.equal(
        (outcome === 'resolve' ? d.observe(read('write', 'new', 'progress')) : feed(5)).state,
        outcome === 'resolve' ? 'resolved' : 'paused',
      );
    }
  }
});
