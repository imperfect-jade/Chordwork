import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inspectHost } from '@chordwork/adapters';
import { ChatClient } from '@chordwork/client';
import { showResources } from '../apps/cli/dist/services.js';
import { printHistory } from '../apps/cli/dist/terminal.js';
import { ChatApi } from '../apps/server/dist/chat-api.js';
import { createLocalServer } from '../apps/server/dist/server.js';
import { modelServer } from './support/model.mjs';

async function serve(path = ':memory:', vault) {
  const api = new ChatApi(path, undefined, false, vault);
  const server = createLocalServer(api);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = `http://127.0.0.1:${server.address().port}`;
  const client = new ChatClient(address, api.cliToken);
  return {
    client,
    address,
    async close() {
      server.close();
      server.closeAllConnections();
      await api.close();
    },
  };
}
function profile(baseUrl, models = ['alpha', 'beta']) {
  return {
    label: '北京',
    models,
    baseUrl,
    apiKey: 'fake-credential',
    billing: 'metered',
    remember: false,
    limits: models.map((model) => ({ model, contextWindow: 32768, maxTokens: 2048 })),
    tokenField: 'max_tokens',
  };
}
function ref({ id, revision }) {
  return { id, revision };
}

test('service edits preserve independent account bindings and stale writes fail', async (t) => {
  const { client, close, address } = await serve();
  t.after(close);
  await assert.rejects(new ChatClient(address).services(), { status: 401 });
  const input = profile('https://example.invalid/v1');
  for (const baseUrl of [
    'http://example.invalid',
    'https://foo.invalid/?key=secret',
    'https://foo.invalid/v1/chat/completions',
  ]) {
    await assert.rejects(client.saveService({ ...input, baseUrl }), { status: 400 });
  }
  const [a] = await client.saveService(input);
  await client.saveService({ ...input, label: '第二账号', apiKey: 'second-secret' });
  const { models } = await client.index();
  assert.equal(new Set(models.map((m) => m.key)).size, 4);
  const [disabled] = await client.serviceAction({ ...ref(a), action: 'disable' });
  assert.equal((await client.index()).models.length, 2);
  await assert.rejects(client.serviceAction({ ...ref(a), action: 'remove' }), { status: 409 });
  await assert.rejects(
    client.send({
      id: crypto.randomUUID(),
      chatId: crypto.randomUUID(),
      modelKey: models[0].key,
      input: 'test',
      version: 0,
    }),
    { status: 409 },
  );
  await assert.rejects(
    client.saveService({
      ...input,
      previous: ref(disabled),
      apiKey: undefined,
      baseUrl: 'https://new.invalid',
    }),
    { status: 400 },
  );
  const [enabled] = await client.serviceAction({ ...ref(disabled), action: 'enable' });
  await client.saveService({
    ...input,
    previous: ref(enabled),
    label: '北京节点',
    apiKey: undefined,
  });
  assert.deepEqual(
    (await client.index()).models.map((m) => m.key),
    models.map((m) => m.key),
  );
  assert.doesNotMatch(JSON.stringify(await client.services()), /fake-credential|second-secret/);
});

test('configuration survives restart, only remembered credentials resolve and deletion clears the vault', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cw-services-'));
  const path = join(root, 'test.sqlite');
  const secrets = new Map();
  const vault = {
    get: (key) => secrets.get(key),
    set: (k, v) => secrets.set(k, v),
    remove: (k) => secrets.delete(k),
  };
  let app = await serve(path, vault);
  t.after(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });
  const input = profile('https://example.invalid/v1');
  const [saved] = await app.client.saveService({ ...input, remember: true });
  await app.client.saveService({ ...input, label: '临时' });
  assert.equal(secrets.size, 1);
  await app.close();
  assert.ok(!readFileSync(path).includes(input.apiKey));
  app = await serve(path, vault);
  assert.deepEqual(
    (await app.client.services()).map((s) => s.hasKey),
    [true, false],
  );
  assert.equal((await app.client.index()).models.length, 2);
  await app.client.serviceAction({ ...ref(saved), action: 'remove' });
  assert.equal(secrets.size, 0);
  assert.equal((await app.client.index()).models.length, 0);
});

