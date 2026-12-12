import { ChatClient, type Turn } from '@chordwork/client';
import {
  ArrowUp,
  Check,
  ChevronDown,
  CodeXml,
  Copy,
  FileText,
  Lightbulb,
  MessageSquare,
  PanelLeft,
  PanelRight,
  Plus,
  Search,
  Settings2,
  Square,
  X,
} from 'lucide-react';
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import gfm from 'remark-gfm';
import { Mark, Pair } from './Access.js';
import { useChat } from './useChat.js';

const Services = lazy(() => import('./Services.js'));
const initial = new URLSearchParams(location.hash.slice(1)).get('pair') ?? '';
if (initial) window.history.replaceState(null, '', location.pathname);

export function App() {
  const [token, setToken] = useState(initial ? '' : (sessionStorage.getItem('bearer') ?? ''));
  const [code, setCode] = useState(initial);
  useEffect(() => {
    function newLink() {
      const value = new URLSearchParams(location.hash.slice(1)).get('pair');
      if (!value) return;
      window.history.replaceState(null, '', location.pathname);
      setToken('');
      setCode(value);
    }
    window.addEventListener('hashchange', newLink);
    return () => window.removeEventListener('hashchange', newLink);
  }, []);
  const client = useMemo(() => new ChatClient(location.origin, token), [token]);
  const expire = useCallback(() => {
    sessionStorage.removeItem('bearer');
    setCode('');
    setToken('');
  }, []);
  const connect = useCallback(
    async (value: string) => {
      const next = await client.pair(value);
      sessionStorage.setItem('bearer', next);
      setToken(next);
    },
    [client],
  );
  return token ? (
    <Workspace client={client} expire={expire} />
  ) : (
    <Pair connect={connect} initial={code} />
  );
}

const Message = memo(function Message({ turn }: { turn: Turn }) {
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(false);
  const status = {
    running: '正在生成',
    failed: turn.error ?? '生成失败',
    completed: '',
    cancelled: '已停止生成',
    interrupted: '服务中断，未自动重发',
  }[turn.status];
  return (
    <article>
      <div className="user">{turn.input}</div>
      <div className="assistant">
        <Mark />
        <div className="markdown">
          {turn.omitted > 0 && <small>本轮省略了较早的 {turn.omitted} 轮历史</small>}
          <Markdown
            remarkPlugins={[gfm]}
            skipHtml
            components={{
              img: ({ alt }) => <span>[图片 · {alt}]</span>,
              a: ({ href, children }) =>
                href && /^https?:\/\//i.test(href) ? (
                  <a href={href} rel="noopener noreferrer" target="_blank">
                    {children}
                  </a>
                ) : (
                  <span>{children}</span>
                ),
            }}
          >
            {turn.answer}
          </Markdown>
          {status && (
            <small className={turn.status === 'failed' ? 'error' : 'status'}>
              {status}
              {turn.status === 'running' ? '…' : ''}
            </small>
          )}
          {turn.status !== 'running' && turn.answer && (
            <button
              type="button"
              title="复制回复"
              aria-label="复制回复"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(turn.answer);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1600);
                } catch {
                  setCopyError(true);
                }
              }}
            >
              {copied ? <Check size={15} /> : <Copy size={15} />}
              {copyError && '请手动复制'}
            </button>
          )}
        </div>
      </div>
    </article>
  );
});

const ideas = [
  {
    icon: CodeXml,
    title: '解释代码',
    text: '请逐步解释下面这段代码，并指出容易忽略的边界情况。\n\n',
  },
  { icon: Lightbulb, title: '梳理思路', text: '请先和我讨论需求，帮我梳理下面这个想法。\n\n' },
  { icon: FileText, title: '润色文字', text: '请保留原意，让下面这段文字更清晰自然。\n\n' },
];

