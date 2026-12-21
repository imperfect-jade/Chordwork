import { createInterface } from 'node:readline/promises';
import { taskMenu } from './tasks.js';
import { clean } from './text.js';

export { clean } from './text.js';

import type {
  ChatClient,
  ChatIndex,
  CommandRecord,
  History,
  Project,
  Turn,
} from '@chordwork/client';
import {
  answered,
  answerText,
  approvalNames,
  commandApproval,
  commandExit,
  commandFileStatus,
  commandPurpose,
  commandTimeout,
  costSummary,
  emptyAnswers,
  fileApprovalDetail,
  fullWarning,
  pendingQuestion,
  previewUrl,
  type QuestionCard,
  type QuestionReply,
  quotaSummary,
  runsOnHost,
  shellLabel,
  waitingForWrite,
} from '@chordwork/client';
import { fileCommand, fileSummary } from './files.js';
import {
  changeApproval,
  chatPermission,
  describe,
  discuss,
  getProject,
  parsePermission,
  projectCommand,
} from './projects.js';

function loopStatus(turn: Turn) {
  const l = turn.loop;
  if (
    turn.status === 'paused' &&
    l &&
    ['paused', 'intervene', 'conflict', 'stop'].includes(l.state)
  )
    return `按原任务额度继续：npm run cli -- guide ${turn.chatId} ${turn.id} "指导内容"`;
  if (l?.state !== 'suspect' || turn.status !== 'running') return '';
  return `${l.reason} 已检查 ${l.checks}/2。另一个终端运行 npm run cli -- loop ${turn.chatId} ${turn.id} ${l.id} normal（确认正常）或 intervene（介入）`;
}
function contextStatus(turn: Turn) {
  const lines: string[] = [];
  if (loopStatus(turn)) lines.push(loopStatus(turn));
  if (turn.webAccess) lines.push('MCP · pi-web-access');
  if (turn.skill) lines.push(clean(`Skill · ${turn.skill.name}`));
  if (turn.frameReport) lines.push(clean(`本轮启用帧时间分析 · ${turn.frameReport.path}`));
  if (turn.executedMs !== undefined && (turn.seconds || turn.costs?.[0]?.billing === 'local'))
    lines.push(`执行 ${Math.floor(turn.executedMs / 1000)} / ${turn.seconds ?? '不限'} 秒`);
  if (costSummary(turn)) lines.push(costSummary(turn));
  if (turn.requests !== undefined)
    lines.push(
      `${turn.continuedFrom ? '任务累计请求' : '本轮请求'} ${turn.requests} / ${turn.maxRequests ?? '不限'}`,
    );
  if (turn.quota?.offer)
    lines.push(
      ...turn.quota.lines.map(quotaSummary),
      `使用 quota ${turn.chatId} requests|seconds|amount <增量|unlimited> 预览，或使用 quota ${turn.chatId} end 结束任务`,
    );
  if (turn.quota?.log.at(-1)?.decision.change === 'end') lines.push('已结束任务');
  if (turn.omitted) lines.push(`本轮有 ${turn.omitted} 轮历史未纳入模型上下文`);
  if (turn.compaction && turn.compaction.state !== 'started') {
    const state = turn.compaction.state === 'completed' ? '已压缩上下文' : '上下文压缩未完成';
    lines.push(`${state} · 摘要请求 ${turn.compaction.requests} 次`);
  }
  return lines;
}

function webApprovalSummary(turn: Turn) {
  const web = turn.webApproval;
  return web
    ? clean(
        `网页联网审批 · ${web.tool} · ${web.session ? '允许后本会话可联网' : '仅限本次'}\n${web.args}\n在另一个终端运行 npm run cli -- web-decision ${turn.chatId} ${turn.id} ${web.id} allow 或 deny`,
      )
    : '';
}
function fileApprovalSummary(turn: Turn) {
  const file = turn.fileApproval;
  if (!file) return '';
  const { title, warning, summary, rows } = fileApprovalDetail(file);
  return clean(
    `${title} ${file.source ? `${file.source} → ` : ''}${file.path} · ${summary ?? `${file.bytes} 字节`}\n${warning}\n${rows ? `${rows.join('\n')}\n` : ''}在另一个终端运行 npm run cli -- file-decision ${turn.chatId} ${turn.id} ${file.id} allow 或 deny`,
  );
}

