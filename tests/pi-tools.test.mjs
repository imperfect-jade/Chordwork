import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPiRuntime } from '@chordwork/adapters';
import { ChatError, RequestBudget } from '@chordwork/core';
import { prepareReview } from '../packages/core/dist/files.js';
import { modelServer } from './support/model.mjs';

const name = '游戏设置.json';
const defaults = (volume) => JSON.stringify({ volume });
const edit = (from, to) => ({
  tool: 'edit',
  args: { path: name, edits: [{ oldText: defaults(from), newText: defaults(to) }] },
});
const read = { tool: 'read', args: { path: name } };
const check = { tool: 'cw_check', args: {} };

function projectWorkspace(file, editable = true) {
  return {
    editable,
    async list() {
      return { entries: [{ path: name, directory: false }], skipped: 0 };
    },
    searchTarget() {
      throw new Error('Search not used in this fixture');
    },
    open(path) {
      if (path !== name) throw new ChatError(403, 'Access denied');
      return file;
    },
  };
}

async function game(t, replies, { allow = true, limit = replies.length, command } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'chordwork-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const settings = join(dir, name);
  const save = join(dir, 'old.json');
  await writeFile(settings, defaults(80));
  await writeFile(save, defaults(35));
  const load = async () => readFile(settings, 'utf8');
  const writes = [];
  const workspace = {
    shell: command ? 'powershell' : undefined,
    command,
    ...projectWorkspace({
      read: load,
      async replace({ before, after }, signal) {
        if (!allow) return 'denied';
        if ((await load()) !== before) return 'conflict';
        signal.throwIfAborted();
        await writeFile(settings, after);
        writes.push(after);
        return 'applied';
      },
    }),
    async check() {
      const loadGame = async (saved = {}) => ({ ...JSON.parse(await load()), ...saved });
      const existing = JSON.parse(await readFile(save, 'utf8'));
      return JSON.stringify({ fresh: await loadGame(), previous: await loadGame(existing) });
    },
  };
  const mock = await modelServer((_, index) => replies[index - 1] ?? { status: 500 });
  t.after(() => mock.close());
  const runtime = createPiRuntime(mock.config);
  const session = await runtime.open({
    instructions: '只修改已授权的文件副本。',
    workspace,
    budget: new RequestBudget(limit),
  });
  t.after(() => session.close());
  const events = [];
  const run = (input, trace) => session.run(input, (event) => events.push(event), trace);
  return { run, events, writes, load, requests: mock.requests, workspace };
}

test('T150 Pi refuses inline credentials before requesting a command approval', async (t) => {
  const calls = [];
  const { run, requests } = await game(
    t,
    [
      { tool: 'powershell', args: { command: "Write-Output 'API_KEY=fixture-inline-only'" } },
      {
        tool: 'powershell',
        args: {
          command: 'Get-Location',
          sandbox_permissions: 'require_escalated',
          justification: 'token=fixture-inline-only',
        },
      },
      { tool: 'powershell', args: { command: 'Get-Location' } },
      { parts: ['done'] },
    ],
    {
      command: async (request) => {
        calls.push(request.command);
        return { state: 'exited', exitCode: 0 };
      },
    },
  );
  await run('检查项目目录');
  assert.deepEqual(calls, ['Get-Location']);
  for (const n of [1, 2]) {
    const output = requests[n].body.messages.at(-1).content;
    assert.match(output, /疑似凭据/);
    assert.doesNotMatch(output, /fixture-inline-only/);
  }
});

