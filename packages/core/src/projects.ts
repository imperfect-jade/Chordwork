import type {
  ApprovalChange,
  Chat,
  CreateProject,
  Discussion,
  ModelInfo,
  PermissionChange,
  Project,
  RebindTarget,
  ShellChange,
  TaskChange,
} from '@chordwork/contracts';
import { ChatError } from './error.js';

export type { Project };
export interface ProjectRecord
  extends Omit<Project, 'status' | 'bindingVersion' | 'fileHistoryFrom'> {
  identity: string;
  bindingVersion?: number;
  fileHistoryFrom?: number;
  request: CreateProject;
}
type FolderBinding = Pick<ProjectRecord, 'root' | 'identity' | 'host'>;

export function requireProjectBinding(project: ProjectRecord, bindingVersion = 0) {
  if ((project.bindingVersion ?? 0) !== bindingVersion)
    throw new ChatError(409, '项目工作文件夹已更新，请刷新并核对路径');
}

export interface ProjectFolders {
  bind(root: string, create: boolean, reserved: readonly ProjectRecord[]): FolderBinding;
  status(project: FolderBinding): Project['status'];
}
export interface ProjectStore {
  projects(): ProjectRecord[];
  findProject(id: string): ProjectRecord | undefined;
  findChat(id: string): Chat | undefined;
  register(project: ProjectRecord | undefined, chat: Chat | undefined): void;
  addDiscussion(chat: Chat): void;
  updateProject(project: ProjectRecord): void;
  rebindProject(project: ProjectRecord, reset: boolean): void;
  updateChat(chat: Chat): void;
  list(): Chat[];
}

export class Projects {
  constructor(
    private store: ProjectStore,
    private folders: ProjectFolders,
    private changed: (chat?: Chat) => void,
  ) {}

  private view(record: ProjectRecord): Project {
    const { id, name, root, host, created } = record;
    return {
      id,
      name,
      root,
      host,
      created,
      bindingVersion: record.bindingVersion ?? 0,
      fileHistoryFrom: record.fileHistoryFrom ?? 0,
      defaultApproval: record.defaultApproval,
      sandboxRequired: record.sandboxRequired,
      defaultPermission: record.defaultPermission ?? 'none',
      status: this.folders.status(record),
    };
  }

  list() {
    return this.store.projects().map((p) => this.view(p));
  }

  private source(id: string) {
    const chat = this.store.findChat(id);
    if (!chat) throw new ChatError(404, '找不到对话');
    return chat;
  }

  private requireProject(id: string) {
    const project = this.store.findProject(id);
    if (!project) throw new ChatError(404, '找不到项目');
    return project;
  }

  inspectRebind(input: RebindTarget) {
    const project = this.requireProject(input.projectId);
    requireProjectBinding(project, input.bindingVersion);
    const others = this.store.projects().filter((record) => record.id !== project.id);
    const folder = this.folders.bind(input.root, false, others);
    this.requireUnusedFolder(folder, others);
    const sameDirectory = folder.host === project.host && folder.identity === project.identity;
    if (sameDirectory && folder.root === project.root)
      throw new ChatError(409, '该目录已绑定到当前项目');
    return { project, folder, sameDirectory };
  }

  rebind({ project, folder, sameDirectory }: ReturnType<Projects['inspectRebind']>) {
    if (this.store.list().some((chat) => chat.projectId === project.id && chat.running))
      throw new ChatError(409, '有项目对话正在运行，请先停止或等待完成');
    const bindingVersion = (project.bindingVersion ?? 0) + 1;
    const next: ProjectRecord = {
      ...project,
      ...folder,
      bindingVersion,
      ...(sameDirectory
        ? {}
        : {
            fileHistoryFrom: bindingVersion,
            defaultPermission: 'none',
            defaultApproval: undefined,
          }),
    };
    this.store.rebindProject(next, !sameDirectory);
    this.changed();
    return this.view(next);
  }

  private requireUnusedFolder(folder: FolderBinding, registered: readonly ProjectRecord[]) {
    const duplicate = registered.find(
      (p) => p.host === folder.host && (p.root === folder.root || p.identity === folder.identity),
    );
    if (duplicate)
      throw new ChatError(409, `该文件夹已绑定项目「${duplicate.name}」，请直接打开该项目`);
  }

