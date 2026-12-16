import type { ChatClient, Project, ResourceEntry } from '@chordwork/client';
import { Activity, ChartColumn, ExternalLink, RefreshCw, Timer } from 'lucide-react';
import { useEffect, useState } from 'react';
import { ChartPreference, chartId } from './debug/ChartSlot.js';
import { explain } from './useChat.js';
import './plugins.css';

type Props = {
  client: ChatClient;
  project: Project | undefined;
  readable: boolean;
  ready: boolean;
  webAccess: boolean;
  initialMcp: boolean;
  grantedChat: string | undefined;
  selected: string | undefined;
  select: (entry: ResourceEntry | undefined) => void;
};
const kinds = { skills: 'Skill', extensions: '扩展', prompts: '提示词模板', themes: '主题' };
const states = { extensions: '未验证 · 不执行', prompts: '未展开', themes: '未应用' };
const labels = { user: '个人', project: '项目' };
const pages = ['Chordwork 官方', '第三方资源', 'MCP'] as const;
type Page = (typeof pages)[number];

function TraceSwitch({ client }: { client: ChatClient }) {
  const [enabled, set] = useState<boolean>();
  const [busy, save] = useState(false);
  const [error, fail] = useState('');
  useEffect(() => {
    let active = true;
    client.debugSettings().then(
      (s) => {
        if (active) set(s.enabled);
      },
      (e) => {
        if (active) fail(explain(e));
      },
    );
    return () => {
      active = false;
    };
  }, [client]);
  async function change(value: boolean) {
    save(true);
    set(value);
    fail('');
    try {
      set((await client.debugSettings({ enabled: value })).enabled);
    } catch (e) {
      set(enabled);
      fail(explain(e));
    } finally {
      save(false);
    }
  }
  return (
    <div>
      <label>
        <input
          type="checkbox"
          checked={!!enabled}
          disabled={busy || enabled === undefined}
          onChange={(e) => void change(e.target.checked)}
        />
        记录明细
      </label>
      {error && <small role="alert">{error}</small>}
    </div>
  );
}

function Official({ client, project, readable }: Props) {
  return (
    <>
      <p>由 Chordwork 随应用发布和更新。</p>
      <div className="pluginRow">
        <Activity />
        <div>
          <strong>请求调试</strong>
          <small>本地服务 · 所有对话</small>
          <p>记录模型请求、工具调用和 Token 用量。明细保留 7 天，关闭后保留已有记录。</p>
        </div>
        <TraceSwitch client={client} />
      </div>
      <div className="pluginRow">
        <ChartColumn />
        <div>
          <strong>Token 分布图</strong>
          <small>当前浏览器 · 调试面板</small>
          <p>按回合或请求展示用量。关闭后仍可查看数值表格。</p>
        </div>
        <div>
          <ChartPreference id={chartId} />
        </div>
      </div>
      <div className="pluginRow">
        <Timer />
        <div>
          <strong>帧时间分析</strong>
          <small>Agent 工具 · 1.0.0 · 单轮</small>
          <p>
            {project && readable
              ? '在输入框的「更多操作」中指定项目内的 JSON 报告，发送时启用。'
              : '打开项目对话并授权读取文件后，可在「更多操作」中指定 JSON 报告。'}
          </p>
        </div>
        <span className="badge">按需启用</span>
      </div>
    </>
  );
}