test('T22/T23 Pi reads, edits and checks a temporary game, then continues in the same session', async (t) => {
  const { run, events, requests, load, writes, workspace } = await game(t, [
    { tool: 'ls', args: {} },
    read,
    edit(80, 60),
    check,
    { parts: ['已验证 60%'] },
    edit(60, 50),
    check,
    { parts: ['已验证 50%'] },
  ]);
  const result = await run('默认音量调为 60%，保留旧存档');
  assert.deepEqual(result, { status: 'completed', text: '已验证 60%' });
  assert.equal(await load(), defaults(60));
  assert.deepEqual(requests[0].body.tools.map((t) => t.function.name).sort(), [
    'cw_check',
    'edit',
    'find',
    'grep',
    'ls',
    'read',
    'write',
  ]);
  assert.equal(requests[1].body.messages.at(-1).content, name);
  assert.equal(requests[2].body.messages.at(-1).content, defaults(80));
  assert.deepEqual(JSON.parse(requests[4].body.messages.at(-1).content), {
    fresh: { volume: 60 },
    previous: { volume: 35 },
  });
  assert.deepEqual(
    events.filter((e) => e.type === 'tool' && e.state === 'completed').map((e) => e.action),
    ['list', 'read', 'edit', 'check'],
  );
  assert.equal((await run('改成 50%')).status, 'completed');
  assert.match(JSON.stringify(requests[5].body.messages), /保留旧存档/);
  assert.deepEqual(writes, [defaults(60), defaults(50)]);
  assert.deepEqual(JSON.parse(await workspace.check()), {
    fresh: { volume: 50 },
    previous: { volume: 35 },
  });
});

test('T24 denied writes and unrecognized file IDs have no side effects', async (t) => {
  const { run, events, writes, load, requests } = await game(
    t,
    [
      edit(80, 60),
      { tool: 'read', args: { path: '../old.json' } },
      { parts: ['没有权限'] },
      read,
      { parts: ['仍是 80%'] },
    ],
    { allow: false },
  );
  await run('修改音量');
  assert.equal((await run('目前音量是多少')).text, '仍是 80%');
  assert.equal(await load(), defaults(80));
  assert.deepEqual(writes, []);
  assert.equal(events.filter((e) => e.state === 'denied').length, 2);
  assert.match(requests[1].body.messages.at(-1).content, /denied/i);
  assert.match(requests[2].body.messages.at(-1).content, /denied/i);
});

test('obsolete edits are rejected, errors are sanitized and tool returns require another grant', async (t) => {
  const { run, events, writes, requests, workspace } = await game(
    t,
    [edit(60, 50), read, { parts: ['检查失败'] }],
    { limit: 3 },
  );
  const file = workspace.open(name);
  const load = file.read;
  let reads = 0;
  file.read = async () => {
    if (++reads === 1) return load();
    throw new Error('private diagnostic');
  };
  await run('修改音量');
  assert.deepEqual(writes, []);
  assert.ok(events.some((e) => e.state === 'conflict'));
  assert.ok(events.some((e) => e.state === 'failed'));
  assert.doesNotMatch(JSON.stringify([requests, events]), /private diagnostic/);
  assert.match(requests[2].body.messages.at(-1).content, /Tool failed/);
  assert.deepEqual(await run('继续'), { status: 'failed', reason: 'budget' });
  assert.equal(requests.length, 3);
});

test('T331 the last request blocks even a valid read tool and sends no follow-up', async (t) => {
  const { run, requests, events } = await game(t, [read]);
  assert.deepEqual(await run('读取'), { status: 'failed', reason: 'budget' });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.tools?.length ?? 0, 0);
  assert.ok(!events.some((e) => e.action === 'read'));
});

test('T26 read-only sessions cannot invoke editing tools even if the model requests them', async (t) => {
  const mock = await modelServer((_, i) => (i === 1 ? edit(80, 60) : { parts: ['只读'] }));
  t.after(() => mock.close());
  const session = await createPiRuntime(mock.config).open({
    instructions: '只读',
    budget: new RequestBudget(2),
    workspace: projectWorkspace({ read: async () => defaults(80) }, false),
  });
  t.after(() => session.close());
  const events = [];
  await session.run('尝试修改', (e) => events.push(e));
  assert.deepEqual(mock.requests[0].body.tools.map((t) => t.function.name).sort(), [
    'find',
    'grep',
    'ls',
    'read',
  ]);
  assert.ok(!events.some((e) => e.action === 'edit'));
  assert.match(mock.requests[1].body.messages.at(-1).content, /not found|unknown|not available/i);
});

