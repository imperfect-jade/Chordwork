import { createInterface } from 'node:readline/promises';
import { stripVTControlCharacters } from 'node:util';
import type { ChatClient, ChatIndex, History, Project, Turn } from '@chordwork/client';
import { fileCommand, fileSummary, selectFiles, sendOptions } from './files.js';
import {
  chatPermission,
  describe,
  discuss,
  getProject,
  parsePermission,
  projectCommand,
} from './projects.js';

export function clean(text: string) {
  return Array.from(stripVTControlCharacters(text))
    .filter((c) => c === '\n' || c === '\t' || (c >= ' ' && (c < '\x7f' || c > '\x9f')))
    .join('');
}
export function printHistory(data: History) {
  console.log(clean(`${data.chat.model.name}  ·  ${data.chat.id}`));
  for (const turn of data.turns) {
    console.log(clean(`\n你  ${turn.input}\nPi  ${turn.answer}`));
    if (turn.files || turn.recoveries?.length) console.log(clean(fileSummary(turn)));
    if (turn.status !== 'completed') console.log(clean(turn.error ?? turn.status));
    if (turn.omitted) console.log(`本轮未传入较早的 ${turn.omitted} 轮对话`);
  }
}
export function printIndex(index: ChatIndex, command: 'list' | 'models') {
  if (command === 'list') {
    for (const c of index.chats) {
      const scope = c.projectId ? `${c.workflow ? '工作流讨论' : '项目'} ${c.projectId}` : '独立';
      console.log(
        clean(`${c.id}  ${c.running ? '●' : ' '} ${c.title} · ${c.model.name} · ${scope}`),
      );
    }
    if (!index.chats.length) console.log('暂无对话');
  } else {
    for (const m of index.models)
      console.log(clean(`${m.key}  ${m.name} · ${m.label ?? ''} · ${m.endpoint}`));
    if (!index.models.length) console.log('请在浏览器添加模型或配置服务环境变量');
  }
}

