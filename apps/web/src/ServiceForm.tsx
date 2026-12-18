import {
  automaticOutput,
  type ChatClient,
  type SaveService,
  type ServiceView,
} from '@chordwork/client';
import { Check, Download, KeyRound, Server } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { explain } from './useChat.js';

export const limitSources = { pi: 'Pi 目录', endpoint: '服务商', estimate: '估计值' };
type Override = ServiceView['limits'][number];
function ModelLimits({
  metered,
  model,
  info,
  value,
  change,
}: {
  metered: boolean;
  model: string;
  info: ServiceView['effective'][number] | undefined;
  value: Override;
  change: (v: Override) => void;
}) {
  const capacity = info?.capacity ?? 32768;
  const windowSize = value.contextWindow ?? capacity;
  const auto = automaticOutput(
    windowSize,
    info?.ceiling,
    info?.capacity !== undefined || value.contextWindow !== undefined,
  );
  const output = value.maxTokens ?? auto;
  const remaining = windowSize - output;
  const warning =
    remaining < 1024
      ? `仅剩 ${remaining.toLocaleString()} Token，请至少留出 1,024 Token。`
      : info?.capacity && windowSize > info.capacity
        ? '窗口超过模型容量。'
        : info?.ceiling && output > info.ceiling
          ? '输出超过模型上限。'
          : '';
  return (
    <details className="limitEditor">
      <summary>
        <strong>{model}</strong>
        <small>
          {info ? limitSources[info.source] : '正在识别'} · 窗口 {windowSize.toLocaleString()} ·
          输出 {output.toLocaleString()} ·{' '}
          {value.contextWindow || value.maxTokens ? '自定义' : '自动'}
        </small>
      </summary>
      <small>
        模型容量 {info?.capacity?.toLocaleString() ?? '未知'} · 最大输出{' '}
        {info?.ceiling?.toLocaleString() ?? '未知'}。留空使用自动值。
      </small>
      <div className="fieldGrid">
        <label>
          上下文窗口
          <input
            type="number"
            min={8192}
            max={info?.capacity ?? 10000000}
            value={value.contextWindow ?? ''}
            placeholder={`自动 · ${capacity.toLocaleString()}`}
            onChange={(e) =>
              change({
                ...value,
                contextWindow: e.target.value ? Number(e.target.value) : undefined,
              })
            }
          />
        </label>
        <label>
          单次输出上限
          <input
            type="number"
            min={1}
            max={info?.ceiling ?? 1000000}
            value={value.maxTokens ?? ''}
            placeholder={`自动 · ${auto.toLocaleString()}`}
            onChange={(e) =>
              change({ ...value, maxTokens: e.target.value ? Number(e.target.value) : undefined })
            }
          />
        </label>
      </div>
      <small aria-live="polite">
        输入空间约 {remaining.toLocaleString()} Token，包含系统提示、工具和安全余量。
      </small>
      <button
        className="linkButton"
        type="button"
        onClick={() => change({ model, price: value.price })}
      >
        恢复自动配置
      </button>
      {metered && (
        <details>
          <summary>
            价格 · {value.price ? '手动设置' : info?.price ? 'Pi 内置' : '价格未知'}
          </summary>
          <small>每百万 Token 参考价。留空表示未知，无法保证消费封顶。</small>
          <div className="fieldGrid">
            <label>
              币种
              <select
                value={value.price?.currency ?? 'USD'}
                onChange={(e) =>
                  change({ ...value, price: { ...value.price, currency: e.target.value } })
                }
              >
                <option>USD</option>
                <option>CNY</option>
                {value.price && !['USD', 'CNY'].includes(value.price.currency) && (
                  <option>{value.price.currency}</option>
                )}
              </select>
            </label>
            {(['input', 'output', 'cacheRead', 'cacheWrite'] as const).map((key, i) => (
              <label key={key}>
                {['输入', '输出', '缓存读取', '缓存写入'][i]}
                <input
                  type="number"
                  min="0"
                  step="any"
                  value={value.price?.[key] ?? ''}
                  placeholder={String(
                    (!value.price && info?.price ? info.price[key] : undefined) ?? '未知',
                  )}
                  onChange={(e) =>
                    change({
                      ...value,
                      price: {
                        currency: 'USD',
                        ...value.price,
                        [key]: e.target.value ? Number(e.target.value) : undefined,
                      },
                    })
                  }
                />
              </label>
            ))}
          </div>
          <button
            type="button"
            className="linkButton"
            onClick={() => change({ ...value, price: undefined })}
          >
            恢复自动价格
          </button>
        </details>
      )}
      {warning && (
        <p role="alert" className="error">
          {warning}
        </p>
      )}
    </details>
  );
}
const brands = new Map([
  ['api.deepseek.com', 'deepseek.ico'],
  ['dashscope.aliyuncs.com', 'bailian.png'],
  ['dashscope-intl.aliyuncs.com', 'bailian.png'],
  ['ark.cn-beijing.volces.com', 'volcengine.png'],
  ['open.bigmodel.cn', 'zhipu.png'],
  ['api.z.ai', 'zhipu.png'],
  ['api.moonshot.cn', 'kimi.png'],
  ['api.kimi.com', 'kimi.png'],
  ['api.openai.com', 'openai.png'],
  ['api.anthropic.com', 'claude.png'],
  ['generativelanguage.googleapis.com', 'gemini.png'],
  ['openrouter.ai', 'openrouter.png'],
  ['token-plan.maas.qwencloudapi.com', 'bailian.png'],
  ['token-plan.maas.qianwenaiapi.com', 'bailian.png'],
  ['127.0.0.1:11434', 'ollama.png'],
  ['127.0.0.1:1234', 'lmstudio.png'],
  ['127.0.0.1:8000', 'vllm.png'],
]);
export function ProviderMark({ address }: { address: string }) {
  const icon = address ? brands.get(new URL(address).host) : undefined;
  return (
    <span className="providerMark" aria-hidden="true">
      {icon ? <img src={`/providers/${icon}`} alt="" /> : <Server size={18} />}
    </span>
  );
}