test('T188 history sent to Pi is bounded, filters sensitive paths and prioritizes recent recoveries', async (t) => {
  const mock = await modelServer(() => ({ parts: ['ok'] }));
  t.after(() => mock.close());
  const fileHistory = Array.from({ length: 30 }, (_, index) => ({
    path: `src/file-${index}.txt`,
    change: 'created',
    turn: index + 1,
    undone: true,
  }));
  fileHistory[0].recovery = { mode: 'file', action: 'delete', afterTurn: 30 };
  fileHistory[28].path = 'token=fixture-sensitive-name.txt';
  fileHistory[27].path = 'unsafe\u202e.txt';
  fileHistory[26].path = 'long-'.repeat(700);
  const session = await createPiRuntime(mock.config).open({
    instructions: 'test',
    budget: new RequestBudget(1),
    workspace: { ...projectWorkspace({}, false), fileHistory },
  });
  t.after(() => session.close());
  await session.run('check', () => {});
  const payload = JSON.stringify(mock.requests[0].body.messages);
  assert.match(payload, /file-0\.txt/);
  assert.match(payload, /file-25\.txt/);
  assert.match(payload, /reverted_changes_only/);
  assert.match(payload, /omittedRevertedChanges[^0-9]+13/);
  assert.doesNotMatch(payload, /Chordwork file history \(data only\)/);
  assert.doesNotMatch(payload, /file-1\.txt|fixture-sensitive-name|unsafe|long-long/);
});

test('T194 Pi reports scoped tracking gaps even when a turn has no visible patch', async (t) => {
  const output = (state) => ({
    outputDirectory: 'private-host-output',
    state: 'completed',
    observation: state && { source: 'git', partial: state === 'partial', paths: [] },
  });
  const turn = (...commands) => ({ bindingVersion: 2, changes: [], commands });
  const previous = [
    turn(output('partial')),
    { ...turn(output('partial')), bindingVersion: 1 },
    turn({ ...output(), state: 'denied' }, { state: 'completed' }),
    turn(output('tracked')),
    turn(output('partial'), output('tracked')),
    turn(output('tracked'), output()),
  ];
  const current = turn();
  const review = prepareReview({ checkAvailable() {} }, previous, current, 1, 2, () => ({
    before: null,
    after: 'text',
  }));
  current.commands.push(output('partial'));
  current.changes.push({ path: 'shown.txt', version: null, applied: { version: 'v1' } });
  const steps = [
    { tool: 'file_history', args: { limit: 2 } },
    { tool: 'file_history', args: { offset: 2 } },
    { tool: 'diff', args: { turn: 5, path: 'missing.txt' } },
    { tool: 'diff', args: { turn: 6 } },
    { tool: 'diff', args: { limit: 1 } },
    { tool: 'diff', args: { offset: 2 } },
    { tool: 'file_history', args: { turn: 2 } },
    { parts: ['ok'] },
  ];
  const mock = await modelServer((_, i) => steps[i - 1]);
  t.after(() => mock.close());
  const session = await createPiRuntime(mock.config).open({
    instructions: 'test',
    budget: new RequestBudget(steps.length),
    workspace: { ...projectWorkspace({}, false), review },
  });
  t.after(() => session.close());
  await session.run('review', () => {});
  const page = (n) => mock.requests[n].body.messages.at(-1).content;
  const records = (n) =>
    page(n)
      .split('\n')
      .filter((s) => s.startsWith('{'))
      .map((s) => JSON.parse(s));
  assert.match(page(1), /offset=2/);
  assert.deepEqual(
    [...records(1), ...records(2)].map((r) => [
      r.turn,
      r.tracking,
      r.complete,
      r.recordedFiles,
      r.path,
    ]),
    [
      [7, 'partial', false, 1, 'shown.txt'],
      [6, 'unavailable', false, 0, undefined],
      [5, 'partial', false, 0, undefined],
      [4, 'partial', false, 0, undefined],
    ],
  );
  assert.match(page(3), /partial/);
  assert.match(page(3), /No recorded changes/);
  assert.match(page(4), /unavailable/);
  assert.match(page(5), /partial.*offset=2/);
  assert.match(page(6), /partial/);
  assert.match(page(6), /diff --git/);
  assert.match(page(7), /No recorded changes/);
  assert.doesNotMatch(page(7), /partial|unavailable/);
  assert.doesNotMatch(JSON.stringify(mock.requests), /private-host-output/);
});

