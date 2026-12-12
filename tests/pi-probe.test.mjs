import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { modelServer } from './support/model.mjs';

const probe = fileURLToPath(new URL('../apps/server/dist/pi-probe.js', import.meta.url));
function run(config, ...args) {
  return promisify(execFile)(process.execPath, [probe, ...args], {
    timeout: 20000,
    env: {
      ...process.env,
      CHORDWORK_PI_API_KEY: config.apiKey,
      CHORDWORK_PI_BASE_URL: config.baseUrl,
      CHORDWORK_PI_MODEL: config.model,
    },
  });
}

test('a probe requires opt-in and explicit credentials even when other providers are configured', async (t) => {
  const mock = await modelServer(() => ({ parts: ['unexpected'] }));
  t.after(() => mock.close());
  await assert.rejects(
    run(mock.config),
    (error) => error.code === 1 && error.stderr.includes('--live'),
  );
  await assert.rejects(
    run({ ...mock.config, apiKey: '' }, '--live'),
    (error) => error.code === 1 && error.stderr.includes('CHORDWORK_PI_API_KEY'),
  );
  assert.equal(mock.requests.length, 0);
});

test('explicit probe sends one fixed prompt without tools and reports only status', async (t) => {
  const mock = await modelServer(() => ({ parts: ['CHORD', 'WORK_OK'] }));
  t.after(() => mock.close());
  const result = await run(mock.config, '--live');
  assert.equal(mock.requests.length, 1);
  const { body } = mock.requests[0];
  assert.equal(body.model, mock.config.model);
  assert.equal(body.tools?.length ?? 0, 0);
  assert.equal(body.max_tokens ?? body.max_completion_tokens, 64);
  assert.match(JSON.stringify(body.messages.at(-1)), /Reply with exactly CHORDWORK_OK/);
  assert.deepEqual(JSON.parse(result.stdout), {
    ok: true,
    streamed: true,
    usageReported: true,
    status: 'completed',
  });
  assert.doesNotMatch(result.stdout + result.stderr, /test-key|CHORDWORK_OK/);
});
