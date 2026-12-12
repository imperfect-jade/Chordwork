import type { ChatClient, SaveService, ServiceView } from '@chordwork/client';
import { Check, Download, KeyRound } from 'lucide-react';
import { useState } from 'react';
import { explain } from './useChat.js';

const presets = [
  ['自定义', ''],
  ['DeepSeek', 'https://api.deepseek.com'],
  ['OpenAI', 'https://api.openai.com/v1'],
  ['Claude', 'https://api.anthropic.com/v1'],
  ['Gemini', 'https://generativelanguage.googleapis.com/v1beta/openai'],
  ['百炼 · 北京', 'https://dashscope.aliyuncs.com/compatible-mode/v1'],
  ['百炼 · 新加坡', 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1'],
  ['火山方舟 · 北京', 'https://ark.cn-beijing.volces.com/api/v3'],
] as const;

export const billing = { metered: '按量 API', plan: '专用套餐 Key', local: '本地服务' };
export const sources = {
  session: '仅本次启动',
  keyring: '系统凭据库',
  demo: '本机演示',
  legacy: '临时连接',
  environment: '启动环境',
};
export function refOf(s: ServiceView) {
  return { id: s.id, revision: s.revision };
}

export function ServiceForm({
  client,
  original,
  back,
  saved,
}: {
  client: ChatClient;
  original: ServiceView | undefined;
  back: () => void;
  saved: (services: ServiceView[], id: string) => void;
}) {
  const [base, setBase] = useState(original?.baseUrl ?? '');
  const [label, setLabel] = useState(original?.label ?? '');
  const [secret, setSecret] = useState('');
  const [names, setNames] = useState(original?.models.join('\n') ?? '');
  const [catalog, setCatalog] = useState<string[]>([]);
  const [filter, setFilter] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [tokenField, setField] = useState<SaveService['tokenField']>(
    original?.tokenField ?? 'auto',
  );
  const keep = original?.hasKey && base.trim() === original.baseUrl;
  const models = Array.from(
    new Set(
      names
        .split(/[\n,，]/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  );
  function changeAddress(url: string) {
    if (base !== url) {
      setSecret('');
      setCatalog([]);
      setError('');
    }
    setBase(url);
  }
  async function load() {
    setError('');
    setBusy(true);
    try {
      const result =
        keep && !secret && original
          ? await client.discover(refOf(original))
          : await client.catalog({ baseUrl: base, apiKey: secret });
      setCatalog(result);
      if (!result.length) setError('没有读取到候选模型，请手动填写模型 ID');
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  }
  async function save(data: FormData) {
    setError('');
    if (!models.length) {
      setError('请添加至少一个模型 ID');
      return;
    }
    setBusy(true);
    try {
      const result = await client.saveService({
        ...(original ? { previous: refOf(original) } : {}),
        label,
        baseUrl: base,
        models,
        ...(secret.trim() ? { apiKey: secret } : {}),
        remember: data.has('remember'),
        billing: data.get('billing') as SaveService['billing'],
        contextWindow: Number(data.get('contextWindow')),
        maxTokens: Number(data.get('maxTokens')),
        tokenField,
      });
      saved(result, original?.id ?? result.at(-1)?.id ?? '');
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className="profile"
      onSubmit={(e) => {
        e.preventDefault();
        void save(new FormData(e.currentTarget));
      }}
    >
      <fieldset disabled={busy}>
        <div className="fieldGrid">
          <label>
            服务商预设
            <select
              name="preset"
              value={presets.find(([, url]) => url === base)?.[1] ?? ''}
              onChange={(e) => {
                const preset = presets.find(([, url]) => url === e.target.value);
                if (!preset) return;
                changeAddress(preset[1]);
                setLabel(preset[1] ? preset[0] : '');
                setNames('');
                setField(!preset[1] || preset[0] === 'OpenAI' ? 'auto' : 'max_tokens');
              }}
            >
              {presets.map(([name, url]) => (
                <option key={name} value={url}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label>
            服务名称
            <input
              required
              name="label"
              maxLength={160}
              value={label}
              placeholder="如 个人开发账号"
              onChange={(e) => setLabel(e.target.value)}
            />
          </label>
        </div>
        <label>
          接口根地址 · Chat Completions
          <input
            required
            name="url"
            type="url"
            placeholder="https://api.example.com/v1"
            value={base}
            onChange={(e) => changeAddress(e.target.value)}
          />
        </label>
        <small>请求会追加 /chat/completions。请核对服务商、地域和地址。</small>
        <label>
          API 密钥
          <input
            type="password"
            name="key"
            maxLength={4096}
            autoComplete="off"
            required={!keep}
            placeholder={keep ? '已配置，留空保留原密钥' : '输入此地址对应的 API Key'}
            value={secret}
            onChange={(e) => {
              setSecret(e.target.value);
              setCatalog([]);
            }}
          />
        </label>
        <label className="remember">
          <input name="remember" type="checkbox" defaultChecked={original?.source === 'keyring'} />
          <KeyRound size={15} />
          记住密钥，使用系统凭据库
        </label>
        <small>不勾选时，密钥仅本次启动有效。取消勾选将移除已记住的密钥。</small>
        <div className="row modelHeader">
          <label htmlFor="service-models">模型或部署 ID · {models.length}</label>
          <button
            type="button"
            className="linkButton"
            onClick={() => void load()}
            disabled={!base || (!secret && (!keep || !original?.enabled))}
          >
            <Download />
            读取模型列表
          </button>
        </div>
        <textarea
          id="service-models"
          name="models"
          value={names}
          rows={3}
          onChange={(e) => setNames(e.target.value)}
          placeholder="手动填写，每行一个 ID，或从列表选择"
        />
        {catalog.length > 0 && (
          <div className="catalog">
            <input
              placeholder="搜索可选模型…"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
            <div>
              {catalog
                .filter((id) => id.toLowerCase().includes(filter.toLowerCase()))
                .map((id) => (
                  <button
                    type="button"
                    key={id}
                    aria-pressed={models.includes(id)}
                    onClick={() =>
                      setNames(
                        (models.includes(id)
                          ? models.filter((m) => m !== id)
                          : [...models, id]
                        ).join('\n'),
                      )
                    }
                  >
                    {models.includes(id) && <Check />}
                    {id}
                  </button>
                ))}
            </div>
          </div>
        )}
        <small>
          {original && !original.enabled && !secret
            ? '启用服务后才能用已保存的密钥读取列表。'
            : '读取列表会向上方地址发送带密钥的 GET /models 请求。保存不会调用模型。'}
        </small>
        <details>
          <summary>计费方式与高级参数</summary>
          <div className="fieldGrid">
            <label>
              计费来源
              <select name="billing" defaultValue={original?.billing ?? 'metered'}>
                {Object.entries(billing).map(([id, text]) => (
                  <option key={id} value={id}>
                    {text}
                  </option>
                ))}
              </select>
            </label>
            <label>
              输出参数
              <select
                name="tokenField"
                value={tokenField}
                onChange={(e) => setField(e.target.value as SaveService['tokenField'])}
              >
                <option value="auto">Pi 自动判断</option>
                <option>max_tokens</option>
                <option>max_completion_tokens</option>
              </select>
            </label>
            <label>
              上下文窗口
              <input
                type="number"
                name="contextWindow"
                required
                min={8192}
                max={10000000}
                defaultValue={original?.contextWindow ?? 32768}
              />
            </label>
            <label>
              输出上限
              <input
                type="number"
                name="maxTokens"
                required
                min={1}
                max={1000000}
                defaultValue={original?.maxTokens ?? 4096}
              />
            </label>
          </div>
        </details>
      </fieldset>
      {original && (
        <p className="hint">更新将清除旧测试结果。更换地址或移除模型后，关联的旧对话仅可查看。</p>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <footer>
        <button type="button" onClick={back} disabled={busy}>
          取消
        </button>
        <button className="solid" type="submit" disabled={busy}>
          {busy ? '处理中…' : '保存服务'}
        </button>
      </footer>
    </form>
  );
}
