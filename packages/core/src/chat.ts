import type { Chat, ChatEvent, History, ModelInfo, SendInput, Turn } from '@chordwork/contracts';
import { ChatError } from './error.js';
import { type FileTask, prepareFiles } from './files.js';
import { type ProjectRecord, requireProjectBinding } from './projects.js';
import type { AgentSession } from './runtime.js';
import type { FileEdit, ProjectSource } from './workspace.js';

export type { Chat, History, Turn };

export interface ConversationStore {
  findProject(id: string): ProjectRecord | undefined;
  list(): Chat[];
  history(id: string): History | undefined;
  findTurn(id: string): Turn | undefined;
  save(chat: Chat, turn: Turn, edit?: FileEdit): void;
}

type Open = (
  key: string,
  history: Turn[],
  discussion: boolean,
  task?: FileTask,
) => Promise<AgentSession>;
interface Job {
  chat: Chat;
  turn: Turn;
  session?: AgentSession;
  flush?: ReturnType<typeof setTimeout>;
  stopped?: 'cancelled' | 'timeout';
  done?: Promise<void>;
}

function selectContext(turns: Turn[], contextStart = 0) {
  const completed = turns.slice(contextStart).filter((t) => t.status === 'completed');
  let remaining = 16000;
  let start = completed.length;
  while (start > 0) {
    const t = completed[start - 1];
    if (!t) break;
    remaining -= t.input.length + t.answer.length + 32;
    if (remaining < 0) break;
    start--;
  }
  return {
    history: completed.slice(start),
    omitted:
      start + turns.slice(0, contextStart).filter((turn) => turn.status === 'completed').length,
  };
}

const reasons = {
  provider: '模型请求失败，请检查连接、密钥和额度',
  budget: '已达到本轮请求上限',
  truncated: '回复达到输出上限',
  compaction: '上下文压缩未完成',
};

export class Conversations {
  private jobs = new Map<string, Job>();
  private closing = false;

  constructor(
    private store: ConversationStore,
    private open: Open,
    private emit: (event: ChatEvent) => void,
    private source?: (projectId: string) => ProjectSource,
  ) {}

  // An in-flight turn keeps its original runtime. Its next snapshot must keep the new owner.
  assigned(chatId: string, projectId: string) {
    const job = this.jobs.get(chatId);
    if (job) job.chat.projectId = projectId;
  }

  send(input: SendInput, model: ModelInfo | undefined): Turn {
    if (this.closing) throw new ChatError(503, '服务正在关闭');
    const { chatId, id, version, modelKey } = input;
    const previous = this.store.findTurn(id);
    const saved = this.store.history(chatId);
    if (previous) {
      if (
        previous.chatId !== chatId ||
        previous.input !== input.input ||
        previous.maxRequests !== input.maxRequests ||
        previous.permission !== input.permission ||
        previous.initialPermission !== input.initialPermission ||
        saved?.chat.model.key !== modelKey ||
        saved.turns[version]?.id !== id
      )
        throw new ChatError(409, '消息编号已被使用');
      return previous;
    }
    if (saved && saved.chat.projectId !== input.projectId)
      throw new ChatError(409, '对话归属已更新，请刷新后再发送');
    const project = input.projectId ? this.store.findProject(input.projectId) : undefined;
    if (input.projectId && !project) throw new ChatError(404, '找不到项目');
    if (project) requireProjectBinding(project, input.bindingVersion);
    if (!model || model.key !== modelKey) throw new ChatError(409, '请先配置这段对话的原模型连接');
    if (saved?.chat.running || this.jobs.has(chatId))
      throw new ChatError(409, '本对话正在生成回复');
    if ((saved?.chat.version ?? 0) !== version || (saved && saved.chat.model.key !== modelKey))
      throw new ChatError(409, '对话已更新，请刷新后再发送');
    if (input.initialPermission && (saved || !input.permission))
      throw new ChatError(400, '仅新对话可指定初始权限');
    const permission = saved?.chat.permission ?? input.initialPermission;
    if (input.permission) {
      if (!project || saved?.chat.workflow)
        throw new ChatError(400, '请在普通项目对话中确认当前工作区权限');
      if (input.permission !== (permission ?? project.defaultPermission))
        throw new ChatError(409, '权限已变化，请刷新并核对后发送');
    }
    const useFiles = !!input.permission && input.permission !== 'none';
    if (!useFiles && input.maxRequests !== undefined)
      throw new ChatError(400, '请先开启项目文件权限');
    const { history, omitted } = selectContext(saved?.turns ?? [], saved?.chat.contextStart);
    const created = Date.now();
    const chat: Chat = {
      id: chatId,
      projectId: input.projectId,
      workflow: saved?.chat.workflow,
      permission,
      contextStart: saved?.chat.contextStart,
      title:
        saved?.chat.title ?? Array.from(input.input.replace(/\s+/gu, ' ')).slice(0, 36).join(''),
      model,
      updated: created,
      version: version + 1,
      running: true,
    };
    const turn: Turn = {
      id,
      chatId,
      created,
      bindingVersion: project?.bindingVersion,
      omitted,
      input: input.input,
      permission: input.permission,
      initialPermission: input.initialPermission,
      maxRequests: input.maxRequests,
      answer: '',
      status: 'running',
      error: null,
      usage: null,
    };
    const job: Job = { chat, turn };
    let task: FileTask | undefined;
    if (useFiles) {
      if (!this.source || !project) throw new ChatError(400, '无法打开项目文件');
      turn.changes = [];
      const workspace = prepareFiles(
        this.source(project.id),
        input.permission === 'workspace-write',
        id,
        (changes, edit) => {
          turn.changes = changes;
          this.store.save(chat, turn, edit);
        },
      );
      task = { workspace, maxRequests: input.maxRequests ?? 10 };
    }
    this.store.save(chat, turn);
    this.jobs.set(chatId, job);
    this.emit({ type: 'turn', chat, turn });
    job.done = this.execute(job, history, task);
    return turn;
  }

