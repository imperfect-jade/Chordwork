import type { ChatClient, Permission, Project } from '@chordwork/client';

export async function changeApproval(
  client: ChatClient,
  scope: 'project' | 'chat',
  id: string,
  mode: string,
  confirmed: boolean,
) {
  if (mode !== 'ask' && mode !== 'review' && mode !== 'full' && mode !== 'inherit')
    throw new Error('请选择 ask、review、full 或 inherit');
  const projectId = scope === 'project' ? id : (await client.history(id)).chat.projectId;
  if (!projectId) throw new Error('请先选择项目对话');
  const project = await getProject(client, projectId);
  const full = mode === 'full' || (mode === 'inherit' && project.defaultApproval === 'full');
  if (full && !confirmed)
    throw new Error('完全访问可读写、删除任意账户文件并联网。确认后追加 --confirm-full');
  const options = {
    bindingVersion: project.bindingVersion,
    confirmFull: full ? (true as const) : undefined,
  };
  if (scope === 'chat') await client.setApproval({ chatId: id, mode, ...options });
  else if (mode !== 'inherit') await client.setApproval({ projectId: id, mode, ...options });
  else throw new Error('项目不能选择 inherit');
}
export function parsePermission(value: string): Permission {
  if (value === 'none' || value === 'read-only' || value === 'workspace-write') return value;
  throw new Error('请选择 none、read-only 或 workspace-write');
}
export async function chatPermission(
  client: ChatClient,
  chatId: string,
  value: string,
  bindingVersion?: number,
) {
  const mode = value === 'inherit' ? 'inherit' : parsePermission(value);
  if (bindingVersion === undefined) {
    const chat = (await client.index()).chats.find((c) => c.id === chatId);
    if (chat?.projectId) bindingVersion = (await getProject(client, chat.projectId)).bindingVersion;
  }
  await client.setPermission({ chatId, mode, bindingVersion });
  return { chatId, mode };
}

export function flags(args: string[], names: string[]) {
  const options = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (!flag || !names.includes(flag) || options.has(flag)) throw new Error('参数无效或重复');
    const value =
      flag === '--web-access' ||
      flag === '--create' ||
      flag === '--sandbox-required' ||
      flag === '--confirm-full'
        ? 'yes'
        : args[++i];
    if (!value || value.startsWith('--')) throw new Error(`请提供 ${flag} 的值`);
    options.set(flag, value);
  }
  return options;
}

export function describe(project: Project) {
  const status = { ready: '可访问', changed: '目录已变化', missing: '无法访问' };
  return `${project.id}  ${project.name} · ${project.host} · ${status[project.status]} · ${project.defaultPermission} · ${project.defaultApproval ?? 'ask'}${project.sandboxRequired ? ' · 强制离线沙箱' : ''}\n  ${project.root}`;
}

export async function getProject(client: ChatClient, id: string) {
  const project = (await client.projects()).find((p) => p.id === id);
  if (!project) throw new Error('找不到项目，请使用 projects 查看项目 ID');
  return project;
}

export async function discuss(
  client: ChatClient,
  projectId: string,
  name: string,
  selected?: string,
) {
  const { models } = await client.index();
  const modelKey = selected ?? (models.length === 1 ? models[0]?.key : undefined);
  if (!modelKey) throw new Error('请先选择主模型');
  return client.discuss({ id: crypto.randomUUID(), projectId, name, modelKey });
}

export async function projectCommand(client: ChatClient, args: string[], json: boolean) {
  const [action, first, second, ...rest] = args;
  const result = (data: unknown, text: string) => (json ? JSON.stringify(data) : text);
  if (!action) {
    const projects = await client.projects();
    return result(projects, projects.map(describe).join('\n') || '暂无项目');
  }
  if (action === 'show' && first && args.length === 2) {
    const project = await getProject(client, first);
    const chats = (await client.index()).chats.filter((c) => c.projectId === first);
    return result(
      { project, chats },
      [
        describe(project),
        ...chats.map(
          (c) =>
            `${c.id}  ${c.workflow ? '工作流 · 需求讨论' : '对话'} · ${c.title} · ${c.model.name}`,
        ),
      ].join('\n'),
    );
  }
  if (first && second) {
    if (action === 'permission' && !rest.length) {
      const mode = parsePermission(second);
      const { bindingVersion } = await getProject(client, first);
      await client.setPermission({ projectId: first, mode, bindingVersion });
      return result({ projectId: first, mode }, `项目默认权限 · ${mode}`);
    }
    if (action === 'add') {
      const opts = flags(rest, ['--create', '--sandbox-required', '--move', '--permission']);
      const project = await client.createProject({
        id: crypto.randomUUID(),
        name: first,
        root: second,
        defaultPermission: parsePermission(opts.get('--permission') ?? 'workspace-write'),
        createFolder: opts.has('--create'),
        sandboxRequired: opts.has('--sandbox-required') || undefined,
        chatId: opts.get('--move'),
      });
      return result(project, describe(project));
    }
    if (action === 'move' && !rest.length) {
      const chat = await client.transfer(first, second);
      return result(chat, `已转入项目 ${chat.projectId} · ${chat.title}`);
    }
    if (action === 'rebind') {
      const { bindingVersion } = await getProject(client, first);
      const target = { projectId: first, root: second, bindingVersion };
      const confirmation = flags(rest, ['--confirm']).get('--confirm');
      if (confirmation) {
        const project = await client.rebindProject(target, confirmation);
        return result(project, describe(project));
      }
      const preview = await client.previewRebind(target);
      return result(
        preview,
        [
          `原工作文件夹 · ${preview.previousRoot}`,
          `目标 · ${preview.host} · ${preview.root}`,
          preview.sameDirectory
            ? '同一目录，沿用权限、模型上下文和撤销记录。'
            : '保留历史，关闭文件访问，清除会话权限覆盖，并从新目录开始模型上下文。',
          `核对后在同一命令追加 --confirm ${preview.confirmation}`,
        ].join('\n'),
      );
    }
    if (action === 'discuss') {
      const chat = await discuss(client, first, second, flags(rest, ['--model']).get('--model'));
      return result(
        chat,
        `工作流 · 需求讨论 · ${chat.title}\n主会话 ${chat.id} · ${chat.model.name}`,
      );
    }
  }
  throw new Error('项目参数无效，请使用 --help 查看命令');
}