function Catalog({
  page,
  client,
  project,
  readable,
  ready,
  selected,
  select,
}: Props & { page: Page }) {
  const [items, list] = useState<ResourceEntry[]>();
  const [configs, show] = useState<Awaited<ReturnType<ChatClient['mcpPreview']>>>();
  const [error, fail] = useState('');
  const [query, search] = useState('');
  const [kind, filter] = useState('');
  const [scope, limit] = useState('');

  const id = readable ? project?.id : undefined;
  const binding = project?.bindingVersion;
  const mcp = page === 'MCP';
  const busy = !error && !(mcp ? configs : items);
  useEffect(() => {
    if (!busy) return;
    const controller = new AbortController();
    const signal = controller.signal;
    const target = id && binding !== undefined ? { id, bindingVersion: binding } : undefined;
    async function load() {
      try {
        if (mcp) {
          const data = await client.mcpPreview(target, signal);
          if (!signal.aborted) show(data);
        } else {
          const data = await client.resources(target, signal);
          if (!signal.aborted) list(data);
        }
      } catch (e) {
        if (!signal.aborted) fail(explain(e));
      }
    }
    void load();
    return () => controller.abort();
  }, [client, id, binding, mcp, busy]);
  const matches = (name: string, origin: string) =>
    (!scope || scope === origin) && name.toLowerCase().includes(query.trim().toLowerCase());
  const entries = items?.filter(
    (e) => (!kind || kind === e.kind) && matches([e.name, e.source].join(' '), e.scope),
  );
  const servers = configs?.flatMap((f) =>
    f.entries.filter((e) => matches(e.name, f.scope)).map((e) => ({ ...e, scope: f.scope })),
  );
  return (
    <>
      <p>
        {id
          ? `个人目录和项目「${project?.name}」`
          : project
            ? '仅个人目录 · 开启项目文件访问后可查看项目资源'
            : '仅个人目录 · 进入项目对话可查看项目资源'}
      </p>
      <div className="pluginFilters">
        <input
          type="search"
          aria-label="搜索插件"
          placeholder={mcp ? '搜索服务名' : '搜索名称或路径'}
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        {id && (
          <select
            className="shellPicker"
            aria-label="资源范围"
            value={scope}
            onChange={(e) => limit(e.target.value)}
          >
            <option value="">全部范围</option>
            <option value="user">个人</option>
            <option value="project">当前项目</option>
          </select>
        )}
        {!mcp && (
          <select
            className="shellPicker"
            aria-label="资源类型"
            value={kind}
            onChange={(e) => filter(e.target.value)}
          >
            <option value="">全部类型</option>
            {Object.entries(kinds).map(([key, value]) => (
              <option key={key} value={key}>
                {value}
              </option>
            ))}
          </select>
        )}
        <button
          className="outline"
          type="button"
          disabled={busy}
          onClick={() => {
            list(undefined);
            show(undefined);
            fail('');
          }}
        >
          <RefreshCw />
          刷新
        </button>
      </div>
      <p>
        {mcp
          ? '以下为外部 mcp.json 的只读预览，浏览时不会连接。'
          : '本地 Pi 资源，发布者未验证。仅选中的 Skill 正文会发送给模型，限当前一轮。'}
      </p>
      {busy && <p role="status">正在读取…</p>}
      {error && <p role="alert">{error}</p>}
      {configs?.map(
        (f) =>
          f.invalid && (
            <p role="alert" key={f.scope}>
              {labels[f.scope]} mcp.json 无法读取或格式不受支持。
            </p>
          ),
      )}
      {servers?.map((s) => (
        <div className="pluginRow" key={s.scope + s.name}>
          <div>
            <strong>{s.name}</strong>
            <small>
              {labels[s.scope]} ·{' '}
              {
                { stdio: '本地进程', http: '远程 HTTP', override: '项目覆盖', unknown: '未知类型' }[
                  s.kind
                ]
              }
              {s.enabled === undefined ? '' : s.enabled ? ' · 配置启用' : ' · 配置停用'}
            </small>
          </div>
          <span className="badge">未连接</span>
        </div>
      ))}
      {entries?.map((e) => (
        <div className="pluginRow" key={e.id}>
          <div>
            <strong>{e.name}</strong>
            <small>
              {kinds[e.kind]} · {labels[e.scope]} · {e.source}
            </small>
          </div>
          {e.kind === 'skills' ? (
            <button
              type="button"
              className="outline"
              disabled={!ready}
              onClick={() => select(e.id === selected ? undefined : e)}
            >
              {e.id === selected ? '取消选择' : '本轮使用'}
            </button>
          ) : (
            <span className="badge">{states[e.kind]}</span>
          )}
        </div>
      ))}
      {(entries?.length === 0 || servers?.length === 0) && !configs?.some((f) => f.invalid) && (
        <p role="status">
          {scope || kind || query
            ? '没有匹配项'
            : mcp
              ? '未发现 MCP 服务声明'
              : '未发现本地 Pi 资源'}
        </p>
      )}
    </>
  );
}

