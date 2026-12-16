import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { ChatClient } from '@chordwork/client';
import { createLocalServer } from '../apps/server/dist/server.js';
import { modelServer } from './support/model.mjs';
import { projectApi } from './support/project-api.mjs';
import { projectTemp } from './support/project-temp.mjs';

test('T286 T287 discover Pi resources without activation and use only the selected Skill for one turn', async (t) => {
  const home = projectTemp('cw-pi-');
  const agent = join(home, '.pi', 'agent');
  const root = join(home, 'project');
  const env = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agent;
  t.after(() => {
    for (const [k, v] of Object.entries(env))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    rmSync(home, { recursive: true, force: true });
  });
  function put(path, body) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  }
  const skill = join(root, '.pi', 'skills', 'project', 'SKILL.md');
  const marker = join(home, 'executed');
  put(skill, '---\nname: project\ndescription: project skill\n---\nselected-marker');
  put(
    join(agent, 'skills', 'personal', 'SKILL.md'),
    '---\nname: personal\ndescription: personal skill\n---\nother-marker',
  );
  put(
    join(home, '.agents', 'skills', 'extra', 'SKILL.md'),
    '---\nname: extra\ndescription: extra skill\n---\nextra-marker',
  );
  put(join(agent, 'prompts', 'hello.md'), 'prompt-marker');
  put(
    join(root, '.pi', 'extensions', 'test.js'),
    `require("node:fs").writeFileSync(${JSON.stringify(marker)},"x")`,
  );
  put(join(root, '.pi', 'themes', 'test.json'), '{}');
  put(join(root, '.pi', 'settings.json'), '{"packages":["npm:untrusted-fixture"]}');
  const api = projectApi(':memory:');
  const mock = await modelServer(() => ({ parts: ['done'] }));
  const server = createLocalServer(api);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await api.close();
    mock.close();
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const cli = new ChatClient(url, api.cliToken);
  const { model, baseUrl, apiKey } = mock.config;
  const { key } = await cli.configure({ model, baseUrl, apiKey });
  const project = await cli.createProject({
    id: crypto.randomUUID(),
    name: 'p',
    root,
    createFolder: false,
    defaultPermission: 'read-only',
  });
  await assert.rejects(new ChatClient(url).resources(project), { status: 401 });
  const personalConfig = join(agent, 'mcp.json');
  const projectConfig = join(root, '.pi', 'mcp.json');
  put(
    personalConfig,
    JSON.stringify({
      mcpServers: {
        docs: {
          url: 'https://localhost/secret-marker',
          headers: { Authorization: 'private-marker' },
        },
      },
    }),
  );
  put(
    projectConfig,
    JSON.stringify({
      mcpServers: {
        docs: { enabled: false },
        local: {
          command: process.execPath,
          args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)},'started')`],
          env: { TOKEN: 'private-marker' },
        },
      },
    }),
  );
  await assert.rejects(new ChatClient(url).mcpPreview(project), { status: 401 });
  assert.deepEqual(await cli.mcpPreview(), [
    { scope: 'user', entries: [{ name: 'docs', kind: 'http' }], invalid: false },
  ]);
  assert.deepEqual(await cli.mcpPreview(project), [
    { scope: 'user', entries: [{ name: 'docs', kind: 'http' }], invalid: false },
    {
      scope: 'project',
      entries: [
        { name: 'docs', kind: 'override', enabled: false },
        { name: 'local', kind: 'stdio' },
      ],
      invalid: false,
    },
  ]);
  put(projectConfig, '{private-marker');
  assert.deepEqual((await cli.mcpPreview(project))[1], {
    scope: 'project',
    invalid: true,
    entries: [],
  });
  const entries = await cli.resources(project);
  assert.deepEqual(
    entries.map((e) => e.name).sort(),
    ['project', 'extra', 'personal', 'test.js', 'hello.md', 'test.json'].sort(),
  );
  assert.doesNotMatch(JSON.stringify(entries), /marker|cw-pi-/);
  assert.ok((await cli.resources()).every((e) => e.scope === 'user'));
  assert.equal(mock.requests.length, 0);
  const selected = entries.find((e) => e.name === 'project');
  const chatId = crypto.randomUUID();
  const message = (version, skillId) => ({
    id: crypto.randomUUID(),
    modelKey: key,
    chatId,
    permission: 'read-only',
    projectId: project.id,
    input: '/hello',
    version,
    skillId,
  });
  await assert.rejects(cli.send({ ...message(0, selected.id), permission: undefined }), {
    status: 409,
  });
  async function run(input) {
    for await (const e of cli.events(AbortSignal.timeout(10000))) {
      if (e.type === 'ready') await cli.send(input);
      if (e.type === 'turn' && e.turn.id === input.id && e.turn.status !== 'running') return e.turn;
    }
  }
  const second = join(home, 'second');
  put(join(second, '.pi', 'skills', 'project', 'SKILL.md'), 'another-project-marker');
  const other = await cli.createProject({
    id: crypto.randomUUID(),
    name: 'second',
    root: second,
    createFolder: false,
    defaultPermission: 'read-only',
  });
  await assert.rejects(cli.send({ ...message(0, selected.id), projectId: other.id }), {
    status: 409,
  });
  const turn = await run(message(0, selected.id));
  assert.equal(turn.skill.name, 'project');
  assert.match(JSON.stringify(mock.requests[0].body), /selected-marker/);
  assert.doesNotMatch(
    JSON.stringify(mock.requests[0].body),
    /other-marker|extra-marker|prompt-marker|SKILL.md/,
  );
  await run(message(1));
  assert.doesNotMatch(
    JSON.stringify(mock.requests[1].body),
    /selected-marker|other-marker|prompt-marker/,
  );
  assert.doesNotMatch(JSON.stringify(await cli.history(chatId)), /selected-marker/);
  put(skill, 'changed-marker');
  await assert.rejects(cli.send(message(2, selected.id)), { status: 409 });
  assert.equal(mock.requests.length, 2);
  assert.equal(existsSync(marker), false);
});
