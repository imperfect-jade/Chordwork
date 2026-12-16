import assert from 'node:assert/strict';
import test from 'node:test';
import { webTools } from '../packages/adapters/dist/pi/web-access.js';

const home = String.raw`C:\Users\private-user\.pi\agent\web-search.json`;
const leak = `fetch failed\nFallback options:\n  • Set fetchRouting.allowRemoteHostedProviders in ${home}\n  • Set EXA_API_KEY or GEMINI_API_KEY`;
const unsafe = /private-user|web-search.json|API_KEY|fetchRouting|Fallback options|127\.0\.0\.1/;
const responseId = 'mxq8jhkx9sp1qw';
const response = (text, isError = false) => ({ content: [{ type: 'text', text }], isError });
function setup(callTool, authorize = async () => {}, audit) {
  const tools = webTools(
    { callTool },
    ['fetch_content', 'get_search_content', 'source_check', 'web_search'].map((name) => ({
      name,
      inputSchema: { type: 'object' },
    })),
    () => true,
    { signal: new AbortController().signal, authorize },
    audit,
  );
  return async (name, args = {}) =>
    (
      await tools
        .find((t) => t.name.endsWith(`__${name}`))
        .execute('id', args, new AbortController().signal)
    ).content[0].text;
}
test('M1 M2 M4 safe classified failures without raw diagnostics', async () => {
  for (const [raw, code] of [
    [leak, 'FETCH_FAILED'],
    ['Blocked internal address for github.com: 127.0.0.1', 'BLOCKED_ADDRESS'],
    ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'TLS'],
    ['getaddrinfo ENOTFOUND', 'DNS'],
    ['Extracted content appears incomplete', 'EXTRACTION'],
    ['HTTP 429', 'HTTP_429'],
    ['timeout', 'TIMEOUT'],
  ]) {
    await assert.rejects(setup(async () => response(raw, true))('fetch_content'), (e) => {
      assert.doesNotMatch(e.message, unsafe);
      assert.ok(e.message.includes(code), e.message);
      return true;
    });
  }
});
test('M2 M4 mixed successes and cached JSON suppress paths and instructions before truncation', async () => {
  const raw = `## Fetched URLs\n- https://example.org: Error - ${leak}\n- public title (20 chars)\n---\nUse get_search_content({ responseId: "${responseId}" })`;
  const text = await setup(async () => response(raw))('fetch_content');
  assert.doesNotMatch(text, unsafe);
  assert.match(text, /public title/);
  assert.match(text, /mxq8jhkx9sp1qw/);
  const artifact = {
    sources: [{ fetch_error: leak }],
    passages: [{ text: 'public' }],
    summary: home,
  };
  const cached = await setup(async () => response(JSON.stringify(artifact)))('get_search_content', {
    responseId,
  });
  assert.doesNotMatch(cached, unsafe);
  assert.match(cached, /public/);
  const path = await setup(async () =>
    response(`sample /home/private-user/a and /Users/private-user/b ${home} or EXA_API_KEY`),
  )('web_search');
  assert.doesNotMatch(path, unsafe);
});
test('M1 source check defaults to retrieval before approval and keeps explicit false', async () => {
  for (const value of [undefined, false, true]) {
    let trace;
    const expected = value ?? true;
    const run = setup(
      async (name, args) => {
        if (name === 'source_check') {
          assert.equal(args.fetchContent, expected);
          return response(
            `**Status:** missing-evidence (confidence 0.20)\nArtifact responseId: ${responseId}.`,
          );
        }
        assert.equal(name, 'get_search_content');
        assert.equal(args.responseId, responseId);
        return response(
          JSON.stringify({
            id: responseId,
            type: 'research',
            sources: expected
              ? [{ fetched: true }, { fetched: false, fetch_error: leak }, { fetched: false }]
              : [{ fetched: false }],
            passages: [],
            summary: 'public',
          }),
        );
      },
      async (_, args) => assert.equal(JSON.parse(args).fetchContent, expected),
      (_, summary) => {
        trace = summary();
      },
    );
    const text = await run('source_check', { claim: 'public', fetchContent: value });
    assert.doesNotMatch(text, unsafe);
    assert.match(text, expected ? /已读取 1.*失败 1.*未尝试 1/ : /未请求正文/);
    assert.match(text, /不能据此/);
    assert.equal(trace.responseId, responseId);
    assert.equal(trace.args.fetchContent, expected);
    assert.equal(trace.evidence.failed, expected ? 1 : 0);
    assert.doesNotMatch(JSON.stringify(trace), unsafe);
    assert.doesNotMatch(JSON.stringify(trace), /public/);
  }
});
