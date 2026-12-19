import assert from 'node:assert/strict';
import test from 'node:test';
import { createPiRuntime } from '@chordwork/adapters';
import { RequestBudget } from '@chordwork/core';
import { modelServer } from './support/model.mjs';

async function setup(t, reply, overrides = {}) {
  const mock = await modelServer(reply);
  t.after(() => mock.close());
  const runtime = createPiRuntime({ ...mock.config, ...overrides });
  async function open(limit, context) {
    const session = await runtime.open({
      instructions: '只处理授权任务。',
      context,
      budget: new RequestBudget(limit),
    });
    t.after(() => session.close());
    return session;
  }
  return { ...mock, open };
}

test('Pi streams text and usage, preserves the conversation and exposes no default tools', async (t) => {
  const { open, requests } = await setup(t, () => ({ parts: ['你好', '世界'] }));
  const session = await open(2);
  const events = [];
  const answer = await session.run('任务一', (event) => events.push(event));
  assert.deepEqual(answer, { status: 'completed', text: '你好世界' });
  assert.deepEqual(events, [
    { type: 'request', purpose: 'chat' },
    { type: 'text', delta: '你好' },
    { type: 'text', delta: '世界' },
    { type: 'usage', purpose: 'chat', input: 12, output: 4, cacheRead: 0, cacheWrite: 0 },
  ]);
  await session.run('接续', () => {});
  assert.equal(requests.length, 2);
  const { path, authorization, body } = requests[1];
  assert.equal(path, '/v1/chat/completions');
  assert.equal(authorization, 'Bearer test-key');
  assert.equal(body.model, 'explicit-model');
  assert.equal(body.stream, true);
  assert.equal(body.tools?.length ?? 0, 0);
  const messages = JSON.stringify(body.messages);
  assert.match(messages, /只处理授权任务/);
  assert.match(messages, /任务一.*你好世界.*接续/);
  assert.ok(!messages.includes('Chordwork 开发约定'));
  await session.close();
  await assert.rejects(
    session.run('closed', () => {}),
    /closed/,
  );
});

test('T25 transient errors stay within the request limit and do not expose provider errors', async (t) => {
  const { open, requests } = await setup(t, () => ({ status: 503 }));
  const session = await open(1);
  const ignore = () => {};
  const rows = [];
  assert.deepEqual(await session.run('first', ignore, (row) => rows.push(row)), {
    status: 'failed',
    reason: 'provider',
  });
  assert.equal(rows.at(-1).state, 'error');
  assert.equal(rows.at(-1).usage, undefined);
  rows.length = 0;
  assert.deepEqual(await session.run('again', ignore, (row) => rows.push(row)), {
    status: 'failed',
    reason: 'budget',
  });
  assert.deepEqual(
    rows.map((r) => r.state),
    ['blocked'],
  );
  assert.equal(requests.length, 1);
});

test('T26/T96 parallel sessions isolate credentials, authorized context, cancellation and re-open', {
  timeout: 10000,
}, async (t) => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const { open, config, requests } = await setup(t, async (_, i) => {
    if (i === 1) {
      started.resolve();
      await release.promise;
    }
    return { parts: ['ok'] };
  });
  const dev = await open(2, 'dev-only-marker');
  const artist = await createPiRuntime({ ...config, apiKey: 'artist-only-key', model: 'art' }).open(
    {
      instructions: '绘图',
      budget: new RequestBudget(1),
    },
  );
  t.after(() => artist.close());
  const waiting = dev.run('inspect', () => {});
  await started.promise;
  await assert.rejects(
    dev.run('duplicate', () => {}),
    /busy/,
  );
  await dev.cancel();
  assert.deepEqual(await waiting, { status: 'cancelled' });
  release.resolve();
  assert.equal((await artist.run('draw', () => {})).status, 'completed');
  await dev.close();
  const revoked = await open(1, 'public-context');
  assert.equal((await revoked.run('resume', () => {})).status, 'completed');
  assert.equal(requests.length, 3);
  assert.match(JSON.stringify(requests[0].body), /dev-only-marker/);
  assert.doesNotMatch(JSON.stringify(requests.slice(1)), /dev-only-marker/);
  assert.equal(requests[1].authorization, 'Bearer artist-only-key');
  assert.equal(requests[1].body.model, 'art');
  assert.match(JSON.stringify(requests[2].body), /public-context/);
});

test('follow-up waits for the active response and uses its own request grant', {
  timeout: 10000,
}, async (t) => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const { open, requests } = await setup(t, async (_, i) => {
    if (i === 1) {
      started.resolve();
      await release.promise;
    }
    return { parts: [i === 1 ? '初稿' : '修订稿'] };
  });
  const session = await open(2);
  const answer = session.run('设计', () => {});
  await started.promise;
  await session.followUp('保留配色');
  assert.equal(requests.length, 1);
  release.resolve();
  assert.deepEqual(await answer, { status: 'completed', text: '修订稿' });
  assert.match(JSON.stringify(requests[1].body.messages), /初稿.*保留配色/);
});