function commandSummary(command: CommandRecord, chatId: string, turnId: string) {
  return [
    `${shellLabel(command)} · ${waitingForWrite(command) ? '等待写入' : command.state}${commandExit(command)}${command.purpose ? ` · ${commandPurpose(command)}` : ''}`,
    ...(previewUrl(command) ? [`本机预览 · ${previewUrl(command)}`] : []),
    commandApproval(command),
    ...(command.shell ? [command.shell.path] : []),
    `完整命令 · ${command.command.split('\n').length} 行 · ${Array.from(command.command).length} 字符`,
    command.command,
    `工作目录 ${command.cwd}`,
    ...(command.toolchain
      ? [
          ...command.toolchain.map((tool) => `开发工具 ${tool.path}`),
          runsOnHost(command)
            ? '命令可访问当前账户的文件和网络'
            : command.toolchain.length
              ? '工具只读，可列出安装目录。项目脚本在同一沙箱运行。'
              : '未检测到支持的开发工具',
        ]
      : []),
    runsOnHost(command)
      ? `宿主执行 · 追踪目录 ${command.outputDirectory ?? '无'} · ${commandTimeout(command)}`
      : `可写目录 ${command.outputDirectory ?? '项目只读'} · 禁用网络 · ${commandTimeout(command)}`,
    ...(command.outputDirectory && command.state !== 'denied' ? [commandFileStatus(command)] : []),
    ...(command.state === 'reviewing'
      ? [`转本人审批可在另一个终端运行 npm run cli -- takeover ${chatId} ${turnId} ${command.id}`]
      : []),
    ...(command.state === 'waiting'
      ? [`在另一个终端运行 npm run cli -- command ${chatId} ${turnId} ${command.id} allow 或 deny`]
      : []),
  ].join('\n');
}

function questionSummary(card: QuestionCard) {
  const { items, response } = card;
  return clean(
    items
      .map((q) => {
        const a =
          response && 'answers' in response
            ? response.answers.find((v) => v.id === q.id)
            : undefined;
        if (a) return `${q.title}  ${answerText(q, a)}`;
        if (response) return q.title;
        return [
          q.title,
          ...q.choices.map((c, i) => `  ${i + 1}. ${c.label} ${c.hint ?? ''}`.trimEnd()),
        ].join('\n');
      })
      .join('\n') + (response && 'message' in response ? `\n你  ${response.message}` : ''),
  );
}

export async function editAnswers(
  card: QuestionCard,
  read: (prompt: string) => Promise<string>,
  send: (response: QuestionReply['response']) => Promise<void>,
  signal: AbortSignal,
) {
  const answers = emptyAnswers(card.items);
  let index = 0;
  let note = '';
  while (!signal.aborted) {
    const q = card.items[index],
      a = answers[index];
    if (!q || !a) return;
    const lines = [
      note,
      card.deadline !== undefined && card.askedAt !== undefined
        ? `已等 ${Math.floor(Math.max(0, Date.now() - card.askedAt) / 1000)} 秒，满 ${(card.deadline - card.askedAt) / 60000} 分钟收尾暂停`
        : '',
      `第 ${index + 1}/${card.items.length} 题  ${q.title}${q.multi ? '（可多选）' : ''}`,
      ...q.choices.map(
        (c, i) =>
          `${a.ids.includes(c.id) ? '[✓]' : '[ ]'} ${i + 1} ${c.label}${c.recommended ? '（推荐）' : ''} ${c.hint ?? ''}`,
      ),
      `当前答案  ${answerText(q, a)}`,
      '数字选择或取消 · /text 内容 自填或补充 · /prev 上一题 · /next 下一题 · /review 核对 · /submit 提交 · 直接输入消息追问',
    ];
    const line = await read(clean(`${lines.join('\n')}\n> `));
    if (signal.aborted) return;
    note = '';
    if (!line.trim()) continue;
    const choice = q.choices[Number(line) - 1];
    if (/^\d+$/.test(line) && choice) {
      a.ids = a.ids.includes(choice.id)
        ? a.ids.filter((id) => id !== choice.id)
        : q.multi
          ? [...a.ids, choice.id]
          : [choice.id];
    } else if (line === '/text' || line.startsWith('/text ')) a.text = line.slice(6);
    else if (line === '/next') index = Math.min(index + 1, answers.length - 1);
    else if (line === '/prev') index = Math.max(0, index - 1);
    else if (line === '/review') note = questionSummary({ ...card, response: { answers } });
    else if (line === '/submit' && !answers.every(answered)) {
      index = answers.findIndex((v) => !answered(v));
      note = '请先回答剩余问题';
    } else {
      try {
        await send(line === '/submit' ? { answers } : { message: line });
        return;
      } catch (error) {
        note = `提交失败 ${String(error)}\n未发送  ${line}`;
      }
    }
  }
}

