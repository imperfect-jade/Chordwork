import type {
  Chat,
  ChatEvent,
  CommandControl,
  CommandDecision,
  CommandRecord,
  History,
  ModelInfo,
  QuestionReply,
  Questions,
  QuotaDecision,
  QuotaLine,
  SendInput,
  Turn,
} from '@chordwork/contracts';
import {
  adjustQuota,
  blocked,
  effectiveLimit,
  type LimitBook,
  matchesModelBinding,
  resolveLimit,
  type TaskQuery,
  type TaskSummaryRecord,
  taskCommandSchema,
  taskVisibleAt,
} from '@chordwork/contracts';
import { applyCommandEvent, type CommandEvent, type CommandRef } from './command-events.js';
import { commandApproval } from './command-policy.js';
import { CommandProcesses } from './command-processes.js';
import { ChatError, ProjectRulesError } from './error.js';
import { type FileTask, prepareFiles, prepareReview } from './files.js';
import { type FeedbackBatch, LoopMonitor } from './loops.js';
import { matchesProjectBinding, type ProjectRecord, requireProjectBinding } from './projects.js';
import { ruleScope } from './rules.js';
import type {
  AgentSession,
  ContextCheckpoint,
  ContextTurn,
  SessionOptions,
  ToolTrace,
  TraceSink,
} from './runtime.js';
import { RequestBudget, type RuntimeEvent } from './runtime.js';
import { taskTools } from './tasks.js';
import {
  type CommandOptions,
  type CommandRequest,
  type FileEdit,
  type PreparedCommand,
  type ProjectAccess,
  workspacePermissions,
} from './workspace.js';

export type { Chat, History, Turn };

export interface SavedContext extends ContextCheckpoint {
  contextStart: number;
  workspaceAccess: boolean;
  rulesVersion?: string;
  taskRevision?: number;
}

export interface ConversationStore {
  memory?: import('./memory.js').Personalization;
  knowledge?(
    p: ProjectRecord,
    files: import('./workspace.js').ProjectSource,
    turn: Turn,
    check: () => void,
  ): import('./workspace.js').KnowledgeTools;
  webEnabled(): boolean;
  hasWebGrant(chat: string, project: string, binding: number): boolean;
  grantWeb(chat: string, project: string, binding: number): void;
  revokeWeb(chat: string): void;
  setWebEnabled(enabled: boolean): void;
  traces?: { begin(turn: string): { write: TraceSink; finish(ended: number): void } | undefined };
  capture(chatId: string, version: string, bytes: Uint8Array): void;
  findProject(id: string): ProjectRecord | undefined;
  limits(): LimitBook;
  list(): Chat[];
  findChat(id: string): Chat | undefined;
  taskCandidates(chatId: string): Iterable<{
    turn: TaskSummaryRecord['turn'];
    binding?: number | undefined;
    outputSize: number;
    command: Omit<CommandRecord, 'output'>;
  }>;
  history(id: string): History | undefined;
  findTurn(id: string): Turn | undefined;
  recordCommandEvent(ref: CommandRef, event: CommandEvent): boolean;
  edit(turnId: string, path: string): Pick<FileEdit, 'before' | 'after'> | undefined;
  context(id: string): SavedContext | undefined;
  save(chat: Chat, turn: Turn, edits?: FileEdit[], context?: SavedContext, prior?: Turn): void;
}

type Open = (
  key: string,
  history: ContextTurn[],
  discussion: boolean,
  task: FileTask | undefined,
  context: {
    budget: RequestBudget;
    feedback: SessionOptions['feedback'];
    canRun: () => boolean;
    billing: ModelInfo['billing'];
    memory?: SessionOptions['memory'];
    sequence: number;
    checkpoint: ContextCheckpoint | undefined;
    skillBody?: string | undefined;
    ask?: SessionOptions['ask'];
    webAccess?: SessionOptions['webAccess'];
  },
) => Promise<AgentSession>;
interface Reviewer {
  model: ModelInfo;
  run(
    action: {
      execution: 'workspace-write' | 'escalated';
      goal: string;
      command: string;
      shell: string;
      cwd: string;
      justification: string;
      timeout: number | null;
      timeoutSource: CommandRecord['timeoutSource'];
      taskRemainingMs: number | undefined;
      denied: string[];
    },
    budget: RequestBudget,
    signal: AbortSignal,
    emit: (event: RuntimeEvent) => void,
  ): Promise<{ decision: 'ask' | 'allow' | 'deny'; reason: string }>;
}
interface Job {
  budget: RequestBudget;
  reviewStop?: AbortController;
  sandboxRequired?: boolean | undefined;
  probe?: AbortController;
  prepareShell?(): Promise<void>;
  chat: Chat;
  turn: Turn;
  session?: AgentSession;
  flush?: ReturnType<typeof setTimeout>;
  idle?: ReturnType<typeof setTimeout>;
  started?: number;
  deadline?: ReturnType<typeof setTimeout>;
  monitor: LoopMonitor;
  notice?: string;
  waiting?: AbortController;
  stopped?: 'loop' | 'cancelled' | 'timeout' | 'duration' | 'reply-timeout';
  done?: Promise<void>;
  commandActive?: boolean;
  backgroundCommands?: boolean;
  commandLimit: ReturnType<typeof resolveLimit<'commandSeconds'>>;
  web?: AbortController;
  webMode?: Turn['approvalMode'];
  trace?: TraceSink;
  activeTools?: Map<number, ToolTrace>;
  question?: {
    id: string;
    busy: boolean;
    resolve: (response: QuestionReply['response']) => void;
    reject: () => void;
    steer: (message: string) => Promise<void>;
  };
  approval?: { id: string; resolve: (allow: boolean) => void };
}

type Quota = NonNullable<Turn['quota']>;
function quotaLines(turn: Turn, compression: boolean) {
  const lines: QuotaLine[] = [
    {
      kind: 'requests',
      limit: turn.maxRequests ?? null,
      used: turn.requests ?? 0,
      reserved: 0,
      required: compression ? 2 : 1,
    },
    {
      kind: 'seconds',
      limit: turn.seconds ? turn.seconds * 1000 : null,
      used: turn.executedMs ?? 0,
      reserved: 0,
      required: 1,
    },
  ];
  if (turn.amountLimit)
    lines.push({
      kind: 'amount',
      currency: turn.amountLimit.currency,
      limit: turn.amountLimit.nano,
      used: 0,
      reserved: 0,
      required: 1,
    });
  return lines;
}
function stopQuota(turn: Turn, compression: boolean) {
  const lines = quotaLines(turn, compression);
  if (lines.some(blocked)) turn.quota = { offer: crypto.randomUUID(), lines, log: [] };
}

function handoff(turn: Turn, waiting = false, reason?: string) {
  const steps = turn.taskUpdates?.at(-1)?.steps ?? [];
  const done = steps.filter((s) => s.state === 'done').map((s) => s.text);
  const pending = steps
    .filter((s) => s.state !== 'done' && s.state !== 'cancelled')
    .map((s) => s.text);
  const changed = (turn.changes ?? []).filter((c) => !c.applied.undone).map((c) => c.path);
  const commands = turn.commands ?? [];
  const completed = commands.filter((c) => c.state === 'completed' && c.exitCode === 0).length;
  const tools = turn.tools?.filter((t) => t.state === 'completed').length ?? 0;
  const q = turn.questions?.at(-1);
  const minutes =
    q?.deadline !== undefined && q.askedAt !== undefined ? (q.deadline - q.askedAt) / 60000 : 5;
  return [
    waiting
      ? `等待回复已满 ${minutes} 分钟，本轮已暂停。`
      : (reason ?? '额度不足，已停止。仅列出已记录的进展，未验证的结果请先核实。'),
    done.length ? `已完成的步骤：${done.join('、')}` : '',
    changed.length ? `已保存的文件变更：${changed.join('、')}。请核对差异，保存不代表已验证。` : '',
    tools ? `已完成 ${tools} 次文件工具操作。` : '',
    commands.length
      ? `命令执行成功 ${completed} 项，其余 ${commands.length - completed} 项未确认成功，详见命令记录。`
      : '',
    !done.length && !changed.length && !commands.length && !tools
      ? turn.answer.trim()
        ? '已保留上方回复，尚无可核实的操作成果。'
        : '尚无可核实的操作成果。'
      : '',
    pending.length ? `尚未完成：${pending.join('、')}` : '',
    waiting ? `待确认：${q?.items.map((item) => item.title).join('；')}` : '',
    waiting ? '请在下一条消息中回答或追问。' : '如需继续，请在下一轮说明。',
    '接续前需核对当前文件和权限，不重复已完成或结果未知的操作。',
  ]
    .filter(Boolean)
    .join('\n');
}

function selectContext(
  turns: Turn[],
  contextStart: number,
  workspaceAccess: boolean,
  checkpoint: ContextCheckpoint | undefined,
) {
  const history: ContextTurn[] = [];
  let omitted = 0;
  turns.forEach((turn, index) => {
    if (turn.status !== 'completed' && turn.status !== 'paused' && !turn.handoff) return;
    const sequence = index + 1;
    if (
      sequence <= contextStart ||
      (!workspaceAccess && workspacePermissions(turn.permission).read)
    ) {
      omitted++;
    } else if (!checkpoint || sequence >= checkpoint.keepFrom) {
      let input = turn.input;
      let offset = 0;
      for (const q of turn.questions ?? []) {
        if (!q.response) continue;
        const answer = turn.status === 'failed' ? '' : turn.answer.slice(offset, q.offset);
        history.push({ input, answer: `${answer}\n${JSON.stringify(q.items)}`, sequence });
        input = 'message' in q.response ? q.response.message : JSON.stringify(q.response.answers);
        offset = q.offset;
      }
      const question = turn.questions?.at(-1);
      const tail =
        turn.status === 'paused' && question && !question.response
          ? [turn.answer.slice(offset), turn.handoff, JSON.stringify(question.items)].join('\n')
          : turn.status === 'failed' || (turn.status === 'paused' && turn.loop && turn.handoff)
            ? (turn.handoff ?? '')
            : turn.answer.slice(offset);
      history.push({ input, answer: tail, sequence });
    }
  });
  return { history, omitted };
}