test('explicit probe uses one fixed request and reports status without raw provider content', async (t) => {
  const mock = await modelServer((_, i) =>
    i === 1 ? { parts: ['CHORDWORK_OK'] } : { status: 401 },
  );
  const { client, close } = await serve();
  t.after(async () => {
    mock.close();
    await close();
  });
  const input = profile(mock.config.baseUrl);
  const [service] = await client.saveService(input);
  const request = { ...ref(service), model: 'beta', confirm: true };
  await client.services();
  await assert.rejects(client.testService({ ...request, confirm: false }), { status: 400 });
  await assert.rejects(client.testService({ ...request, model: 'absent' }), { status: 409 });
  assert.equal(mock.requests.length, 0);
  const report = await client.testService(request);
  assert.ok(report.ok && report.text && report.usage);
  const { body, authorization } = mock.requests[0];
  assert.equal(authorization, 'Bearer fake-credential');
  assert.equal(body.model, 'beta');
  assert.equal(body.max_tokens, 64);
  assert.equal(body.tools?.length ?? 0, 0);
  assert.match(JSON.stringify(body.messages.at(-1)), /CHORDWORK_OK/);
  const error = await client.testService(request);
  assert.equal(error.ok, false);
  assert.match(error.detail, /401/);
  assert.doesNotMatch(error.detail, /Sensitive|credential/);
  assert.equal(mock.requests.length, 2);
  assert.deepEqual((await client.services())[0].checks, [error]);
});

test('reconfiguration invalidates in-flight probe results and prevents duplicate billing', async (t) => {
  const started = Promise.withResolvers();
  const done = Promise.withResolvers();
  const mock = await modelServer(async () => {
    started.resolve();
    await done.promise;
    return { parts: ['CHORDWORK_OK'] };
  });
  const { client, close } = await serve();
  t.after(async () => {
    done.resolve();
    mock.close();
    await close();
  });
  const input = profile(mock.config.baseUrl);
  const [service] = await client.saveService(input);
  const request = { ...ref(service), model: 'alpha', confirm: true };
  const first = client.testService(request);
  await started.promise;
  await assert.rejects(client.testService(request), { status: 409 });
  await client.saveService({ ...input, previous: ref(service), apiKey: 'other-secret' });
  done.resolve();
  await assert.rejects(first, { status: 409 });
  assert.deepEqual((await client.services())[0].checks, []);
  assert.equal(mock.requests.length, 1);
});

test('catalog previews an unsaved service without storing credentials or generating text', async (t) => {
  const remote = await modelServer(() => ({}), ['beta', 'alpha', 'test-key', 'alpha']);
  const { client, close } = await serve();
  t.after(async () => {
    remote.close();
    await close();
  });
  const { baseUrl, apiKey } = remote.config;
  assert.deepEqual(await client.catalog({ baseUrl, apiKey }), ['alpha', 'beta']);
  await assert.rejects(client.catalog({ baseUrl: `${baseUrl}/chat/completions`, apiKey }), {
    status: 400,
  });
  assert.deepEqual(await client.services(), []);
  assert.equal(remote.requests.length, 0);
});

test('listing a service does not contact a provider, explicit discovery uses GET only and never changes selection', async (t) => {
  const calls = [];
  const remote = createServer((req, res) => {
    calls.push([req.method, req.url, req.headers.authorization]);
    res.end(
      JSON.stringify({
        data: [
          { id: 'new' },
          { id: 'alpha', context_length: 48000, max_output_tokens: 6000 },
          { id: 'new' },
        ],
      }),
    );
  });
  remote.listen(0, '127.0.0.1');
  await once(remote, 'listening');
  const { client, close } = await serve();
  t.after(async () => {
    remote.close();
    await close();
  });
  const [service] = await client.saveService(
    profile(`http://127.0.0.1:${remote.address().port}/v1`),
  );
  await client.services();
  const index = await client.index();
  assert.equal(calls.length, 0);
  assert.deepEqual(await client.discover(ref(service)), ['alpha', 'new']);
  assert.deepEqual(calls, [['GET', '/v1/models', 'Bearer fake-credential']]);
  assert.deepEqual(await client.index(), index);
  const [saved] = await client.saveService({
    ...profile(service.baseUrl),
    apiKey: undefined,
    previous: ref(service),
    limits: [],
  });
  assert.equal(saved.effective[0].source, 'endpoint');
  assert.equal(saved.effective[0].contextWindow, 48000);
  assert.equal(calls.length, 1);
});