export function printHistory(data: History) {
  console.log(clean(`${data.chat.model.name}  ·  ${data.chat.id}`));
  for (const turn of data.turns) {
    if (turn.shellNotice) console.log(clean(turn.shellNotice));
    console.log(clean(`\n你  ${turn.input}`));
    if (turn.thinking) console.log(clean(`模型思考  ${turn.thinking}`));
    let offset = 0;
    for (const q of turn.questions ?? []) {
      console.log(clean(`Pi  ${turn.answer.slice(offset, q.offset)}`));
      console.log(questionSummary(q));
      if (!q.response)
        console.log(
          turn.status === 'running' ? '待回答' : turn.status === 'paused' ? '下一轮作答' : '已关闭',
        );
      offset = q.offset;
    }
    if (!offset || offset < turn.answer.length)
      console.log(clean(`Pi  ${turn.answer.slice(offset)}`));
    if (turn.tools?.length || turn.changes?.length || turn.recoveries?.length)
      console.log(clean(fileSummary(turn)));
    if (turn.webApproval) console.log(webApprovalSummary(turn));
    if (turn.fileApproval) console.log(fileApprovalSummary(turn));
    for (const command of turn.commands ?? []) {
      console.log(clean(commandSummary(command, data.chat.id, turn.id)));
      if (command.outputStart > 0) console.log('［已省略较早的输出］');
      if (command.output) console.log(clean(command.output));
      if (command.error) console.log(clean(command.error));
    }
    if (turn.handoff) console.log(clean(turn.handoff));
    if (turn.status !== 'completed' && turn.status !== 'paused')
      console.log(clean(turn.error ?? turn.status));
    for (const line of contextStatus(turn)) console.log(line);
  }
}
export function printIndex(index: ChatIndex, command: 'list' | 'models') {
  if (command === 'list') {
    for (const c of index.chats) {
      const scope = c.projectId ? `${c.workflow ? '工作流讨论' : '项目'} ${c.projectId}` : '独立';
      console.log(
        clean(
          `${c.id}  ${c.awaitingReply ? '待回答' : c.running ? '●' : ' '} ${c.title} · ${c.model.name} · ${scope}`,
        ),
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
  options: {
    signal?: AbortSignal;
    read?: (prompt: string, signal: AbortSignal) => Promise<string>;
    resume?: Turn;
    projectId?: string | null | undefined;
    preset?: string | undefined;
    requests?: string | undefined;
    frameReport?: string | undefined;
    skillId?: string | undefined;
    shownMode?: string | undefined;
    shownBinding?: number | undefined;
    initialShell?: string | undefined;
    shownApproval?: string;
    initialApproval?: string | undefined;
    confirmFull?: boolean;
  },
): Promise<Turn> {
  const {
    signal,
    projectId,
    preset,
    requests,
    shownMode,
    shownBinding,
    initialShell,
    shownApproval,
    initialApproval,
    confirmFull,
  } = options;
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
  const projectKey = chat?.projectId ?? projectId ?? undefined;
  const project = projectKey ? await getProject(client, projectKey) : undefined;
  if (shownBinding !== undefined && shownBinding !== project?.bindingVersion)
    throw new Error('工作文件夹已变化，请用 /history 或 /project 刷新后发送');
  if (preset && (chat || !project))
    throw new Error('--permission 仅用于新项目会话，已有会话请用 permission 命令');
  if (preset && project?.status !== 'ready')
    throw new Error('当前工作文件夹不可访问，仍可发送纯文本消息');
  const initialPermission = preset ? parsePermission(preset) : undefined;
  const permission =
    project?.status === 'ready' && !chat?.workflow
      ? (initialPermission ?? chat?.permission ?? project.defaultPermission)
      : undefined;
  if (shownMode && shownMode !== permission)
    throw new Error('权限已从其他入口变更，请用 /history 或 /project 刷新后发送');

  if (
    initialShell !== undefined &&
    initialShell !== 'auto' &&
    initialShell !== 'bash' &&
    initialShell !== 'powershell'
  )
    throw new Error('请选择 auto、bash 或 powershell');
  if (initialApproval !== undefined && !['ask', 'review', 'full'].includes(initialApproval))
    throw new Error('请选择 ask、review 或 full');
  if (initialApproval && (chat || !permission || permission === 'none'))
    throw new Error('--approval 仅用于有文件权限的新项目会话');
  if (initialApproval === 'full' && !confirmFull)
    throw new Error(`${fullWarning} 确认后追加 --confirm-full`);
  const selectedApproval =
    (initialApproval as Project['defaultApproval']) ??
    chat?.approval ??
    project?.defaultApproval ??
    'ask';
  const approvalMode =
    permission && permission !== 'none'
      ? selectedApproval === 'full' && permission !== 'workspace-write'
        ? 'ask'
        : selectedApproval
      : undefined;
  if (shownApproval && approvalMode && shownApproval !== approvalMode)
    throw new Error('审批模式已变更，请使用 /history 或 /project 刷新');
  if (approvalMode === 'full') console.error(fullWarning);
  const message = {
    approvalMode,
    initialApproval: initialApproval as Project['defaultApproval'],
    confirmFull: initialApproval === 'full' && confirmFull ? (true as const) : undefined,
    initialShell: initialShell as 'auto' | 'bash' | 'powershell' | undefined,
    id: options.resume?.id ?? crypto.randomUUID(),
    chatId,
    input,
    modelKey,
    projectId: projectKey,
    bindingVersion: project?.bindingVersion,
    permission,
    initialPermission,
    frameReport: options.frameReport,
    skillId: options.skillId,
    maxRequests: requests ? Number(requests) : undefined,
    version: chat?.version ?? 0,
  };
  let printed = clean(options.resume?.answer ?? '');
  let thought = options.resume?.thinking ?? '';
  let thinking = false;
  let notified = false;
  const commandUpdates = new Map<
    string,
    {
      ready: boolean;
      queued: boolean;
      background: boolean;
      offset: number;
      state: CommandRecord['state'];
      stopping: boolean;
    }
  >();
  let lastLoop = '';
  let lastApproval: string | undefined;
  let editor: AbortController | undefined;
  let editing: string | undefined;
  const stop = () => {
    editor?.abort();
    void client.cancel(chatId, message.id).catch(() => {});
  };
  try {
    for await (const incoming of client.events(new AbortController().signal)) {
      let event = incoming;
      if (event.type === 'ready') {
        if (signal?.aborted) throw new Error('已取消');
        if (options.resume) {
          const { chat, turns } = await client.history(chatId);
          const turn = turns.find((t) => t.id === message.id);
          if (!turn) throw new Error('回合已失效');
          event = { type: 'turn', chat, turn };
        } else await client.send(message);
        if (signal?.aborted) stop();
        signal?.addEventListener('abort', stop, { once: true });
        if (!json) {
          if (!chat) console.error(`对话  ${chatId}`);
        }
      }
      if (event.type !== 'turn' || event.turn.id !== message.id) continue;
      const { turn } = event;
      const currentLoop = loopStatus(turn);
      if (
        !json &&
        ((turn.status === 'running' && currentLoop && currentLoop !== lastLoop) ||
          ['paused', 'failed', 'interrupted'].includes(turn.status))
      ) {
        const work = await client.recent(turn.chatId, turn.id).catch(() => undefined);
        if (!work) console.error('近期工作获取失败，可用 /recent 重新核对。');
        if (work)
          console.error(
            clean(
              work.summary +
                (work.hasEvidence
                  ? `\n核对证据：npm run cli -- recent ${turn.chatId} details`
                  : ''),
            ),
          );
      }
      if (turn.status === 'running' && currentLoop && currentLoop !== lastLoop)
        console.error(clean(currentLoop));
      lastLoop = currentLoop;
      if (!json && turn.thinking && turn.thinking !== thought) {
        const delta = clean(turn.thinking.slice(thought.length));
        process.stderr.write(`${thinking ? '' : '\n模型思考  '}${delta}`);
        thought = turn.thinking;
        thinking = true;
      }
      if (
        thinking &&
        (turn.answer !== printed ||
          turn.status !== 'running' ||
          turn.webApproval ||
          turn.fileApproval ||
          turn.commands?.at(-1)?.state === 'waiting')
      ) {
        process.stderr.write('\n');
        thinking = false;
      }
      if (turn.shellNotice && !notified) {
        console.error(clean(turn.shellNotice));
        notified = true;
      }
      if (turn.webApproval && turn.webApproval.id !== lastApproval) {
        console.error(webApprovalSummary(turn));
        lastApproval = turn.webApproval.id;
      }
      if (turn.fileApproval && turn.fileApproval.id !== lastApproval) {
        console.error(fileApprovalSummary(turn));
        lastApproval = turn.fileApproval.id;
      }
      for (const command of turn.commands ?? []) {
        const previous = commandUpdates.get(command.id);
        const queued = waitingForWrite(command);
        if (
          (!previous && !json) ||
          (command.state === 'waiting' && previous?.state !== 'waiting')
        ) {
          console.error(clean(`\n${commandSummary(command, chatId, turn.id)}`));
        }
        if (!json) {
          if (
            previous?.state === 'reviewing' &&
            command.state !== 'reviewing' &&
            command.state !== 'waiting'
          )
            console.error(clean(commandApproval(command)));
          if (
            command.managed &&
            command.state === 'running' &&
            (previous?.state !== 'running' ||
              (!previous.background && command.backgroundAt !== undefined))
          )
            console.error(
              clean(
                `\n${command.backgroundAt !== undefined ? '后台' : '前台'} · process ${chatId} ${turn.id} ${command.id} read|background|retain|stop`,
              ),
            );
          const offset = previous?.offset ?? 0;
          if (offset < command.outputStart) console.error('［已省略较早的输出］');
          const delta = command.output.slice(Math.max(0, offset - command.outputStart));
          if (delta) process.stderr.write(clean(delta));
          if (
            previous &&
            (previous.state !== command.state ||
              previous.queued !== queued ||
              (!previous.stopping && command.stopRequestedAt !== undefined)) &&
            command.state !== 'waiting'
          ) {
            const exitCode = commandExit(command);
            console.error(
              clean(
                `\n${shellLabel(command)} · ${queued ? '等待写入' : command.state}${exitCode}${command.error ? ` · ${command.error}` : ''}`,
              ),
            );
            const status = commandFileStatus(command);
            if (status) console.error(status);
          }
        }
        const url = previewUrl(command);
        if (!json && previous && !previous.ready && url) console.error(clean(`本机预览 · ${url}`));
        commandUpdates.set(command.id, {
          ready: !!url,
          queued,
          background: command.backgroundAt !== undefined,
          offset: command.outputStart + command.output.length,
          state: command.state,
          stopping: command.stopRequestedAt !== undefined,
        });
      }
      if (!json) {
        const answer = clean(turn.answer);
        if (!printed && answer) process.stdout.write('Pi  ');
        process.stdout.write(
          answer.startsWith(printed) ? answer.slice(printed.length) : `\n${answer}`,
        );
        printed = answer;
      }
      const card = pendingQuestion(turn);
      if (!json && editing && editing !== card?.id) {
        const previous = turn.questions?.find((q) => q.id === editing);
        if (previous?.response) console.log(questionSummary(previous));
      }
      if (card?.id !== editing) {
        editor?.abort();
        editing = card?.id;
        const read = options.read;
        if (card && read && !signal?.aborted) {
          const controller = new AbortController();
          editor = controller;
          void editAnswers(
            card,
            (prompt) => read(prompt, controller.signal),
            (response) => client.replyQuestion({ chatId, turnId: turn.id, id: card.id, response }),
            controller.signal,
          ).catch((error) => {
            if (!controller.signal.aborted) console.error(clean(String(error)));
          });
        } else if (card)
          console.error(
            clean(`\n待回答  ${questionSummary(card)}\n请在 Web 或 chat ${chatId} 中回答`),
          );
      }
      if (turn.status !== 'running') {
        if (!json) {
          console.log();
          if (turn.tools?.length || turn.changes?.length) console.log(clean(fileSummary(turn)));
          for (const line of contextStatus(turn)) console.error(line);
          if (turn.handoff) {
            console.log(clean(turn.handoff));
            const last = turn.questions?.at(-1);
            if (last && !last.response) console.log(questionSummary(last));
          }
          if (turn.status !== 'completed' && turn.status !== 'paused')
            console.error(clean(turn.error ?? turn.status));
        }
        return turn;
      }
    }
    throw new Error('连接中断，请使用 history 查看结果');
  } finally {
    editor?.abort();
    signal?.removeEventListener('abort', stop);
  }
}

export async function interactive(client: ChatClient, initial: string) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const read = (prompt: string, signal: AbortSignal) => rl.question(prompt, { signal });
  let id = initial;
  let selected: string | undefined;
  let project: Project | undefined;
  let workflow = '';
  let override: string | undefined;
  let approval: Project['defaultApproval'];
  async function openChat(chatId: string) {
    const data = await client.history(chatId);
    project = data.chat.projectId ? await getProject(client, data.chat.projectId) : undefined;
    id = data.chat.id;
    workflow = data.chat.workflow ? data.chat.title : '';
    selected = data.chat.model.key;
    override = data.chat.permission;
    approval = data.chat.approval;
    printHistory(data);
    const resume = data.turns.at(-1);
    if (resume && pendingQuestion(resume)) {
      active = new AbortController();
      try {
        await exchange(client, id, '', selected, false, { read, resume, signal: active.signal });
      } finally {
        active = undefined;
      }
    }
  }
  let active: AbortController | undefined;
  rl.on('SIGINT', () => {
    if (active) active.abort();
    else rl.close();
  });
  try {
    console.log(
      'Chordwork · /new  /list  /open ID  /services  /models  /model ID  /history  /tasks  /exit  · Ctrl+C 停止回复',
    );
    console.log(
      '常规命令直接运行，可写沙箱中的风险命令需审查或本人确认。提权仅对当次宿主命令生效。',
    );
    console.log('/permission inherit|none|read-only|workspace-write  /project-permission 模式');
    console.log('/recent [details]  /intervene 回合ID  /guide 回合ID 指导内容');
    console.log('/tasks 后台任务 · 输入草稿时按 Ctrl+G 查看并返回');
    console.log('/projects  /project 项目ID  /move 项目ID  /workflow 名称');
    console.log('本地查看  /files [目录]  /read 路径  /find 关键词');
    console.log('文件恢复  /undo-turn 回合ID  /restore 回合ID  · 预览后可追加 --confirm 确认码');
    if (id !== 'new') await openChat(id);
    else printIndex(await client.index(), 'models');
    console.log(
      '/approval ask|review|full|inherit  /project-approval ask|review|full  完全访问需追加 --confirm-full',
    );
    let draft = '';
    for (;;) {
      const mode = approval ?? project?.defaultApproval ?? 'ask';
      const effective =
        mode === 'full' && (override ?? project?.defaultPermission) !== 'workspace-write'
          ? 'ask'
          : mode;
      const label = [
        project && !workflow
          ? `${approval ? '' : '跟随项目 · '}${approvalNames[effective]}${effective === 'full' ? ' ⚠ 宿主读写与联网' : ''}`
          : '',
        project?.name ?? '独立对话',
        workflow,
        project && !workflow ? (override ?? project.defaultPermission) : '',
        '你',
      ]
        .filter(Boolean)
        .join(' › ');
      const input = new AbortController();
      function shortcut(_: string, key: { ctrl?: boolean; name?: string }) {
        if (!key?.ctrl || key.name !== 'g' || input.signal.aborted) return;
        draft = rl.line;
        input.abort();
      }
      process.stdin.on('keypress', shortcut);
      const pending = rl.question(clean(`\n${label}  `), { signal: input.signal });
      if (draft) {
        rl.write(draft);
        draft = '';
      }
      const line = (
        await pending
          .catch(() => (input.signal.aborted ? '/tasks' : '/exit'))
          .finally(() => process.stdin.off('keypress', shortcut))
      ).trim();
      if (!line) continue;
      if (line === '/exit') break;
      try {
        if (/^\/tasks(?:\s|$)/u.test(line)) {
          if (line !== '/tasks') throw new Error('请用 /tasks 打开后台任务列表');
          active = new AbortController();
          await taskMenu(client, id, project?.id, read, active.signal);
          continue;
        }
        if (/^\/(approval|project-approval)(\s|$)/u.test(line)) {
          if (!project || workflow) throw new Error('请先打开普通项目对话');
          const [cmd, value, confirmation] = line.split(/\s+/);
          const scope = cmd === '/approval' ? 'chat' : 'project';
          if (scope === 'chat' && id === 'new') {
            if (value !== 'ask' && value !== 'review' && value !== 'full' && value !== 'inherit')
              throw new Error('请选择 ask、review、full 或 inherit');
            if (value === 'full' && confirmation !== '--confirm-full')
              throw new Error(`${fullWarning} 确认后追加 --confirm-full`);
            if (
              value === 'full' &&
              (project.sandboxRequired ||
                (override ?? project.defaultPermission) !== 'workspace-write')
            )
              throw new Error('当前项目或权限不允许完全访问');
            approval = value === 'inherit' ? undefined : value;
            continue;
          }
          await changeApproval(
            client,
            scope,
            scope === 'chat' ? id : project.id,
            value ?? '',
            confirmation === '--confirm-full',
          );
          if (id === 'new') project = await getProject(client, project.id);
          else await openChat(id);
          continue;
        }
        if (/^\/(permission|project-permission)(\s|$)/u.test(line)) {
          if (!project || workflow) throw new Error('请先进入普通项目对话');
          const [cmd, value] = line.split(/\s+/u);
          if (!value) {
            console.log(`项目 · ${project.defaultPermission}  对话 · ${override ?? 'inherit'}`);
            continue;
          }
          if (cmd === '/project-permission') {
            await client.setPermission({
              projectId: project.id,
              mode: parsePermission(value),
              bindingVersion: project.bindingVersion,
            });
            project = await getProject(client, project.id);
          } else {
            const next = value === 'inherit' ? undefined : parsePermission(value);
            if (id !== 'new') await chatPermission(client, id, value, project.bindingVersion);
            override = next;
          }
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
          console.log(
            clean(await fileCommand(client, args, false, undefined, project.bindingVersion)),
          );
        } else if (line === '/projects') {
          console.log(clean(await projectCommand(client, [], false)));
        } else if (line.startsWith('/project ')) {
          const target = await getProject(client, line.slice(9).trim());
          const index = await client.index();
          project = target;
          override = undefined;
          approval = undefined;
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
          approval = undefined;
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
          approval = undefined;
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
          approval = undefined;
          workflow = '';
          id = 'new';
          console.log(clean(`新对话 · ${model.name}`));
        } else if (line === '/recent' || line === '/recent details') {
          const turn = (await client.history(id)).turns.at(-1);
          if (!turn) throw new Error('没有近期工作');
          const work = await client.recent(id, turn.id, line === '/recent details');
          console.log(clean([turn.id, work.summary, work.details].filter(Boolean).join('\n')));
        } else if (line.startsWith('/intervene ')) {
          await client.intervene(id, line.slice(11).trim());
          console.log('已请求暂停，请查看 /recent');
        } else if (line.startsWith('/guide ')) {
          const [, turnId, ...words] = line.split(/\s+/);
          if (!turnId || !words.length) throw new Error('请提供回合 ID 和指导内容');
          const next = await client.guide({ chatId: id, turnId, input: words.join(' ') });
          console.log(`已按指导接续，回合 ${next.id}`);
        } else if (line.startsWith('/open ') || line === '/history') {
          await openChat(line === '/history' ? id : line.slice(6).trim());
        } else if (/^\/(projects?|move|workflow|open|model)(\s|$)/u.test(line)) {
          throw new Error('请检查命令参数');
        } else {
          active = new AbortController();
          const turn = await exchange(client, id, line, selected, false, {
            read,
            signal: active.signal,
            projectId: project?.id ?? null,
            preset: id === 'new' ? override : undefined,
            shownMode:
              project?.status === 'ready' && !workflow
                ? (override ?? project.defaultPermission)
                : undefined,
            shownBinding: project?.bindingVersion,
            shownApproval: effective,
            initialApproval: id === 'new' ? approval : undefined,
            confirmFull: approval === 'full',
          });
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
