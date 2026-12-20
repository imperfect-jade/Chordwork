import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  adjustQuota,
  blocked,
  ChatClient,
  commandExit,
  effectiveLimit,
  getHealth,
  limitKey,
  localAddress,
  previewUrl,
  quotaDelta,
  quotaSummary,
  quotaWarning,
  resolveLimit,
  SERVER_PORT_FILE,
} from '@chordwork/client';
import { fileCommand, fileUsage } from './files.js';
import { gitCommand, gitUsage } from './git.js';
import { changeApproval, chatPermission, flags, getProject, projectCommand } from './projects.js';
import { manage } from './services.js';
import { clean, exchange, interactive, printHistory, printIndex } from './terminal.js';

const usage = `Chordwork

  quota <对话 ID> requests|seconds|amount <增量|unlimited> [确认编号]
  quota <对话 ID> end [确认编号]
  reply-wait [分钟]
  duration global|project|chat [项目或会话 ID] [秒数|unlimited|inherit]
  command-timeout global|project|chat [项目或会话 ID] [秒数|unlimited|inherit]
  spending global|project|chat [项目或会话 ID] [USD=金额|unlimited|inherit]
  limits global|project|chat [项目或会话 ID] [次数|unlimited|inherit]
  memory [--stdin] | status | pair | models | list | resources [项目 ID] | mcp [项目 ID | --check-web-access | on | off | status | revoke 对话ID]
  projects | projects show <项目 ID>
  projects add <名称> <工作文件夹绝对路径> [--create] [--sandbox-required] [--move 对话ID] [--permission 模式]
  projects permission <项目 ID> none|read-only|workspace-write
  approval <对话 ID> inherit|ask|review|full [--confirm-full]
  project-approval <项目 ID> ask|review|full [--confirm-full]
  reviewer <模型连接 ID 或 follow>
  shell <对话 ID> auto|bash|powershell
  permission <对话 ID> inherit|none|read-only|workspace-write
  projects move <独立对话 ID> <项目 ID>
  projects rebind <项目 ID> <工作文件夹绝对路径> [--confirm 预览确认码]
  projects discuss <项目 ID> <工作流名称> [--model 连接ID]
  services login <openai|google-ai-ultra>
  services [--refresh] | services add --stdin | services edit <服务 ID> --stdin
  services enable|disable|discover <服务 ID> | services remove <服务 ID> --yes
  services test|test-tools <服务 ID> <模型 ID> --live   可能计费
  history <对话 ID> | cancel <对话 ID>
  recent <对话 ID> [details] | intervene <对话 ID> <回合 ID>
  guide <对话 ID> <回合 ID> "指导内容"
  loop <对话 ID> <回合 ID> <提示 ID> normal|intervene
  process <对话 ID> <回合 ID> <命令 ID> read|background|retain|stop [输出偏移]
  takeover <对话 ID> <回合 ID> <命令 ID>
  command <对话 ID> <回合 ID> <命令 ID> allow|deny
  web-decision <对话 ID> <回合 ID> <审批 ID> allow|deny
  file-decision <对话 ID> <回合 ID> <审批 ID> allow|deny
  send <new 或对话 ID> "消息" [--model 连接ID] [--project 项目ID] [--permission 新会话模式] [--shell auto|bash|powershell] [--approval ask|review|full] [--confirm-full] [--requests 上限] [--frame-report 项目内JSON路径] [--skill 资源ID]
${fileUsage}
${gitUsage}
  chat [对话 ID]   交互对话

脚本命令可在最后追加 --json。交互终端不带参数时进入对话。`;