test('T91 only explicit inspection runs fixed commands and reports no private login output', async () => {
  const calls = [];
  const host = {
    find: (command) => (command === 'agy' ? null : `/trusted/${command}.exe`),
    async run(file, args) {
      calls.push([file, args]);
      if (args[0] === '--version') return { ok: true, output: 'v1.2.3' };
      if (file.includes('codex'))
        return { ok: true, output: 'Logged in using ChatGPT private-account' };
      return { ok: false, output: '{"loggedIn":false,"email":"private-account"}' };
    },
  };
  const initial = await inspectHost(false, host);
  assert.equal(initial.checkedAt, null);
  assert.equal(calls.length, 0);
  const result = await inspectHost(true, host);
  assert.deepEqual(
    result.harnesses.map((h) => h.login),
    ['builtin', 'signed-in', 'signed-out', 'unknown', 'unchecked'],
  );
  assert.equal(calls.length, 5);
  assert.doesNotMatch(JSON.stringify(result), /private-account/);
});

for (const protocol of ['responses', 'anthropic', 'gemini']) {
  test(`Pi native streaming and catalog ${protocol}`, async (t) => {
    const seen = [];
    const output = {
      type: 'message',
      id: 'msg_1',
      role: 'assistant',
      status: 'completed',
      content: [],
    };
    const delta = 'CHORDWORK_OK';
    const usage = { input_tokens: 3, output_tokens: 1, total_tokens: 4 };
    const events = {
      responses: [
        { type: 'response.created', response: { id: 'resp_1' } },
        { type: 'response.output_item.added', item: output },
        { type: 'response.content_part.added', part: { type: 'output_text', text: '' } },
        { type: 'response.output_text.delta', delta },
        {
          type: 'response.output_item.done',
          item: { ...output, content: [{ type: 'output_text', text: delta }] },
        },
        { type: 'response.completed', response: { id: 'resp_1', status: 'completed', usage } },
      ],
      anthropic: [
        {
          type: 'message_start',
          message: { id: 'msg_1', role: 'assistant', type: 'message', usage, content: [] },
        },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: delta } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage },
        { type: 'message_stop' },
      ],
      gemini: [
        {
          candidates: [
            { content: { role: 'model', parts: [{ text: delta }] }, finishReason: 'STOP' },
          ],
          usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 },
        },
      ],
    };
    const server = createServer((req, res) => {
      seen.push([
        req.url,
        req.headers.authorization,
        req.headers['x-api-key'],
        req.headers['x-goog-api-key'],
      ]);
      if (req.method === 'GET')
        return res.end(
          JSON.stringify({ models: [{ name: 'models/alpha' }], data: [{ id: 'alpha' }] }),
        );
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const event of events[protocol])
        res.write(
          `${event.type ? `event: ${event.type}\n` : ''}data: ${JSON.stringify(event)}\n\n`,
        );
      res.end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const app = await serve();
    t.after(async () => {
      server.close();
      server.closeAllConnections();
      await app.close();
    });
    const { client } = app;
    const data = { ...profile(`http://127.0.0.1:${server.address().port}`), protocol };
    const [s] = await client.saveService(data);
    assert.equal(s.protocol, protocol);
    await assert.rejects(
      client.saveService({
        ...data,
        previous: ref(s),
        protocol: 'chat-completions',
        apiKey: undefined,
      }),
      { status: 400 },
    );
    assert.deepEqual(await client.discover(ref(s)), ['alpha']);
    const report = await client.testService({ ...ref(s), model: 'alpha', confirm: true });
    const auth = [
      protocol === 'responses' ? `Bearer ${data.apiKey}` : undefined,
      protocol === 'anthropic' ? data.apiKey : undefined,
      protocol === 'gemini' ? data.apiKey : undefined,
    ];
    assert.deepEqual(seen, [
      [protocol === 'anthropic' ? '/v1/models' : '/models', ...auth],
      [
        {
          responses: '/responses',
          anthropic: '/v1/messages?beta=true',
          gemini: '/models/alpha:streamGenerateContent?alt=sse',
        }[protocol],
        ...auth,
      ],
    ]);
    assert.equal(report.ok, true, report.detail);
  });
}