function WebAccess({ client, project, webAccess, grantedChat }: Props) {
  async function save(action: { enabled: boolean } | { revoke: string }) {
    checking(true);
    fail('');
    setInfo('');
    try {
      await client.setWebAccess(action);
    } catch (e) {
      fail(explain(e));
    } finally {
      checking(false);
    }
  }
  const [info, setInfo] = useState('');
  const [error, fail] = useState('');
  const [busy, checking] = useState(false);
  const [lifetime] = useState(() => new AbortController());
  useEffect(() => () => lifetime.abort(), [lifetime]);
  async function test() {
    checking(true);
    fail('');
    setInfo('');
    try {
      const data = await client.checkWebAccess(lifetime.signal);
      setInfo(`握手成功 · ${data.version} · 已断开 · ${data.tools.join('、') || '未启用任何工具'}`);
    } catch (e) {
      if (!lifetime.signal.aborted) fail(explain(e));
    } finally {
      checking(false);
    }
  }
  return (
    <div className="pluginRow webAccess">
      <div>
        <strong>pi-web-access</strong>
        <small>第三方 · nicobailon · 0.48.0 · Node.js / stdio</small>
        <p>
          搜索、网页读取、结果续读和来源核查。全局启用后，新回合会向模型提供工具。联网按会话审批模式执行。搜索服务取决于本机配置，查询和网址可能发送给第三方。请勿提供敏感信息。
        </p>
        {project?.sandboxRequired && <p>当前项目强制离线，不会注册网页工具。</p>}
        <div className="pluginFilters">
          <button type="button" className="outline" disabled={busy} onClick={() => void test()}>
            {busy ? '测试中…' : '测试连接'}
          </button>
          <button
            type="button"
            className="solid"
            disabled={busy}
            onClick={() => void save({ enabled: !webAccess })}
          >
            {webAccess ? '全局停用' : '全局启用'}
          </button>
          {grantedChat && (
            <button
              type="button"
              className="outline"
              disabled={busy}
              onClick={() => void save({ revoke: grantedChat })}
            >
              撤销本会话联网授权
            </button>
          )}
        </div>
        {info && <small role="status">{info}</small>}
        {error && <small role="alert">{error}</small>}
        <small>
          测试或启用时会以本地服务账户运行第三方程序，可访问该账户的文件、环境变量和网络。测试仅检查连接和工具清单。
        </small>
      </div>
    </div>
  );
}
export default function Plugins(props: Props) {
  const [page, set] = useState<Page>(props.initialMcp ? 'MCP' : 'Chordwork 官方');
  return (
    <section className="pluginCenter" aria-label="插件管理">
      <div className="pluginHeader">
        <h3>插件管理</h3>
        <a href="https://pi.dev/packages" target="_blank" rel="noopener noreferrer">
          Pi 包目录 <ExternalLink />
        </a>
      </div>
      <div className="pluginTabs">
        {pages.map((label) => (
          <button
            key={label}
            type="button"
            aria-pressed={page === label}
            onClick={() => set(label)}
          >
            {label}
          </button>
        ))}
      </div>
      {page === 'MCP' && <WebAccess {...props} />}
      {page === 'Chordwork 官方' ? (
        <Official {...props} />
      ) : (
        <Catalog key={page} {...props} page={page} />
      )}
    </section>
  );
}