const reasons = {
  provider: '模型请求失败，请检查连接、密钥和额度',
  budget: '已达到本轮请求上限',
  memory: '个性化设置已变化，请重新发送以使用最新设置',
  dependency: '所需项目知识缺失、已更新或来源不可用，请核对版本后继续',
  rules: '目录 AGENTS.md 安全检查未通过，未发送本次请求',
  'provider-context': '服务商拒绝了超出上下文限制的请求，请核对模型和端点的实际窗口。未自动重试。',
  'compression-budget': '当前请求额度不足以压缩历史并继续，请增加本轮请求额度或缩小输入。',
  context: '当前窗口容不下指令、规则、任务、工具及保留的历史，请缩小范围或换用更大窗口',
  truncated: '回复达到输出上限',
  compaction: '上下文压缩未完成',
};

function parseFrameReport(text: string): readonly number[] {
  const invalid = new ChatError(
    400,
    '帧时间报告须为包含 1 至 100000 个有限正数的 JSON 数组，单位毫秒',
  );
  let values: unknown;
  try {
    values = JSON.parse(text);
  } catch {
    throw invalid;
  }
  if (
    !Array.isArray(values) ||
    !values.length ||
    values.length > 100000 ||
    !values.every((v) => Number.isFinite(v) && v > 0)
  )
    throw invalid;
  return values;
}

function effectiveApproval(
  permission: Turn['permission'],
  mode: NonNullable<Turn['approvalMode']>,
) {
  return permission === 'workspace-write' || mode !== 'full' ? mode : 'ask';
}

export class Conversations {
  private jobs = new Map<string, Job>();
  private readonly processes = new CommandProcesses((ref, event) => {
    if (this.store.recordCommandEvent(ref, event))
      this.emit({ type: 'command-updated', chatId: ref.chatId, turnId: ref.turnId, id: ref.id });
  });
  private closing = false;

  constructor(
    private store: ConversationStore,
    private open: Open,
    private emit: (event: ChatEvent) => void,
    private access?: (project: ProjectRecord) => ProjectAccess,
    private reviewer?: (model: ModelInfo) => Reviewer | undefined,
  ) {}

  // An in-flight turn keeps its original runtime. Its next snapshot must keep the new owner.
  assigned(chatId: string, projectId: string) {
    const job = this.jobs.get(chatId);
    if (job) {
      job.web?.abort();
      job.chat.projectId = projectId;
    }
  }

  decideQuota(
    data: QuotaDecision,
    model?: ModelInfo,
    skill?: NonNullable<Turn['skill']> & { body: string },
  ): Turn {
    const saved = this.store.history(data.chatId);
    const last = saved?.turns.at(-1);
    if (
      !saved ||
      saved.chat.running ||
      !last ||
      last.id !== data.turnId ||
      last.quota?.offer !== data.offer ||
      last.status !== 'failed'
    )
      throw new ChatError(409, '提额决定已失效，请查看最新对话');
    const { chat } = saved;
    const before = last.quota.lines;
    let lines: QuotaLine[];
    try {
      lines = adjustQuota(before, data.change);
    } catch {
      throw new ChatError(400, '请核对受限项和增量');
    }
    const quota: Quota = {
      lines,
      log: [...last.quota.log, { decision: data, actor: 'owner', at: Date.now(), before }],
    };
    if (data.change === 'end' || lines.some(blocked)) {
      if (data.change !== 'end') quota.offer = crypto.randomUUID();
      last.quota = quota;
      this.store.save(chat, last);
      this.emit({ type: 'turn', chat, turn: last });
      return last;
    }
    return this.continueTask(
      chat,
      last,
      quota,
      model,
      skill,
      '继续上一项任务。先核实已完成的步骤和当前文件，不重放已完成或结果未知的操作。',
    );
  }
  guide(
    data: import('@chordwork/contracts').LoopGuidance,
    model?: ModelInfo,
    skill?: NonNullable<Turn['skill']> & { body: string },
  ) {
    const saved = this.store.history(data.chatId);
    const last = saved?.turns.at(-1);
    if (
      !saved ||
      !last ||
      last.id !== data.turnId ||
      last.status !== 'paused' ||
      !last.loop ||
      !['stop', 'paused', 'intervene', 'conflict'].includes(last.loop.state)
    )
      throw new ChatError(409, '原任务已更新，请查看最新对话');
    const lines = quotaLines(last, false);
    if (lines.some(blocked)) throw new ChatError(409, '当前任务额度不足');
    return this.continueTask(saved.chat, last, { lines, log: [] }, model, skill, data.input);
  }
  private continueTask(
    chat: Chat,
    last: Turn,
    quota: Quota,
    model: ModelInfo | undefined,
    skill: (NonNullable<Turn['skill']> & { body: string }) | undefined,
    guidance: string,
  ) {
    if ((chat.contextStart ?? 0) >= chat.version) throw new ChatError(409, '已清除原任务上下文');
    const input: SendInput = {
      chatId: chat.id,
      id: crypto.randomUUID(),
      version: chat.version,
      projectId: chat.projectId,
      bindingVersion: last.bindingVersion,
      modelKey: chat.model.key,
      permission: last.permission,
      approvalMode: last.approvalMode,
      skillId: last.skill?.id,
      frameReport: last.frameReport?.path,
      input: guidance,
    };
    return this.start(input, model, skill, { last, quota });
  }

