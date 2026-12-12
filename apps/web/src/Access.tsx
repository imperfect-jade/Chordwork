import { ArrowRight } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { explain } from './useChat.js';

export function Mark() {
  return (
    <svg
      className="mark"
      viewBox="0 -4 40 40"
      fill="none"
      aria-hidden="true"
      stroke="currentColor"
      strokeWidth="3.6"
      strokeLinecap="round"
    >
      <path d="M4 22Q11 -4 22 16T36 17" />
      <path d="M4 29Q11 3 22 23T36 24" opacity=".72" />
      <path d="M4 15Q11 -11 22 9T36 10" opacity=".4" />
    </svg>
  );
}

export function Pair({
  connect,
  initial,
}: {
  connect: (code: string) => Promise<void>;
  initial: string;
}) {
  const [code, setCode] = useState(initial);
  const [error, setError] = useState('');
  const [waiting, setWaiting] = useState(false);
  const submit = useCallback(
    async (value: string) => {
      setWaiting(true);
      try {
        await connect(value.trim());
      } catch (err) {
        setError(explain(err));
      } finally {
        setWaiting(false);
      }
    },
    [connect],
  );
  useEffect(() => {
    if (initial) void submit(initial);
  }, [initial, submit]);
  return (
    <main className="pair">
      <form
        className="sheet"
        onSubmit={(e) => {
          e.preventDefault();
          void submit(code);
        }}
      >
        <div className="brand">
          <Mark />
          Chordwork
        </div>
        <h1>连接本地工作台</h1>
        <p>
          输入服务启动时显示的一次性配对码，或在终端运行 <code>npm run cli -- pair</code>{' '}
          获取新链接。
        </p>
        <label>
          配对码
          <input
            required
            minLength={12}
            maxLength={12}
            autoComplete="off"
            value={code}
            placeholder="12 位配对码"
            onChange={(e) => setCode(e.target.value)}
          />
        </label>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <button className="primary" type="submit" disabled={waiting}>
          {waiting ? '连接中…' : '连接工作台'}
          <ArrowRight size={16} />
        </button>
      </form>
    </main>
  );
}
