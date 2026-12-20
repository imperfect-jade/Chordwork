// Optional production-build browser regression. Resolve an external Playwright via NODE_PATH.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import test from 'node:test';
import { ChatClient } from '@chordwork/client';
import { createLocalServer } from '../apps/server/dist/server.js';
import { modelServer } from './support/model.mjs';
import { projectApi } from './support/project-api.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { projectTemp } from './support/project-temp.mjs';

async function appliedEdit(t) {
  const base = projectTemp('cw-applied-');
  const root = join(base, 'original');
  mkdirSync(root);
  const path = 'note.txt';
  const mock = await modelServer((_, n) =>
    n === 1 ? { tool: 'write', args: { path, content: 'verified-text' } } : { parts: ['written'] },
  );
  const api = projectApi(':memory:');
  const server = createLocalServer(api);
  t.after(async () => {
    mock.close();
    server.close();
    server.closeAllConnections();
    await api.close();
    rmSync(base, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const cli = new ChatClient(origin, api.cliToken);
  const { baseUrl, model, apiKey } = mock.config;
  await cli.saveService({
    label: 'fixture',
    baseUrl,
    models: [model],
    apiKey,
    billing: 'metered',
    remember: false,
    tokenField: 'auto',
  });
  const { id: projectId } = await cli.createProject({
    id: crypto.randomUUID(),
    name: 'fixture',
    root,
    createFolder: false,
    defaultPermission: 'workspace-write',
  });
  const chatId = crypto.randomUUID();
  const id = crypto.randomUUID();
  const browser = await chromium.launch({ channel: process.env.CHORDWORK_BROWSER_CHANNEL });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(9000);
  await page.goto(`${origin}/#pair=${await cli.pairingCode()}`);
  await cli.send({
    id,
    chatId,
    projectId,
    permission: 'workspace-write',
    input: 'create note',
    modelKey: (await cli.index()).models[0].key,
    version: 0,
    maxRequests: 4,
  });
  await page.getByText('create note', { exact: true }).first().click();
  await page.getByText('written', { exact: true }).waitFor();
  await page.reload();
  return { page, root, base, path, cli, id, projectId, chatId, mock };
}

test('C0 applied edit remains reviewable after reload and undo reaches CLI history', async (t) => {
  const { page, root, path, cli, id, chatId, mock } = await appliedEdit(t);
  const link = page.locator('.changeCard .changeLink').filter({ hasText: path });
  await link.click();
  const panel = page.getByLabel('文件变更', { exact: true });
  await panel.getByText('+verified-text', { exact: true }).waitFor();
  assert.equal(readFileSync(join(root, path), 'utf8'), 'verified-text');
  const diff = await cli.diffFile(id, path);
  assert.match(diff, /\+verified-text/);
  page.once('dialog', (d) => d.accept());
  await panel.getByRole('button', { name: '撤销新建' }).click();
  await page.getByText('已全部撤销', { exact: true }).first().waitFor();
  assert.equal(existsSync(join(root, path)), false);
  assert.equal((await cli.history(chatId)).turns[0].changes[0].applied.undone, true);
  assert.equal(await cli.diffFile(id, path), diff);
  await page.reload();
  await page.getByText('已全部撤销', { exact: true }).first().waitFor();
  assert.equal(mock.requests.length, 2);
});

test('C2a moved history stays actionable while replacement history is read-only', async (t) => {
  const { page, root, base, path, cli, id, projectId, chatId, mock } = await appliedEdit(t);
  const moved = join(base, 'moved');
  const replacement = join(base, 'replacement');
  mkdirSync(replacement);
  writeFileSync(join(replacement, path), 'new content');
  const change = page.locator('.changeCard .changeLink').filter({ hasText: path });
  const pill = page.locator('.changePill');
  const undo = page.getByRole('button', { name: '撤销新建' });
  const rebind = async (root, bindingVersion) => {
    const target = { projectId, root, bindingVersion };
    const preview = await cli.previewRebind(target);
    await cli.rebindProject(target, preview.confirmation);
    await page.reload();
    await change.waitFor();
  };
  await change.waitFor();
  renameSync(root, moved);
  await rebind(moved, 0);
  await pill.waitFor();
  await change.click();
  await page.getByText('+verified-text', { exact: true }).waitFor();
  assert.equal(await undo.isEnabled(), true);
  assert.match((await cli.recent(chatId, id, true)).details, /verified-text/);
  await rebind(replacement, 1);
  assert.equal(await pill.count(), 0);
  assert.equal(await page.locator('[title="撤销本轮"]').count(), 0);
  await change.click();
  await page.getByText('此前的工作文件夹', { exact: true }).waitFor();
  await page.getByText('+verified-text', { exact: true }).waitFor();
  assert.equal(await undo.isDisabled(), true);
  assert.equal((await cli.recent(chatId, id, true)).hasEvidence, false);
  assert.equal(readFileSync(join(replacement, path), 'utf8'), 'new content');
  assert.equal(mock.requests.length, 2);
});
