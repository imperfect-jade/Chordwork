import { createInterface } from 'node:readline/promises';
import { stripVTControlCharacters } from 'node:util';
import type { ChatClient, ChatIndex, History, Turn } from '@chordwork/client';

export function clean(text: string) {
  return Array.from(stripVTControlCharacters(text))
    .filter((c) => c === '\n' || c === '\t' || (c >= ' ' && (c < '\x7f' || c > '\x9f')))
    .join('');
}
export function printHistory(data: History) {
  console.log(clean(`${data.chat.model.name}  ·  ${data.chat.id}`));
  for (const turn of data.turns) {
    console.log(clean(`\n你  ${turn.input}\nPi  ${turn.answer}`));
    if (turn.status !== 'completed') console.log(clean(turn.error ?? turn.status));
    if (turn.omitted) console.log(`本轮未传入较早的 ${turn.omitted} 轮对话`);
  }
}
export function printIndex(index: ChatIndex, command: 'list' | 'models') {
  if (command === 'list') {
    for (const c of index.chats)
      console.log(clean(`${c.id}  ${c.running ? '●' : ' '} ${c.title} · ${c.model.name}`));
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
): Promise<Turn> {
  const index = await client.index();
  const chat = id === 'new' ? undefined : index.chats.find((c) => c.id === id);
  if (id !== 'new' && !chat) throw new Error('找不到对话');
  const modelKey =
    key ?? chat?.model.key ?? (index.models.length === 1 ? index.models[0]?.key : undefined);
  if (!modelKey || !index.models.some((m) => m.key === modelKey))
    throw new Error('请先使用 models 查看可用连接，选择模型或恢复原连接');
  const chatId = chat?.id ?? crypto.randomUUID();
  const message = {
    id: crypto.randomUUID(),
    chatId,
    input,
    modelKey,
    projectId: chat?.projectId,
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
  let active: AbortController | undefined;
  rl.on('SIGINT', () => {
    if (active) active.abort();
    else rl.close();
  });
  try {
    console.log(
      'Chordwork · /new  /list  /open ID  /services  /models  /model ID  /history  /exit  · Ctrl+C 停止回复',
    );
    if (id !== 'new') printHistory(await client.history(id));
    else printIndex(await client.index(), 'models');
    for (;;) {
      const line = (await rl.question('\n你  ').catch(() => '/exit')).trim();
      if (!line) continue;
      if (line === '/exit') break;
      try {
        if (line === '/services' || line === '/services --refresh') {
          const { showResources } = await import('./services.js');
          await showResources(client, line.endsWith('--refresh'));
        } else if (line === '/new') {
          id = 'new';
          selected = undefined;
          console.log('新对话');
        } else if (line === '/list' || line === '/models')
          printIndex(await client.index(), line === '/list' ? 'list' : 'models');
        else if (line.startsWith('/model ')) {
          const model = (await client.index()).models.find((m) => m.key === line.slice(7).trim());
          if (!model) throw new Error('连接 ID 无效');
          selected = model.key;
          id = 'new';
          console.log(clean(`新对话 · ${model.name}`));
        } else if (line.startsWith('/open ') || line === '/history') {
          const data = await client.history(line === '/history' ? id : line.slice(6).trim());
          id = data.chat.id;
          selected = undefined;
          printHistory(data);
        } else {
          active = new AbortController();
          const turn = await exchange(client, id, line, selected, false, active.signal);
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
