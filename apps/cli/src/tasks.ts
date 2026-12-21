import {
  type ChatClient,
  commandExit,
  commandPurpose,
  previewUrl,
  type TaskQuery,
  type TaskSummaryRecord,
} from '@chordwork/client';
import { clean } from './text.js';

type Read = (prompt: string, signal: AbortSignal) => Promise<string>;
const states = {
  running: '运行中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
  'timed-out': '已超时',
  interrupted: '已中断',
  denied: '已拒绝',
  waiting: '等待批准',
  reviewing: '审查中',
};
const scopes = { chat: '当前会话', project: '当前项目', all: '全部项目' };
function status(c: TaskSummaryRecord['command']) {
  return states[c.state] + commandExit(c);
}

// Subscribe before the first read/stop so an immediate exit cannot fall between them.
async function observe(
  client: ChatClient,
  row: TaskSummaryRecord,
  stop: boolean,
  read: Read,
  signal: AbortSignal,
) {
  const ref = { chatId: row.turn.chatId, turnId: row.turn.id, id: row.command.id };
  const end = new AbortController();
  const watching = AbortSignal.any([signal, end.signal]);
  let offset = 0;
  let prompt: Promise<void> | undefined;
  try {
    for await (const event of client.events(watching)) {
      const first = event.type === 'ready';
      if (
        !first &&
        event.type !== 'projects' &&
        !(event.type === 'turn' && event.turn.id === ref.turnId) &&
        !(event.type === 'command-updated' && event.id === ref.id && event.turnId === ref.turnId)
      )
        continue;
      if (watching.aborted) return;
      const { command: c } = await client.controlCommand({
        ...ref,
        action: first && stop ? 'stop' : 'read',
        offset,
      });
      if (watching.aborted) return;
      if (!stop) {
        if (c.outputStart > offset) console.log('［已省略较早的输出］');
        if (c.output) console.log(clean(c.output));
        offset = c.outputStart + c.output.length;
        if (first && !offset) console.log('暂无输出');
      }
      if (first || c.state !== 'running') console.log(clean(status(c)));
      if (c.state !== 'running') return;
      if (!prompt) {
        prompt = read('按 Enter 返回列表（不会停止跟踪中的进程）\n', watching).then(
          () => end.abort(),
          () => end.abort(),
        );
      }
    }
  } catch (error) {
    if (!watching.aborted) throw error;
  } finally {
    end.abort();
    await prompt;
  }
}

export async function taskMenu(
  client: ChatClient,
  chatId: string,
  projectId: string | undefined,
  read: Read,
  signal: AbortSignal,
) {
  let query: TaskQuery = { scope: 'chat', chatId };
  // Never reuse an ordinal after another task disappears or changes position.
  const numbers = new Map<string, number>();
  while (!signal.aborted) {
    const rows =
      query.scope === 'chat' && chatId === 'new' ? [] : await client.listTasks(query, signal);
    const now = Date.now();
    const visible = rows.filter((r) => r.visibleAt <= now);
    const current = new Map<number, TaskSummaryRecord>();
    console.log(
      `后台任务 · ${scopes[query.scope]} · ${visible.filter((r) => r.command.state === 'running').length} 个活动任务`,
    );
    let recent = false;
    for (const row of visible) {
      const c = row.command;
      const number = numbers.get(c.id) ?? numbers.size + 1;
      numbers.set(c.id, number);
      current.set(number, row);
      if (!recent && c.state !== 'running') {
        console.log('最近结束');
        recent = true;
      }
      const end = c.exitedAt ?? (c.state === 'running' ? now : undefined);
      const elapsed =
        end !== undefined && c.startedAt !== undefined
          ? ` · ${Math.max(0, Math.floor((end - c.startedAt) / 1000))} 秒`
          : '';
      const url = previewUrl(c);
      const title = clean(
        [row.projectName, row.chatTitle, c.command.split('\n')[0]].join(' / '),
      ).replace(/\s+/gu, ' ');
      console.log(
        clean(
          `#${number} ${commandPurpose(c)} · ${status(c)}${elapsed} · ${title}\n  ${c.id}${url ? ` · ${url}` : ''}`,
        ),
      );
    }
    if (!visible.length) console.log('此范围没有任务');
    console.log(
      `chat 当前会话  ${projectId ? 'project 当前项目  ' : ''}all 全部项目  r 刷新  log 编号  stop 编号  q 返回`,
    );
    const line = (await read('tasks> ', signal)).trim();
    if (!line || line === 'q') return;
    if (line === 'chat') query = { scope: 'chat', chatId };
    else if (line === 'project' && projectId) query = { scope: 'project', projectId };
    else if (line === 'all') query = { scope: 'all' };
    else if (line !== 'r') {
      const match = /^(log|stop)\s+#?(\d+)$/.exec(line);
      const row = match && current.get(Number(match[2]));
      if (!row || !match) console.log('请使用当前列表中的任务编号或范围');
      else if (match[1] === 'stop' && row.command.state !== 'running') console.log('任务已结束');
      else
        try {
          await observe(client, row, match[1] === 'stop', read, signal);
        } catch (error) {
          console.error(clean(String(error)));
        }
    }
  }
}
