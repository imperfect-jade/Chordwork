import type { ChatClient, HostInfo, ModelInfo, ServiceView } from '@chordwork/client';
import {
  ArrowLeft,
  Check,
  CircleAlert,
  Cloud,
  Monitor,
  Plus,
  Puzzle,
  RefreshCw,
  Search,
  Settings2,
  Terminal,
  UserRound,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Accounts } from './Accounts.js';
import { MemorySettings } from './MemorySettings.js';
import {
  billing,
  limitSources,
  type Preset,
  ProviderMark,
  ProviderPicker,
  protocols,
  refOf,
  ServiceForm,
  sources,
} from './ServiceForm.js';
import { explain } from './useChat.js';

const tabs = [
  ['api', '模型服务', Cloud],
  ['accounts', '订阅账户', UserRound],
  ['tools', '本机 Harness', Monitor],
  ['plugins', '插件', Puzzle],
  ['terminal', '终端', Terminal],
  ['memory', '个性化与记忆', UserRound],
] as const;
type Page = (typeof tabs)[number][0] | 'pick' | 'providers' | 'form';
type Props = {
  chatId: string | undefined;
  projectId: string | undefined;
  client: ChatClient;
  models: ModelInfo[];
  selected: ModelInfo | undefined;
  locked: boolean;
  initial: 'pick' | 'api' | 'plugins';
  terminal: React.ReactNode;
  plugins: React.ReactNode;
  close: () => void;
  accept: (key: string) => void;
};

function state(s: ServiceView) {
  return !s.enabled
    ? '已停用'
    : s.source === 'anonymous'
      ? '本地免密'
      : !s.hasKey
        ? '缺少密钥'
        : s.source === 'demo'
          ? '演示'
          : '已配置';
}

function Resources({
  children,
  host,
  accounts,
  refresh,
  busy,
}: {
  children: React.ReactNode;
  host: HostInfo;
  accounts: boolean;
  refresh: () => void;
  busy: boolean;
}) {
  const states = {
    'signed-in': '已登录',
    'signed-out': '未登录',
    unknown: '暂无法查询',
    'api-key': 'API 密钥',
    builtin: '内置',
    unchecked: '未检查',
  };
  return (
    <section className="resources">
      {children}
      <div className="row">
        <div>
          <h2>{host.host}</h2>
          <small>
            {host.platform} ·{' '}
            {host.checkedAt ? new Date(host.checkedAt).toLocaleString() : '尚未运行版本与登录检查'}
          </small>
        </div>
        <button type="button" className="outline" onClick={refresh} disabled={busy}>
          <RefreshCw />
          {busy ? '检查中…' : '刷新状态'}
        </button>
      </div>
      <p>
        {accounts
          ? '以下账户仅供对应工具使用。登录状态无法证明订阅有效，套餐和剩余额度未知。'
          : '刷新仅执行已检测工具的版本和受支持的登录状态命令。外部工具暂未接入任务执行。'}
      </p>
      {host.harnesses
        .filter((h) => !accounts || h.login !== 'builtin')
        .map((h) => (
          <div key={h.name} className="hostItem">
            <div>
              <strong>{h.name}</strong>
              <small>
                {accounts
                  ? '套餐与额度 · 未知'
                  : (h.path ??
                    (h.login === 'builtin'
                      ? '内置运行时 · 独立对话'
                      : '未在执行主机的 PATH 中找到'))}
              </small>
            </div>
            <span className="badge">
              {accounts
                ? h.path
                  ? states[h.login]
                  : '未检测到工具'
                : (h.version ?? (h.path ? '已检测到' : '未检测到'))}
            </span>
          </div>
        ))}
    </section>
  );
}

type DetailsProps = {
  service: ServiceView;
  client: ChatClient;
  models: ModelInfo[];
  accept: (key: string) => void;
  edit: (modelsOnly?: boolean) => void;
  update: (list: ServiceView[]) => void;
  locked: boolean;
  selected: ModelInfo | undefined;
};