  setApproval(change: ApprovalChange) {
    const chat = 'chatId' in change ? this.source(change.chatId) : undefined;
    const projectId = 'projectId' in change ? change.projectId : chat?.projectId;
    if (!projectId || chat?.workflow) throw new ChatError(400, '仅普通项目对话可设置审批');
    const project = this.requireProject(projectId);
    requireProjectBinding(project, change.bindingVersion);
    if (
      chat
        ? chat.running
        : this.store
            .list()
            .some((c) => c.projectId === projectId && c.running && !c.approval && !c.workflow)
    )
      throw new ChatError(409, '请先停止相关对话或等待完成');
    const mode = change.mode === 'inherit' ? project.defaultApproval : change.mode;
    if (mode === 'full' && project.sandboxRequired)
      throw new ChatError(403, '此项目强制使用离线沙箱，不能开启完全访问');
    if (
      mode === 'full' &&
      (!change.confirmFull || (chat?.permission ?? project.defaultPermission) !== 'workspace-write')
    )
      throw new ChatError(400, '完全访问需要工作区可写并明确确认宿主文件和联网风险');
    if (chat)
      this.store.updateChat({
        ...chat,
        approval: change.mode === 'inherit' ? undefined : change.mode,
      });
    else if (change.mode !== 'inherit')
      this.store.updateProject({ ...project, defaultApproval: change.mode });
    this.changed();
  }
  setTask(input: TaskChange) {
    const chat = this.source(input.chatId);
    if (!chat.projectId || chat.workflow) throw new ChatError(400, '任务仅适用于普通项目对话');
    requireProjectBinding(this.requireProject(chat.projectId), input.bindingVersion);
    if (
      chat.running ||
      chat.version !== input.version ||
      (chat.taskRevision ?? 0) !== input.revision
    )
      throw new ChatError(409, '对话运行中或任务已更新，请重新打开后核对');
    this.store.updateChat({
      ...chat,
      task: input.task ?? undefined,
      taskRevision: input.revision + 1,
      reviewedThrough: input.reviewed ? chat.version : chat.reviewedThrough,
    });
    this.changed();
  }

  setShell({ chatId, mode }: ShellChange) {
    const chat = this.source(chatId);
    if (!chat.projectId || chat.workflow) throw new ChatError(400, '仅普通项目对话可选择 Shell');
    if (chat.running) throw new ChatError(409, '请先停止当前对话或等待完成');
    this.store.updateChat({ ...chat, shellPreference: mode });
    this.changed();
  }

  setPermission(change: PermissionChange) {
    if ('projectId' in change) {
      const project = this.requireProject(change.projectId);
      requireProjectBinding(project, change.bindingVersion);
      if (
        this.store
          .list()
          .some((c) => c.projectId === project.id && !c.workflow && !c.permission && c.running)
      )
        throw new ChatError(409, '有跟随项目权限的对话正在运行，请先停止或等待完成');
      this.store.updateProject({ ...project, defaultPermission: change.mode });
    } else {
      const chat = this.source(change.chatId);
      if (!chat.projectId || chat.workflow)
        throw new ChatError(400, '仅普通项目对话可设置文件权限');
      requireProjectBinding(this.requireProject(chat.projectId), change.bindingVersion);
      if (chat.running) throw new ChatError(409, '请先停止当前对话或等待完成');
      this.store.updateChat({
        ...chat,
        permission: change.mode === 'inherit' ? undefined : change.mode,
      });
    }
    this.changed();
  }

  create(input: CreateProject) {
    const existing = this.store.findProject(input.id);
    if (existing) {
      const r = existing.request;
      if (
        r.name !== input.name ||
        r.defaultPermission !== input.defaultPermission ||
        r.sandboxRequired !== input.sandboxRequired ||
        r.root !== input.root ||
        r.createFolder !== input.createFolder ||
        r.chatId !== input.chatId
      )
        throw new ChatError(409, '项目编号已使用');
      return this.view(existing);
    }
    const source = input.chatId ? this.source(input.chatId) : undefined;
    if (source?.projectId) throw new ChatError(409, '该对话已属于项目');
    const registered = this.store.projects();
    const folder = this.folders.bind(input.root, input.createFolder, registered);
    this.requireUnusedFolder(folder, registered);
    const project: ProjectRecord = {
      id: input.id,
      name: input.name,
      ...folder,
      defaultPermission: input.defaultPermission ?? 'workspace-write',
      sandboxRequired: input.sandboxRequired,
      created: Date.now(),
      request: input,
    };
    const chat = source ? { ...source, projectId: project.id } : undefined;
    this.store.register(project, chat);
    this.changed(chat);
    return this.view(project);
  }

  transfer(chatId: string, projectId: string) {
    const source = this.source(chatId);
    if (source.projectId === projectId) return source;
    if (source.projectId) throw new ChatError(409, '该对话已属于其他项目');
    this.requireProject(projectId);
    const chat = { ...source, projectId };
    this.store.register(undefined, chat);
    this.changed(chat);
    return chat;
  }

  discuss(input: Discussion, model: ModelInfo | undefined) {
    this.requireProject(input.projectId);
    const old = this.store.findChat(input.id);
    if (old) {
      if (
        old.workflow &&
        old.projectId === input.projectId &&
        old.title === input.name &&
        old.model.key === input.modelKey
      )
        return old;
      throw new ChatError(409, '会话编号已使用');
    }
    if (!model || model.key !== input.modelKey) throw new ChatError(409, '请选择可用的主模型');
    const chat: Chat = {
      id: input.id,
      projectId: input.projectId,
      model,
      title: input.name,
      version: 0,
      running: false,
      updated: Date.now(),
      workflow: { id: crypto.randomUUID(), stage: 'discussion' },
    };
    this.store.addDiscussion(chat);
    this.changed();
    return chat;
  }
}
