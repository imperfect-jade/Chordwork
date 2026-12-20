import { once } from 'node:events';
import { createServer } from 'node:http';

// A real HTTP peer. Only its answers are scripted. Pi still serializes requests and parses SSE.
export async function modelServer(reply, ids = []) {
  const requests = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: ids.map((id) => ({ id })) }));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push({ path: req.url, authorization: req.headers.authorization, body });
    const response = await reply(body, requests.length);
    if (res.destroyed) return;
    if (response.disconnect) {
      res.destroy();
      return;
    }
    if (response.status) {
      res.writeHead(response.status, response.headers).end('Sensitive provider diagnostic');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    function send(delta, finish = null, usage) {
      const chunk = {
        id: 'mock',
        model: body.model,
        choices: [{ index: 0, delta, finish_reason: finish }],
        usage,
      };
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    }
    send({ role: 'assistant' });
    for (const chunk of response.reasoning ?? []) {
      send({ reasoning_content: chunk });
      if (response.delay) await new Promise((resolve) => setTimeout(resolve, response.delay));
      if (res.destroyed) return;
    }
    for (const part of response.parts ?? []) {
      if (response.delay) await new Promise((resolve) => setTimeout(resolve, response.delay));
      if (res.destroyed) return;
      send({ content: part });
    }
    if (response.cutStream) {
      // Flush a valid SSE delta, then break the connection before usage and finish.
      res.write(': partial\n\n', () => res.destroy());
      return;
    }
    const calls = response.calls ?? (response.tool ? [response] : []);
    if (calls.length)
      send({
        tool_calls: calls.map(({ tool, args }, index) => ({
          index,
          id: `call_${requests.length}${index ? `_${index}` : ''}`,
          type: 'function',
          function: {
            name: tool,
            arguments: JSON.stringify(args),
          },
        })),
      });
    const input = response.input ?? 12;
    send({}, response.finish ?? (calls.length ? 'tool_calls' : 'stop'), {
      prompt_tokens: input,
      completion_tokens: response.output ?? 4,
      total_tokens: input + (response.output ?? 4),
      ...(response.cached === undefined
        ? {}
        : {
            prompt_tokens_details: { cached_tokens: response.cached },
          }),
    });
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    requests,
    config: {
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
      apiKey: 'test-key',
      model: 'explicit-model',
      contextWindow: 8192,
      maxTokens: 512,
    },
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

// saveService returns all profiles. Never select a different account by endpoint or model name.
export async function setupModel(client, mock, previous, limits) {
  const { baseUrl, model, apiKey } = mock.config;
  const existing = previous ? undefined : new Set((await client.services()).map((s) => s.id));
  const services = await client.saveService({
    previous: previous && { id: previous.id, revision: previous.revision },
    label: 'fixture',
    protocol: 'chat-completions',
    baseUrl,
    models: [model],
    apiKey,
    billing: 'metered',
    remember: false,
    tokenField: 'auto',
    limits,
  });
  const service = services.find((s) => (previous ? s.id === previous.id : !existing.has(s.id)));
  if (!service) throw Error('Missing saved service');
  const selected = (await client.index()).models.find(
    (m) => m.service === service.id && m.name === model,
  );
  if (!selected) throw Error('Missing saved model');
  return selected;
}