export async function exchange(
  client: ChatClient,
  id: string,
  input: string,
  key: string | undefined,
  json: boolean,
  signal?: AbortSignal,
  projectId?: string | null,
  access?: ReturnType<typeof sendOptions>['access'],
  preset?: string,
  requests?: string,
  shownMode?: string,
): Promise<Turn> {
  const index = await client.index();
  const chat = id === 'new' ? undefined : index.chats.find((c) => c.id === id);
  if (id !== 'new' && !chat) throw new Error('找不到对话');
  if (chat && projectId !== undefined && projectId !== (chat.projectId ?? null))
    throw new Error('项目与对话归属不一致，请重新打开对话');
  const modelKey =
    key ?? chat?.model.key ?? (index.models.length === 1 ? index.models[0]?.key : undefined);
  if (!modelKey || !index.models.some((m) => m.key === modelKey))
    throw new Error('请先使用 models 查看可用连接，选择模型或恢复原连接');
  const chatId = chat?.id ?? crypto.randomUUID();
  const project = chat?.projectId ?? projectId ?? undefined;
  if (access && chat?.workflow) throw new Error('工作流讨论不支持文件授权');
  if (preset && (chat || !project))
    throw new Error('--permission 仅用于新项目会话，已有会话请用 permission 命令');
  const initialPermission = preset ? parsePermission(preset) : undefined;
  const permission =
    project && !chat?.workflow
      ? (initialPermission ??
        chat?.permission ??
        (await getProject(client, project)).defaultPermission)
      : undefined;
  if (shownMode && shownMode !== permission)
    throw new Error('权限已从其他入口变更，请用 /history 或 /project 刷新后发送');
  if (requests && (!permission || permission === 'none')) throw new Error('请先开启项目文件权限');
  const message = {
    id: crypto.randomUUID(),
    chatId,
    input,
    modelKey,
    projectId: project,
    permission,
    initialPermission,
    files: access
      ? await selectFiles(client, project, access)
      : requests
        ? {
            entries: [],
            directory: { path: '', editable: permission === 'workspace-write' },
            maxRequests: Number(requests),
          }
        : undefined,
    version: chat?.version ?? 0,
  };
  let printed = '';
  const stop = () => {
    void client.cancel(chatId, message.id).catch(() => {});
  };
  try {
    for await (const event of client.events(AbortSignal.timeout(150000))) {
      if (event.type === 'ready') {
        if (signal?.aborted) throw new Error('已取消');
        await client.send(message);
        if (signal?.aborted) stop();
        signal?.addEventListener('abort', stop, { once: true });
        if (!json) {
          if (!chat) console.error(`对话  ${chatId}`);
          process.stdout.write('Pi  ');
        }
      }
      if (event.type !== 'turn' || event.turn.id !== message.id) continue;
      const { turn } = event;
      if (!json) {
        const answer = clean(turn.answer);
        process.stdout.write(
          answer.startsWith(printed) ? answer.slice(printed.length) : `\n${answer}`,
        );
        printed = answer;
      }
      if (turn.status !== 'running') {
        if (!json) {
          console.log();
          if (turn.files) console.log(clean(fileSummary(turn)));
          if (turn.omitted) console.error(`本轮未传入较早的 ${turn.omitted} 轮对话`);
          if (turn.status !== 'completed') console.error(clean(turn.error ?? turn.status));
        }
        return turn;
      }
    }
    throw new Error('连接中断，请使用 history 查看结果');
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}

export async function interactive(client: ChatClient, initial: string) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let id = initial;
  let selected: string | undefined;
  let project: Project | undefined;
  let workflow = '';
  let override: string | undefined;
  let pendingFiles: ReturnType<typeof sendOptions>['access'];
  async function openChat(chatId: string) {
    const data = await client.history(chatId);
    project = data.chat.projectId ? await getProject(client, data.chat.projectId) : undefined;
    id = data.chat.id;
    workflow = data.chat.workflow ? data.chat.title : '';
    selected = data.chat.model.key;
    override = data.chat.permission;
    printHistory(data);
  }
  let active: AbortController | undefined;
  rl.on('SIGINT', () => {
    if (active) active.abort();
    else rl.close();
  });
  try {
    console.log(
      'Chordwork · /new  /list  /open ID  /services  /models  /model ID  /history  /exit  · Ctrl+C 停止回复',
    );
    console.log('/permission inherit|none|read-only|workspace-write  /project-permission 模式');
    console.log('/projects  /project 项目ID  /move 项目ID  /workflow 名称');
    console.log('本地查看  /files [目录]  /read 路径  /find 关键词');
    console.log('文件恢复  /undo-turn 回合ID  /restore 回合ID  · 预览后可追加 --confirm 确认码');
    console.log(
      '仅下一条消息  /explore 次数 目录  /edit-dir 次数 目录  /nofiles 清除授权 · . 表示项目根目录',
    );
    if (id !== 'new') await openChat(id);
    else printIndex(await client.index(), 'models');
    for (;;) {
      const folder = pendingFiles?.directory;
      const scope = folder
        ? `${folder.editable ? '可写' : '只读'} ${folder.path || '.'} · 最多 ${pendingFiles?.maxRequests} 次`
        : '';
      const label = [
        project?.name ?? '独立对话',
        workflow,
        scope || (project && !workflow ? (override ?? project.defaultPermission) : ''),
        '你',
      ]
        .filter(Boolean)
        .join(' › ');
      const line = (await rl.question(clean(`\n${label}  `)).catch(() => '/exit')).trim();
      if (!line) continue;
      if (line === '/exit') break;
      try {
        if (/^\/(new|project|move|workflow|model|open|explore|edit-dir|nofiles)(\s|$)/u.test(line))
          pendingFiles = undefined;

        if (/^\/(permission|project-permission)(\s|$)/u.test(line)) {
          if (!project || workflow) throw new Error('请先进入普通项目对话');
          const [cmd, value] = line.split(/\s+/u);
          if (!value) {
            console.log(`项目 · ${project.defaultPermission}  对话 · ${override ?? 'inherit'}`);
            continue;
          }
          if (cmd === '/project-permission') {
            await client.setPermission({ projectId: project.id, mode: parsePermission(value) });
            project = await getProject(client, project.id);
          } else {
            const next = value === 'inherit' ? undefined : parsePermission(value);
            if (id !== 'new') await chatPermission(client, id, value);
            override = next;
          }
          pendingFiles = undefined;
        } else if (line === '/nofiles') console.log('已清除本轮范围限制，使用会话权限');
        else if (/^\/(explore|edit-dir)(\s|$)/u.test(line)) {
          if (!project || workflow) throw new Error('请先进入普通项目对话');
          const args = /^\/(explore|edit-dir)\s+(\d+)\s+(.+)$/u.exec(line);
          if (!args?.[2] || !args[3]) throw new Error('用法 /explore 10 src 或 /edit-dir 10 .');
          pendingFiles = sendOptions([`--${args[1]}`, args[3], '--requests', args[2]]).access;
          console.log(
            '下一次发送允许模型读取该目录及子目录，包括隐藏文件和忽略项，可能多次计费。/nofiles 可取消。',
          );
        } else if (line === '/services' || line === '/services --refresh') {
          const { showResources } = await import('./services.js');
          await showResources(client, line.endsWith('--refresh'));
        } else if (/^\/(undo-turn|restore)(\s|$)/u.test(line)) {
          if (id === 'new' || !project || workflow) throw new Error('请先进入普通项目对话');
          const [command, turn, ...options] = line.slice(1).split(/\s+/u);
          if (!command || !turn) throw new Error('请提供回合 ID，可用 /history 查看');
          console.log(clean(await fileCommand(client, [command, id, turn, ...options], false)));
        } else if (/^\/(files|read|find)(\s|$)/u.test(line)) {
          if (!project) throw new Error('请使用 /project 选择项目');
          const command = line.split(/\s/u)[0];
          const value = line.slice(command?.length).trim();
          if (!value && command !== '/files') throw new Error('请提供文件路径或搜索关键词');
          const args =
            command === '/find'
              ? ['search', project.id, 'text', value]
              : [command === '/files' ? 'list' : 'read', project.id, value];
          console.log(clean(await fileCommand(client, args, false)));
        } else if (line === '/projects') {
          console.log(clean(await projectCommand(client, [], false)));
        } else if (line.startsWith('/project ')) {
          const target = await getProject(client, line.slice(9).trim());
          const index = await client.index();
          project = target;
          override = undefined;
          workflow = '';
          selected = undefined;
          id = 'new';
          console.log(clean(describe(target)));
          printIndex(
            { ...index, chats: index.chats.filter((c) => c.projectId === target.id) },
            'list',
          );
        } else if (line.startsWith('/move ')) {
          if (id === 'new' || project) throw new Error('请先打开一段独立对话');
          const target = await getProject(client, line.slice(6).trim());
          await client.transfer(id, target.id);
          project = target;
          override = undefined;
          console.log(clean(`已转入 ${target.name}`));
        } else if (line.startsWith('/workflow ')) {
          if (!project) throw new Error('请使用 /project 选择项目');
          const chat = await discuss(client, project.id, line.slice(10).trim(), selected);
          await openChat(chat.id);
          console.log('已创建工作流，当前仅讨论需求');
        } else if (line === '/new') {
          id = 'new';
          project = undefined;
          override = undefined;
          workflow = '';
          selected = undefined;
          console.log('新对话');
        } else if (line === '/list' || line === '/models')
          printIndex(await client.index(), line === '/list' ? 'list' : 'models');
        else if (line.startsWith('/model ')) {
          const model = (await client.index()).models.find((m) => m.key === line.slice(7).trim());
          if (!model) throw new Error('连接 ID 无效');
          selected = model.key;
          override = undefined;
          workflow = '';
          id = 'new';
          console.log(clean(`新对话 · ${model.name}`));
        } else if (line.startsWith('/open ') || line === '/history') {
          await openChat(line === '/history' ? id : line.slice(6).trim());
        } else if (/^\/(projects?|move|workflow|open|model)(\s|$)/u.test(line)) {
          throw new Error('请检查命令参数');
        } else {
          active = new AbortController();
          const access = pendingFiles;
          pendingFiles = undefined;
          const turn = await exchange(
            client,
            id,
            line,
            selected,
            false,
            active.signal,
            project?.id ?? null,
            access,
            id === 'new' ? override : undefined,
            undefined,
            project && !workflow ? (override ?? project.defaultPermission) : undefined,
          );
          id = turn.chatId;
        }
      } catch (error) {
        console.error(clean(String(error)));
      } finally {
        active = undefined;
      }
    }
  } finally {
    rl.close();
  }
}
