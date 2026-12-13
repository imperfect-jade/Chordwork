import assert from 'node:assert/strict';
import { openDirectSession } from '../apps/server/dist/direct.js';
import { modelServer } from '../tests/support/model.mjs';

const name = '游戏设置.json';
const before = '{"volume":80}';
const after = '{"volume":60}';
let copy = before;
const oldSave = { volume: 35 };
const replies = [
  { tool: 'ls', args: {} },
  { tool: 'read', args: { path: name } },
  { tool: 'edit', args: { path: name, edits: [{ oldText: before, newText: after }] } },
  { tool: 'cw_check', args: {} },
  { parts: ['已验证新存档的默认音量为 60%，', '旧存档音量保持在 35%。'] },
];
const mock = await modelServer((_, i) => replies[i - 1] ?? { status: 500 });
try {
  console.log('Chordwork · Pi 离线演示（脚本化模型，内存副本）');
  const session = await openDirectSession({
    connection: mock.config,
    maxRequests: replies.length,
    workspace: {
      editable: true,
      async list() {
        return { entries: [{ path: name, directory: false }], skipped: 0 };
      },
      searchTarget() {
        throw new Error('Search not used in this demo');
      },
      open(path) {
        if (path !== name) throw new Error('Unknown demo file');
        return {
          read: async () => copy,
          async replace(change, signal) {
            signal.throwIfAborted();
            if (change.before !== copy) return 'conflict';
            if (change.after !== after) return 'denied';
            copy = change.after;
            return 'applied';
          },
        };
      },
      async check() {
        const fresh = JSON.parse(copy);
        return JSON.stringify({ fresh, existing: { ...fresh, ...oldSave } });
      },
    },
  });
  try {
    const input = '把默认音量从 80% 降至 60%，保留旧存档。';
    console.log(`用户  ${input}`);
    const actions = { list: '查看文件清单', read: '读取', edit: '修改副本', check: '验证新旧存档' };
    const result = await session.run(input, (event) => {
      if (event.type === 'tool' && event.state === 'completed') {
        console.log('  ✓', actions[event.action], event.file ?? '');
      }
    });
    assert.equal(result.status, 'completed');
    assert.equal(copy, after);
    const evidence = mock.requests.at(-1).body.messages.at(-1);
    assert.equal(evidence.role, 'tool');
    assert.deepEqual(JSON.parse(evidence.content), {
      fresh: { volume: 60 },
      existing: { volume: 35 },
    });
    console.log(`Pi    ${result.text}`);
    console.log(`本机模拟请求 ${mock.requests.length} 次，未调用外部服务。`);
  } finally {
    await session.close();
  }
} finally {
  mock.close();
}
