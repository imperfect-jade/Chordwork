import type { ChatClient, Turn } from '@chordwork/client';
import { useEffect, useState } from 'react';

export function RecentWork({
  client,
  turn,
  intervene,
}: {
  client: ChatClient;
  turn: Turn;
  intervene: () => void;
}) {
  const suspect = turn.status === 'running' && turn.loop?.state === 'suspect';
  const [open, setOpen] = useState(suspect || turn.status !== 'running');
  const [details, setDetails] = useState(false);
  const [work, setWork] = useState<Awaited<ReturnType<ChatClient['recent']>>>();
  const [error, setError] = useState(false);
  const revision = [
    turn.commands?.length,
    turn.commands?.at(-1)?.state,
    turn.tools?.length,
    turn.changes?.length,
    turn.taskUpdates?.length,
    turn.loop?.at,
  ].join('/');
  useEffect(() => {
    if (!open || !revision) return;
    let active = true;
    setError(false);
    client.recent(turn.chatId, turn.id, details).then(
      (next) => {
        if (active) setWork(next);
      },
      () => {
        if (active) {
          setWork(undefined);
          setError(true);
        }
      },
    );
    return () => {
      active = false;
    };
  }, [client, turn.chatId, turn.id, open, details, revision]);
  return (
    <section className="recentWork" aria-label="近期工作">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => {
          setOpen(!open);
          setDetails(false);
          setWork(undefined);
        }}
      >
        {open ? '收起近期工作' : '查看近期工作'}
      </button>
      {turn.status === 'running' && !suspect && (
        <button type="button" onClick={intervene}>
          介入并暂停
        </button>
      )}
      {open && (
        <div className="recentBody">
          {error ? '无法获取近期工作，请重新展开。' : (work?.summary ?? '正在核对记录…')}
          {work?.hasEvidence && (
            <div>
              <button
                type="button"
                aria-expanded={details}
                onClick={() => {
                  setWork({ ...work, details: undefined });
                  setDetails(!details);
                }}
              >
                {details ? '收起操作证据' : '展开操作证据'}
              </button>
            </div>
          )}
          {details && work?.details && <pre>{work.details}</pre>}
        </div>
      )}
    </section>
  );
}