  private publish(job: Job) {
    this.store.save(job.chat, job.turn);
    this.emit({ type: 'turn', chat: job.chat, turn: job.turn });
  }

  private async execute(job: Job, history: Turn[], task?: FileTask) {
    const { chat, turn } = job;
    const timer = setTimeout(() => this.stop(job, 'timeout'), 120000);
    try {
      job.session = await this.open(chat.model.key, history, !!chat.workflow, task);
      if (job.stopped) return;
      const result = await job.session.run(turn.input, (event) => {
        if (job.stopped) return;
        if (event.type === 'text') turn.answer += event.delta;
        else if (event.type === 'usage') {
          const { input, output, cacheRead, cacheWrite } = event;
          turn.usage = {
            input: input + (turn.usage?.input ?? 0),
            output: output + (turn.usage?.output ?? 0),
            cacheRead: cacheRead + (turn.usage?.cacheRead ?? 0),
            cacheWrite: cacheWrite + (turn.usage?.cacheWrite ?? 0),
          };
        } else if (event.type === 'tool' && event.state !== 'started') {
          turn.tools ??= [];
          turn.tools.push({ action: event.action, state: event.state, file: event.file });
        } else return;
        if (!job.flush)
          job.flush = setTimeout(() => {
            delete job.flush;
            try {
              this.publish(job);
            } catch {
              this.stop(job, 'cancelled');
            }
          }, 60);
      });
      turn.status = result.status;
      if (result.status === 'completed') turn.answer = result.text;

      if (result.status === 'failed') turn.error = reasons[result.reason];
    } catch {
      turn.status = 'failed';
      turn.error = reasons.provider;
    } finally {
      clearTimeout(timer);
      clearTimeout(job.flush);
      if (job.stopped) {
        turn.status = job.stopped === 'timeout' ? 'failed' : 'cancelled';
        turn.error = job.stopped === 'timeout' ? '模型响应超时' : null;
      }
      chat.running = false;
      chat.updated = Date.now();
      this.jobs.delete(chat.id);
      this.publish(job);
      await job.session?.close();
    }
  }

  private stop(job: Job, reason: 'timeout' | 'cancelled') {
    if (job.stopped) return;
    job.stopped = reason;
    void job.session?.cancel();
  }

  async cancel(chatId: string, id: string) {
    const job = this.jobs.get(chatId);
    if (job?.turn.id === id) {
      this.stop(job, 'cancelled');
      await job.done;
    }
    const turn = this.store.findTurn(id);
    if (!turn || turn.chatId !== chatId) throw new ChatError(404, '找不到此回合');
    return turn;
  }

  async close() {
    this.closing = true;
    await Promise.all(
      [...this.jobs.values()].map((job) => {
        this.stop(job, 'cancelled');
        return job.done;
      }),
    );
  }
}
