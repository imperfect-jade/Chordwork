import assert from 'node:assert/strict';
import test from 'node:test';
import { editAnswers } from '../apps/cli/dist/terminal.js';

const card = {
  items: [
    { id: 'a', title: '格式', choices: [{ id: 'png', label: 'PNG', recommended: true }] },
    {
      id: 'b',
      title: '附件',
      multi: true,
      choices: [
        { id: '1', label: '日志' },
        { id: '2', label: '截图' },
      ],
    },
  ],
};
async function run(lines) {
  let result;
  const prompts = [];
  await editAnswers(
    card,
    async (prompt) => {
      prompts.push(prompt);
      assert.ok(lines.length);
      return lines.shift();
    },
    async (response) => {
      result = response;
    },
    new AbortController().signal,
  );
  return { result, prompts };
}
test('CLI retains each answer, rejects incomplete submissions, and toggles multi-select', async () => {
  const { result, prompts } = await run([
    '/submit',
    '1',
    '/text TIFF',
    '1',
    '/next',
    '1',
    '2',
    '/text 第一关',
    '1',
    '/prev',
    '/review',
    '/submit',
  ]);
  assert.match(prompts.at(-1), /TIFF.*截图.*第一关/s);
  assert.deepEqual(result, {
    answers: [
      { id: 'a', ids: [], text: 'TIFF' },
      { id: 'b', ids: ['2'], text: '第一关' },
    ],
  });
});
test('CLI sends ordinary follow-ups without local choices', async () => {
  assert.deepEqual((await run(['1', '/text 未提交', '为什么？'])).result, { message: '为什么？' });
});
