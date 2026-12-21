import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { liveShell } from './support/project-api.mjs';
import { session } from './support/workspace-session.mjs';

// Use real Pi tool calls and the same paired service as the workspace tests.
// Only the model is scripted. Never use the developer's project as the cwd.
async function hostTask(t, command, justification, setup, exitCode = 0) {
  const { root, run, web, cli, chatId, requests } = await session(t, (body, n) => {
    if (n === 1)
      return {
        tool: 'powershell',
        args: {
          command,
          justification,
          sandbox_permissions: 'require_escalated',
          background: true,
        },
      };
    if (n === 2) {
      const id = JSON.stringify(body.messages).match(/Command ([a-f0-9-]+) is running/)?.[1];
      if (id) return { tool: 'wait_commands', args: { ids: [id] } };
    }
    return { parts: ['done'] };
  });
  setup?.(root);
  let approvals = 0;
  const turn = await run(
    0,
    'workspace-write',
    async (decision) => {
      const pending = (await web.history(chatId)).turns[0].commands[0];
      assert.equal(pending.command, command);
      assert.equal(pending.execution, 'escalated');
      assert.equal(pending.justification, justification);
      assert.equal(pending.dispatchedAt, undefined);
      approvals++;
      await cli.decideCommand(decision);
    },
    60000,
    justification,
  );
  assert.equal(approvals, 1);
  assert.equal(turn.commands.length, 1);
  const [entry] = turn.commands;
  assert.equal(entry.exitCode, exitCode, entry.error ?? entry.output);
  assert.ok(entry.backgroundAt);
  assert.equal(entry.delivery, 'delivered');
  assert.equal(turn.status, 'completed');
  assert.equal(requests.length, 3);
  return { root, entry };
}

const local = { skip: !liveShell || process.env.CHORDWORK_TEST_HOST_TOOLS !== '1', timeout: 70000 };
test('H4 Visual Studio 2022 x64 tools compile a real x86 COFF object', local, async (t) => {
  const { root, entry } = await hostTask(
    t,
    [
      "$vswhere = Join-Path ([Environment]::GetEnvironmentVariable('ProgramFiles(x86)')) 'Microsoft Visual Studio\\Installer\\vswhere.exe'",
      "$env:VSROOT = & $vswhere -latest -products '*' -version '[17.0,18.0)' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath",
      'if (!$env:VSROOT) {exit 41}',
      'cmd.exe /d /c compile.cmd',
      'exit $LASTEXITCODE',
    ].join('; '),
    '使用本机 VS 2022 的 x64 工具链将临时源码编译为 x86 对象文件',
    (root) => {
      writeFileSync(join(root, 'sample.c'), 'int twice(int n) { return 2 * n; }');
      writeFileSync(
        join(root, 'compile.cmd'),
        [
          '@echo off',
          'call "%VSROOT%\\Common7\\Tools\\VsDevCmd.bat" -no_logo -host_arch=x64 -arch=x86',
          'if errorlevel 1 exit /b 42',
          'echo target=%VSCMD_ARG_TGT_ARCH%',
          'cl.exe /nologo /c sample.c /Fosample.obj',
          'exit /b %errorlevel%',
        ].join('\r\n'),
      );
    },
  );
  assert.match(entry.output, /target=x86/);
  const object = readFileSync(join(root, 'sample.obj'));
  assert.equal(object.readUInt16LE(0), 0x14c);
  assert.ok(object.readUInt16LE(2) > 0);
});