async function resolveOrigin(root: string) {
  if (process.env.CHORDWORK_PORT !== undefined) return localAddress(process.env.CHORDWORK_PORT);
  try {
    const port = await readFile(join(root, SERVER_PORT_FILE), 'utf8');
    return localAddress(port.trim());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return localAddress();
    throw new Error(`无法读取有效的 ${SERVER_PORT_FILE}，请检查 CHORDWORK_HOME 或重新启动服务`);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const tty = process.stdin.isTTY && process.stdout.isTTY;
  if (!args.length && tty) args.push('chat');
  const json = args.at(-1) === '--json';
  if (json) args.pop();
  const [command, id, input, ...rest] = args;
  if (!command || command === '-h' || command === '--help') {
    console.log(usage);
    return;
  }
  const valid =
    (command === 'quota' &&
      !!id &&
      (input === 'end' ? rest.length <= 1 : rest.length === 1 || rest.length === 2)) ||
    command === 'limits' ||
    (command === 'reply-wait' && args.length <= 2) ||
    command === 'duration' ||
    command === 'command-timeout' ||
    command === 'spending' ||
    (['approval', 'project-approval'].includes(command) &&
      (args.length === 3 || (args.length === 4 && rest[0] === '--confirm-full'))) ||
    (command === 'recent' && (args.length === 2 || (args.length === 3 && input === 'details'))) ||
    (command === 'intervene' && args.length === 3) ||
    (command === 'guide' && args.length === 4) ||
    (command === 'loop' && args.length === 5 && ['normal', 'intervene'].includes(rest[1] ?? '')) ||
    (command === 'process' &&
      (args.length === 5 ||
        (args.length === 6 && rest[1] === 'read' && /^\d+$/.test(rest[2] ?? '')))) ||
    (command === 'takeover' && args.length === 4) ||
    (command === 'reviewer' && args.length === 2) ||
    (['shell', 'permission'].includes(command) && args.length === 3) ||
    (['command', 'file-decision', 'web-decision'].includes(command) &&
      args.length === 5 &&
      ['allow', 'deny'].includes(rest[1] ?? '')) ||
    command === 'files' ||
    command === 'git' ||
    (command === 'mcp' && id === 'revoke'
      ? args.length === 3
      : ['resources', 'mcp'].includes(command) && args.length <= 2) ||
    (command === 'memory' && (args.length === 1 || (args.length === 2 && id === '--stdin'))) ||
    command === 'services' ||
    command === 'projects' ||
    (['status', 'pair', 'models', 'list'].includes(command) && args.length === 1) ||
    (['history', 'cancel'].includes(command) && args.length === 2) ||
    (command === 'chat' && !json && args.length <= 2) ||
    (command === 'send' && args.length >= 3);
  if (!valid) {
    console.error(usage);
    process.exitCode = 2;
    return;
  }
  const root = process.env.CHORDWORK_HOME || join(homedir(), '.chordwork');
  const origin = await resolveOrigin(root);
  if (command === 'status') {
    const health = await getHealth(origin);
    console.log(
      json ? JSON.stringify(health) : `Chordwork 在线  ·  API v${health.apiVersion}  ·  ${origin}`,
    );
    return;
  }
  const token = await readFile(join(root, `cli-${new URL(origin).port || 80}.token`), 'utf8').catch(
    () => {
      throw new Error('找不到凭据，请启动服务并核对 CHORDWORK_HOME 和 CHORDWORK_PORT');
    },
  );
  // A port recorded before a crash may now belong to another program.
  await getHealth(origin);
  const client = new ChatClient(origin, token);
  if (command === 'recent' && id) {
    const turn = (await client.history(id)).turns.at(-1);
    if (!turn) throw new Error('没有近期工作');
    const work = await client.recent(id, turn.id, input === 'details');
    console.log(
      json
        ? JSON.stringify(work)
        : clean([turn.id, work.summary, work.details].filter(Boolean).join('\n')),
    );
    return;
  }
  if (command === 'intervene' && id && input) {
    await client.intervene(id, input);
    console.log(
      json ? JSON.stringify({ id: input }) : '已请求暂停，请查看近期工作后用 guide 接续。',
    );
    return;
  }
  if (command === 'guide' && id && input && rest[0]) {
    const turn = await client.guide({ chatId: id, turnId: input, input: rest[0] });
    console.log(json ? JSON.stringify(turn) : `已按指导接续，回合 ${turn.id}`);
    return;
  }
  if (command === 'quota' && id) {
    const turn = (await client.history(id)).turns.at(-1);
    if (!turn?.quota?.offer) throw new Error('没有待处理的提额请求');
    const { offer, lines } = turn.quota;
    const line = lines.find((q) => q.kind === input);
    const change =
      input === 'end'
        ? 'end'
        : line
          ? { kind: line.kind, add: quotaDelta(line, rest[0] ?? '') }
          : undefined;
    if (!change) throw new Error(usage);
    const after = adjustQuota(lines, change);
    const confirmation = input === 'end' ? rest[0] : rest[1];
    if (!confirmation) {
      const notice =
        change === 'end'
          ? '结束任务，保留部分结果'
          : change.add === null
            ? quotaWarning
            : '仅调整当前任务';
      const result = {
        offer,
        before: lines.map(quotaSummary),
        after: after.map(quotaSummary),
        notice,
        resume: change !== 'end' && !after.some(blocked),
      };
      console.log(
        json
          ? JSON.stringify(result)
          : [
              ...result.before,
              notice,
              '调整后',
              ...result.after,
              result.resume ? '将接续执行' : '不会派发',
              `确认请在原命令末尾追加 ${offer}`,
            ].join('\n'),
      );
      return;
    }
    const result = await client.decideQuota({
      chatId: id,
      turnId: turn.id,
      offer: confirmation,
      change,
    });
    console.log(
      json
        ? JSON.stringify(result)
        : result.continuedFrom === turn.id
          ? '已接续执行'
          : result.quota?.offer
            ? '仍有受限项，请重新查看额度'
            : '任务已结束',
    );
    return;
  }
  if (command === 'reply-wait') {
    const row = (await client.index()).limits?.global;
    if (id !== undefined) {
      if (!/^\d+$/.test(id)) throw new Error(usage);
      await client.setLimit({
        scope: 'global',
        revision: row?.revision ?? 0,
        replyMinutes: Number(id),
      });
    }
    const minutes = (await client.index()).limits?.global?.replyMinutes ?? 5;
    console.log(json ? JSON.stringify({ minutes }) : `用户回复等待时间 ${minutes} 分钟`);
    return;
  }
  if (
    command === 'limits' ||
    command === 'duration' ||
    command === 'command-timeout' ||
    command === 'spending'
  ) {
    const timeField = command === 'command-timeout' ? 'commandSeconds' : 'seconds';
    if (id !== 'global' && id !== 'project' && id !== 'chat') throw new Error(usage);
    const target = id === 'global' ? undefined : input;
    const value = id === 'global' ? input : rest[0];
    if ((id !== 'global' && !target) || rest.length > (id === 'global' ? 0 : 1))
      throw new Error(usage);
    let index = await client.index();
    const project =
      id === 'project'
        ? target
        : id === 'chat'
          ? index.chats.find((c) => c.id === target)?.projectId
          : undefined;
    if (id === 'chat' && !index.chats.some((c) => c.id === target)) throw new Error('找不到会话');
    if (id === 'project' && !(await client.projects()).some((p) => p.id === target))
      throw new Error('找不到项目');
    if (value !== undefined) {
      const money = /^([A-Z]{3})=(\d+(?:\.\d{1,9})?)$/.exec(value);
      if (
        !['inherit', 'unlimited'].includes(value) &&
        !(command === 'spending' ? money : /^\d+$/.test(value))
      )
        throw new Error(usage);
      await client.setLimit({
        scope: id,
        id: target,
        revision: index.limits?.[limitKey(id, target)]?.revision ?? 0,
        ...(command === 'duration' || command === 'command-timeout'
          ? {
              [timeField]:
                value === 'inherit' ? 'inherit' : value === 'unlimited' ? null : Number(value),
            }
          : command === 'spending'
            ? {
                amount:
                  value === 'inherit'
                    ? 'inherit'
                    : money
                      ? { currency: money[1] ?? '', nano: Math.round(Number(money[2]) * 1e9) }
                      : null,
              }
            : {
                requests:
                  value === 'inherit' ? 'inherit' : value === 'unlimited' ? null : Number(value),
              }),
      });
      index = await client.index();
    }
    if (command === 'duration' || command === 'command-timeout') {
      const limit = resolveLimit(
        index.limits,
        timeField,
        project,
        id === 'chat' ? target : undefined,
      );
      console.log(
        json
          ? JSON.stringify(limit)
          : `${timeField === 'seconds' ? '执行时长' : '单条命令时限'} ${limit.value === null ? '不限' : `${limit.value} 秒`} · ${limit.source}`,
      );
      return;
    }
    if (command === 'spending') {
      const { source, value } = resolveLimit(
        index.limits,
        'amount',
        project,
        id === 'chat' ? target : undefined,
      );
      console.log(
        json
          ? JSON.stringify({ source, value })
          : `消费上限 ${value ? `${value.currency} ${value.nano / 1e9}` : '不限'} · ${source} · 无费用上界的按量请求在设置上限后会被阻止`,
      );
      return;
    }
    const limit = effectiveLimit(index.limits, project, id === 'chat' ? target : undefined);
    console.log(
      json
        ? JSON.stringify(limit)
        : `每轮请求 ${limit.value ?? '不限'} · ${{ global: '全局', project: '项目', chat: '会话' }[limit.source]}`,
    );
    return;
  }
  if (command === 'memory') {
    let body = '';
    if (id === '--stdin') {
      for await (const part of process.stdin.setEncoding('utf8')) {
        body += part;
        if (body.length > 65536) throw Error('记忆设置过长');
      }
    }
    const state = await client.memory(body ? JSON.parse(body.replace(/^\uFEFF/, '')) : undefined);
    console.log(json ? JSON.stringify(state) : clean(JSON.stringify(state, null, 2)));
    return;
  }
  if (command === 'mcp' && id && ['status', 'on', 'off', 'revoke'].includes(id)) {
    if (id === 'revoke' && input) await client.setWebAccess({ revoke: input });
    else if (id === 'on' || id === 'off') await client.setWebAccess({ enabled: id === 'on' });
    const { webEnabled, webSessions } = await client.index();
    console.log(
      json
        ? JSON.stringify({ webEnabled, webSessions })
        : `网页 MCP · ${webEnabled ? '全局启用' : '已关闭'} · 已授权会话 ${webSessions?.length ?? 0}`,
    );
    return;
  }
  if (command === 'mcp' && id === '--check-web-access') {
    const info = await client.checkWebAccess();
    console.log(
      json
        ? JSON.stringify(info)
        : `pi-web-access ${info.version} · ${info.tools.join('、') || '未启用任何工具'}`,
    );
    return;
  }
  if (command === 'mcp') {
    const files = await client.mcpPreview(id ? await getProject(client, id) : undefined);
    console.log(
      json
        ? JSON.stringify(files)
        : files
            .map(
              (f) =>
                f.scope +
                ' · ' +
                (f.invalid
                  ? '配置不可读取'
                  : f.entries.map((e) => `${e.name} (${e.kind})`).join('、') || '空'),
            )
            .join('\n') || '未发现 MCP 配置',
    );
    return;
  }
  if (command === 'resources') {
    const entries = await client.resources(id ? await getProject(client, id) : undefined);
    console.log(
      json
        ? JSON.stringify(entries)
        : entries
            .map((e) => clean(`${e.kind} · ${e.scope} · ${e.name} · ${e.source} · ${e.id}`))
            .join('\n') || '未发现资源',
    );
    return;
  }
  if (
    command === 'loop' &&
    id &&
    input &&
    rest[0] &&
    (rest[1] === 'normal' || rest[1] === 'intervene')
  ) {
    const choice = rest[1];
    await client.decideLoop({ chatId: id, turnId: input, id: rest[0], choice });
    console.log(
      json
        ? JSON.stringify({ choice })
        : choice === 'normal'
          ? '已确认正常'
          : '已请求停止，请在下一条消息中说明如何调整',
    );
    return;
  }
  if (command === 'process' && id && input && rest[0]) {
    const action = rest[1];
    if (action !== 'read' && action !== 'background' && action !== 'retain' && action !== 'stop')
      throw new Error(usage);
    const offset = Number(rest[2] ?? 0);
    const result = await client.controlCommand({
      chatId: id,
      turnId: input,
      id: rest[0],
      action,
      offset,
    });
    const c = result.command;
    console.log(
      json
        ? JSON.stringify(result)
        : clean(
            [
              `${c.id} · ${c.backgroundAt === undefined ? '前台' : '后台'} · ${c.state}${commandExit(c)}`,
              previewUrl(c) && `本机预览 · ${previewUrl(c)}`,
              c.outputStart > offset ? '［已省略较早的输出］' : '',
              c.output,
              c.error,
            ]
              .filter(Boolean)
              .join('\n'),
          ),
    );
    return;
  }
  if (command === 'takeover' && id && input && rest[0]) {
    await client.takeOverReview({ chatId: id, turnId: input, id: rest[0] });
    console.log(json ? JSON.stringify({ ok: true }) : '已请求转本人审批，请核对命令后单独决定。');
    return;
  }
  if (['command', 'file-decision', 'web-decision'].includes(command) && id && input && rest[0]) {
    const allow = rest[1] === 'allow';
    const decision = { chatId: id, turnId: input, id: rest[0], allow };
    if (command === 'web-decision') await client.decideWeb(decision);
    else if (command === 'file-decision') await client.decideFile(decision);
    else await client.decideCommand(decision);
    console.log(json ? JSON.stringify({ ok: true }) : allow ? '已批准本次执行' : '已拒绝本次执行');
    return;
  }
  if (command === 'reviewer' && id) {
    await client.setReviewer(id === 'follow' ? null : id);
    console.log(json ? JSON.stringify({ reviewer: id }) : `审查模型 · ${id}`);
    return;
  }
  if ((command === 'approval' || command === 'project-approval') && id && input) {
    await changeApproval(
      client,
      command === 'approval' ? 'chat' : 'project',
      id,
      input,
      rest[0] === '--confirm-full',
    );
    console.log(json ? JSON.stringify({ id, mode: input }) : `命令审批 · ${input}`);
    return;
  }
  if (command === 'shell' && id && input) {
    if (input !== 'auto' && input !== 'bash' && input !== 'powershell')
      throw new Error('请选择 auto、bash 或 powershell');
    await client.setShell({ chatId: id, mode: input });
    console.log(json ? JSON.stringify({ chatId: id, mode: input }) : `Shell · ${input}`);
    return;
  }
  if (command === 'permission' && id && input) {
    const result = await chatPermission(client, id, input);
    console.log(json ? JSON.stringify(result) : `对话权限 · ${result.mode}`);
    return;
  }
  if (command === 'git') {
    const result = await gitCommand(client, args.slice(1), json);
    console.log(json ? result : clean(result));
    return;
  }
  if (command === 'files') {
    const result = await fileCommand(client, args.slice(1), json, () => {
      process.exitCode = 1;
    });
    console.log(json ? result : clean(result));
    return;
  }
  if (command === 'projects') {
    const result = await projectCommand(client, args.slice(1), json);
    console.log(json ? result : clean(result));
    return;
  }
  if (command === 'services') return manage(client, args.slice(1), json);
  if (command === 'pair') {
    const code = await client.pairingCode();
    console.log(json ? JSON.stringify({ code }) : `${origin}/#pair=${code}`);
  } else if (command === 'list' || command === 'models') {
    const index = await client.index();
    if (json) console.log(JSON.stringify(command === 'list' ? index.chats : index.models));
    else printIndex(index, command);
  } else if (command === 'history' && id) {
    const data = await client.history(id);
    if (json) console.log(JSON.stringify(data));
    else printHistory(data);
  } else if (command === 'cancel' && id) {
    const turn = (await client.history(id)).turns.at(-1);
    if (turn?.status !== 'running') throw new Error('没有正在生成的回复');
    const result = await client.cancel(id, turn.id);
    console.log(json ? JSON.stringify(result) : result.status);
  } else if (command === 'send' && id && input) {
    const options = flags(rest, [
      '--model',
      '--project',
      '--permission',
      '--requests',
      '--frame-report',
      '--skill',
      '--shell',
      '--approval',
      '--confirm-full',
    ]);
    const turn = await exchange(client, id, input, options.get('--model'), json, {
      projectId: options.get('--project'),
      preset: options.get('--permission'),
      requests: options.get('--requests'),
      frameReport: options.get('--frame-report'),
      skillId: options.get('--skill'),
      initialShell: options.get('--shell'),
      initialApproval: options.get('--approval'),
      confirmFull: options.has('--confirm-full'),
    });
    if (json) console.log(JSON.stringify(turn));
    if (turn.status !== 'completed' && turn.status !== 'paused') process.exitCode = 1;
  } else if (command === 'chat' && tty) {
    await interactive(client, id ?? 'new');
  } else throw new Error('请在交互终端使用 chat，脚本请使用 send 并提供消息');
}

try {
  await main();
} catch (error) {
  console.error(
    error instanceof TypeError
      ? '无法连接本地服务，请检查服务状态和 CHORDWORK_PORT'
      : clean(String(error)),
  );
  process.exitCode = 1;
}