test('Pi OAuth isolates login, refreshes before use and removes the session on logout', async (t) => {
  const app = await serve();
  t.after(() => app.close());
  const { client } = app;
  await assert.rejects(client.login('anthropic'), { status: 400 });
  const google = await client.login('google-ai-ultra');
  assert.equal(new URL(google.url).origin, 'https://accounts.google.com');
  await assert.rejects(client.login('openai'), { status: 409 });
  assert.equal(await client.loginStatus(google.id, true), 'cancelled');
  assert.deepEqual(await client.services(), []);
  const realFetch = globalThis.fetch;
  let tokens = 0;
  const started = Promise.withResolvers();
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input.url ?? input);
    if (url.hostname === '127.0.0.1') return realFetch(input, init);
    if (url.href === 'https://auth.openai.com/api/accounts/oauth/token') {
      tokens++;
      return Response.json({
        id_token: 'test-id',
        scope: 'chatgpt.tokens.use.direct',
        access_token: `test-access-${tokens}`,
        refresh_token: 'test-refresh',
        expires_in: tokens === 1 ? 60 : 7200,
      });
    }
    requests.push([url.href, new Headers(init.headers).get('authorization')]);
    if (requests.length === 2) {
      started.resolve(init.signal);
      return new Promise((_, reject) =>
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }),
      );
    }
    return new Response('denied', { status: 403 });
  });
  const ticket = await client.login('openai');
  const login = new URL(ticket.url);
  assert.equal(login.origin, 'https://auth.openai.com');
  const callback = new URL(login.searchParams.get('redirect_uri'));
  callback.search = new URLSearchParams({
    state: login.searchParams.get('state'),
    client_id: 'test-app',
    code: 'test-code',
  });
  assert.equal((await fetch(callback)).status, 200);
  let status;
  for (let i = 0; i < 40; i++) {
    status = await client.loginStatus(ticket.id);
    if (status !== 'pending') break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(status, 'connected');
  const [s] = await client.services();
  assert.equal(s.source, 'oauth');
  assert.doesNotMatch(JSON.stringify(s), /test-access|test-refresh/);
  await assert.rejects(client.saveService({ ...profile(s.baseUrl), previous: ref(s) }), {
    status: 403,
  });
  await assert.rejects(client.discover(ref(s)), { status: 409 });
  const check = { ...ref(s), model: s.models[0], confirm: true };
  const result = await client.testService(check);
  assert.equal(result.ok, false);
  assert.deepEqual(requests, [['https://api.openai.com/v1/responses', 'Bearer test-access-2']]);
  const interrupted = assert.rejects(client.testService(check), { status: 404 });
  const signal = await Promise.race([started.promise, interrupted]);
  assert.equal(signal.aborted, false);
  assert.deepEqual(await client.serviceAction({ ...ref(s), action: 'remove' }), []);
  assert.equal(signal.aborted, true);
  await interrupted;
  await assert.rejects(client.testService(check), { status: 404 });
});

