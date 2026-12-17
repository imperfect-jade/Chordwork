import type { ChatClient, ServiceView } from '@chordwork/client';
import { useEffect, useRef, useState } from 'react';
import { ProviderMark, refOf } from './ServiceForm.js';
import { explain } from './useChat.js';

export function Accounts({
  client,
  list,
  update,
}: {
  client: ChatClient;
  list: ServiceView[];
  update: (list: ServiceView[]) => void;
}) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [url, setUrl] = useState('');
  const current = useRef<AbortController | null>(null);
  useEffect(() => () => current.current?.abort(), []);
  async function login(provider: 'openai' | 'google-ai-ultra') {
    const ac = new AbortController();
    current.current = ac;
    setBusy(provider);
    setError('');
    let id = '';
    try {
      const ticket = await client.login(provider);
      id = ticket.id;
      if (ac.signal.aborted) return;
      setUrl(ticket.url);
      while (!ac.signal.aborted) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        if (ac.signal.aborted) return;
        if ((await client.loginStatus(id)) === 'connected') {
          id = '';
          update(await client.services());
          return;
        }
      }
    } catch (e) {
      if (!ac.signal.aborted) setError(explain(e));
    } finally {
      if (id) await client.loginStatus(id, true).catch(() => {});
      setUrl('');
      setBusy('');
      current.current = null;
    }
  }
  async function logout(s: ServiceView) {
    setBusy(s.id);
    setError('');
    try {
      update(await client.serviceAction({ ...refOf(s), action: 'remove' }));
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy('');
    }
  }
  return (
    <>
      <h2>登录到 Chordwork</h2>
      <p>
        授权仅本次启动有效。登录后可在对话中选择模型，实际权限与额度以服务商为准。退出会中断该连接，旧对话保留为只读。
      </p>
      {(['openai', 'google-ai-ultra'] as const).map((provider) => {
        const name = provider === 'openai' ? 'ChatGPT' : 'Google AI Ultra';
        const s = list.find((item) => item.source === 'oauth' && item.accountProvider === provider);
        return (
          <div className="hostItem" key={provider}>
            <ProviderMark
              address={
                provider === 'openai'
                  ? 'https://api.openai.com'
                  : 'https://generativelanguage.googleapis.com'
              }
            />
            <div style={{ flex: 1 }}>
              <strong>{name}</strong>
              <small>
                {provider === 'openai'
                  ? 'OpenAI Responses'
                  : 'Google Interactions · Google 可能记录并人工审阅提示词和回复，请勿发送敏感信息。'}
                {provider === 'google-ai-ultra' && (
                  <a
                    target="_blank"
                    rel="noreferrer"
                    href="https://ai.google.dev/gemini-api/terms#unpaid-services"
                  >
                    未付费服务条款
                  </a>
                )}
              </small>
              {s && <small>已登录 · {s.models.length} 个候选模型</small>}
            </div>
            {s ? (
              <button
                className="outline"
                disabled={!!busy}
                type="button"
                onClick={() => void logout(s)}
              >
                退出登录
              </button>
            ) : busy === provider ? (
              <button className="outline" type="button" onClick={() => current.current?.abort()}>
                取消登录
              </button>
            ) : (
              <button
                type="button"
                className="outline"
                disabled={!!busy}
                onClick={() => void login(provider)}
              >
                登录
              </button>
            )}
          </div>
        );
      })}
      {url && (
        <p role="status">
          <a href={url} target="_blank" rel="noreferrer">
            打开官方授权页面 ↗
          </a>
          　请在本机浏览器中完成授权，三分钟内保持此页面打开。
        </p>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <h2>外部工具</h2>
    </>
  );
}