for (const fail of [false, true])
  test(`H4 Blender headless ${fail ? 'reports script failure' : 'renders a PNG frame'}`, {
    skip: !liveShell || !process.env.CHORDWORK_TEST_BLENDER,
    timeout: 70000,
  }, async (t) => {
    const exe = process.env.CHORDWORK_TEST_BLENDER;
    assert.match(exe, /^[a-z]:\\[^'\r\n]+\\blender\.exe$/i);
    const { root, entry } = await hostTask(
      t,
      `& '${exe}' -b --factory-startup --disable-autoexec --python-exit-code 7 --python render.py; exit $LASTEXITCODE`,
      '在本机 Blender 中用临时脚本验证无界面渲染和退出码',
      (root) => {
        writeFileSync(
          join(root, 'render.py'),
          fail
            ? "raise RuntimeError('H4_EXPECTED_FAILURE')"
            : [
                'import bpy, os',
                'scene = bpy.context.scene',
                "scene.render.engine = 'CYCLES'",
                "scene.cycles.device = 'CPU'",
                'scene.cycles.samples = 1',
                'scene.render.resolution_percentage = 100',
                'scene.render.resolution_x = scene.render.resolution_y = 64',
                "scene.render.image_settings.file_format = 'PNG'",
                "scene.render.filepath = os.path.abspath('frame.png')",
                'bpy.ops.render.render(write_still=True)',
              ].join('\n'),
        );
      },
      fail ? 7 : 0,
    );
    const frame = join(root, 'frame.png');
    if (fail) {
      assert.match(entry.output, /H4_EXPECTED_FAILURE/);
      assert.equal(existsSync(frame), false);
      assert.equal(entry.state, 'failed');
      return;
    }
    const png = readFileSync(frame);
    assert.equal(png.toString('hex', 0, 8), '89504e470d0a1a0a');
    assert.equal(png.readUInt32BE(16), 64);
    assert.equal(png.readUInt32BE(20), 64);
    assert.equal(png.toString('ascii', png.length - 8, png.length - 4), 'IEND');
  });

test('H4 GitHub CLI reads the public cli/cli repository with an explicit GET', {
  skip: !liveShell || process.env.CHORDWORK_TEST_GH_READ !== '1',
  timeout: 70000,
}, async (t) => {
  const { entry } = await hostTask(
    t,
    "$env:GH_PROMPT_DISABLED='1'; gh api --hostname github.com --method GET repos/cli/cli --jq .full_name; exit $LASTEXITCODE",
    '通过本机 gh 只读查询 GitHub 公开仓库 cli/cli 的名称',
  );
  assert.equal(entry.output.trim(), 'cli/cli');
});

test(
  'H4 Docker Compose resolves a local configuration without contacting the engine',
  local,
  async (t) => {
    const { entry } = await hostTask(
      t,
      'docker compose -p chordwork-probe -f compose.json config --services',
      '使用本机 Docker Compose 校验临时配置，只输出服务名称',
      (root) => {
        writeFileSync(
          join(root, 'compose.json'),
          JSON.stringify({
            services: {
              probe: { image: 'debian:bullseye', network_mode: 'none', read_only: true },
            },
          }),
        );
      },
    );
    assert.equal(entry.output.trim(), 'probe');
  },
);

test('H4 detached Docker workload outlives the CLI and only the owned container is removed', {
  skip: !liveShell || process.env.CHORDWORK_TEST_DOCKER !== '1',
  timeout: 70000,
}, async (t) => {
  const pipe = 'npipe:////./pipe/dockerDesktopLinuxEngine';
  const name = `cw-h4-${crypto.randomUUID()}`;
  const label = `chordwork.h4=${name}`;
  const docker = (...args) =>
    execFileSync('docker', ['--host', pipe, ...args], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 12000,
    }).trim();
  const owned = () =>
    docker('ps', '-aq', '--no-trunc', '--filter', `label=${label}`, '--filter', `name=^/${name}$`);
  assert.equal(owned(), '');
  t.after(() => {
    const id = owned();
    if (!id) return;
    assert.match(id, /^[a-f0-9]{64}$/);
    docker('stop', '--timeout', '2', id);
    assert.equal(owned(), '');
  });
  const { entry } = await hostTask(
    t,
    [
      'docker --host',
      pipe,
      'run --rm --detach --pull never --network none --read-only --cap-drop ALL --security-opt=no-new-privileges --memory 64m --pids-limit 16 --name',
      name,
      '--label',
      label,
      '--entrypoint /bin/sleep debian:bullseye 90',
    ].join(' '),
    '在本机 Docker Desktop 用缓存的 Debian 镜像启动隔离测试容器，禁网、只读、无挂载，核对后停止',
  );
  assert.equal(entry.state, 'completed');
  const id = owned();
  assert.match(id, /^[a-f0-9]{64}$/);
  assert.ok(entry.output.includes(id));
  assert.equal(
    docker(
      'inspect',
      '--format',
      '{{.State.Running}} {{.HostConfig.NetworkMode}} {{.HostConfig.ReadonlyRootfs}} {{len .Mounts}}',
      id,
    ),
    'true none true 0',
  );
  const stopped = await hostTask(
    t,
    `docker --host ${pipe} stop --timeout 2 ${id}`,
    '仅停止已核对名称、标签与完整 ID 的本次临时容器，不操作已有服务',
  );
  assert.equal(stopped.entry.output.trim(), id);
  assert.equal(owned(), '');
});

test('H4 rejecting a Docker request leaves independent Pi edits available', {
  skip: liveShell,
}, async (t) => {
  let launches = 0;
  const { root, run, cli } = await session(
    t,
    (_, n) => {
      if (n === 1)
        return {
          tool: 'powershell',
          args: {
            command: 'docker version',
            sandbox_permissions: 'require_escalated',
            justification: '检查本机 Docker 引擎',
            background: true,
          },
        };
      if (n === 2) return { tool: 'write', args: { path: 'notes.md', content: 'local work' } };
      return { parts: ['done'] };
    },
    async (kind) => ({
      kind,
      backgroundCommands: true,
      prepareCommand: () => ({
        cwd: root,
        host: true,
        outputDirectory: root,
        shell: { kind, path: 'powershell.exe' },
        async run() {
          launches++;
          return { state: 'exited', exitCode: 0 };
        },
      }),
    }),
  );
  const turn = await run(0, 'workspace-write', (d) => cli.decideCommand({ ...d, allow: false }));
  assert.equal(turn.commands[0].state, 'denied');
  assert.equal(launches, 0);
  assert.equal(readFileSync(join(root, 'notes.md'), 'utf8'), 'local work');
});

// No real GitHub write. The fake executor represents a lost response after dispatch.
test('H4 an ambiguous remote publish failure does not trigger a harness retry', {
  skip: liveShell,
}, async (t) => {
  let starts = 0;
  const { root, run, cli, requests } = await session(
    t,
    (_, n) =>
      n === 1
        ? {
            tool: 'powershell',
            args: {
              command: 'gh pr create --repo example/fixture --draft --fill',
              sandbox_permissions: 'require_escalated',
              justification: '模拟远端写入后连接中断',
            },
          }
        : { parts: ['远端状态待核实'] },
    async (kind) => ({
      kind,
      backgroundCommands: true,
      prepareCommand: () => ({
        cwd: root,
        host: true,
        outputDirectory: root,
        shell: { kind, path: 'powershell.exe' },
        async run({ onStarted, onData }) {
          starts++;
          onStarted();
          onData('response lost after dispatch');
          return { state: 'exited', exitCode: 1 };
        },
      }),
    }),
  );
  const turn = await run(0, 'workspace-write', (decision) => cli.decideCommand(decision));
  assert.equal(starts, 1);
  assert.equal(turn.commands.length, 1);
  assert.equal(turn.commands[0].state, 'failed');
  assert.equal(requests.length, 2);
  assert.match(JSON.stringify(requests[1].body.messages), /response lost after dispatch/);
});