test('Google Ultra uses Pi Interactions with the subscription header', async (t) => {
  const app = await serve();
  t.after(() => app.close());
  const { client } = app;
  const ticket = await client.login('google-ai-ultra');
  const params = new URL(ticket.url).searchParams;
  const callback = new URL(params.get('redirect_uri'));
  callback.search = new URLSearchParams({ state: params.get('state'), code: 'test-code' });
  const claims = Buffer.from(
    JSON.stringify({
      nonce: params.get('nonce'),
      aud: params.get('client_id'),
      exp: Date.now() / 1000 + 600,
      iss: 'accounts.google.com',
    }),
  ).toString('base64url');
  const real = globalThis.fetch;
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input.url ?? input);
    if (url.hostname === '127.0.0.1') return real(input, init);
    if (url.href === 'https://oauth2.googleapis.com/token')
      return Response.json({
        scope: 'https://www.googleapis.com/auth/generative-language.peruserquota',
        access_token: 'ultra-test',
        refresh_token: 'refresh',
        id_token: `x.${claims}.y`,
        expires_in: 7200,
      });
    requests.push([url.href, new Headers(init.headers).get('authorization')]);
    return new Response('denied', { status: 403 });
  });
  assert.equal((await fetch(callback)).status, 200);
  for (let i = 0; i < 40; i++) {
    if ((await client.loginStatus(ticket.id)) === 'connected') break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const [s] = await client.services();
  const result = await client.testService({ ...ref(s), model: s.models[0], confirm: true });
  assert.equal(result.ok, false);
  assert.deepEqual(requests, [
    [
      'https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota',
      'Bearer ultra-test',
    ],
  ]);
});

test('local model discovery and isolated tool checks need no key or real tools', async (t) => {
  const mock = await modelServer(
    (_body, i) =>
      i === 1
        ? { parts: ['CHORDWORK_OK'] }
        : { tool: i === 2 ? 'chordwork_probe' : 'bash', args: { value: 'CHORDWORK_OK' } },
    ['alpha'],
  );
  const app = await serve();
  t.after(async () => {
    mock.close();
    await app.close();
  });
  const { client } = app;
  const data = { ...profile(mock.config.baseUrl), billing: 'local', apiKey: undefined };
  await assert.rejects(client.catalog({ baseUrl: 'https://example.com' }), { status: 400 });
  await assert.rejects(client.saveService({ ...data, baseUrl: 'https://example.com' }), {
    status: 400,
  });
  await assert.rejects(client.saveService({ ...data, remember: true }), { status: 400 });
  assert.deepEqual(await client.catalog({ baseUrl: data.baseUrl }), ['alpha']);
  const [s] = await client.saveService(data);
  assert.equal(s.source, 'anonymous');
  assert.deepEqual(await client.discover(ref(s)), ['alpha']);
  const input = { ...ref(s), model: 'alpha', confirm: true };
  assert.equal((await client.testService(input)).ok, true);
  const probe = { ...input, kind: 'tools' };
  await assert.rejects(client.testService({ ...probe, confirm: false }), { status: 400 });
  const result = await client.testService(probe);
  assert.equal(result.ok, true, result.detail);
  assert.equal((await client.services())[0].checks.length, 2);
  assert.equal((await client.testService(probe)).ok, false);
  assert.equal(mock.requests.length, 3);
  assert.ok(mock.requests.every((r) => !r.authorization));
  assert.deepEqual(
    mock.requests[1].body.tools.map((tool) => tool.function.name),
    ['chordwork_probe'],
  );
  assert.equal((await client.services())[0].checks.find((c) => !c.kind).ok, true);
});
for (const [billing, label] of [
  ['metered', /费用未知/],
  ['plan', /套餐余量未知/],
  ['local', /执行 \d+ \/ 不限 秒/],
]) {
  test(`P10 T333/T334 CLI and paired Web account for ${billing} without fallback`, async (t) => {
    const mock = await modelServer((_, n) => (n === 1 ? { parts: ['ok'] } : { status: 429 }));
    const { client, close, address } = await serve();
    t.after(async () => {
      mock.close();
      await close();
    });
    const web = new ChatClient(
      address,
      await new ChatClient(address).pair(await client.pairingCode()),
    );
    const data = profile(mock.config.baseUrl);
    await client.saveService({
      ...profile(mock.config.baseUrl, ['alpha']),
      billing,
      apiKey: billing === 'local' ? undefined : data.apiKey,
    });
    const [model] = (await web.index()).models;
    assert.equal(model.billing, billing);
    // Keep another metered credential available to expose unintended failover.
    await web.saveService({ ...data, label: 'alternate', apiKey: 'other-key' });
    const chatId = crypto.randomUUID();
    for (const version of [0, 1]) {
      const input = {
        chatId,
        id: crypto.randomUUID(),
        version,
        modelKey: model.key,
        input: 'test',
        maxRequests: 3,
      };
      for await (const event of client.events(AbortSignal.timeout(8000))) {
        if (event.type === 'ready') await web.send(input);
        if (event.type === 'turn' && event.turn.id === input.id && event.turn.status !== 'running')
          break;
      }
      const history = await client.history(chatId);
      assert.deepEqual(history, await web.history(chatId));
      const turn = history.turns[version];
      assert.equal(turn.status, version ? 'failed' : 'completed');
      assert.equal(turn.requests, 1);
      assert.equal(mock.requests.length, version + 1);
      assert.equal(
        mock.requests[version].authorization,
        billing === 'local' ? undefined : 'Bearer fake-credential',
      );
      if (!version) {
        assert.equal(turn.costs[0].billing, billing);
        assert.equal(turn.usage.input, 12);
        const log = t.mock.method(console, 'log', () => {});
        try {
          printHistory(history);
        } finally {
          log.mock.restore();
        }
        const text = log.mock.calls.map((c) => c.arguments[0]).join('\n');
        assert.match(text, label);
        assert.match(text, /本轮请求 1 \/ 3/);
        assert.doesNotMatch(text, /估算|免费/);
      }
    }
  });
}