test('T199 file tool deletion uses an absent baseline and reads only the bound historical path', async (t) => {
  const path = 'build/deleted.txt';
  const reads = [];
  const review = prepareReview(
    {
      checkAvailable() {},
      readForDiff(name) {
        reads.push(name);
        return 'restored\n';
      },
    },
    [
      {
        id: 'previous',
        changes: [{ path, version: 'initial', applied: { version: null } }],
        commands: [
          {
            state: 'completed',
            outputDirectory: 'build',
            observation: { source: 'git', partial: true, paths: [path] },
          },
        ],
      },
    ],
    { changes: [] },
    0,
    0,
    () => ({ before: 'restored\n', after: '' }),
  );
  const diff = (compare, target = path) => ({
    tool: 'diff',
    args: { turn: 1, path: target, compare },
  });
  const steps = [
    diff('recorded'),
    diff('before_to_disk'),
    diff('after_to_disk'),
    diff('after_to_disk', 'build/unrecorded.txt'),
    { parts: ['ok'] },
  ];
  const mock = await modelServer((_, i) => steps[i - 1]);
  t.after(() => mock.close());
  const session = await createPiRuntime(mock.config).open({
    instructions: 'test',
    budget: new RequestBudget(steps.length),
    workspace: { ...projectWorkspace({}, false), review },
  });
  t.after(() => session.close());
  await session.run('review', () => {});
  const page = (n) => mock.requests[n].body.messages.at(-1).content;
  assert.match(page(1), /deleted file mode/);
  assert.match(page(2), /"diskChange":"unchanged"/);
  assert.match(page(3), /"tracking":"partial".*"diskChange":"created"/);
  assert.match(page(3), /new file mode 100644[\s\S]*\+restored/);
  assert.match(page(4), /Disk not compared/);
  assert.deepEqual(reads, [path, path]);
});

test('T192 file history hides sensitive paths and diff checks both complete snapshots before paging', async (t) => {
  const secret = 'API_KEY=fixture-credential-marker';
  const steps = [
    { tool: 'file_history', args: {} },
    { tool: 'diff', args: { turn: 1, limit: 1 } },
    { tool: 'diff', args: { turn: 2, limit: 1 } },
    { tool: 'diff', args: { turn: 3 } },
    { parts: ['ok'] },
  ];
  const mock = await modelServer((_, i) => steps[i - 1]);
  t.after(() => mock.close());
  const review = {
    currentTurn: 4,
    *entries(selected) {
      for (const turn of [1, 2, 3]) {
        if (selected && selected !== turn) continue;
        yield {
          coverage: { turn, tracking: 'tracked', complete: true, recordedFiles: 1 },
          record: {
            path: turn === 3 ? 'token=hidden-path-marker' : 'safe.txt',
            change: 'modified',
            turn,
            undone: true,
          },
          snapshot: () => ({
            before: turn === 1 ? secret : 'original',
            after: turn === 2 ? secret : 'updated',
          }),
        };
      }
    },
  };
  const session = await createPiRuntime(mock.config).open({
    instructions: 'test',
    budget: new RequestBudget(steps.length),
    workspace: { ...projectWorkspace({}, false), review },
  });
  t.after(() => session.close());
  const events = [];
  await session.run('review', (e) => events.push(e));
  assert.match(mock.requests[1].body.messages.at(-1).content, /withheld/);
  assert.doesNotMatch(
    JSON.stringify(mock.requests),
    /hidden-path-marker|fixture-credential-marker/,
  );
  assert.equal(events.filter((e) => e.action === 'diff' && e.state === 'denied').length, 3);
});