function Workspace({ client, expire }: { client: ChatClient; expire: () => void }) {
  const c = useChat(client, expire);
  const [models, setModels] = useState<'pick' | 'api'>();
  const [query, search] = useState('');
  const [nav, setNav] = useState(() => window.innerWidth > 760);
  const [details, setDetails] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const editor = useRef<HTMLTextAreaElement>(null);
  const current = c.turns.at(-1);
  useEffect(() => {
    follow.current = true;
    if (!c.id && innerWidth > 760) editor.current?.focus();
  }, [c.id]);
  useEffect(() => {
    const el = scroller.current;
    if (el && follow.current && current) el.scrollTop = el.scrollHeight;
  }, [current]);
  const choose = (id: string) => {
    c.choose(id);
    if (innerWidth <= 760) setNav(false);
    setDetails(false);
  };
  const inputReady = c.online && c.connected && !c.loading && !c.sending;
  const submit = () => {
    if (!c.connected) {
      setModels(c.index.models.length && !c.id ? 'pick' : 'api');
      return;
    }
    follow.current = true;
    void c.send();
  };
  const total = c.turns.reduce(
    (n, t) =>
      t.usage ? n + t.usage.input + t.usage.output + t.usage.cacheRead + t.usage.cacheWrite : n,
    0,
  );
  const listed = c.index.chats.filter((chat) =>
    chat.title.toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <div className="app">
      {nav && (
        <>
          <button
            type="button"
            className="shade"
            aria-label="收起导航"
            onClick={() => setNav(false)}
          />
          <aside className="nav">
            <div className="row">
              <div className="brand">
                <Mark />
                Chordwork
              </div>
              <button
                type="button"
                className="icon"
                aria-label="折叠侧栏"
                onClick={() => setNav(false)}
              >
                <PanelLeft />
              </button>
            </div>
            <button type="button" className="new" onClick={() => choose('')}>
              <Plus />
              新对话
            </button>
            <label className="search">
              <Search />
              <input
                aria-label="搜索对话"
                placeholder="搜索对话"
                value={query}
                onChange={(e) => search(e.target.value)}
              />
            </label>
            <h3>最近对话</h3>
            <div className="recent">
              {listed.map((chat) => (
                <button
                  title={chat.title}
                  type="button"
                  key={chat.id}
                  className={c.id === chat.id ? 'selected' : ''}
                  onClick={() => choose(chat.id)}
                >
                  <MessageSquare />
                  <span>{chat.title}</span>
                  {chat.running && <i className="busy" />}
                </button>
              ))}
              {!listed.length && <p>{query ? '没有匹配的对话' : '发送消息后，对话会保存在这里'}</p>}
            </div>
            <button type="button" className="settings" onClick={() => setModels('api')}>
              <Settings2 />
              模型服务<span>{c.index.models.length}</span>
            </button>
            <div className="service">
              <i className={c.online ? '' : 'offline'} />
              {c.online ? '本地服务已连接' : '正在连接本地服务…'}
            </div>
          </aside>
        </>
      )}
      <main className={c.id ? 'conversation' : 'welcome'}>
        <header>
          {!nav && (
            <button
              type="button"
              className="icon"
              aria-label="展开侧栏"
              onClick={() => setNav(true)}
            >
              <PanelLeft />
            </button>
          )}
          <strong>{c.chat?.title ?? '新对话'}</strong>
          <button
            type="button"
            title="对话详情"
            aria-label="对话详情"
            className="icon"
            onClick={() => setDetails(!details)}
          >
            <PanelRight />
          </button>
        </header>
        {c.id ? (
          <div
            className="timeline"
            ref={scroller}
            onScroll={(e) => {
              const el = e.currentTarget;
              follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 90;
            }}
          >
            <div className="column">
              {c.loading && <p>正在读取对话…</p>}
              {c.turns.map((t) => (
                <Message key={t.id} turn={t} />
              ))}
            </div>
          </div>
        ) : (
          <div className="hero">
            <Mark />
            <h1>今天想一起做什么？</h1>
          </div>
        )}
        <div className="column controls">
          {c.notice && (
            <p role="alert" className="error">
              {c.notice}
            </p>
          )}
          {c.id && !c.connected && c.online && !c.loading && (
            <p className="error">
              原模型不可用。请在模型服务中恢复原连接，或选择其他模型新建对话。
            </p>
          )}
          <div className="composer">
            <textarea
              aria-label="输入消息"
              rows={3}
              maxLength={8000}
              ref={editor}
              readOnly={c.sending}
              placeholder="向 Chordwork 提问…"
              value={c.draft}
              onChange={(e) => c.setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !c.running) {
                  e.preventDefault();
                  if (c.draft.trim()) submit();
                }
              }}
            />
            <div className="row">
              <button
                type="button"
                className="picker"
                onClick={() => setModels(c.index.models.length ? 'pick' : 'api')}
                title={c.model?.endpoint}
              >
                <span className="pi">π</span>
                <span>
                  {c.model?.name ?? (c.index.models.length ? '选择模型' : '添加模型')}
                  {c.model?.label &&
                  c.index.models.filter((m) => m.name === c.model?.name).length > 1
                    ? ` · ${c.model.label}`
                    : ''}
                </span>
                <ChevronDown />
              </button>
              {c.running ? (
                <button
                  className="send"
                  type="button"
                  title="停止生成"
                  aria-label="停止生成"
                  onClick={() => {
                    if (c.running) void c.cancel(c.running);
                  }}
                >
                  <Square size={14} fill="currentColor" />
                </button>
              ) : (
                <button
                  className="send"
                  type="button"
                  title="发送消息"
                  aria-label="发送消息"
                  disabled={!c.draft.trim() || (!inputReady && c.connected)}
                  onClick={submit}
                >
                  <ArrowUp size={20} />
                </button>
              )}
            </div>
          </div>
          {!c.id ? (
            <div className="ideas">
              {ideas.map(({ icon: Icon, title, text }) => (
                <button
                  type="button"
                  key={title}
                  onClick={() => {
                    c.setDraft(text);
                    editor.current?.focus();
                  }}
                >
                  <Icon />
                  {title}
                </button>
              ))}
            </div>
          ) : (
            <div className="footnote">
              {c.connected ? 'Enter 发送 · Shift + Enter 换行' : '点击模型名称配置连接'}
            </div>
          )}
        </div>
      </main>
      {details && (
        <aside className="details">
          <div className="row">
            <h2>对话详情</h2>
            <button
              className="icon"
              type="button"
              onClick={() => setDetails(false)}
              aria-label="关闭详情"
            >
              <X />
            </button>
          </div>
          <dl>
            <dt>运行环境</dt>
            <dd>Pi · 独立对话</dd>
            <dt>模型</dt>
            <dd>{c.model?.name ?? '待选择'}</dd>
            <dt>服务地址</dt>
            <dd>{c.model?.endpoint ?? '—'}</dd>
            <dt>已报告用量</dt>
            <dd>{total ? `${total.toLocaleString()} tokens` : '暂无数据'}</dd>
            <dt>对话轮数</dt>
            <dd>{c.turns.length}</dd>
            {c.id && (
              <>
                <dt>对话 ID</dt>
                <dd>{c.id}</dd>
              </>
            )}
          </dl>
          <p>对话保存在本机。发送时，输入和近期成功的对话会传给所选模型，可能产生费用。</p>
        </aside>
      )}
      {models && (
        <Suspense fallback={<span role="status">正在加载模型服务…</span>}>
          <Services
            initial={models}
            client={client}
            models={c.index.models}
            selected={c.model}
            locked={!!c.id}
            close={() => setModels(undefined)}
            accept={(key) => {
              c.setModel(key);
              if (c.id && key !== c.model?.key) choose('');
              setModels(undefined);
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
