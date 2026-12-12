import type { ChatClient, ModelInfo } from '@chordwork/client';
import { ArrowRight, Check, KeyRound, Plus, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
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

export function Models({
  client,
  models,
  selected,
  locked,
  accept,
  close,
}: {
  client: ChatClient;
  models: ModelInfo[];
  selected: ModelInfo | undefined;
  locked: boolean;
  accept: (key: string) => void;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [form, setForm] = useState(
    !models.length || !!(locked && selected && !models.some((m) => m.key === selected.key)),
  );
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  async function configure(data: FormData) {
    setSaving(true);
    try {
      const info = await client.configure({
        baseUrl: String(data.get('url')),
        model: String(data.get('model')),
        apiKey: String(data.get('key')),
      });
      accept(info.key);
    } catch (err) {
      setError(explain(err));
    } finally {
      setSaving(false);
    }
  }
  return (
    <dialog className="sheet" ref={dialog} onCancel={close} aria-label="模型连接">
      <div className="row">
        <h2>模型连接</h2>
        <button type="button" aria-label="关闭" onClick={close}>
          <X size={19} />
        </button>
      </div>
      <p>
        {locked
          ? '当前对话绑定原模型和端点。选择其他连接会打开新对话。'
          : '选择新对话使用的模型。发送消息时可能产生费用。'}
      </p>
      {models.map((m) => (
        <button type="button" key={m.key} className="modelRow" onClick={() => accept(m.key)}>
          <span>
            {m.name}
            <small>
              {m.endpoint} · {m.key.slice(0, 6)}
            </small>
          </span>
          {selected?.key === m.key && <Check size={17} />}
        </button>
      ))}
      {!form ? (
        <button type="button" className="secondary" onClick={() => setForm(true)}>
          <Plus size={16} />
          添加模型
        </button>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void configure(new FormData(e.currentTarget));
          }}
        >
          <label>
            接口地址 · Chat Completions
            <input name="url" type="url" placeholder="https://api.example.com/v1" required />
          </label>
          <label>
            模型 ID
            <input
              name="model"
              defaultValue={locked ? selected?.name : ''}
              placeholder="输入服务商提供的模型名称"
              required
            />
          </label>
          <label>
            API 密钥
            <input
              name="key"
              type="password"
              autoComplete="off"
              placeholder="仅保存在服务进程内"
              required
            />
          </label>
          <p className="hint">
            <KeyRound size={14} />
            服务退出后会清除密钥。添加时不会发起模型调用。
          </p>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <button type="submit" className="primary" disabled={saving}>
            添加并选择
          </button>
        </form>
      )}
    </dialog>
  );
}