test('T60 compression after a tool call does not replay a write', async (t) => {
  let applied = 0;
  const mock = await modelServer(
    (_, i) =>
      [
        { parts: ['早期对话'] },
        edit(80, 60),
        { parts: ['修改完成'], input: 7500 },
        { parts: ['summary'] },
        { parts: ['继续'] },
      ][i - 1] ?? { status: 500 },
  );
  t.after(() => mock.close());
  const session = await createPiRuntime({
    ...mock.config,
    compaction: { reserveTokens: 1024, keepRecentTokens: 100 },
  }).open({
    instructions: '修改',
    budget: new RequestBudget(5),
    workspace: {
      ...projectWorkspace({
        read: async () => defaults(80),
        replace: async () => {
          applied++;
          return 'applied';
        },
      }),
      fileHistory: [{ turn: 1, path: 'undo-history-marker', change: 'created', undone: true }],
    },
  });
  t.after(() => session.close());
  const events = [];
  const collect = (e) => events.push(e);
  await session.run('previous '.repeat(250), collect);
  await session.run('recent '.repeat(120), collect);
  assert.ok(events.some((e) => e.type === 'compaction' && e.state === 'completed'));
  assert.equal((await session.run('继续', collect)).status, 'completed');
  assert.equal(applied, 1);
  assert.equal(mock.requests.length, 5);
  for (const [index, request] of mock.requests.entries()) {
    const matches = JSON.stringify(request.body.messages).match(/undo-history-marker/g) ?? [];
    assert.equal(matches.length, index === 3 ? 0 : 1);
  }
});

test('T215 T216 T219 measure actual Pi requests without changing the exchange', async (t) => {
  const read = { tool: 'read', args: { path: name } };
  for (const cached of [[0, 1800, 4900], [undefined, 1800, 4900], []]) {
    const replies = [
      { calls: [read, read], input: 2000, output: 120, cached: cached[0] },
      { ...read, input: 5000, output: 80, cached: cached[1] },
      { parts: ['private-answer'], input: 5600, output: 400, cached: cached[2] },
    ];
    const baseline = await game(t, replies);
    const sample = await game(t, replies);
    const rows = new Map();
    const input = 'private-input🦊';
    await baseline.run(input);
    await sample.run(input, (row) => rows.set(row.kind + row.id, row));
    assert.deepEqual(sample.requests, baseline.requests);
    assert.deepEqual(
      sample.events.filter((e) => e.type === 'usage'),
      baseline.events.filter((e) => e.type === 'usage'),
    );
    const requests = [...rows.values()].filter((r) => r.kind === 'request');
    assert.equal(requests.length, 3);
    assert.deepEqual(
      requests.map((r) => r.tools.map((x) => [x.call, x.repeat])),
      [
        [],
        [
          [1, false],
          [2, false],
        ],
        [
          [1, true],
          [2, true],
          [3, false],
        ],
      ],
    );
    let total = 0,
      hits = 0,
      covered = 0;
    for (const [i, r] of requests.entries()) {
      const body = sample.requests[i].body;
      assert.equal(r.definitions, body.tools ? JSON.stringify(body.tools).length : 0);
      assert.deepEqual(
        r.toolNames,
        (body.tools ?? []).map((t) => t.function.name),
      );
      assert.equal(r.user, input.length);
      assert.deepEqual(
        r.tools.map((x) => x.length),
        body.messages.filter((m) => m.role === 'tool').map((m) => m.content.length),
      );
      const u = r.usage;
      const tokens = u.input + u.cacheRead + u.cacheWrite;
      total += tokens + u.output;
      assert.equal(r.cacheReported, cached[i] !== undefined);
      if (r.cacheReported) {
        hits += u.cacheRead;
        covered += tokens;
      }
    }
    assert.equal(total, 13200);
    assert.equal(
      covered ? Math.round((1000 * hits) / covered) : null,
      !cached.length ? null : cached[0] === 0 ? 532 : 632,
    );
    assert.equal(rows.get('tool3').request, 2);
    assert.equal(rows.get('tool1').length, defaults(80).length);
    assert.doesNotMatch(
      JSON.stringify([...rows.values()]),
      /private-|call_|volume|游戏设置|test-key/,
    );
  }
});

