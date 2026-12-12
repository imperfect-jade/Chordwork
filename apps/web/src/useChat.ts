import {
  type ChatClient,
  type ChatIndex,
  type History,
  ServiceError,
  type Turn,
} from '@chordwork/client';
import { useEffect, useState } from 'react';

export function explain(error: unknown) {
  return error instanceof ServiceError ? error.message : '未能连接本地服务，请检查服务是否正在运行';
}

export function useChat(client: ChatClient, onExpired: () => void) {
  const [id, select] = useState(sessionStorage.getItem('conversation') ?? '');
  const [index, setIndex] = useState<ChatIndex>({ chats: [], models: [] });
  const [history, setHistory] = useState<History>();
  const [online, setOnline] = useState(false);
  const [notice, setNotice] = useState('');
  const [sending, setSending] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [modelKey, setModel] = useState('');
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const draft = drafts[id] ?? '';
  const setDraft = (text: string) => setDrafts((old) => ({ ...old, [id]: text }));
  const data = history?.chat.id === id ? history : undefined;
  const chat = data?.chat ?? index.chats.find((c) => c.id === id);
  const model = id
    ? (index.models.find((m) => m.key === chat?.model.key) ?? chat?.model)
    : index.models.find((m) => m.key === modelKey);
  const connected = !!model && index.models.some((m) => m.key === model.key);
  const latest = data?.turns.at(-1);
  const running = latest?.status === 'running' ? latest : undefined;

  // biome-ignore lint/correctness/useExhaustiveDependencies: restart the subscription after a write conflict to read a fresh snapshot
  useEffect(() => {
    const abort = new AbortController();
    const { signal } = abort;
    let retry: ReturnType<typeof setTimeout>;
    sessionStorage.setItem('conversation', id);
    async function listen() {
      try {
        for await (const event of client.events(signal)) {
          if (signal.aborted) return;
          if (event.type !== 'turn') {
            const list = await client.index();
            const exists = list.chats.some((c) => c.id === id);
            const snapshot =
              event.type !== 'models' && exists ? await client.history(id) : undefined;
            if (signal.aborted) return;
            setIndex(list);
            if (list.models.length === 1)
              setModel((previous) => previous || list.models[0]?.key || '');
            if (event.type !== 'models') {
              setHistory(snapshot);
              if (id && !exists) select('');
              setOnline(true);
            }
            continue;
          }
          const { turn, chat } = event;
          setIndex((old) => {
            const before = old.chats.find((c) => c.id === chat.id);
            if (
              before &&
              (before.version > chat.version ||
                (before.version === chat.version && !before.running))
            )
              return old;
            const chats = [chat, ...old.chats.filter((c) => c.id !== chat.id)].sort(
              (a, b) => b.updated - a.updated,
            );
            return { ...old, chats };
          });
          if (chat.id === id)
            setHistory((old) => {
              if (!old || old.chat.id !== id || old.chat.version > chat.version) return old;
              const turns = [...old.turns];
              const last = turns.at(-1);
              if (last?.id === turn.id) {
                if (
                  last.status !== 'running' ||
                  (turn.status === 'running' && last.answer.length > turn.answer.length)
                )
                  return old;
                turns.pop();
              }
              return { chat, turns: [...turns, turn] };
            });
        }
      } catch (error) {
        if (signal.aborted) return;
        setOnline(false);
        if (error instanceof ServiceError && error.status === 401) {
          onExpired();
          return;
        }
        retry = setTimeout(listen, 1800);
      }
    }
    void listen();
    return () => {
      abort.abort();
      clearTimeout(retry);
    };
  }, [client, id, onExpired, refresh]);

  function choose(next: string) {
    if (sending) return;
    setNotice('');
    select(next);
  }

  async function send() {
    if (!online || !model || !connected || !draft.trim() || sending || running || (id && !data))
      return;
    setSending(true);
    setNotice('');
    const target = id || crypto.randomUUID();
    try {
      await client.send({
        id: crypto.randomUUID(),
        chatId: target,
        projectId: chat?.projectId,
        input: draft,
        modelKey: model.key,
        version: chat?.version ?? 0,
      });
      setDraft('');
      select(target);
    } catch (error) {
      setNotice(explain(error));
      setRefresh((n) => n + 1);
    } finally {
      setSending(false);
    }
  }

  async function cancel(turn: Turn) {
    try {
      await client.cancel(turn.chatId, turn.id);
    } catch (error) {
      setNotice(explain(error));
    }
  }
  return {
    id,
    choose,
    index,
    chat,
    model,
    connected,
    setModel,
    turns: data?.turns ?? [],
    draft,
    setDraft,
    notice,
    online,
    running,
    sending,
    send,
    cancel,
    loading: !!id && !data,
  };
}