const compaction = { reserveTokens: 1024, keepRecentTokens: 32 };
test('T25 a single grant cannot cover both a reply and its automatic summary', async (t) => {
  const { open, requests } = await setup(t, () => ({ parts: ['answer'], input: 7500 }), {
    compaction,
  });
  const session = await open(1, 'earlier '.repeat(150));
  const events = [];
  const result = await session.run('recent '.repeat(45), (e) => events.push(e));
  assert.equal(requests.length, 1);
  assert.deepEqual(result, { status: 'failed', reason: 'budget' });
  assert.ok(events.some((e) => e.type === 'compaction' && e.state === 'failed'));
});

test('T60 Pi compacts above threshold, reports usage and continues with summary and recent input', async (t) => {
  const { open, requests } = await setup(
    t,
    (_, i) => ({ parts: [i === 3 ? 'summary-marker' : 'answer'], input: i === 2 ? 7500 : 500 }),
    { compaction },
  );
  const session = await open(4);
  const events = [];
  const emit = (e) => events.push(e);
  await session.run('old-marker '.repeat(100), emit);
  assert.equal(requests.length, 1);
  const rows = new Map();
  const result = await session.run('recent-marker '.repeat(40), emit, (row) =>
    rows.set(row.id, row),
  );
  assert.deepEqual(
    [...rows.values()].map((r) => [r.purpose, r.usage.input]),
    [
      ['chat', 7500],
      ['compaction', 500],
    ],
  );
  assert.equal(
    events.filter((e) => e.type === 'usage').reduce((n, e) => n + e.input, 0),
    8500,
  );
  assert.equal(result.status, 'completed');
  assert.equal(requests.length, 3);
  assert.ok(events.some((e) => e.type === 'usage' && e.purpose === 'compaction'));
  assert.ok(events.some((e) => e.type === 'compaction' && e.state === 'completed'));
  await session.run('continue', emit);
  const messages = JSON.stringify(requests[3].body.messages);
  assert.match(messages, /summary-marker/);
  assert.match(messages, /recent-marker/);
  assert.doesNotMatch(messages, /old-marker/);
});

test('invalid connection, token and request limits fail closed', () => {
  const config = {
    baseUrl: 'https://example.invalid/v1',
    apiKey: 'fake',
    model: 'chosen',
    maxTokens: 10,
    contextWindow: 100,
  };
  for (const change of [
    { baseUrl: 'http://example.invalid' },
    { apiKey: ' ' },
    { model: '' },
    { maxTokens: 100 },
    { compaction },
  ]) {
    assert.throws(() => createPiRuntime({ ...config, ...change }));
  }
  for (const n of [-1, 0.1, Number.NaN, Number.POSITIVE_INFINITY])
    assert.throws(() => new RequestBudget(n));
});

test('a redirect cannot spend another grant or forward credentials', async (t) => {
  const sink = await modelServer(() => ({ parts: ['unexpected'] }));
  t.after(() => sink.close());
  const { open, requests } = await setup(t, () => ({
    status: 307,
    headers: { Location: sink.config.baseUrl },
  }));
  const session = await open(2);
  assert.equal((await session.run('test', () => {})).status, 'failed');
  assert.equal(requests.length, 1);
  assert.equal(sink.requests.length, 0);
});

test('T332 split compaction leaves the last request for a normal answer', async (t) => {
  const { open, requests } = await setup(
    t,
    (_, i) => ({
      input: i === 2 ? 7500 : 400,
      parts: [i === 2 ? 'long answer '.repeat(1450) : 'reply'],
    }),
    { compaction },
  );
  const session = await open(4);
  await session.run('old', () => {});
  await session.run('recent', () => {});
  assert.equal(requests.length, 3);
  assert.equal((await session.run('finish', () => {})).status, 'completed');
  assert.equal(requests.length, 4);
  assert.match(JSON.stringify(requests[3].body.messages), /剩余 1 次请求/);
});

test('T217 split compaction accounts for each stream once even if the second fails', async (t) => {
  for (const fail of [false, true]) {
    const { open, requests } = await setup(
      t,
      (_, i) =>
        fail && i === 4
          ? { status: 503 }
          : {
              input: i === 2 ? 7500 : 400 + i,
              parts: [i === 2 ? 'long answer '.repeat(1450) : 'reply'],
            },
      { compaction },
    );
    const session = await open(5);
    await session.run('old', () => {});
    const rows = new Map();
    const events = [];
    await session.run(
      'recent',
      (e) => events.push(e),
      (r) => rows.set(r.id, r),
    );
    assert.equal(requests.length, 4);
    assert.deepEqual(
      [...rows.values()].map((r) => [r.purpose, r.usage?.input]),
      [
        ['chat', 7500],
        ['compaction', 403],
        ['compaction', fail ? undefined : 404],
      ],
    );
    assert.deepEqual(
      events.filter((e) => e.type === 'usage').map((e) => e.input),
      fail ? [7500, 403] : [7500, 403, 404],
    );
  }
});

test('T329 failed account authorization does not consume a request', async (t) => {
  let attempts = 0;
  const { open } = await setup(t, () => ({ parts: ['unused'] }), {
    baseUrl: 'https://api.openai.com/v1',
    account: {
      provider: 'openai',
      models: ['explicit-model'],
      signal: new AbortController().signal,
      authorize: async () => {
        attempts++;
        throw new Error('fixture refused');
      },
    },
  });
  const events = [];
  const session = await open(1);
  const result = await session.run('fixture', (e) => events.push(e));
  assert.equal(result.status, 'failed');
  assert.equal(attempts, 1);
  assert.equal(events.filter((e) => e.type === 'request').length, 0);
});
