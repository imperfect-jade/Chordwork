import type { Turn } from '@chordwork/client';
import { Check, Copy } from 'lucide-react';
import { memo, useState } from 'react';
import Markdown from 'react-markdown';
import gfm from 'remark-gfm';
import { Mark } from './Access.js';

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

export default Message;
