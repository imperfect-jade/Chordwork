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

const prefix = 'mcp__pi_web_access__';
async function setup(t, respond, sandboxRequired = false) {
  const root = projectTemp('cw-mcp-');

  const mock = await modelServer((body, i) => respond(body, i));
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
    sandboxRequired,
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
    maxRequests: 3,
    input: 'summarize',
  });
  async function run(input, decide) {
    const seen = new Set();
    for await (const event of cli.events(AbortSignal.timeout(90000))) {
      if (event.type === 'ready') await cli.send(input);
      if (
        event.type === 'turn' &&
        event.turn.id === input.id &&
        event.turn.webApproval &&
        !seen.has(event.turn.webApproval.id)
      ) {
        const approval = event.turn.webApproval;
        seen.add(approval.id);
        if (!decide) assert.fail('unexpected web approval');
        await decide({ chatId: input.chatId, turnId: input.id, id: approval.id }, approval);
      }
      if (event.type === 'turn' && event.turn.id === input.id && event.turn.status !== 'running')
        return event.turn;
    }
  }
  return { cli, message, run, requests: mock.requests };
}

test('T288 web access is explicit, rejects offline projects and cannot be configured by message payload', async (t) => {
  const { cli, run, message, requests } = await setup(t, () => ({ parts: ['done'] }), true);
  const input = message();
  await cli.setWebAccess({ enabled: true });
  await assert.rejects(cli.send({ ...input, webAccess: { command: 'bad' } }), { status: 400 });
  const turn = await run({ ...input, webAccess: undefined });
  assert.equal(turn.status, 'completed');
  assert.doesNotMatch(JSON.stringify(requests[0].body), /pi_web_access/);
  assert.equal(turn.webAccess, undefined);
});
test('T288 global registration and per-call confirmation for standalone conversations', async (t) => {
  useTestConfig(t);
  const { cli, run, message, requests } = await setup(t, (_, i) =>
    i <= 2 ? { tool: `${prefix}web_search`, args: { query: 'public' } } : { parts: ['done'] },
  );
  const { id, chatId, modelKey, input, version } = message();
  assert.ok(!(await cli.index()).webEnabled);
  await cli.setWebAccess({ enabled: true });
  let count = 0;
  const turn = await run({ id, chatId, modelKey, input, version }, async (d, a) => {
    assert.equal(a.session, false);
    assert.equal(a.tool, 'web_search');
    assert.match(a.args, /public/);
    await assert.rejects(cli.decideCommand({ ...d, allow: true }), { status: 409 });
    await cli.decideWeb({ ...d, allow: false });
    await assert.rejects(cli.decideWeb({ ...d, allow: true }), { status: 409 });
    count++;
  });
  assert.equal(count, 2);
  assert.equal(turn.status, 'completed', turn.error);
  assert.equal(turn.webApproval, undefined);
  assert.equal(turn.requests, 3);
  assert.equal(requests[0].body.tools.filter((t) => t.function.name.startsWith(prefix)).length, 4);
  assert.match(requests[1].body.messages.at(-1).content, /拒绝/);
});
test('T288 review delegates web escalation to user, scoped to one chat and revocable', async (t) => {
  useTestConfig(t);
  const { cli, run, message } = await setup(t, (_, i) =>
    i % 2 ? { tool: `${prefix}fetch_content`, args: {} } : { parts: ['done'] },
  );
  await cli.setWebAccess({ enabled: true });
  const first = { ...message(), approvalMode: 'review', initialApproval: 'review' };
  const next = (version) => ({
    ...message(),
    chatId: first.chatId,
    approvalMode: 'review',
    version,
  });
  const approve = async (d, a) => {
    assert.equal(a.session, true);
    await cli.decideWeb({ ...d, allow: true });
  };
  assert.equal((await run(first, approve)).status, 'completed');
  const { rows } = await cli.debugPage({ chatId: first.chatId, turnId: first.id });
  const failed = rows.find((r) => r.kind === 'tool');
  assert.equal(failed.state, 'failed');
  assert.ok(failed.mcp?.error);
  assert.deepEqual((await cli.index()).webSessions, [first.chatId]);
  assert.equal((await run(next(1))).status, 'completed');
  let asked = false;
  await run({ ...first, id: crypto.randomUUID(), chatId: crypto.randomUUID() }, async (d) => {
    asked = true;
    await cli.decideWeb({ ...d, allow: false });
  });
  assert.ok(asked);
  await cli.setWebAccess({ revoke: first.chatId });
  assert.deepEqual((await cli.index()).webSessions, []);
  await run(next(2), approve);
  assert.deepEqual((await cli.index()).webSessions, [first.chatId]);
  await cli.setWebAccess({ enabled: false });
  assert.deepEqual((await cli.index()).webSessions, []);
});
test('T288 full access permits web tools, disabling rejects pending web approvals', async (t) => {
  useTestConfig(t);
  const { cli, run, message, requests } = await setup(t, (_, i) =>
    i % 2 ? { tool: `${prefix}fetch_content`, args: {} } : { parts: ['done'] },
  );
  await cli.setWebAccess({ enabled: true });
  const first = {
    ...message(),
    permission: 'workspace-write',
    initialPermission: 'workspace-write',
    initialApproval: 'full',
    confirmFull: true,
    approvalMode: 'full',
  };
  const full = await run(first);
  assert.equal(full.status, 'completed', full.error);
  assert.equal(requests.length, 2);
  let pending;
  await run(message(), async (d) => {
    pending = d;
    await cli.setWebAccess({ enabled: false });
  });
  assert.ok(pending);
  await assert.rejects(cli.decideWeb({ ...pending, allow: true }), { status: 409 });
  assert.equal((await cli.index()).webEnabled, false);
});
test('T288 Pi MCP tools preserve schemas, truncation, cancellation and sensitive data checks', async () => {
  const { webTools } = await import('../packages/adapters/dist/pi/web-access.js');
  let calls = 0;
  const tools = webTools(
    {
      async callTool(name, args) {
        calls++;
        assert.equal(name, 'web_search');
        assert.equal(args.query, 'example');
        return { content: [{ type: 'text', text: 'x'.repeat(50000) }] };
      },
    },
    [
      {
        name: 'web_search',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
      },
    ],
    () => true,
    { signal: new AbortController().signal, authorize: async () => {} },
  );
  const [search] = tools;
  assert.equal(search.name, `${prefix}web_search`);
  assert.equal(search.parameters.properties.query.type, 'string');
  await assert.rejects(search.execute('id', { query: 'example' }, AbortSignal.abort()));
  await assert.rejects(
    search.execute('id', { query: 'api_key=privateFixture12345' }, new AbortController().signal),
  );
  const result = await search.execute('id', { query: 'example' }, new AbortController().signal);
  const abort = new AbortController();
  const [pending] = webTools(
    {
      callTool: async (_name, _args, { signal }) => {
        assert.equal(signal.aborted, false);
        abort.abort();
        return { content: [{ type: 'text', text: 'late' }] };
      },
    },
    [{ name: 'fetch_content', inputSchema: { type: 'object' } }],
    () => true,
    { signal: new AbortController().signal, authorize: async () => {} },
  );
  await assert.rejects(pending.execute('id', {}, abort.signal), { name: 'AbortError' });
  assert.equal(calls, 1);
  assert.equal(result.details.truncation.truncated, true);
  assert.ok(result.content[0].text.length < 25000);
});
function useTestConfig(t) {
  const dir = projectTemp('cw-web-config-');
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}
test('T288 native stdio uses the installed server and respects Pi tool preferences', async (t) => {
  const dir = useTestConfig(t);
  const { checkWebAccess } = await import('@chordwork/adapters');
  const info = await checkWebAccess(AbortSignal.timeout(15000));
  assert.equal(info.version, '0.48.0');
  assert.deepEqual(info.tools.sort(), [
    'fetch_content',
    'get_search_content',
    'source_check',
    'web_search',
  ]);
  writeFileSync(join(dir, 'web-search.json'), JSON.stringify({ webSearch: { enabled: false } }));
  const configured = await checkWebAccess(AbortSignal.timeout(15000));
  assert.deepEqual(configured.tools.sort(), ['fetch_content', 'get_search_content']);
});
test('T288 real Node.js MCP handshake, fetch and pagination with a mock model', {
  skip: process.env.CHORDWORK_TEST_WEB_MCP !== '1',
}, async (t) => {
  useTestConfig(t);
  const { cli, run, message, requests } = await setup(t, (body, i) => {
    if (i === 1)
      return {
        tool: `${prefix}fetch_content`,
        args: { url: 'https://www.iana.org/help/example-domains' },
      };
    if (i === 2)
      return {
        tool: `${prefix}get_search_content`,
        args: {
          responseId: body.messages.at(-1).content.match(/responseId "([^"]+)"/)?.[1] ?? 'missing',
          urlIndex: 0,
        },
      };
    return { parts: ['done'] };
  });
  const info = await cli.checkWebAccess();
  assert.deepEqual(info.tools.sort(), [
    'fetch_content',
    'get_search_content',
    'source_check',
    'web_search',
  ]);
  const input = message();
  await cli.setWebAccess({ enabled: true });
  let approvals = 0;
  const turn = await run(input, async (decision) => {
    approvals++;
    await cli.decideWeb({ ...decision, allow: true });
  });
  assert.equal(approvals, 1);
  assert.equal(turn.status, 'completed', turn.error);
  assert.equal(turn.webAccess, true);
  assert.deepEqual(
    requests[0].body.tools
      .map((t) => t.function.name)
      .filter((n) => n.startsWith(prefix))
      .sort(),
    info.tools.map((n) => prefix + n),
  );
  assert.match(requests[1].body.messages.at(-1).content, /responseId/);
  assert.match(requests[2].body.messages.at(-1).content, /example\.com/i);
  const { rows } = await cli.debugPage({ chatId: input.chatId, turnId: input.id });
  assert.equal(rows.filter((r) => r.kind === 'tool' && r.name.startsWith(prefix)).length, 2);
  for (const row of rows.filter((r) => r.kind === 'request')) {
    assert.deepEqual(
      row.toolNames,
      requests[row.id - 1].body.tools.map((t) => t.function.name),
    );
  }
  const [fetch, read] = rows.filter((r) => r.kind === 'tool');
  assert.match(fetch.mcp.responseId, /^[a-z0-9]{14}$/);
  assert.equal(read.mcp.responseId, fetch.mcp.responseId);
  assert.equal(fetch.mcp.args.urls, 1);
  assert.equal(read.mcp.args.urlIndex, 0);
  assert.match(read.mcp.sha256, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(rows), /iana\.org/);
  await cli.setWebAccess({ enabled: false });
  await run({ ...message(), chatId: input.chatId, version: 1 });
  assert.doesNotMatch(JSON.stringify(requests[3].body), /pi_web_access/);
});