test('T216 T221 reverse completion, repeated and unknown tool results', async () => {
  const { PiTrace } = await import('../packages/adapters/dist/pi/trace.js');
  const rows = new Map();
  const trace = new PiTrace((r) => rows.set(r.kind + r.id, r), new Set(['diff', 'grep', 'read']));
  const usage = { input: 10, output: 1, cacheRead: 0, cacheWrite: 0 };
  const call = (name) => ({ type: 'toolCall', id: name, name });
  const tool = (name, n) => ({ role: 'tool', tool_call_id: name, content: 'x'.repeat(n) });
  const send = (messages) => trace.begin(trace.measure({ messages }), 'chat', true);
  const end = (id, n) =>
    trace.end(id, { content: [{ type: 'text', text: 'x'.repeat(n) }] }, false, false);
  trace.finish(
    send([]),
    { usage, stopReason: 'toolUse', content: [call('diff'), call('grep')] },
    false,
  );
  trace.start('diff');
  trace.start('grep');
  end('grep', 600);
  end('diff', 8400);
  const pair = [tool('diff', 8400), tool('grep', 600)];
  trace.finish(send(pair), { usage, stopReason: 'toolUse', content: [call('read')] }, false);
  trace.start('read');
  end('read', 1200);
  send([...pair, tool('read', 1200), tool('missing', 42)]);
  const tools = [...rows.values()].flatMap((row) => row.tools ?? []);
  assert.deepEqual(
    [false, true, null].map((flag) =>
      tools.filter((x) => x.repeat === flag).reduce((n, x) => n + x.length, 0),
    ),
    [10200, 9000, 42],
  );
  assert.equal(rows.get('tool1').length, 8400);
  assert.equal(rows.get('tool2').length, 600);
  assert.equal(tools.at(-1).call, null);
});

test('T302 Pi reserves the tool table and output before sending mandatory task data', async (t) => {
  const mock = await modelServer(() => ({ parts: ['ok'] }));
  t.after(() => mock.close());
  for (const window of [2048, 8192]) {
    const session = await createPiRuntime({ ...mock.config, contextWindow: window }).open({
      instructions: 'Test',
      budget: new RequestBudget(1),
      workspace: {
        ...projectWorkspace({}, false),
        taskContext: () => ({
          revision: 3,
          required: `required-marker${'x'.repeat(6200)}`,
          optional: [
            { ref: 'step-1', text: 'optional-marker' },
            { ref: 'step-2', text: 'optional-marker' },
          ],
        }),
      },
    });
    const rows = [];
    try {
      const result = await session.run(
        'go',
        () => {},
        (r) => rows.push(r),
      );
      if (window === 2048) {
        assert.deepEqual(result, { status: 'failed', reason: 'context' });
        assert.equal(mock.requests.length, 0);
      } else {
        assert.equal(result.status, 'completed');
        const { manifest } = rows.at(-1);
        assert.equal(manifest.revision, 3);
        assert.equal(manifest.limit, 800);
        assert.deepEqual(manifest.omitted, ['step-2:duplicate']);
        const body = JSON.stringify(mock.requests[0].body.messages);
        assert.match(body, /required-marker/);
        assert.equal(body.split('optional-marker').length, 2);
      }
    } finally {
      await session.close();
    }
  }
});

