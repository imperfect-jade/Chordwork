import assert from 'node:assert/strict';
import { once } from 'node:events';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ChatClient } from '@chordwork/client';
import { createLocalServer } from '../apps/server/dist/server.js';
import { modelServer } from './support/model.mjs';
import { projectApi } from './support/project-api.mjs';
import { projectTemp } from './support/project-temp.mjs';

const tool = 'summarize_frames';
const path = 'private-report.json';
async function setup(t, respond) {
  const root = projectTemp('cw-frames-');
  const file = join(root, path);
  writeFileSync(file, '[10,20,30,10,20]');
  const mock = await modelServer((body, i) => respond(body, i, file));
  const api = projectApi(':memory:');
  const server = createLocalServer(api);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await api.close();
    mock.close();
    rmSync(root, { recursive: true, force: true });
  });
  const cli = new ChatClient(`http://127.0.0.1:${server.address().port}`, api.cliToken);
  const { model, baseUrl, apiKey } = mock.config;
  const { key } = await cli.configure({ model, baseUrl, apiKey });
  const project = await cli.createProject({
    id: crypto.randomUUID(),
    name: 'test',
    root,
    createFolder: false,
    defaultPermission: 'read-only',
  });
  const message = () => ({
    id: crypto.randomUUID(),
    chatId: crypto.randomUUID(),
    modelKey: key,
    projectId: project.id,
    bindingVersion: 0,
    permission: 'read-only',
    version: 0,
    maxRequests: 2,
    input: 'summarize',
    frameReport: path,
  });
  async function run(input) {
    for await (const event of cli.events(AbortSignal.timeout(10000))) {
      if (event.type === 'ready') await cli.send(input);
      if (event.type === 'turn' && event.turn.id === input.id && event.turn.status !== 'running')
        return event.turn;
    }
  }
  return { cli, message, run, requests: mock.requests, file };
}
const ref = (body) =>
  body.tools.find((t) => t.function.name === tool)?.function.parameters.properties.report.const;
test('T260 frame report grant is versioned, private and expires after its turn', async (t) => {
  const { cli, message, run, requests } = await setup(t, (body, i) =>
    i === 1 ? { tool, args: { report: ref(body) } } : { parts: ['done'] },
  );
  const first = message();
  const turn = await run(first);
  assert.equal(turn.status, 'completed');
  assert.equal(turn.requests, 2);
  const result = JSON.parse(requests[1].body.messages.at(-1).content);
  assert.equal(result.averageMs, 18);
  assert.deepEqual(result.slowRanges, [
    [2, 3],
    [5, 5],
  ]);
  assert.doesNotMatch(JSON.stringify(requests), /private-report|10,20,30/);
  const { rows } = await cli.debugPage({ chatId: first.chatId, turnId: first.id });
  assert.equal(rows.find((r) => r.kind === 'tool').name, tool);
  assert.doesNotMatch(JSON.stringify(rows), /private-report|slowRanges/);
  const next = { ...message(), frameReport: undefined, chatId: first.chatId, version: 1 };
  await run(next);
  assert.equal(ref(requests[2].body), undefined);
  await assert.rejects(cli.send({ ...first, frameReport: undefined }), { status: 409 });
});
test('T260 malformed grants and changed report versions fail closed', async (t) => {
  const { cli, run, message, file, requests } = await setup(t, (body, i, file) => {
    if (i !== 1) return { parts: ['done'] };
    writeFileSync(file, '[9999]');
    return { tool, args: { report: ref(body) } };
  });
  await assert.rejects(cli.send({ ...message(), permission: undefined, maxRequests: undefined }), {
    status: 403,
  });
  await assert.rejects(cli.send({ ...message(), frameReport: '../file.json' }));
  writeFileSync(file, '{"secret":"private-marker"}');
  await assert.rejects(cli.send(message()), { status: 400 });
  assert.equal(requests.length, 0);
  writeFileSync(file, '[10,20]');
  await run(message());
  const result = requests[1].body.messages.at(-1).content;
  assert.doesNotMatch(result, /private-marker|9999|private-report/);
  assert.match(result, /unavailable/);
});

test('T259 the same Pi tool works as an inline extension. Hiding a tool does not unload its factory', async (t) => {
  const { DefaultResourceLoader, SettingsManager, SessionManager, createAgentSession } =
    await import('@earendil-works/pi-coding-agent');
  const { frameReportTool } = await import('../packages/adapters/dist/pi/frame-report.js');
  const { connect } = await import('../packages/adapters/dist/pi/connection.js');
  const root = projectTemp('cw-sdk-');
  const home = process.env.HOME;
  process.env.HOME = root;
  t.after(() => {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
    rmSync(root, { recursive: true, force: true });
  });
  for (const [loaded, enabled] of [
    [true, true],
    [true, false],
    [false, false],
  ]) {
    let starts = 0,
      init = 0,
      executed = 0;
    const factory = (pi) => {
      init++;
      pi.on('before_agent_start', () => {
        starts++;
      });
      pi.registerTool(
        frameReportTool(
          {
            ref: 'sample',
            read() {
              executed++;
              return [12, 18];
            },
          },
          () => true,
        ),
      );
    };
    const mock = await modelServer((_, i) =>
      i === 1 ? { tool, args: { report: 'sample' } } : { parts: ['ok'] },
    );
    t.after(() => mock.close());
    const connection = await connect(mock.config, () => ({
      compacting: false,
      reserve: () => true,
      usage: () => {},
    }));
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } });
    const loader = new DefaultResourceLoader({
      cwd: root,
      agentDir: root,
      settingsManager,
      noContextFiles: true,
      extensionFactories: loaded ? [factory] : [],
    });
    await loader.reload();
    const { session } = await createAgentSession({
      ...connection,
      cwd: root,
      agentDir: root,
      settingsManager,
      sessionManager: SessionManager.inMemory(root),
      resourceLoader: loader,
      tools: enabled ? [tool] : [],
    });
    try {
      await session.prompt('test');
    } finally {
      session.dispose();
    }
    assert.deepEqual([init, starts, executed], [Number(loaded), Number(loaded), Number(enabled)]);
    assert.equal(mock.requests[0].body.tools?.length ?? 0, Number(enabled));
  }
});
test('T264 inactive and aborted tools cannot read. Long reports bound the result', async () => {
  const { frameReportTool } = await import('../packages/adapters/dist/pi/frame-report.js');
  let count = 0,
    active = false;
  const plugin = frameReportTool(
    {
      ref: 'sample',
      read() {
        count++;
        return Array.from({ length: 100 }, (_, i) => (i % 2 ? 10 : 20));
      },
    },
    () => active,
  );
  const run = (ref, signal = new AbortController().signal) =>
    plugin.execute('test', { report: ref }, signal);
  await assert.rejects(run('sample'));
  active = true;
  await assert.rejects(run('sample', AbortSignal.abort()));
  await assert.rejects(run('wrong'));
  assert.equal(count, 0);
  const result = JSON.parse((await run('sample')).content[0].text);
  assert.equal(result.slowRanges.length, 20);
  assert.equal(result.rangeCount, 50);
  assert.equal(result.truncated, true);
});