function Details({
  service: s,
  client,
  models,
  accept,
  edit,
  update,
  locked,
  selected,
}: DetailsProps) {
  const [tools, setTools] = useState(false);
  const [testing, setTesting] = useState('');
  const [remove, setRemove] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const editable = s.source === 'anonymous' || s.source === 'session' || s.source === 'keyring';
  const usable = s.enabled && (s.hasKey || s.source === 'anonymous');

  async function apply(action: 'disable' | 'enable' | 'remove' | 'test') {
    setBusy(true);
    setError('');
    try {
      if (action === 'test') {
        await client.testService({
          ...refOf(s),
          model: testing,
          ...(tools ? { kind: 'tools' as const } : {}),
          confirm: true,
        });
        update(await client.services());
      } else update(await client.serviceAction({ ...refOf(s), action }));
      setRemove(false);
      setTesting('');
    } catch (err) {
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="serviceDetail">
      <div className="row">
        <ProviderMark address={s.baseUrl} />
        <h2>{s.label}</h2>
        <span className={usable ? 'badge good' : 'badge'}>{state(s)}</span>
      </div>
      <p className="endpoint">{s.baseUrl}</p>
      <div className="facts">
        <span>
          <small>计费来源</small>
          {s.source === 'oauth' ? '订阅账户' : billing[s.billing]}
        </span>
        <span>
          <small>凭据来源</small>
          {sources[s.source]}
        </span>
        <span>
          <small>接口协议</small>
          {s.source === 'oauth'
            ? s.accountProvider === 'openai'
              ? 'OpenAI Responses'
              : 'Google Interactions'
            : protocols[s.protocol ?? 'chat-completions']}
        </span>
      </div>
      {editable && (
        <div className="actions">
          <button type="button" disabled={busy} className="outline" onClick={() => edit()}>
            {s.hasKey || s.source === 'anonymous' ? '编辑服务' : '补充密钥'}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void apply(s.enabled ? 'disable' : 'enable')}
          >
            {s.enabled ? '停用' : '启用'}
          </button>
          <button
            type="button"
            disabled={busy}
            className="danger"
            onClick={() => {
              setRemove(true);
              setTesting('');
            }}
          >
            移除
          </button>
        </div>
      )}
      {remove && (
        <div className="confirmation">
          <strong>移除「{s.label}」及其保存的凭据？</strong>
          <p>关联的历史对话会保留，之后只能查看。此操作无法撤销。</p>
          <footer>
            <button disabled={busy} type="button" onClick={() => setRemove(false)}>
              取消
            </button>
            <button
              type="button"
              className="danger"
              disabled={busy}
              onClick={() => void apply('remove')}
            >
              确认移除
            </button>
          </footer>
        </div>
      )}
      <div className="row modelTitle">
        <strong>已添加模型 · {s.models.length}</strong>
        {editable && (
          <button type="button" className="linkButton" disabled={busy} onClick={() => edit(true)}>
            <Plus />
            管理模型
          </button>
        )}
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {s.source !== 'demo' && (
        <small>每次只测试一项。工具检测只验证返回格式，不执行工具。图片能力未检测。</small>
      )}
      {s.effective.map(({ model: name, contextWindow, maxTokens, source, ceiling }) => {
        const override = s.limits.find((v) => v.model === name);
        const item = models.find((m) => m.service === s.id && m.name === name);
        const report = s.checks.find((c) => c.model === name && !c.kind);
        const tool = s.checks.find((c) => c.model === name && c.kind === 'tools');
        const active = item && selected?.key === item.key;
        return (
          <div className="serviceModel" key={name}>
            <div className="row">
              <strong>{name}</strong>
              <div className="actions">
                {s.source !== 'demo' && (
                  <button
                    disabled={!usable || busy}
                    type="button"
                    className="linkButton"
                    onClick={() => {
                      setTools(false);
                      setTesting(name);
                      setRemove(false);
                      setError('');
                    }}
                  >
                    测文本
                  </button>
                )}
                {s.source !== 'demo' && (
                  <button
                    type="button"
                    className="linkButton"
                    disabled={!usable || busy}
                    onClick={() => {
                      setTools(true);
                      setTesting(name);
                      setRemove(false);
                      setError('');
                    }}
                  >
                    测工具
                  </button>
                )}
                <button
                  type="button"
                  className="outline"
                  disabled={!usable || !item || busy}
                  onClick={() => item && accept(item.key)}
                >
                  {active ? '当前模型' : locked ? '新对话' : '选择'}
                </button>
              </div>
            </div>
            <small>
              {limitSources[source]} · 窗口 {contextWindow.toLocaleString()}（
              {override?.contextWindow ? '手动' : '自动'}） · 输出 {maxTokens.toLocaleString()}（
              {override?.maxTokens ? '手动' : '自动'}）
              {ceiling && ` · 最大输出 ${ceiling.toLocaleString()}`}
            </small>
            {report ? (
              <div className="report">
                <span className={report.ok ? 'success' : 'danger'}>{report.detail}</span>
                <small>
                  {new Date(report.at).toLocaleString()} · {report.elapsed} ms ·{' '}
                  {report.text ? '收到文本' : '无文本'} · {report.usage ? '已报告用量' : '用量未知'}
                </small>
              </div>
            ) : (
              <small>
                {s.source === 'demo' ? '仅回显输入' : !usable ? '当前不可用' : '文本未测试'}
              </small>
            )}
            {s.source !== 'demo' &&
              (tool ? (
                <div className="report">
                  <span className={tool.ok ? 'success' : 'danger'}>工具 · {tool.detail}</span>
                  <small>
                    {new Date(tool.at).toLocaleString()} · {tool.elapsed} ms ·{' '}
                    {tool.usage ? '已报告用量' : '用量未知'}
                  </small>
                </div>
              ) : (
                <small>工具调用未测试</small>
              ))}
            {testing === name && (
              <div className="confirmation">
                <strong>
                  <CircleAlert />
                  确认发送一次测试请求？
                </strong>
                <p>
                  向 {s.label} 的 {name} 发送{tools ? '模拟工具定义和固定指令' : '固定短句'}
                  ，最多输出 {Math.min(maxTokens, tools ? 128 : 64)}{' '}
                  token，可能计费。不发送对话或文件。
                </p>
                <footer>
                  <button type="button" disabled={busy} onClick={() => setTesting('')}>
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    className="solid"
                    onClick={() => void apply('test')}
                  >
                    {busy ? '正在测试…' : '确认测试'}
                  </button>
                </footer>
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
}

export default function Services({
  chatId,
  projectId,
  client,
  models,
  selected,
  locked,
  initial,
  terminal,
  plugins,
  close,
  accept,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [list, setList] = useState<ServiceView[]>([]);
  const [host, setHost] = useState<HostInfo>();
  const [query, setQuery] = useState('');
  const [id, setId] = useState(selected?.service ?? '');
  const [page, setPage] = useState<Page>(initial);
  const [preset, setPreset] = useState<Preset>();
  const [serviceQuery, searchServices] = useState('');
  const [original, setOriginal] = useState<ServiceView>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const connections = list.filter((s) =>
    [s.label, s.baseUrl, ...s.models].some((text) =>
      text.toLowerCase().includes(serviceQuery.trim().toLowerCase()),
    ),
  );
  const selectedService = connections.find((s) => s.id === id) ?? connections[0];

  const reload = useCallback(
    async (inspect = false) => {
      setBusy(true);
      setError('');
      try {
        const [all, machine] = await Promise.all([client.services(), client.host(inspect)]);
        setList(all);
        setHost(machine);
      } catch (err) {
        setError(explain(err));
      } finally {
        setBusy(false);
      }
    },
    [client],
  );
  useEffect(() => {
    dialog.current?.showModal();
    void reload();
  }, [reload]);

  const [focusModels, setFocusModels] = useState(false);
  const activeRow = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (page === 'api' && selectedService?.id)
      activeRow.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [page, selectedService?.id]);
  function form(s?: ServiceView, modelsOnly = false) {
    setFocusModels(modelsOnly);
    setOriginal(s);
    setPreset(undefined);
    setPage(s ? 'form' : 'providers');
    setError('');
  }
  function back() {
    setPage(page === 'form' && !original ? 'providers' : 'api');
  }
  const filtered = models.filter((m) =>
    [m.name, m.label, m.endpoint].join(' ').toLowerCase().includes(query.toLowerCase().trim()),
  );
  return (
    <dialog
      ref={dialog}
      className={page === 'pick' ? 'sheet chooseModel' : 'sheet manager'}
      onCancel={close}
      aria-label={page === 'pick' ? '选择模型' : '设置'}
    >
      <div className="row serviceHeader">
        {(page === 'form' || page === 'providers') && (
          <button type="button" aria-label="返回" onClick={back}>
            <ArrowLeft />
          </button>
        )}
        <h2>
          {page === 'pick'
            ? '选择模型'
            : page === 'form'
              ? original
                ? '编辑服务'
                : `配置连接 · ${preset?.[0]}`
              : page === 'providers'
                ? '选择服务商'
                : page === 'api'
                  ? '设置　/　模型服务'
                  : '设置'}
        </h2>
        <button type="button" aria-label="关闭" onClick={close}>
          <X />
        </button>
      </div>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {page === 'pick' ? (
        <>
          <p>
            {locked
              ? '选择其他模型时会新建对话，原历史留在当前连接。'
              : '仅显示已启用且具备凭据的模型，调用可能计费。'}
          </p>
          <div className="filter">
            <Search />
            <input
              aria-label="搜索模型"
              value={query}
              placeholder="搜索模型或服务"
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <div className="pickList">
            {filtered.map((m) => {
              const report = list
                .find((s) => s.id === m.service)
                ?.checks.find((c) => !c.kind && c.model === m.name);
              return (
                <button
                  type="button"
                  key={m.key}
                  className="modelRow"
                  onClick={() => accept(m.key)}
                >
                  <ProviderMark address={m.endpoint.startsWith('http') ? m.endpoint : ''} />
                  <span>
                    {m.name}
                    <small>
                      {m.label} · {m.endpoint} ·{' '}
                      {report ? (report.ok ? '文本已验证' : '测试未通过') : '未测试'}
                    </small>
                  </span>
                  {selected?.key === m.key && <Check />}
                </button>
              );
            })}
            {!filtered.length && <p>没有匹配的模型</p>}
          </div>
          <button type="button" className="secondary" onClick={() => setPage('api')}>
            <Settings2 />
            设置 · 模型服务
          </button>
        </>
      ) : page === 'providers' ? (
        <ProviderPicker
          choose={(p) => {
            setPreset(p);
            setPage('form');
          }}
        />
      ) : page === 'form' ? (
        <ServiceForm
          client={client}
          original={original}
          back={back}
          preset={preset}
          focusModels={focusModels}
          saved={(all, next) => {
            setList(all);
            searchServices('');
            setId(next);
            setPage('api');
          }}
        />
      ) : (
        <>
          <div className="row serviceNav">
            <nav>
              {tabs.map(([target, label, Icon]) => (
                <button
                  type="button"
                  key={target}
                  aria-pressed={page === target}
                  onClick={() => setPage(target)}
                >
                  <Icon />
                  {label}
                </button>
              ))}
            </nav>
            {page === 'api' && (
              <button type="button" className="solid" onClick={() => form()}>
                <Plus />
                新增服务
              </button>
            )}
          </div>
          {page === 'memory' ? (
            <MemorySettings client={client} chatId={chatId} projectId={projectId} />
          ) : page === 'plugins' ? (
            plugins
          ) : page === 'terminal' ? (
            terminal
          ) : page === 'api' ? (
            <div className="apiBrowser">
              <div className="serviceList">
                <div className="row">
                  <strong>服务 · {list.length}</strong>
                  <button
                    type="button"
                    aria-label="刷新清单"
                    title="刷新清单"
                    disabled={busy}
                    onClick={() => void reload()}
                  >
                    <RefreshCw />
                  </button>
                </div>
                <input
                  type="search"
                  aria-label="搜索服务或模型"
                  placeholder="搜索服务或模型…"
                  value={serviceQuery}
                  onChange={(e) => searchServices(e.target.value)}
                />
                <div className="connectionRows">
                  {connections.map((s) => (
                    <button
                      type="button"
                      key={s.id}
                      ref={s.id === selectedService?.id ? activeRow : undefined}
                      aria-pressed={s.id === selectedService?.id}
                      onClick={() => setId(s.id)}
                    >
                      <ProviderMark address={s.baseUrl} />
                      <span>
                        {s.label}
                        <small>
                          {s.models.length} 个模型 ·{' '}
                          {s.enabled && (s.hasKey || s.source === 'anonymous')
                            ? s.source === 'oauth'
                              ? '订阅账户'
                              : billing[s.billing]
                            : state(s)}
                        </small>
                      </span>
                    </button>
                  ))}
                </div>
              </div>
              {selectedService ? (
                <Details
                  key={selectedService.id + selectedService.revision}
                  service={selectedService}
                  client={client}
                  models={models}
                  accept={accept}
                  edit={(modelsOnly) => form(selectedService, modelsOnly)}
                  update={setList}
                  locked={locked}
                  selected={selected}
                />
              ) : list.length ? (
                <div className="emptyServices">
                  <Search />
                  <h2>没有匹配的连接</h2>
                  <button type="button" className="linkButton" onClick={() => searchServices('')}>
                    清空搜索
                  </button>
                </div>
              ) : (
                <div className="emptyServices">
                  <Cloud />
                  <h2>{busy ? '正在读取…' : '添加第一个 API 服务'}</h2>
                  <p>使用同一份密钥管理多个模型，可选择原生协议或兼容接口。</p>
                  <button type="button" className="solid" onClick={() => form()}>
                    添加服务
                  </button>
                </div>
              )}
            </div>
          ) : (
            host && (
              <Resources
                host={host}
                accounts={page === 'accounts'}
                refresh={() => void reload(true)}
                busy={busy}
              >
                {page === 'accounts' && <Accounts client={client} list={list} update={setList} />}
              </Resources>
            )
          )}
        </>
      )}
    </dialog>
  );
}