test('T302 compact retained history before a mandatory task would overflow', async (t) => {
  const mock = await modelServer((_body, index) => ({
    parts: [index === 1 ? 'short summary' : 'ok'],
  }));
  t.after(() => mock.close());
  const session = await createPiRuntime({
    ...mock.config,
    compaction: { reserveTokens: 1600, keepRecentTokens: 500 },
  }).open({
    instructions: 'Test',
    budget: new RequestBudget(2),
    sequence: 9,
    history: Array.from({ length: 8 }, (_, i) => ({
      sequence: i + 1,
      input: 'old'.repeat(1000),
      answer: 'ok',
    })),
    workspace: {
      ...projectWorkspace({}, false),
      taskContext: () => ({ revision: 4, required: 'required-marker'.repeat(500), optional: [] }),
    },
  });
  t.after(() => session.close());
  const rows = [];
  const result = await session.run(
    'go',
    () => {},
    (r) => rows.push(r),
  );
  assert.equal(result.status, 'completed');
  assert.equal(mock.requests.length, 2);
  assert.doesNotMatch(JSON.stringify(mock.requests[0].body), /required-marker/);
  assert.match(JSON.stringify(mock.requests[1].body), /required-marker/);
  assert.deepEqual(
    rows.filter((r) => r.end).map((r) => r.purpose),
    ['compaction', 'chat'],
  );
});

test('T311 T312 automatic output shrinks on the wire, manual limits block before billing', async (t) => {
  const mock = await modelServer(() => ({ parts: ['ok'] }));
  t.after(() => mock.close());
  for (const autoOutput of [false, true]) {
    const budget = new RequestBudget(1);
    const session = await createPiRuntime({
      ...mock.config,
      contextWindow: 12288,
      maxTokens: 4096,
      autoOutput,
      tokenField: 'max_tokens',
    }).open({
      instructions: 'Test',
      budget,
      workspace: {
        ...projectWorkspace({}, false),
        taskContext: () => ({
          revision: 1,
          required: 'x'.repeat(16000),
          optional: [{ ref: 'optional', text: 'do-not-send' }],
        }),
      },
    });
    t.after(() => session.close());
    const rows = [];
    const result = await session.run(
      'continue',
      () => {},
      (r) => rows.push(r),
    );
    const last = rows.at(-1);
    assert.equal(last.manifest.used, 0);
    if (!autoOutput) {
      assert.equal(result.reason, 'context');
      assert.equal(last.state, 'blocked');
      assert.equal(budget.remaining, 1);
      assert.equal(mock.requests.length, 0);
    } else {
      assert.equal(result.status, 'completed');
      assert.equal(mock.requests.length, 1);
      const body = mock.requests[0].body;
      assert.equal(body.max_tokens, last.manifest.output);
      assert.ok(body.max_tokens >= 512 && body.max_tokens < 4096);
      assert.doesNotMatch(JSON.stringify(body), /do-not-send/);
    }
  }
});

test('T311 recompute output after a tool result without repeating the tool', async (t) => {
  let reads = 0;
  const mock = await modelServer((_, n) => (n === 1 ? read : { parts: ['ok'] }));
  t.after(() => mock.close());
  const session = await createPiRuntime({
    ...mock.config,
    contextWindow: 12288,
    maxTokens: 4096,
    autoOutput: true,
    tokenField: 'max_tokens',
  }).open({
    instructions: 'Test',
    budget: new RequestBudget(2),
    workspace: projectWorkspace(
      {
        read: async () => {
          reads++;
          return 'a'.repeat(18000);
        },
      },
      false,
    ),
  });
  t.after(() => session.close());
  const rows = [];
  const result = await session.run(
    'read',
    () => {},
    (r) => rows.push(r),
  );
  assert.equal(result.status, 'completed');
  assert.equal(reads, 1);
  const limits = mock.requests.map((r) => r.body.max_tokens);
  assert.equal(limits.length, 2);
  assert.equal(limits[0], 4096);
  assert.ok(limits[1] >= 512 && limits[1] < limits[0]);
  assert.deepEqual(
    rows.filter((r) => r.kind === 'request' && r.end).map((r) => r.manifest.output),
    limits,
  );
});