test('switching to Coding Plan requires its own explicit credential', async (t) => {
  const app = await serve();
  t.after(() => app.close());
  const data = profile('https://example.com/v1');
  const [s] = await app.client.saveService(data);
  await assert.rejects(
    app.client.saveService({ ...data, billing: 'plan', previous: ref(s), apiKey: undefined }),
    { status: 400 },
  );
});

test('T309 T310 model limits survive restart and remain scoped to the endpoint', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cw-limits-'));
  const path = join(dir, 'chat.sqlite');
  let app = await serve(path);
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const input = {
    ...profile('https://api.deepseek.com'),
    models: ['deepseek-flash', 'unknown'],
    limits: undefined,
  };
  const [s] = await app.client.saveService(input);
  const key = (await app.client.index()).models[0].key;
  await app.close();
  app = await serve(path);
  const [m] = await app.client.services();
  const preview = await app.client.modelLimits({ baseUrl: input.baseUrl, models: input.models });
  assert.deepEqual(preview, m.effective);
  assert.equal(
    (
      await app.client.modelLimits({
        baseUrl: input.baseUrl,
        models: input.models,
        protocol: 'anthropic',
      })
    )[0].source,
    'estimate',
  );
  assert.equal(m.id, s.id);
  assert.deepEqual(
    m.effective.map((x) => [x.source, x.contextWindow, x.maxTokens]),
    [
      ['pi', 1000000, 16384],
      ['estimate', 32768, 4096],
    ],
  );
  assert.equal(m.revision, s.revision);
  const [saved] = await app.client.saveService({
    ...input,
    previous: ref(m),
    limits: [{ model: 'unknown', contextWindow: 65536, maxTokens: 8192 }],
  });
  assert.equal((await app.client.index()).models[0].key, key);
  assert.equal(saved.effective[0].maxTokens, 16384);
  await app.close();
  app = await serve(path);
  assert.equal((await app.client.services())[0].effective[1].maxTokens, 8192);
  const [proxy] = await app.client.saveService({
    ...input,
    previous: ref(saved),
    baseUrl: 'https://example.invalid',
    limits: saved.limits,
  });
  assert.equal(proxy.effective[0].source, 'estimate');
  assert.equal(proxy.effective[1].maxTokens, 4096);
  await assert.rejects(
    app.client.saveService({
      ...input,
      baseUrl: proxy.baseUrl,
      previous: ref(proxy),
      limits: [{ model: 'unknown', contextWindow: 65536, maxTokens: 65535 }],
    }),
    { status: 400 },
  );
});