const presets = [
  ['DeepSeek', 'https://api.deepseek.com', '国内服务'],
  ['百炼 · 北京', 'https://dashscope.aliyuncs.com/compatible-mode/v1', '国内服务'],
  ['百炼 · 新加坡', 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', '国内服务'],
  ['火山方舟 · 北京', 'https://ark.cn-beijing.volces.com/api/v3', '国内服务'],
  ['智谱', 'https://open.bigmodel.cn/api/paas/v4', '国内服务'],
  ['月之暗面', 'https://api.moonshot.cn/v1', '国内服务'],
  ['OpenAI', 'https://api.openai.com/v1', '国际服务'],
  ['Claude', 'https://api.anthropic.com', '国际服务'],
  ['Gemini', 'https://generativelanguage.googleapis.com/v1beta', '国际服务'],
  ['OpenRouter', 'https://openrouter.ai/api/v1', '国际服务'],
  ['智谱 GLM · 国内', 'https://open.bigmodel.cn/api/coding/paas/v4', 'Coding Plan'],
  ['Z.AI GLM · 国际', 'https://api.z.ai/api/coding/paas/v4', 'Coding Plan'],
  [
    '千问 Token Plan · 国内',
    'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
    'Coding Plan',
  ],
  [
    'Qwen Token Plan · 国际',
    'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1',
    'Coding Plan',
  ],
  ['Kimi Coding', 'https://api.kimi.com/coding/v1', 'Coding Plan'],
  ['自定义中转', '', '自定义与本地'],
  ['Ollama', 'http://127.0.0.1:11434/v1', '自定义与本地'],
  ['LM Studio', 'http://127.0.0.1:1234/v1', '自定义与本地'],
  ['vLLM', 'http://127.0.0.1:8000/v1', '自定义与本地'],
] as const;
export type Preset = (typeof presets)[number];

export function ProviderPicker({ choose }: { choose: (preset: Preset) => void }) {
  return (
    <section className="providerPicker">
      <p>选择服务商后可调整接口协议。同一服务商可添加多个账户。</p>
      {Array.from(new Set(presets.map((p) => p[2]))).map((group) => (
        <div key={group}>
          <h3>{group}</h3>
          <div className="providerGrid">
            {presets
              .filter((p) => p[2] === group)
              .map((p) => (
                <button key={p[0]} type="button" onClick={() => choose(p)}>
                  <ProviderMark address={p[1]} />
                  <span>
                    {p[0]}
                    <small>{p[1] ? new URL(p[1]).host : '手动配置接口地址'}</small>
                  </span>
                </button>
              ))}
          </div>
        </div>
      ))}
    </section>
  );
}

export const protocols = {
  'chat-completions': 'Chat Completions',
  responses: 'OpenAI Responses',
  anthropic: 'Anthropic Messages',
  gemini: 'Gemini GenerateContent',
};
export const billing = { metered: '按量 API', plan: '专用套餐 Key', local: '本地服务' };
export const sources = {
  oauth: '订阅登录',
  anonymous: '本地免密',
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
  preset,
  focusModels,
  back,
  saved,
}: {
  client: ChatClient;
  focusModels: boolean;
  preset: Preset | undefined;
  original: ServiceView | undefined;
  back: () => void;
  saved: (services: ServiceView[], id: string) => void;
}) {
  const modelField = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (focusModels) modelField.current?.focus();
  }, [focusModels]);
  const [protocol, setProtocol] = useState<keyof typeof protocols>(
    original?.protocol ??
      (preset?.[0] === 'OpenAI'
        ? 'responses'
        : preset?.[0] === 'Claude'
          ? 'anthropic'
          : preset?.[0] === 'Gemini'
            ? 'gemini'
            : 'chat-completions'),
  );
  const [base, setBase] = useState(original?.baseUrl ?? preset?.[1] ?? '');
  const [label, setLabel] = useState(original?.label ?? (preset?.[1] ? preset[0] : ''));
  const [secret, setSecret] = useState('');
  const [names, setNames] = useState(original?.models.join('\n') ?? '');
  const [catalog, setCatalog] = useState<string[]>([]);
  const [filter, setFilter] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [tokenField, setField] = useState<SaveService['tokenField']>(
    original?.tokenField ?? (preset?.[1] && preset[0] !== 'OpenAI' ? 'max_tokens' : 'auto'),
  );
  const local = base.startsWith('http://127.0.0.1:') || base.startsWith('http://[::1]:');
  const [payment, setPayment] = useState<SaveService['billing']>(
    original?.billing ?? (preset?.[2] === 'Coding Plan' ? 'plan' : local ? 'local' : 'metered'),
  );
  const [visible, setVisible] = useState(false);
  const optional =
    local && payment === 'local' && (protocol === 'chat-completions' || protocol === 'responses');
  const keep =
    original?.hasKey &&
    original.billing === payment &&
    (original.protocol ?? 'chat-completions') === protocol &&
    base.trim() === original.baseUrl;
  const models = Array.from(
    new Set(
      names
        .split(/[\n,，]/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  );
  const [limits, setLimits] = useState<Override[]>(original?.limits ?? []);
  const [preview, setPreview] = useState<ServiceView['effective']>(original?.effective ?? []);
  const [previewError, setPreviewError] = useState('');
  const ids = JSON.stringify(models);
  useEffect(() => {
    let active = true;
    setPreview([]);
    setPreviewError('');
    const selected: string[] = JSON.parse(ids);
    if (!base.trim() || !selected.length || selected.length > 100) return;
    const timer = setTimeout(() => {
      client
        .modelLimits({ baseUrl: base, protocol, models: selected })
        .then((rows) => {
          if (active) setPreview(rows);
        })
        .catch((e) => {
          if (active) setPreviewError(explain(e));
        });
    }, 250);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [base, protocol, ids, client]);
  const matches = catalog.filter((id) => id.toLowerCase().includes(filter.trim().toLowerCase()));
  const combined = Array.from(new Set([...models, ...matches]));
  function changeAddress(url: string) {
    if (base !== url) {
      setLimits([]);
      setSecret('');
      setVisible(false);
      setFilter('');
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
          : await client.catalog({
              protocol,
              baseUrl: base,
              ...(secret ? { apiKey: secret } : {}),
            });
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
    if (models.length > 100) {
      setError('每个连接最多添加 100 个模型');
      return;
    }
    if (!models.length) {
      setError('请添加至少一个模型 ID');
      return;
    }
    setBusy(true);
    try {
      const result = await client.saveService({
        ...(original ? { previous: refOf(original) } : {}),
        label,
        protocol,
        baseUrl: base,
        models,
        ...(secret.trim() ? { apiKey: secret } : {}),
        remember: data.has('remember'),
        billing: data.get('billing') as SaveService['billing'],
        limits: limits.filter(
          (v) =>
            models.includes(v.model) &&
            (v.price !== undefined || v.maxTokens !== undefined || v.contextWindow !== undefined),
        ),
        tokenField: protocol === 'chat-completions' ? tokenField : 'auto',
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
        <h3>连接信息</h3>
        <label>
          接口协议
          <select
            value={protocol}
            onChange={(e) => {
              setLimits([]);
              setProtocol(e.target.value as keyof typeof protocols);
              setSecret('');
              setVisible(false);
              setCatalog([]);
              setField('auto');
              setError('');
            }}
          >
            {Object.entries(protocols).map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
          <small>
            {
              {
                anthropic: '根地址不含 /v1，自动追加 /v1/messages。',
                responses: '根地址通常包含 /v1，自动追加 /responses。',
                gemini: '根地址通常包含 /v1beta，模型 ID 不含 models/。',
                'chat-completions': '自动追加 /chat/completions。',
              }[protocol]
            }
          </small>
        </label>
        <div className="fieldGrid">
          <label>
            计费来源
            <select
              name="billing"
              value={payment}
              onChange={(e) => {
                setLimits((old) => old.map(({ price: _price, ...v }) => v));
                setPayment(e.target.value as SaveService['billing']);
                setSecret('');
                setCatalog([]);
              }}
            >
              {Object.entries(billing).map(([id, text]) => (
                <option key={id} value={id}>
                  {text}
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
          接口根地址 · {protocols[protocol]}
          <input
            required
            name="url"
            type="url"
            placeholder="https://api.example.com/v1"
            value={base}
            onChange={(e) => changeAddress(e.target.value)}
          />
        </label>
        <small>请核对服务商、地域和地址。</small>
        <label>
          API 密钥
          <input
            type={visible ? 'text' : 'password'}
            name="key"
            maxLength={4096}
            autoComplete="off"
            required={!keep && !optional}
            placeholder={
              optional && !keep
                ? '本地免密可留空'
                : keep
                  ? '已配置，留空保留原密钥'
                  : '输入此地址对应的 API Key'
            }
            value={secret}
            onChange={(e) => {
              setSecret(e.target.value);
              setCatalog([]);
            }}
          />
        </label>
        <div className="row">
          <label className="remember">
            <input
              name="remember"
              disabled={optional && !secret && !keep}
              type="checkbox"
              defaultChecked={original?.source === 'keyring'}
            />
            <KeyRound size={15} />
            记住密钥，使用系统凭据库
          </label>
          <button type="button" className="linkButton" onClick={() => setVisible(!visible)}>
            {visible ? '隐藏密钥' : '显示密钥'}
          </button>
        </div>
        {local && (
          <small>
            先启动本地服务。使用本地计费和 OpenAI 协议时，未启用认证可留空。请勿使用云端密钥。
          </small>
        )}
        <small>不勾选时，密钥仅本次启动有效。取消勾选将移除已记住的密钥。</small>
        {payment === 'plan' && (
          <small>
            仅填写对应地域与套餐的专用密钥。请核对服务商允许的客户端，额度未知。若无法列出模型，请手动填写套餐支持的
            ID。
          </small>
        )}
        <h3>选择模型</h3>
        <div className="row modelHeader">
          <label htmlFor="service-models">模型或部署 ID · {models.length} / 100</label>
          <button
            type="button"
            className="linkButton"
            onClick={() => void load()}
            disabled={!base || (!optional && !secret && (!keep || !original?.enabled))}
          >
            <Download />
            读取模型列表
          </button>
        </div>
        {models.length > 100 && (
          <span role="alert" className="error">
            每个连接最多添加 100 个模型
          </span>
        )}
        <textarea
          id="service-models"
          ref={modelField}
          name="models"
          value={names}
          rows={3}
          onChange={(e) => setNames(e.target.value)}
          placeholder="手动填写，每行一个 ID，或从列表选择"
        />
        {catalog.length > 0 && (
          <div className="catalog">
            <input
              aria-label="搜索可选模型"
              placeholder="搜索可选模型…"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
            <div className="row">
              <small>匹配 {matches.length} 项</small>
              <button
                type="button"
                className="linkButton"
                disabled={
                  !matches.length || combined.length > 100 || combined.length === models.length
                }
                onClick={() => setNames(combined.join('\n'))}
              >
                添加全部匹配项
              </button>
            </div>
            {combined.length > 100 && <small>超过 100 个模型，请缩小搜索范围或逐项选择。</small>}
            <div className="modelChoices">
              {matches.map((id) => (
                <button
                  type="button"
                  key={id}
                  aria-pressed={models.includes(id)}
                  disabled={models.length >= 100 && !models.includes(id)}
                  onClick={() =>
                    setNames(
                      (models.includes(id) ? models.filter((m) => m !== id) : [...models, id]).join(
                        '\n',
                      ),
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
            : '读取列表仅向上方地址发送请求。保存不会调用模型。'}
        </small>
        {models.length > 0 && models.length <= 100 && (
          <>
            <h3>模型窗口与输出</h3>
            <small>展开模型可单独调整。自动输出会随剩余空间降低。</small>
            {previewError && (
              <p role="alert" className="error">
                {previewError}
              </p>
            )}
            {models.map((model) => {
              const previous =
                keep && !secret
                  ? original?.effective.find((x) => x.model === model && x.source === 'endpoint')
                  : undefined;
              return (
                <ModelLimits
                  key={model}
                  metered={payment === 'metered'}
                  model={model}
                  info={
                    previous
                      ? { ...previous, price: preview.find((v) => v.model === model)?.price }
                      : preview.find((v) => v.model === model)
                  }
                  value={limits.find((v) => v.model === model) ?? { model }}
                  change={(next) =>
                    setLimits((items) => [...items.filter((v) => v.model !== model), next])
                  }
                />
              );
            })}
          </>
        )}
        <details>
          <summary>高级参数</summary>
          <div className="fieldGrid">
            <label>
              输出参数
              <select
                disabled={protocol !== 'chat-completions'}
                name="tokenField"
                value={tokenField}
                onChange={(e) => setField(e.target.value as SaveService['tokenField'])}
              >
                <option value="auto">Pi 自动判断</option>
                <option>max_tokens</option>
                <option>max_completion_tokens</option>
              </select>
            </label>
          </div>
        </details>
      </fieldset>
      {original && (
        <p className="hint">
          更新将清除旧测试结果。更换协议、地址或移除模型后，关联的旧对话仅可查看。
        </p>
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
        <button
          className="solid"
          type="submit"
          disabled={busy || !models.length || models.length > 100}
        >
          {busy ? '处理中…' : `保存服务 · ${models.length} 个模型`}
        </button>
      </footer>
    </form>
  );
}
