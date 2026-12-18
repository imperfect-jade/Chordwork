import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createAgentSession,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { connect } from '../packages/adapters/dist/pi/connection.js';
import { resources } from '../packages/adapters/dist/pi/resources.js';
import { modelServer } from './support/model.mjs';

for (const mode of ['steer', 'followUp', 'pending']) {
  test(`T360 locked Pi wait probe: ${mode}`, { timeout: 10000 }, async (t) => {
    const calls = [];
    const mock = await modelServer(
      (_, n) =>
        [
          {
            calls: [
              { tool: 'screenshot', args: {} },
              { tool: 'ask_user', args: {} },
            ],
          },
          {
            calls: [
              { tool: 'outline', args: {} },
              { tool: 'screenshot', args: {} },
            ],
          },
          { parts: ['finished'] },
        ][n - 1] ?? { parts: ['unexpected'] },
    );
    t.after(() => mock.close());
    const connection = await connect(mock.config, () => ({
      compacting: false,
      reserve: () => true,
      usage: () => {},
    }));
    const entered = Promise.withResolvers(),
      release = Promise.withResolvers();
    const tools = ['ask_user', 'outline', 'screenshot'].map((name) => ({
      name,
      label: name,
      description: name,
      parameters: Type.Object({}),
      executionMode: 'sequential',
      exposure: 'model-only',
      async execute() {
        calls.push(name);
        if (name === 'ask_user') {
          entered.resolve();
          if (mode !== 'pending') await release.promise;
        }
        return {
          content: [{ type: 'text', text: name === 'ask_user' ? 'pending_texture' : 'recorded' }],
          details: {},
        };
      },
    }));
    const { session } = await createAgentSession({
      ...connection,
      cwd: process.cwd(),
      agentDir: process.cwd(),
      sessionManager: SessionManager.inMemory(),
      settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
      resourceLoader: resources(
        'fixture',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
      ),
      tools: tools.map((t) => t.name),
      customTools: tools,
    });
    t.after(() => session.dispose());
    await session.bindExtensions({ mode: 'rpc' });
    const run = session.prompt(
      'select texture; outline is independent; screenshot requires texture',
    );
    await entered.promise;
    if (mode !== 'pending') {
      try {
        await session[mode]('continue independent work');
        await delay(120);
        assert.equal(mock.requests.length, 1);
        assert.deepEqual(calls, ['ask_user']);
      } finally {
        release.resolve();
      }
    }
    await run;
    assert.equal(mock.requests.length, mode === 'followUp' ? 4 : 3);
    if (mode !== 'pending') {
      const index = mode === 'steer' ? 1 : 3;
      assert.match(JSON.stringify(mock.requests[index].body.messages), /continue independent work/);
    }
    assert.match(JSON.stringify(mock.requests[1].body.messages), /pending_texture/);
    // Both operations are inert counters. Pi does not know which one depends on texture.
    assert.deepEqual(calls, ['ask_user', 'outline', 'screenshot']);
  });
}