  send(
    input: SendInput,
    model: ModelInfo | undefined,
    skill?: NonNullable<Turn['skill']> & { body: string },
  ): Turn {
    return this.start(input, model, skill);
  }
  private start(
    input: SendInput,
    model: ModelInfo | undefined,
    skill?: NonNullable<Turn['skill']> & { body: string },
    continuation?: { last: Turn; quota: Quota },
  ): Turn {
    if (this.closing) throw new ChatError(503, '服务正在关闭');
    const { chatId, id, version, modelKey } = input;
    const previous = this.store.findTurn(id);
    const saved = this.store.history(chatId);
    if (previous) {
      if (
        previous.chatId !== chatId ||
        previous.input !== input.input ||
        previous.skill?.id !== input.skillId ||
        previous.frameReport?.path !== input.frameReport ||
        (previous.limitSource && previous.limitSource !== 'turn'
          ? undefined
          : previous.maxRequests) !== input.maxRequests ||
        previous.permission !== input.permission ||
        previous.initialApproval !== input.initialApproval ||
        previous.approvalMode !== input.approvalMode ||
        previous.initialShell !== input.initialShell ||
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
    const webAccess =
      this.store.webEnabled() &&
      !project?.sandboxRequired &&
      (!continuation || !!continuation.last.webAccess);
    if (
      !model ||
      model.key !== modelKey ||
      (saved && !matchesModelBinding(saved.chat.model, model))
    )
      throw new ChatError(409, '请先配置这段对话的原模型连接');
    if (saved?.chat.running || this.jobs.has(chatId))
      throw new ChatError(409, '本对话正在生成回复');
    if ((saved?.chat.version ?? 0) !== version)
      throw new ChatError(409, '对话已更新，请刷新后再发送');
    if (input.initialApproval && (saved || !project || !input.permission))
      throw new ChatError(400, '仅新项目会话可指定初始审批模式');
    if (
      input.initialApproval === 'full' &&
      (!input.confirmFull || input.permission !== 'workspace-write')
    )
      throw new ChatError(400, '完全访问需要明确确认并开启工作区写入');
    const approval = saved?.chat.approval ?? input.initialApproval;
    const selectedMode = approval ?? project?.defaultApproval ?? 'ask';
    if (selectedMode === 'full' && project?.sandboxRequired)
      throw new ChatError(403, '此项目强制使用离线沙箱，不能开启完全访问');
    const effective = effectiveApproval(input.permission, selectedMode);
    if (
      input.permission &&
      input.permission !== 'none' &&
      (input.approvalMode ?? 'ask') !== effective
    )
      throw new ChatError(409, '审批方式已变化，请核对后重新发送');
    if (input.initialShell && (saved || !project))
      throw new ChatError(400, '仅新项目对话可指定初始 Shell');
    if (input.initialPermission && (saved || !input.permission))
      throw new ChatError(400, '仅新对话可指定初始权限');
    const permission = saved?.chat.permission ?? input.initialPermission;
    if (input.permission) {
      if (!project || saved?.chat.workflow)
        throw new ChatError(400, '请在普通项目对话中确认当前工作区权限');
      if (input.permission !== (permission ?? project.defaultPermission))
        throw new ChatError(409, '权限已变化，请刷新并核对后发送');
    }
    const { read: useFiles, write: editable } = workspacePermissions(input.permission);
    if (input.skillId !== skill?.id || (skill?.scope === 'project' && !useFiles))
      throw new ChatError(403, '未授权使用此 Skill');
    if (input.frameReport && !useFiles) throw new ChatError(403, '帧时间报告需要项目文件读取权限');
    const limits = this.store.limits();
    const limit = effectiveLimit(limits, project?.id, chatId);
    const duration = resolveLimit(limits, 'seconds', project?.id, chatId);
    const amount = resolveLimit(limits, 'amount', project?.id, chatId);
    const resumed = continuation?.quota.lines;
    if (resumed) {
      limit.value = resumed.find((q) => q.kind === 'requests')?.limit ?? null;
      const time = resumed.find((q) => q.kind === 'seconds')?.limit;
      duration.value = time ? time / 1000 : null;
      const money = resumed.find((q) => q.kind === 'amount');
      amount.value =
        money?.limit && money.currency ? { currency: money.currency, nano: money.limit } : null;
    }
    if (amount.value && model.billing !== 'local' && model.billing !== 'plan')
      throw new ChatError(409, '当前按量连接没有可验证的费用上界，无法保证消费封顶，未发送请求');
    if (input.maxRequests !== undefined && limit.value !== null && input.maxRequests > limit.value)
      throw new ChatError(409, '本轮次数不能超过当前有效上限，请先调整额度设置');
    const maxRequests = input.maxRequests ?? limit.value ?? undefined;
    const contextStart = saved?.chat.contextStart ?? 0;
    const access = useFiles && project ? this.access?.(project) : undefined;
    const rules = access?.files.projectRules?.();
    const persisted = this.store.context(chatId);
    const checkpoint =
      persisted?.contextStart === contextStart &&
      persisted.workspaceAccess === useFiles &&
      persisted.rulesVersion === rules?.version &&
      persisted.taskRevision === saved?.chat.taskRevision
        ? persisted
        : undefined;
    const { history, omitted } = selectContext(
      saved?.turns ?? [],
      contextStart,
      useFiles,
      checkpoint,
    );
    const created = Date.now();
    const chat: Chat = {
      id: chatId,
      projectId: input.projectId,
      workflow: saved?.chat.workflow,
      taskRevision: saved?.chat.taskRevision,
      approval,
      shellPreference: saved?.chat.shellPreference ?? input.initialShell,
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
      webAccess: webAccess ? true : undefined,
      skill: skill ? { id: skill.id, name: skill.name, scope: skill.scope } : undefined,
      permission: input.permission,
      initialPermission: input.initialPermission,
      initialShell: input.initialShell,
      approvalMode: input.approvalMode,
      initialApproval: input.initialApproval,
      maxRequests,
      seconds: duration.value ?? undefined,
      timeSource: continuation?.last.timeSource ?? duration.source,
      executedMs: continuation?.last.executedMs ?? 0,
      amountLimit: amount.value ?? undefined,
      amountSource: continuation?.last.amountSource ?? amount.source,
      requests: continuation?.last.requests ?? 0,
      ...(continuation ? { continuedFrom: continuation.last.id } : {}),
      limitSource: continuation ? 'turn' : input.maxRequests === undefined ? limit.source : 'turn',
      answer: '',
      status: 'running',
      error: null,
      usage: null,
    };
    const job: Job = {
      commandLimit: resolveLimit(limits, 'commandSeconds', project?.id, chatId),
      monitor: new LoopMonitor(),
      chat,
      turn,
      budget: new RequestBudget(
        maxRequests === undefined ? null : maxRequests - (turn.requests ?? 0),
        undefined,
        () => this.canRun(job),
      ),
    };
    if (webAccess) {
      job.web = new AbortController();
      job.webMode = project && !chat.workflow ? effective : 'ask';
    }
    let task: FileTask | undefined;
    if (useFiles) {
      if (!access || !project) throw new ChatError(400, '无法打开项目文件');
      const { files, selectShell, git, prepareGitOperation, editGitIndex } = access;
      turn.changes = [];
      const confirm: NonNullable<Parameters<typeof prepareFiles>[4]> = async (request, signal) => {
        if (job.commandActive || job.approval) throw new ChatError(409, '另一个操作正在等待处理');
        const id = crypto.randomUUID();
        turn.fileApproval = { ...request, id };
        try {
          if (!(await this.ask(job, id, signal))) throw new ChatError(403, '用户拒绝了文件操作');
        } finally {
          delete turn.fileApproval;
          this.queuePublish(job);
        }
      };
      const scope = ruleScope(files, rules);
      const { workspace, recordCommand } = prepareFiles(
        files,
        editable,
        id,
        (changes, edits) => {
          turn.changes = changes;
          this.store.save(chat, turn, edits);
        },
        confirm,
        (version, bytes) => this.store.capture(chatId, version, bytes),
        scope,
      );
      workspace.scopedRules = scope;
      if (rules) workspace.projectRules = rules;
      const check = () => {
        if (
          job.stopped ||
          this.jobs.get(chatId) !== job ||
          !matchesProjectBinding(this.store.findProject(project.id), project.bindingVersion)
        )
          throw Error('Access expired');
      };
      const knowledge = this.store.knowledge?.(project, files, turn, check);
      if (knowledge) workspace.knowledge = knowledge;
      const tasks = taskTools(
        chat,
        turn,
        saved?.turns ?? [],
        check,
        () => this.store.save(chat, turn),
        (path) => files.read(path).version,
        (clauses) => {
          if (job.stopped) return;
          turn.loop = {
            id: crypto.randomUUID(),
            at: Date.now(),
            state: 'conflict',
            tools: ['update_task'],
            checks: 0,
            period: 0,
            reason: `需要你的指导。以下验收要求被报告为冲突，请确认如何取舍：${clauses.join('；')}`,
          };
          this.stop(job, 'loop');
        },
      );
      workspace.tasks = tasks.tools;
      workspace.taskContext = () => {
        const dependencies = [...turn.input.matchAll(/@knowledge:([a-f0-9-]{36})@(\d+)/gi)].map(
          (m) => knowledge?.get(m[1] ?? '', Number(m[2])),
        );
        const reviews = tasks.reviews();
        const task = tasks.context();
        const steps = task && 'steps' in task ? task.steps : [];
        const urgent = steps.filter((s) => ['running', 'blocked', 'unverified'].includes(s.state));
        const required =
          task || reviews.length || dependencies.length
            ? JSON.stringify({
                dependencies: dependencies.length ? dependencies : undefined,
                task: task ? { ...task, steps: urgent } : undefined,
                ...(reviews.length
                  ? {
                      unverified: reviews.slice(-5),
                      earlierUnverified: Math.max(0, reviews.length - 5),
                    }
                  : {}),
              })
            : undefined;
        const optional = steps.flatMap((s, i) =>
          s.state === 'pending' ? [{ ref: `step-${i}`, text: s.text }] : [],
        );
        if (knowledge) optional.push(...knowledge.hints());
        return { required, revision: task?.revision, optional };
      };
      if (input.frameReport) {
        const path = input.frameReport;
        const { text, version } = files.read(path);
        parseFrameReport(text);
        turn.frameReport = { path, version, pluginVersion: '1.0.0' };
        const ref = crypto.randomUUID();
        workspace.frameReport = {
          ref,
          read: (requested, signal) => {
            signal.throwIfAborted();
            if (
              requested !== ref ||
              job.stopped ||
              this.jobs.get(chatId) !== job ||
              job.chat.projectId !== project.id
            )
              throw new ChatError(403, '报告授权已失效');
            const current = this.store.findProject(project.id);
            if (
              !current ||
              !matchesProjectBinding(current, project.bindingVersion) ||
              !workspacePermissions(job.chat.permission ?? current.defaultPermission).read
            )
              throw new ChatError(403, '报告授权已失效');
            const report = files.read(path);
            if (report.version !== version) throw new ChatError(409, '报告版本已变化');
            return parseFrameReport(report.text);
          },
        };
      }
      const review = prepareReview(
        files,
        saved?.turns ?? [],
        turn,
        contextStart,
        project.fileHistoryFrom ?? 0,
        (turnId, path) => this.store.edit(turnId, path),
      );
      workspace.review = review;
      if (git) workspace.git = git;
      if (editable && prepareGitOperation && editGitIndex)
        workspace.editGit = async (edit, signal) => {
          if ('path' in edit) {
            await editGitIndex(edit, signal);
            return undefined;
          }
          const { plan, apply } = await prepareGitOperation(edit, signal);
          if (edit.action === 'commit' && plan.entries) {
            const touched = new Set(
              turn.changes?.filter((change) => !change.applied.undone).map((change) => change.path),
            );
            const outside = plan.entries.filter(
              (e) => !touched.has(e.path) || (e.from && !touched.has(e.from)),
            );
            const extra = outside.length
              ? `其中 ${outside.length} 项涉及本轮未记录的路径，详见清单。`
              : '';
            plan.warning = `${extra}同一文件也可能混有本轮之前的修改。${plan.warning}`;
            plan.outside = outside.map((e) => e.path);
          }
          await confirm(
            {
              action: 'git',
              git: plan,
              path: files.checkAvailable(),
              bytes: 0,
              backup: 'index',
            },
            signal,
          );
          return apply(signal);
        };
      // Only reversals enter context automatically. Other records require a tool call.
      workspace.fileHistory = [];
      for (const { record } of review.entries()) {
        if (record?.undone) {
          const { turn, path, change, recovery, directory } = record;
          workspace.fileHistory.push({
            turn,
            path,
            change,
            recovery,
            ...(directory && { directory }),
            undone: true,
          });
        }
      }
      if (selectShell)
        job.prepareShell = async () => {
          const probe = new AbortController();
          job.probe = probe;
          const preference = chat.shellPreference ?? 'auto';
          let selected = await selectShell(preference, probe.signal, effective === 'full');
          probe.signal.throwIfAborted();
          // Discover a host interpreter only. Never replay or reroute a command.
          if (!selected.prepareCommand && effective !== 'full' && !project.sandboxRequired) {
            const host = await selectShell(preference, probe.signal, true);
            probe.signal.throwIfAborted();
            if (host.kind && host.prepareCommand) {
              workspace.hostOnly = true;
              selected = {
                ...host,
                notice: [selected.notice, host.notice, '沙箱不可用，仅可明确申请单次宿主执行']
                  .filter(Boolean)
                  .join('。'),
              };
            }
          }
          if (selected.notice) {
            turn.shellNotice = selected.notice;
            this.publish(job);
          }
          const prepare = selected.prepareCommand;
          if (prepare && selected.kind) {
            job.sandboxRequired = !!project.sandboxRequired;
            workspace.sandboxRequired = job.sandboxRequired;
            workspace.approvalMode = effective;
            workspace.shell = selected.kind;
            job.backgroundCommands = workspace.backgroundCommands =
              !!selected.backgroundCommands && turn.approvalMode !== 'full';
            const versionOf = (path: string) => files.read(path).version;
            const artifactVersion = (path: string) => files.artifactVersion?.(path);
            if (job.backgroundCommands)
              workspace.results = this.commandResults(
                job,
                versionOf,
                artifactVersion,
                saved?.turns.slice(chat.contextStart ?? 0),
              );
            workspace.commandTools = selected.commandTools ?? [];
            const hostOnly = workspace.hostOnly;
            workspace.command = async (request, options) => {
              if (hostOnly && request.sandbox_permissions !== 'require_escalated')
                throw new ChatError(503, '沙箱不可用，未启动命令。需要宿主能力时请明确申请提权');
              return this.runCommand(
                job,
                prepare,
                recordCommand,
                versionOf,
                artifactVersion,
                request,
                options,
              );
            };
          }
        };
      task = { workspace, budget: job.budget };
    }
    const prior = saved?.turns.at(-1);
    if (prior?.quota?.offer) {
      if (continuation) prior.quota = continuation.quota;
      else delete prior.quota.offer;
      this.store.save(chat, turn, undefined, undefined, prior);
    } else this.store.save(chat, turn);
    this.jobs.set(chatId, job);
    this.emit({ type: 'turn', chat, turn });
    this.resumeClock(job);
    job.done = this.execute(job, history, checkpoint, task, skill?.body);
    return turn;
  }

  private elapsed(job: Job) {
    return (
      (job.turn.executedMs ?? 0) +
      (job.started === undefined ? 0 : Math.max(0, Date.now() - job.started))
    );
  }
  private canRun(job: Job): boolean {
    if (job.turn.seconds && this.elapsed(job) >= job.turn.seconds * 1000)
      this.stop(job, 'duration');
    return !job.stopped;
  }
  private pauseForUser(job: Job) {
    if (
      !job.turn.commands?.some(
        (c) => c.backgroundAt !== undefined && c.state === 'running' && !c.retained,
      )
    )
      this.pauseClock(job);
  }
  private pauseClock(job: Job) {
    job.turn.executedMs = this.elapsed(job);
    delete job.started;
    clearTimeout(job.deadline);
  }
  private resumeClock(job: Job) {
    if (job.started !== undefined || !this.canRun(job)) return;
    job.started = Date.now();
    if (job.turn.seconds) {
      const end = job.turn.seconds * 1000;
      const check = () => {
        if (!this.canRun(job)) return;
        job.deadline = setTimeout(check, Math.min(2147483647, end - this.elapsed(job)));
      };
      check();
    }
  }
  private publish(job: Job, context?: SavedContext) {
    if (job.started !== undefined) {
      job.turn.executedMs = this.elapsed(job);
      job.started = Date.now();
    }
    this.store.save(job.chat, job.turn, undefined, context);
    this.emit({ type: 'turn', chat: job.chat, turn: job.turn });
  }

  private queuePublish(job: Job) {
    job.flush ??= setTimeout(() => {
      delete job.flush;
      try {
        this.publish(job);
      } catch {
        this.stop(job, 'cancelled');
      }
    }, 60);
  }

  private watch(job: Job) {
    if (job.stopped || job.approval || job.question || job.waiting) return;
    clearTimeout(job.idle);
    if (job.commandActive && job.turn.commands?.at(-1)?.state === 'running') return;
    job.idle = setTimeout(() => this.stop(job, 'timeout'), 120_000);
  }

  private async askQuestions(
    job: Job,
    items: Questions,
    signal: AbortSignal,
    steer: (message: string) => Promise<void>,
  ) {
    signal.throwIfAborted();
    if (job.stopped || job.question || job.approval || job.commandActive)
      throw new ChatError(409, '当前无法提问');
    const id = crypto.randomUUID();
    const askedAt = Date.now();
    const delay = (this.store.limits().global?.replyMinutes ?? 5) * 60000;
    const record: NonNullable<Turn['questions']>[number] = {
      id,
      offset: job.turn.answer.length,
      items,
      askedAt,
      deadline: askedAt + delay,
    };
    job.turn.questions ??= [];
    job.turn.questions.push(record);
    this.pauseForUser(job);
    job.chat.awaitingReply = true;
    clearTimeout(job.idle);
    const wait = new Promise<QuestionReply['response']>((resolve, reject) => {
      job.question = {
        id,
        busy: false,
        resolve,
        reject: () => reject(new Error('提问已取消')),
        steer,
      };
    });
    const timeout = setTimeout(() => {
      if (job.question?.id === id && !job.question.busy && !record.response)
        this.stop(job, 'reply-timeout');
    }, delay);
    const abort = () => this.stop(job, 'cancelled');
    signal.addEventListener('abort', abort, { once: true });
    try {
      this.publish(job);
      return await wait;
    } finally {
      clearTimeout(timeout);
      record.waitedMs = Math.max(0, Date.now() - askedAt);
      signal.removeEventListener('abort', abort);
      delete job.chat.awaitingReply;
      delete job.question;
      this.resumeClock(job);
      this.watch(job);
    }
  }

  async replyQuestion({ chatId, turnId, id, response }: QuestionReply) {
    const job = this.jobs.get(chatId);
    const pending = job?.question;
    const record = job?.turn.questions?.at(-1);
    if (
      !job ||
      job.stopped ||
      job.turn.id !== turnId ||
      !pending ||
      pending.busy ||
      pending.id !== id ||
      record?.id !== id ||
      record.response
    )
      throw new ChatError(409, '问题状态已改变，请查看最新对话');
    if (record.deadline !== undefined && Date.now() >= record.deadline) {
      this.stop(job, 'reply-timeout');
      throw new ChatError(409, '已结束等待，请在下一轮回复');
    }
    if ('answers' in response) {
      const answers = new Map(response.answers.map((a) => [a.id, a]));
      if (
        answers.size !== record.items.length ||
        record.items.some((q) => {
          const a = answers.get(q.id);
          return (
            !a ||
            (!q.multi && a.ids.length > 1) ||
            a.ids.some((key) => !q.choices.some((c) => c.id === key))
          );
        })
      )
        throw new ChatError(400, '答案与原问题不匹配');
    }
    pending.busy = true;
    if ('message' in response) {
      try {
        await pending.steer(response.message);
      } catch {
        pending.busy = false;
        if (record.deadline !== undefined && Date.now() >= record.deadline)
          this.stop(job, 'reply-timeout');
        throw new ChatError(409, '消息未能入队，请重试');
      }
      if (job.stopped || job.question !== pending) throw new ChatError(409, '问题已失效');
    }
    delete job.chat.awaitingReply;
    record.response = response;
    pending.resolve(response);
    this.publish(job);
  }

  private observe(job: Job, batch: FeedbackBatch) {
    if (!this.canRun(job) || job.budget.remaining === 0) return;
    const signal = job.monitor.observe(batch);
    if (!signal) return;
    const { tools, state, period } = signal;
    const names = [...new Set(tools)].join('、');
    const reason =
      state === 'stop'
        ? `重复执行，已停止。${names} 每 ${period} 批重复一次，连续 5 个周期结果未变。`
        : state === 'warn'
          ? `${names} 连续 3 个周期结果未变，请根据已有结果换一种方法或结束。`
          : state === 'resolved'
            ? '已获得新的进展证据。'
            : state === 'paused'
              ? `已暂停，等待指导。${names} 重复失败，额外检查 2 次仍无法确认进展。`
              : `可能在重复执行。${names} 每 ${period} 批重复一次，失败结果有变化，无法确认是否取得进展。仅核对相关证据，不重复原操作。`;
    const old = job.turn.loop;
    job.turn.loop = {
      ...signal,
      reason,
      at: Date.now(),
      id: old?.state === 'suspect' ? old.id : crypto.randomUUID(),
    };
    if (state === 'stop' || state === 'paused') this.stop(job, 'loop');
    else if (state === 'warn' || state === 'suspect') job.notice = reason;
    else delete job.notice;
    this.publish(job);
  }
  intervene(chatId: string, id: string) {
    const job = this.jobs.get(chatId);
    if (!job || job.turn.id !== id || job.turn.status !== 'running' || !this.canRun(job))
      throw new ChatError(409, '回合已更新，请查看最新对话');
    job.turn.loop = {
      id: crypto.randomUUID(),
      state: 'intervene',
      period: 0,
      tools: [],
      checks: 0,
      at: Date.now(),
      reason: '用户主动介入，已暂停。请说明如何调整。',
    };
    this.stop(job, 'loop');
    this.publish(job);
  }
  decideLoop(data: import('@chordwork/contracts').LoopDecision) {
    const job = this.jobs.get(data.chatId);
    const loop = job?.turn.loop;
    if (
      !job ||
      job.turn.id !== data.turnId ||
      !this.canRun(job) ||
      loop?.state !== 'suspect' ||
      loop.id !== data.id
    )
      throw new ChatError(409, '提示已失效');
    loop.state = data.choice;
    loop.at = Date.now();
    delete job.notice;
    if (data.choice === 'normal') {
      job.monitor.acknowledge();
      loop.reason = '已确认运行正常，继续执行。';
    } else {
      loop.reason = '已介入，等待指导。请在下一条消息中说明如何调整。';
      this.stop(job, 'loop');
    }
    this.publish(job);
  }
  reviewerChanged() {
    for (const job of this.jobs.values()) job.reviewStop?.abort('审查模型已切换，请本人确认');
  }
  takeOverReview({ chatId, turnId, id }: Omit<CommandDecision, 'allow'>) {
    const job = this.jobs.get(chatId);
    const entry = job?.turn.commands?.at(-1);
    if (
      !job ||
      job.stopped ||
      job.turn.id !== turnId ||
      entry?.id !== id ||
      entry.state !== 'reviewing' ||
      !job.reviewStop ||
      job.reviewStop.signal.aborted
    )
      throw new ChatError(409, '代审已结束或失效');
    job.reviewStop.abort('已由本人接管本次审批');
  }
  private commandResults(
    job: Job,
    versionOf: (path: string) => string,
    artifactVersion: (path: string) => string | null | undefined,
    history: Turn[] = [],
  ): NonNullable<import('./workspace.js').TaskWorkspace['results']> {
    const { chat, turn } = job;
    const previous = history.at(-1);
    // Older turns contribute live previews only, never unrelated logs or completed results.
    const retained = history
      .filter(
        (owner) =>
          owner.bindingVersion === turn.bindingVersion &&
          (owner.status === 'completed' || owner.status === 'paused') &&
          owner.commands?.some(
            (c) =>
              c.retained &&
              (owner === previous || (c.purpose === 'preview' && c.state === 'running')),
          ),
      )
      .map((owner) => owner.id);
    const receipts = new Map<string, () => void>();
    const available = () => {
      if (
        job.stopped ||
        job.question ||
        job.approval ||
        job.reviewStop ||
        this.jobs.get(chat.id) !== job ||
        !this.canRun(job)
      )
        return [];
      return [turn, ...retained.map((id) => this.store.findTurn(id))].flatMap((owner) =>
        (owner?.commands ?? []).flatMap((c) => {
          if (
            !owner ||
            !c.managed ||
            c.backgroundAt === undefined ||
            c.stopReason ||
            c.state === 'interrupted' ||
            (owner !== turn &&
              (!c.retained ||
                c.projectId !== chat.projectId ||
                c.taskRevision !== chat.taskRevision)) ||
            (owner !== turn &&
              owner.id !== previous?.id &&
              (c.purpose !== 'preview' || c.state !== 'running'))
          )
            return [];
          const ref = { chatId: chat.id, turnId: owner.id, id: c.id };
          return [{ c, ref, current: owner === turn }];
        }),
      );
    };
    type Item = ReturnType<typeof available>[number];
    const verify = (item: Item) => this.controlCommand({ ...item.ref, action: 'read' }).command;
    const inputStatus = (c: CommandRecord) => {
      if (c.state === 'running' || c.purpose !== 'task') return;
      if (!c.inputs?.length) return 'inputs_unverified';
      try {
        return c.inputs.every(({ path, version }) => versionOf(path) === version)
          ? 'declared_inputs_match'
          : 'inputs_changed';
      } catch {
        return 'inputs_unverified';
      }
    };
    const describe = ({ c, ref, current }: Item) => {
      const mark = (kind: 'claim' | 'ack') => {
        if (!current) return this.store.recordCommandEvent(ref, { kind });
        if (!applyCommandEvent(c, { kind })) return false;
        this.publish(job);
        return true;
      };
      if (c.delivery === 'pending') {
        if (!mark('claim')) return;
        receipts.set(c.id, () => mark('ack'));
      }
      const inputs = inputStatus(c);
      let verified = false;
      if (c.state === 'completed' && c.artifact?.version && inputs === 'declared_inputs_match') {
        try {
          verified = artifactVersion(c.artifact.path) === c.artifact.version;
        } catch {
          /* Lost access or changed output. */
        }
      }
      if (verified && c.artifact) c.artifact.verifiedAt = Date.now();
      const error = c.state === 'failed' ? c.output.search(/error|failed|fatal|错误|失败/iu) : -1;
      return {
        id: c.id,
        state: c.state,
        exitCode: c.exitCode,
        inputStatus: inputs,
        ...(c.purpose === 'preview' &&
          c.state === 'running' &&
          c.stopRequestedAt === undefined && {
            preview:
              !current && c.preview
                ? { state: 'recheck_required' }
                : (c.preview ?? { state: c.execution === 'escalated' ? 'unverified' : 'offline' }),
          }),
        ...(c.artifact && {
          artifact: {
            path: c.artifact.path,
            verified,
            ...(verified && { version: c.artifact.version }),
          },
        }),
        previous: !current,
        outputStart: c.outputStart,
        outputEnd: c.outputStart + c.output.length,
        errorOffset: error >= 0 ? c.outputStart + error : undefined,
      };
    };
    let announced = false;
    return {
      notice: () => {
        const pending = available().filter(
          ({ c, current }) =>
            c.delivery === 'pending' || (!announced && !current && c.state === 'running'),
        );
        announced = true;
        if (!pending.length) return;
        for (const item of pending) verify(item);
        return JSON.stringify(pending.map(describe));
      },
      received: () => {
        for (const ack of receipts.values()) ack();
        receipts.clear();
      },
      wait: async (ids, mode, signal) => {
        signal.throwIfAborted();
        const lookup = () => {
          const items = available();
          return [...new Set(ids)].map((id) => {
            const item = items.find((x) => x.c.id === id);
            if (!item) throw new ChatError(409, '找不到可等待的后台命令');
            verify(item);
            return item;
          });
        };
        const items = lookup();
        if (
          mode === 'any' &&
          items.some((item) => item.c.delivery === 'delivered') &&
          items.some((item) => item.c.state === 'running')
        )
          throw new ChatError(409, '请仅等待尚未收到结果的命令');
        if (job.waiting) throw new ChatError(409, '已有等待中的命令');
        const controller = new AbortController();
        job.waiting = controller;
        clearTimeout(job.idle);
        try {
          if (mode === 'ready') {
            const target = items[0];
            if (items.length !== 1 || !target || target.c.purpose !== 'preview')
              throw new ChatError(400, '请选择一个预览服务等待就绪');
            const limit = AbortSignal.any([controller.signal, signal, AbortSignal.timeout(20000)]);
            if (target.c.execution === 'escalated')
              await this.processes.waitForPreview(target.ref, limit);
            const recheck = !target.current && target.c.preview;
            const confirmed = recheck && (await this.processes.recheckPreview(target.ref, limit));
            signal.throwIfAborted();
            controller.signal.throwIfAborted();
            return JSON.stringify(
              lookup().map((item) => {
                const result = describe(item);
                if (result && !item.current && item.c.preview && item.c.state === 'running')
                  result.preview = confirmed || !recheck ? item.c.preview : { state: 'unverified' };
                return result;
              }),
            );
          }
          const waiting = items.map(({ ref }) =>
            this.processes.waitForBackground(
              chat.id,
              ref.turnId,
              AbortSignal.any([controller.signal, signal]),
              [ref.id],
            ),
          );
          await (mode === 'any' ? Promise.race(waiting) : Promise.all(waiting));
          signal.throwIfAborted();
          controller.signal.throwIfAborted();
          return JSON.stringify(
            lookup()
              .filter(({ c }) => c.state !== 'running')
              .map((item) =>
                item.c.delivery === 'pending'
                  ? describe(item)
                  : { id: item.c.id, alreadyReported: true },
              ),
          );
        } finally {
          controller.abort();
          delete job.waiting;
          this.watch(job);
        }
      },
      stop: async (id) => {
        const item = available().find((x) => x.current && x.c.id === id);
        if (!item || verify(item).retained)
          throw new ChatError(403, '只能停止本轮未保留的后台命令');
        const done = this.processes.stop(item.ref, 'agent');
        if (!done) throw new ChatError(409, '命令已结束或不受管理');
        await done;
        return JSON.stringify({
          id,
          state: item.c.state,
          exitCode: item.c.exitCode,
          exitConfirmed: item.c.exitedAt !== undefined,
        });
      },
      log: (id, offset, length) => {
        const item = available().find((x) => x.c.id === id);
        if (!item) throw new ChatError(409, '后台记录不可用');
        const c = verify(item);
        const start = Math.min(c.outputStart + c.output.length, Math.max(offset, c.outputStart));
        return JSON.stringify({
          start,
          gap: offset < c.outputStart,
          end: c.outputStart + c.output.length,
          output: c.output.slice(start - c.outputStart, start - c.outputStart + length),
        });
      },
    };
  }
  private commandProject(chat: Chat) {
    const project = chat.projectId && this.store.findProject(chat.projectId);
    if (!project || !workspacePermissions(chat.permission ?? project.defaultPermission).read)
      throw new ChatError(403, '项目授权或绑定已失效');
    if (!this.access) throw new ChatError(403, '项目访问已停用');
    this.access(project).files.checkAvailable();
    return project;
  }
  listTasks(query: TaskQuery) {
    const active: TaskSummaryRecord[] = [],
      recent: TaskSummaryRecord[] = [];
    const chats = query.scope === 'chat' ? [this.store.findChat(query.chatId)] : this.store.list();
    for (const chat of chats) {
      if (!chat?.projectId || (query.scope === 'project' && chat.projectId !== query.projectId))
        continue;
      let project: ProjectRecord | undefined;
      for (const { command, turn, binding, outputSize } of this.store.taskCandidates(chat.id)) {
        const visibleAt = taskVisibleAt(command);
        if (!Number.isFinite(visibleAt)) continue;
        try {
          project ??= this.commandProject(chat);
        } catch (error) {
          if (error instanceof ChatError) break;
          throw error;
        }
        if (command.projectId !== project.id || !matchesProjectBinding(project, binding)) continue;
        const row = {
          turn,
          chatTitle: chat.title,
          projectName: project.name,
          command: taskCommandSchema.parse(command),
          visibleAt,
          outputSize,
        };
        if (command.state === 'running') active.push(row);
        else recent.push(row);
      }
    }
    recent.sort((a, b) => (b.command.exitedAt ?? 0) - (a.command.exitedAt ?? 0));
    return [...active, ...recent.slice(0, 10)];
  }
  controlCommand(input: CommandControl): {
    command: CommandRecord;
    actions: ('stop' | 'background' | 'retain')[];
  } {
    const { chatId, turnId, id, action, offset = 0 } = input;
    const job = this.jobs.get(chatId);
    const active = job?.turn.id === turnId ? job : undefined;
    const chat = active?.chat ?? this.store.findChat(chatId);
    const turn = active?.turn ?? this.store.findTurn(turnId);
    const command = turn?.commands?.find((c) => c.id === id);
    if (
      !chat ||
      turn?.chatId !== chatId ||
      !command?.managed ||
      !command.projectId ||
      command.projectId !== chat.projectId
    )
      throw new ChatError(404, '未找到该会话的受管命令');
    if (!matchesProjectBinding(this.commandProject(chat), turn.bindingVersion))
      throw new ChatError(403, '项目授权或绑定已失效');
    const actions: ('stop' | 'background' | 'retain')[] = [];

    if (command.state === 'running' && command.stopRequestedAt === undefined) {
      if (active && !active.stopped) {
        actions.push('stop');
        if (command.startedAt !== undefined && command.backgroundAt === undefined)
          actions.push('background');
        if (command.backgroundAt !== undefined && !command.retained && !command.outputDirectory)
          actions.push('retain');
      } else if (command.retained) actions.push('stop');
      const repeated =
        (action === 'background' && command.backgroundAt !== undefined) ||
        (action === 'retain' && command.retained);
      if (action !== 'read' && !repeated) {
        if (!actions.includes(action)) throw new ChatError(409, '命令操作已失效');
        if (action === 'retain') {
          if (!this.processes.retain(input, true)) throw new ChatError(409, '进程无法保留');
        } else if (action === 'background') {
          if (!this.processes.background(input)) throw new ChatError(409, '当前命令无法转入后台');
        } else {
          const done = this.processes.stop(input);
          if (!done) throw new ChatError(409, '进程管理权已失效');
          void done.catch(() => undefined);
        }
        if (active) this.publish(active);
        return this.controlCommand({ ...input, action: 'read' });
      }
    }
    const skip = Math.min(command.output.length, Math.max(0, offset - command.outputStart));
    return {
      command: {
        ...command,
        outputStart: command.outputStart + skip,
        output: command.output.slice(skip),
      },
      actions,
    };
  }
  decideCommand(decision: CommandDecision) {
    this.decide(decision, 'command');
  }

  decideFile(decision: CommandDecision) {
    this.decide(decision, 'file');
  }

  decideWeb(decision: CommandDecision) {
    this.decide(decision, 'web');
  }

  changeWeb(action: { enabled: boolean } | { revoke: string }) {
    if ('enabled' in action) this.store.setWebEnabled(action.enabled);
    else this.store.revokeWeb(action.revoke);
    for (const job of this.jobs.values()) {
      if ('enabled' in action ? !action.enabled : action.revoke === job.chat.id) job.web?.abort();
    }
    this.emit({ type: 'mcp' });
  }

  private async authorizeWeb(job: Job, tool: string, args: string, signal: AbortSignal) {
    const { chat, turn } = job;
    const verify = () => {
      signal.throwIfAborted();
      const project = chat.projectId ? this.store.findProject(chat.projectId) : undefined;
      if (
        job.stopped ||
        !this.store.webEnabled() ||
        this.jobs.get(chat.id) !== job ||
        job.web?.signal.aborted ||
        (chat.projectId &&
          (!project ||
            project.sandboxRequired ||
            !matchesProjectBinding(project, turn.bindingVersion)))
      )
        throw new ChatError(403, '网页访问授权已失效');
    };
    verify();
    if (tool === 'get_search_content' || job.webMode === 'full') return;
    const session = job.webMode === 'review' && !!chat.projectId;
    const binding = turn.bindingVersion ?? 0;
    if (session && chat.projectId && this.store.hasWebGrant(chat.id, chat.projectId, binding))
      return;
    if (job.approval || job.commandActive) throw new ChatError(409, '另一个操作正在审批');
    const id = crypto.randomUUID();
    turn.webApproval = { id, tool, args, session };
    try {
      if (!(await this.ask(job, id, signal))) throw new ChatError(403, '用户拒绝了网页联网');
      verify();
      if (session && chat.projectId) {
        this.store.grantWeb(chat.id, chat.projectId, binding);
        this.emit({ type: 'mcp' });
      }
    } finally {
      delete turn.webApproval;
      this.queuePublish(job);
    }
  }
  private decide({ chatId, turnId, id, allow }: CommandDecision, kind: 'file' | 'command' | 'web') {
    const job = this.jobs.get(chatId);
    const pending = job?.approval;
    if (
      !job ||
      job.turn.id !== turnId ||
      pending?.id !== id ||
      job.stopped ||
      (job.turn.webApproval ? 'web' : job.turn.fileApproval ? 'file' : 'command') !== kind
    )
      throw new ChatError(409, '审批已结束或失效');
    delete job.approval;
    pending.resolve(allow);
  }

  private async ask(job: Job, id: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (job.stopped || job.approval) throw new ChatError(409, '审批已失效');
    const result = new Promise<boolean>((resolve) => {
      job.approval = { id, resolve };
    });
    // Only attribute approval to a single active execution. Never match by name or path.
    const tool = job.activeTools?.size === 1 ? job.activeTools.values().next().value : undefined;
    if (tool) {
      tool.approval = { start: Date.now() };
      job.trace?.(tool);
    }
    const abort = () => job.approval?.resolve(false);
    signal.addEventListener('abort', abort, { once: true });
    try {
      clearTimeout(job.idle);
      delete job.idle;
      this.pauseForUser(job);
      this.publish(job);
      const allow = await result;
      if (tool?.approval) {
        tool.approval.end = Date.now();
        tool.approval.decision =
          job.stopped || signal.aborted ? 'cancelled' : allow ? 'approved' : 'denied';
        job.trace?.(tool);
      }
      return allow && !job.stopped && !signal.aborted;
    } finally {
      signal.removeEventListener('abort', abort);
      delete job.approval;
      this.resumeClock(job);
      this.watch(job);
    }
  }

  private async authorize(
    job: Job,
    entry: CommandRecord,
    prepared: PreparedCommand,
    signal: AbortSignal,
  ) {
    const mode = job.turn.approvalMode ?? 'ask';
    const route =
      entry.artifact || (entry.execution === 'escalated' && entry.purpose === 'preview')
        ? 'user'
        : commandApproval(entry);
    if (route === 'full' || route === 'policy') {
      entry.approval = route;
      return true;
    }
    if (route === 'review' && mode === 'review' && job.turn.permission === 'workspace-write') {
      const denied = (job.turn.commands ?? [])
        .filter((c) => c.state === 'denied')
        .map((c) => c.command);
      const reviewer = this.reviewer?.(job.chat.model);
      const review: NonNullable<CommandRecord['review']> = {
        model: reviewer?.model,
        sent: false,
        usage: null,
        decision: 'pending',
        reason: '独立审查中',
      };
      entry.review = review;
      if (denied.includes(entry.command)) {
        review.decision = 'deny';
        review.reason = '本轮已拒绝此命令';
      } else if (!reviewer) {
        review.decision = 'ask';
        review.reason = '审查连接不可用或无权接收本项目资料';
      } else if (
        job.turn.amountLimit &&
        reviewer.model.billing !== 'local' &&
        reviewer.model.billing !== 'plan'
      ) {
        review.decision = 'ask';
        review.reason = '代审费用上界未知，请本人确认';
      } else if (job.budget.remaining <= 1) {
        review.decision = 'ask';
        review.reason = '审查请求额度不足，保留最后一次回答';
      } else {
        entry.state = 'reviewing';
        const stop = new AbortController();
        job.reviewStop = stop;
        let charge: NonNullable<Turn['costs']>[number] | undefined;
        this.publish(job);
        const timeout = AbortSignal.timeout(30000);
        const combined = AbortSignal.any([signal, stop.signal, timeout]);
        try {
          const result = await reviewer.run(
            {
              execution: entry.execution === 'escalated' ? 'escalated' : 'workspace-write',
              goal: job.turn.input,
              command: entry.command,
              shell: prepared.shell.kind,
              cwd: entry.cwd,
              justification: entry.justification ?? '',
              timeout: entry.timeout ?? null,
              timeoutSource: entry.timeoutSource,
              taskRemainingMs: entry.taskRemainingMs,
              denied,
            },
            job.budget,
            combined,
            (event) => {
              if (event.type === 'request') {
                review.sent = true;
                if (event.cost) {
                  job.turn.costs ??= [];
                  charge = { ...event.cost, purpose: 'review' };
                  review.currency = charge.price?.currency;
                  job.turn.costs.push(charge);
                }
                job.turn.requests = (job.turn.requests ?? 0) + 1;
                this.publish(job);
              }
              if (event.type === 'usage') {
                if (charge) charge.estimateNano = event.estimateNano;
                review.estimateNano = event.estimateNano;
                review.usage = addUsage(event, review.usage);
                job.turn.usage = addUsage(event, job.turn.usage);
              }
            },
          );
          combined.throwIfAborted();
          Object.assign(review, result);
        } catch {
          review.decision = 'ask';
          review.reason =
            job.stopped || signal.aborted
              ? '本次操作已停止'
              : stop.signal.aborted && typeof stop.signal.reason === 'string'
                ? stop.signal.reason
                : timeout.aborted
                  ? '独立审查超时'
                  : '独立审查中断或服务不可用';
        } finally {
          delete job.reviewStop;
        }
        if (signal.aborted || !this.canRun(job)) return false;
      }
      if (review.decision !== 'ask') {
        entry.approval = 'reviewer';
        return review.decision === 'allow';
      }
    }
    entry.state = 'waiting';
    entry.approval = 'user';
    return this.ask(job, entry.id, signal);
  }

  private async runCommand(
    job: Job,
    prepareCommand: (
      request: CommandRequest,
      execution: NonNullable<CommandRecord['execution']>,
    ) => PreparedCommand,
    recordCommand: ReturnType<typeof prepareFiles>['recordCommand'],
    versionOf: (path: string) => string,
    artifactVersion: (path: string) => string | null | undefined,
    request: CommandRequest,
    options: CommandOptions,
  ) {
    if (job.budget.remaining === 0) throw new ChatError(409, '本轮请求额度已用完，不能发起命令');
    if (job.commandActive || job.approval || !this.canRun(job))
      throw new ChatError(409, '当前无法发起另一条前台命令');
    options.signal.throwIfAborted();
    const escalate = request.sandbox_permissions === 'require_escalated';
    if (escalate && job.sandboxRequired) throw new ChatError(403, '项目强制使用离线沙箱，禁止提权');
    const justification = request.justification?.trim();
    if (
      escalate &&
      (!justification ||
        justification.length > 500 ||
        /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(justification))
    )
      throw new ChatError(400, '提权请求需要明确的单行理由');
    const purpose = request.purpose ?? 'task';
    const direct = !!request.background || purpose !== 'task';
    const artifact = request.artifact !== undefined;
    if (
      artifact &&
      (!request.artifact ||
        !request.background ||
        purpose !== 'task' ||
        !request.inputs?.length ||
        job.turn.permission !== 'workspace-write' ||
        escalate ||
        job.turn.approvalMode === 'full' ||
        !job.backgroundCommands)
    )
      throw new ChatError(403, '持久产物需要可写沙箱、后台有限任务和已声明的输入文件');
    const execution =
      job.turn.approvalMode === 'full'
        ? 'full'
        : escalate
          ? 'escalated'
          : (!direct || artifact) && job.turn.permission === 'workspace-write'
            ? 'workspace-write'
            : 'read-only';
    if (
      !artifact &&
      execution !== 'read-only' &&
      job.turn.commands?.some((c) => c.backgroundAt !== undefined && c.state === 'running')
    )
      throw new ChatError(409, '后台命令仍在运行，当前无法并发执行宿主或全项目可写命令');
    const hostPreview = execution === 'escalated' && purpose === 'preview';
    const managed =
      job.backgroundCommands && (execution === 'read-only' || artifact || hostPreview);
    const userRequest = request.userRequest?.trim();
    if (
      (purpose === 'preview' || request.userRequest !== undefined) &&
      (!userRequest || userRequest.length > 500 || !job.turn.input.includes(userRequest))
    )
      throw new ChatError(400, '请引用本轮用户要求预览或重点跟踪的原文');
    if ((direct || request.purpose || userRequest) && !managed)
      throw new ChatError(409, '当前权限不支持此后台执行方式');
    if (
      request.inputs &&
      (purpose !== 'task' || !request.inputs.length || request.inputs.length > 16)
    )
      throw new ChatError(400, '仅有限任务可指定 1 至 16 个输入文件');
    const { value: cap, source } = job.commandLimit;
    const userBound = cap !== null && (request.timeout === undefined || cap <= request.timeout);
    const timeout = userBound ? cap : request.timeout;
    const dependency =
      request.requiresArtifact === undefined
        ? undefined
        : job.turn.commands?.find((c) => c.id === request.requiresArtifact);
    if (
      request.requiresArtifact !== undefined &&
      (!dependency?.artifact?.verifiedAt ||
        dependency.state !== 'completed' ||
        dependency.delivery !== 'delivered')
    )
      throw new ChatError(409, '需要本轮已交付并核验通过的构建产物');
    const prepared = prepareCommand({ ...request, timeout }, execution);
    if (Boolean(prepared.host) !== (execution === 'full' || execution === 'escalated'))
      throw new ChatError(409, '命令执行环境与审批范围不一致');
    if (
      prepared.artifact !== request.artifact ||
      (direct && !!prepared.outputDirectory !== (artifact || hostPreview)) ||
      (artifact && prepared.outputDirectory === prepared.cwd)
    )
      throw new ChatError(409, '无法核实后台任务的独立输出目录');
    const entry: CommandRecord = {
      ...(managed &&
        (!prepared.outputDirectory || direct) && { managed: true, purpose, userRequest }),
      requiresArtifact: request.requiresArtifact,
      ...(request.artifact && { artifact: { path: request.artifact } }),
      projectId: job.chat.projectId,
      taskRevision: job.chat.taskRevision,
      id: crypto.randomUUID(),
      command: request.command,
      execution,
      justification: escalate ? justification : undefined,
      cwd: prepared.cwd,
      shell: prepared.shell,
      toolchain: prepared.toolchain,
      outputDirectory: prepared.outputDirectory,
      state: 'waiting',
      output: '',
      outputStart: 0,
      timeout,
      timeoutSource: userBound ? source : timeout === undefined ? undefined : 'agent',
      taskRemainingMs: job.turn.seconds
        ? Math.max(0, job.turn.seconds * 1000 - this.elapsed(job))
        : undefined,
    };
    job.commandActive = true;
    job.turn.commands ??= [];
    entry.at = Date.now();
    job.turn.commands.push(entry);
    try {
      if (request.inputs)
        entry.inputs = [...new Set(request.inputs)].map((path) => ({
          path,
          version: versionOf(path),
        }));
      const approved = await this.authorize(job, entry, prepared, options.signal);
      if (!this.canRun(job) || options.signal.aborted || job.budget.remaining === 0)
        return { state: 'cancelled' } as const;
      if (!approved) {
        entry.state = 'denied';
        throw new ChatError(
          403,
          entry.approval === 'reviewer'
            ? `审查拒绝：${entry.review?.reason}`
            : '用户拒绝运行这条命令',
        );
      }
      entry.baseline = (job.turn.changes ?? []).flatMap((c) =>
        c.applied.version && !c.applied.opaque && !c.applied.directory
          ? [{ path: c.path, version: c.applied.version }]
          : [],
      );
      entry.state = 'running';
      if (prepared.outputDirectory) entry.tracking = { state: 'unavailable', files: 0 };
      clearTimeout(job.idle);
      const result = await this.processes.execute(
        { chatId: job.chat.id, turnId: job.turn.id, id: entry.id },
        entry,
        prepared,
        {
          signal: options.signal,
          dispatched: () => this.publish(job),
          beforeStart: () => {
            if (
              dependency?.artifact &&
              (dependency.inputs?.some((input) => versionOf(input.path) !== input.version) ||
                artifactVersion(dependency.artifact.path) !== dependency.artifact.version)
            )
              throw new ChatError(409, '构建输入或产物已变化，未启动依赖命令');
            if (!entry.outputDirectory) return;
            const project = entry.projectId && this.store.findProject(entry.projectId);
            if (
              !project ||
              this.jobs.get(job.chat.id) !== job ||
              !this.canRun(job) ||
              job.budget.remaining === 0 ||
              !matchesProjectBinding(project, job.turn.bindingVersion) ||
              (job.chat.permission ?? project.defaultPermission) !== job.turn.permission ||
              effectiveApproval(
                job.turn.permission,
                job.chat.approval ?? project.defaultApproval ?? 'ask',
              ) !== (job.turn.approvalMode ?? 'ask') ||
              !!project.sandboxRequired !== !!job.sandboxRequired
            )
              throw new ChatError(409, '命令授权、项目绑定或任务额度已变化，未启动命令');
            for (const input of [
              ...(entry.inputs ?? []),
              ...(entry.queuedAt !== undefined ? (entry.baseline ?? []) : []),
            ]) {
              if (versionOf(input.path) !== input.version)
                throw new ChatError(409, '命令输入已变化，请重新核对后发起');
            }
          },
          changed: () => {
            if (job.approval || job.question) this.pauseForUser(job);
            this.queuePublish(job);
          },
          onChanges: (batch) => recordCommand(entry, batch),
          onData: (text) => {
            this.watch(job);
            this.queuePublish(job);
            options.onData(text);
          },
        },
        direct,
      );
      return result.state === 'timed-out' ? { ...result, timeout } : result;
    } catch (error) {
      if (entry.state !== 'denied') {
        entry.state = options.signal.aborted ? 'cancelled' : 'failed';
        if (!options.signal.aborted)
          entry.error = error instanceof ChatError ? error.message : '沙箱执行失败';
      }
      throw error;
    } finally {
      if (entry.state === 'waiting' || entry.state === 'reviewing') entry.state = 'cancelled';
      entry.at = Date.now();
      delete job.commandActive;
      this.watch(job);
      this.publish(job);
    }
  }

  private async execute(
    job: Job,
    history: ContextTurn[],
    checkpoint: ContextCheckpoint | undefined,
    task?: FileTask,
    skillBody?: string,
  ) {
    const { chat, turn } = job;
    let finalStatus: Turn['status'] = 'failed';
    const sequence = chat.version;
    let memory: SessionOptions['memory'];
    let compacted: ContextCheckpoint | undefined;
    const trace = this.store.traces?.begin(turn.id);
    if (trace) {
      const active = new Map<number, ToolTrace>();
      job.activeTools = active;
      job.trace = (row) => {
        if (row.kind === 'tool') {
          const approval = active.get(row.id)?.approval;
          if (approval) {
            row.approval = approval;
            if (
              row.end !== undefined &&
              (approval.decision === 'denied' || approval.decision === 'cancelled')
            )
              row.state = approval.decision;
          }
          if (row.state === 'running') active.set(row.id, row);
          else active.delete(row.id);
        }
        trace.write(row);
      };
    }
    this.watch(job);
    try {
      if (!chat.workflow && this.store.memory) {
        const prepared = this.store.memory.prepare(chat, turn, () => !job.stopped);
        memory = prepared instanceof Promise ? await prepared : prepared;
      }
      if (job.prepareShell) await job.prepareShell();
      if (job.stopped) return;
      job.session = await this.open(chat.model.key, history, !!chat.workflow, task, {
        budget: job.budget,
        billing: chat.model.billing,
        feedback: {
          observe: (batch) => this.observe(job, batch),
          notice: () => job.notice,
          checking: () => job.turn.loop?.state === 'suspect',
        },
        canRun: () => this.canRun(job),
        memory,
        sequence,
        checkpoint,
        skillBody,
        ask: (items, signal, steer) => this.askQuestions(job, items, signal, steer),
        webAccess: job.web
          ? {
              signal: job.web.signal,
              authorize: (tool, args, signal) => this.authorizeWeb(job, tool, args, signal),
            }
          : undefined,
      });
      if (job.stopped) return;
      this.watch(job);
      const result = await job.session.run(
        turn.input,
        (event) => {
          if (job.stopped) return;
          this.watch(job);
          if (event.type === 'context-checkpoint') {
            compacted = event.checkpoint;
            return;
          }
          if (event.type === 'text') turn.answer += event.delta;
          else if (event.type === 'thinking') {
            turn.thinking =
              (turn.thinking ?? '') + (event.start && turn.thinking ? '\n\n' : '') + event.delta;
          } else if (event.type === 'usage') {
            const charge = turn.costs?.at(-1);
            if (charge?.purpose === event.purpose) charge.estimateNano = event.estimateNano;
            turn.usage = addUsage(event, turn.usage);
            if (event.purpose === 'compaction' && turn.compaction)
              turn.compaction.usage = addUsage(event, turn.compaction.usage);
          } else if (event.type === 'cache-usage') {
            turn.cacheUsage = {
              input: event.input + (turn.cacheUsage?.input ?? 0),
              read: event.read + (turn.cacheUsage?.read ?? 0),
            };
          } else if (event.type === 'context-blocked') {
            turn.error = `本次请求未发送。窗口 ${event.window}，必选输入估算 ${event.estimated}，${event.automatic ? '自动输出最低需要' : '手动输出预留'} ${event.automatic ? Math.min(512, event.output) : event.output}，还差 ${event.shortfall} Token。请${event.automatic ? '缩小输入或选择更大窗口' : '降低输出上限或恢复自动配置'}。`;
          } else if (event.type === 'context-usage') {
            turn.contextUsage = { used: event.used, capacity: event.capacity };
          } else if (event.type === 'compaction') {
            turn.compaction ??= { state: event.state, requests: 0, usage: null };
            turn.compaction.state = event.state;
          } else if (event.type === 'request') {
            if (event.memoryRefs?.length)
              turn.memoryRefs = [...new Set([...(turn.memoryRefs ?? []), ...event.memoryRefs])];
            if (event.cost) {
              turn.costs ??= [];
              turn.costs.push(event.cost);
            }
            if (event.purpose === 'chat') delete job.notice;
            if (turn.requests !== undefined) turn.requests++;
            if (event.purpose === 'compaction' && turn.compaction) turn.compaction.requests++;
            this.publish(job);
            return;
          } else if (event.type === 'tool' && event.state !== 'started') {
            turn.tools ??= [];
            turn.tools.push({
              at: Date.now(),
              action: event.action,
              state: event.state,
              file: event.file,
              search: event.search,
            });
          } else return;
          this.queuePublish(job);
        },
        job.trace,
      );
      if (
        result.status === 'completed' &&
        !job.stopped &&
        turn.commands?.some((c) => c.backgroundAt !== undefined && c.state === 'running')
      ) {
        clearTimeout(job.idle);
        job.waiting = new AbortController();
        await this.processes.waitForBackground(chat.id, turn.id, job.waiting.signal);
        delete job.waiting;
      }
      finalStatus = result.status;
      if (result.status === 'completed' && !turn.questions?.length) turn.answer = result.text;

      if (result.status === 'failed') {
        turn.error ??= reasons[result.reason];
        if (
          result.reason === 'budget' ||
          result.reason === 'compression-budget' ||
          (result.reason === 'provider' && job.budget.remaining === 0)
        )
          turn.handoff = handoff(turn);
      }
    } catch (error) {
      turn.error =
        error instanceof ProjectRulesError || (turn.webAccess && error instanceof ChatError)
          ? error.message
          : reasons.provider;
    } finally {
      // A queued output flush may run while process cleanup is still pending.
      await this.processes.finishTurn(chat.id, turn.id);
      turn.status = finalStatus;
      this.pauseClock(job);
      clearTimeout(job.idle);
      clearTimeout(job.flush);
      if (turn.loop?.state === 'suspect' || turn.loop?.state === 'warn') turn.loop.state = 'closed';
      if (
        job.stopped === 'cancelled' &&
        turn.commands?.some((c) => c.retained && c.state === 'running')
      ) {
        turn.status = 'paused';
        turn.error = null;
        turn.handoff = '已暂停本轮，选定的后台命令仍在运行。可在命令记录中查看或停止。';
      } else if (job.stopped === 'loop') {
        turn.status = 'paused';
        turn.error = null;
        turn.handoff = handoff(turn, false, turn.loop?.reason);
      } else if (job.stopped === 'reply-timeout') {
        turn.status = 'paused';
        turn.error = null;
        turn.handoff = handoff(turn, true);
      } else if (job.stopped) {
        if (job.stopped === 'duration') turn.handoff = handoff(turn);
        turn.status = job.stopped === 'cancelled' ? 'cancelled' : 'failed';
        turn.error =
          job.stopped === 'duration'
            ? '已达到任务执行时长上限，已停止新派发'
            : job.stopped === 'timeout'
              ? '连续 120 秒无进展，已停止本轮'
              : null;
      }
      if (
        turn.status === 'failed' &&
        turn.handoff &&
        (job.stopped === 'duration' ||
          turn.error === reasons.budget ||
          turn.error === reasons['compression-budget'] ||
          job.budget.remaining === 0)
      )
        stopQuota(turn, turn.error === reasons['compression-budget']);
      if (turn.compaction?.state === 'started') turn.compaction.state = 'failed';
      chat.running = false;
      chat.updated = Date.now();
      this.jobs.delete(chat.id);
      try {
        const context =
          compacted &&
          !memory?.used &&
          !task?.workspace.knowledge?.used &&
          !task?.workspace.scopedRules?.dynamic &&
          !turn.taskUpdates?.length &&
          !job.stopped &&
          (turn.status === 'completed' || compacted.through < sequence)
            ? {
                ...compacted,
                contextStart: chat.contextStart ?? 0,
                workspaceAccess: !!task,
                ...(chat.taskRevision ? { taskRevision: chat.taskRevision } : {}),
                ...(task?.workspace.projectRules
                  ? { rulesVersion: task.workspace.projectRules.version }
                  : {}),
              }
            : undefined;
        this.publish(job, context);
        trace?.finish(chat.updated);
      } finally {
        await job.session?.close();
      }
    }
  }

  private stop(job: Job, reason: NonNullable<Job['stopped']>) {
    if (job.stopped) return;
    job.stopped = reason;
    job.waiting?.abort();
    this.processes.cancelTurn(job.chat.id, job.turn.id);
    job.probe?.abort();
    job.reviewStop?.abort();
    job.question?.reject();
    job.web?.abort();
    job.approval?.resolve(false);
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
    const cleanup = this.processes.close();
    await Promise.all(
      [...this.jobs.values()].map((job) => {
        this.stop(job, 'cancelled');
        return job.done;
      }),
    );
    await cleanup;
  }
}

type Usage = NonNullable<Turn['usage']>;

function addUsage(usage: Usage, total: Usage | null): Usage {
  return {
    input: usage.input + (total?.input ?? 0),
    output: usage.output + (total?.output ?? 0),
    cacheRead: usage.cacheRead + (total?.cacheRead ?? 0),
    cacheWrite: usage.cacheWrite + (total?.cacheWrite ?? 0),
  };
}