test('C5a rejects removed service fields and invalid model overrides without writing', async (t) => {
  const { client, close } = await serve();
  t.after(close);
  const input = { ...profile('https://example.invalid/v1'), limits: undefined };
  const [saved] = await client.saveService(input);
  const alpha = { model: 'alpha', maxTokens: 1024 };
  for (const invalid of [
    { contextWindow: 32768 },
    { maxTokens: 2048 },
    { contextWindow: 32768, limits: [alpha] },
    { maxTokens: 2048, limits: [] },
    { limits: [alpha, alpha] },
    { limits: [{ model: 'missing' }] },
    { protocol: 'responses', limits: [alpha, alpha] },
    { baseUrl: 'https://other.invalid', limits: [{ model: 'missing' }] },
  ]) {
    await assert.rejects(client.saveService({ ...input, previous: ref(saved), ...invalid }), {
      status: 400,
    });
    assert.deepEqual(await client.services(), [saved]);
  }
});

test('C5a T309 T311 reordered models keep their own CLI and Pi request limits', async (t) => {
  const { client, close } = await serve();
  const mock = await modelServer(() => ({ parts: ['ok'] }));
  t.after(async () => {
    mock.close();
    await close();
  });
  const data = profile(mock.config.baseUrl);
  const limits = [
    { model: 'alpha', contextWindow: 32768, maxTokens: 2048, price: { currency: 'USD', input: 1 } },
    { model: 'beta', contextWindow: 65536, maxTokens: 4096 },
  ];
  const [saved] = await client.saveService({ ...data, limits });
  const before = (await client.index()).models;
  const edit = {
    ...data,
    apiKey: undefined,
    protocol: 'chat-completions',
    models: ['beta', 'alpha'],
    limits: undefined,
  };
  const [updated] = await client.saveService({ ...edit, previous: ref(saved) });
  assert.equal('contextWindow' in updated, false);
  assert.equal('maxTokens' in updated, false);
  assert.deepEqual(updated.limits, limits);
  const log = t.mock.method(console, 'log', () => {});
  try {
    await showResources(client, false, true);
  } finally {
    log.mock.restore();
  }
  const [cli] = JSON.parse(log.mock.calls[0].arguments[0]).services;
  assert.deepEqual(cli, updated);
  assert.deepEqual(
    cli.effective.map(({ model, contextWindow, maxTokens }) => [model, contextWindow, maxTokens]),
    [
      ['beta', 65536, 4096],
      ['alpha', 32768, 2048],
    ],
  );
  await client.modelLimits({ baseUrl: data.baseUrl, models: data.models });
  assert.equal(mock.requests.length, 0);
  for (const model of (await client.index()).models) {
    assert.equal(model.key, before.find((m) => m.name === model.name).key);
    const id = crypto.randomUUID();
    for await (const event of client.events(AbortSignal.timeout(8000))) {
      if (event.type === 'ready')
        await client.send({
          chatId: crypto.randomUUID(),
          id,
          version: 0,
          modelKey: model.key,
          input: 'test',
        });
      if (event.type === 'turn' && event.turn.id === id && event.turn.status !== 'running') {
        assert.equal(event.turn.status, 'completed');
        break;
      }
    }
  }
  assert.deepEqual(
    mock.requests.map(({ body }) => [body.model, body.max_tokens]),
    [
      ['beta', 4096],
      ['alpha', 2048],
    ],
  );
  const [single] = await client.saveService({ ...edit, previous: ref(updated), models: ['alpha'] });
  assert.deepEqual(single.limits, [limits[0]]);
  const [reset] = await client.saveService({ ...edit, previous: ref(single), limits: [] });
  assert.deepEqual(reset.limits, []);
  for (const change of [{ protocol: 'responses' }, { baseUrl: 'https://other.invalid' }]) {
    await assert.rejects(client.saveService({ ...edit, ...change, previous: ref(reset) }), {
      status: 400,
    });
  }
  const [changed] = await client.saveService({
    ...data,
    protocol: 'responses',
    previous: ref(reset),
    limits,
  });
  assert.deepEqual(changed.limits, []);
});
