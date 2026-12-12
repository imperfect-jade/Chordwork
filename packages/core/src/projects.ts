import type { Chat, CreateProject, Discussion, ModelInfo, Project } from '@chordwork/contracts';
import { ChatError } from './error.js';

export type { Project };
export interface ProjectRecord extends Omit<Project, 'status'> {
  identity: string;
  request: CreateProject;
}
export interface ProjectFolders {
  bind(
    root: string,
    create: boolean,
    reserved: readonly ProjectRecord[],
  ): Pick<ProjectRecord, 'root' | 'identity' | 'host'>;
  status(project: ProjectRecord): Project['status'];
}
export interface ProjectStore {
  projects(): ProjectRecord[];
  findProject(id: string): ProjectRecord | undefined;
  findChat(id: string): Chat | undefined;
  register(project: ProjectRecord | undefined, chat: Chat | undefined): void;
  addDiscussion(chat: Chat): void;
}

export class Projects {
  constructor(
    private store: ProjectStore,
    private folders: ProjectFolders,
    private changed: (chat?: Chat) => void,
  ) {}

  private view(record: ProjectRecord): Project {
    const { id, name, root, host, created } = record;
    return { id, name, root, host, created, status: this.folders.status(record) };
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
    if (!this.store.findProject(id)) throw new ChatError(404, '找不到项目');
  }

  create(input: CreateProject) {
    const existing = this.store.findProject(input.id);
    if (existing) {
      const r = existing.request;
      if (
        r.name !== input.name ||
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
    const duplicate = registered.find(
      (p) => p.host === folder.host && (p.root === folder.root || p.identity === folder.identity),
    );
    if (duplicate)
      throw new ChatError(409, `该文件夹已绑定项目「${duplicate.name}」，请直接打开该项目`);
    const project: ProjectRecord = {
      id: input.id,
      name: input.name,
      ...folder,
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
