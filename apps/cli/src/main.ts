import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ChatClient, getHealth, localAddress, SERVER_PORT_FILE } from '@chordwork/client';
import { fileCommand, fileUsage } from './files.js';
import { gitCommand, gitUsage } from './git.js';
import { chatPermission, flags, projectCommand } from './projects.js';
import { manage } from './services.js';
import { clean, exchange, interactive, printHistory, printIndex } from './terminal.js';

const usage = `Chordwork
  status | pair | models | list
  projects | projects show <项目 ID>
  projects add <名称> <工作文件夹绝对路径> [--create] [--move 对话ID] [--permission 模式]
  projects permission <项目 ID> none|read-only|workspace-write
  shell <对话 ID> auto|bash|powershell
  permission <对话 ID> inherit|none|read-only|workspace-write
  projects move <独立对话 ID> <项目 ID>
  projects rebind <项目 ID> <工作文件夹绝对路径> [--confirm 预览确认码]
  projects discuss <项目 ID> <工作流名称> [--model 连接ID]
  services [--refresh] | services add --stdin | services edit <服务 ID> --stdin
  services enable|disable|discover <服务 ID> | services remove <服务 ID> --yes
  services test <服务 ID> <模型 ID> --live   可能计费
  history <对话 ID> | cancel <对话 ID>
  command <对话 ID> <回合 ID> <命令 ID> allow|deny
  file-decision <对话 ID> <回合 ID> <审批 ID> allow|deny
  send <new 或对话 ID> "消息" [--model 连接ID] [--project 项目ID] [--permission 新会话模式] [--shell auto|bash|powershell] [--requests 上限]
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
    (['shell', 'permission'].includes(command) && args.length === 3) ||
    (['command', 'file-decision'].includes(command) &&
      args.length === 5 &&
      ['allow', 'deny'].includes(rest[1] ?? '')) ||
    command === 'files' ||
    command === 'git' ||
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
  if (['command', 'file-decision'].includes(command) && id && input && rest[0]) {
    const allow = rest[1] === 'allow';
    const decision = { chatId: id, turnId: input, id: rest[0], allow };
    if (command === 'file-decision') await client.decideFile(decision);
    else await client.decideCommand(decision);
    console.log(json ? JSON.stringify({ ok: true }) : allow ? '已批准本次执行' : '已拒绝本次执行');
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
    const options = flags(rest, ['--model', '--project', '--permission', '--requests', '--shell']);
    const turn = await exchange(
      client,
      id,
      input,
      options.get('--model'),
      json,
      undefined,
      options.get('--project'),
      options.get('--permission'),
      options.get('--requests'),
      undefined,
      undefined,
      options.get('--shell'),
    );
    if (json) console.log(JSON.stringify(turn));
    if (turn.status !== 'completed') process.exitCode = 1;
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
