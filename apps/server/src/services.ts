import { createHash, randomUUID } from 'node:crypto';
import {
  type ChatStore,
  createPiRuntime,
  loginAccount,
  type PiAccount,
  type PiConnection,
  piLimits,
  piPrice,
  systemCredentials,
} from '@chordwork/adapters';
import {
  type AccountProvider,
  automaticOutput,
  type ConnectionInput,
  type ModelInfo,
  type SaveService,
  type ServiceAction,
  type ServiceCheck,
  type ServiceRecord,
  type ServiceView,
  serviceSchema,
} from '@chordwork/contracts';
import { ChatError } from '@chordwork/core';
import { listRemoteModels, testConnection, testTools } from './test-connection.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 32);
const protocolKey = (s: Pick<ServiceRecord, 'protocol'>) =>
  s.protocol && s.protocol !== 'chat-completions' ? [s.protocol] : [];
const reference = (s: ServiceRecord) => hash(JSON.stringify([s.id, ...protocolKey(s), s.baseUrl]));
const editable = (s: ServiceRecord) =>
  s.source === 'anonymous' || s.source === 'session' || s.source === 'keyring';

function allowsAnonymous(base: string, protocol: ServiceRecord['protocol']) {
  return (
    ['127.0.0.1', '[::1]'].includes(new URL(base).hostname) &&
    (!protocol || protocol === 'chat-completions' || protocol === 'responses')
  );
}
function normalize(value: string) {
  try {
    const url = new URL(value);
    const base = url.href.replace(/\/+$/, '');
    if (
      /\/(chat\/completions|responses|messages|models)$/i.test(base) ||
      url.href.includes('?') ||
      url.href.includes('#')
    )
      throw new Error();
    createPiRuntime({
      baseUrl: base,
      model: 'validation',
      apiKey: 'validation',
      contextWindow: 8192,
      maxTokens: 64,
    });
    return base;
  } catch {
    throw new ChatError(
      400,
      '请填写 HTTPS 或回环 IP 的 API 根地址，不含账号、查询参数和 /chat/completions 等操作路径',
    );
  }
}

function modelInfo(s: ServiceRecord, name: string): ModelInfo {
  const identity =
    s.source === 'demo'
      ? 'chordwork:local-demo'
      : editable(s) || s.source === 'oauth'
        ? JSON.stringify([s.id, ...protocolKey(s), s.baseUrl, name])
        : JSON.stringify([s.baseUrl, name]);
  return {
    key: hash(identity),
    billing: s.billing,
    name,
    endpoint: s.source === 'demo' ? '本机模拟' : new URL(s.baseUrl).origin,
    label: s.label,
    service: s.id,
  };
}

type LimitInput = Pick<ServiceRecord, 'baseUrl' | 'protocol' | 'limits' | 'endpointLimits'>;
function resolveLimit(s: LimitInput, model: string): ServiceView['effective'][number] {
  const endpoint = s.endpointLimits?.find((v) => v.model === model);
  const known = endpoint ?? piLimits(s.baseUrl, s.protocol, model);
  const override = s.limits.find((v) => v.model === model);
  const contextWindow = override?.contextWindow ?? known?.capacity ?? 32768;
  const maxTokens =
    override?.maxTokens ??
    automaticOutput(
      contextWindow,
      known?.ceiling,
      !!known || override?.contextWindow !== undefined,
    );
  if (known && (contextWindow > known.capacity || maxTokens > (known.ceiling ?? Infinity)))
    throw new ChatError(400, '配置超过已识别的模型容量或最大输出');
  if (contextWindow - maxTokens < 1024)
    throw new ChatError(
      400,
      `窗口 ${contextWindow}，输出 ${maxTokens}，剩余 ${contextWindow - maxTokens} Token。请至少留出 1024 Token 或恢复自动配置`,
    );
  const price = override?.price
    ? {
        ...override.price,
        source: 'manual' as const,
        version: hash(JSON.stringify(override.price)),
      }
    : piPrice(s.baseUrl, s.protocol, model);
  return {
    model,
    ...(price && { price }),
    source: endpoint ? 'endpoint' : known ? 'pi' : 'estimate',
    ...known,
    contextWindow,
    maxTokens,
  };
}
function connection(s: ServiceRecord, model: string, key: string): PiConnection {
  const { contextWindow, maxTokens, price } = resolveLimit(s, model);
  return {
    billing: s.billing,
    price: s.billing === 'metered' ? price : undefined,
    baseUrl: s.baseUrl,
    protocol: s.protocol,
    anonymous: s.source === 'anonymous',
    apiKey: key,
    model,
    contextWindow,
    maxTokens,
    autoOutput: s.limits.find((v) => v.model === model)?.maxTokens === undefined,
    tokenField: s.tokenField,
  };
}

export class Services {
  private accounts = new Map<string, { account: PiAccount; stop: AbortController }>();
  private pending?:
    | {
        id: string;
        stop: AbortController;
        timer: NodeJS.Timeout;
        account?: PiAccount;
        failed?: boolean;
      }
    | undefined;

  async login(provider: AccountProvider) {
    if (this.pending) throw new ChatError(409, '已有登录正在进行，请取消或等待超时');
    if ([...this.accounts.values()].some((a) => a.account.provider === provider))
      throw new ChatError(409, '请先退出该账户');
    const id = randomUUID();
    const stop = new AbortController();
    const attempt: NonNullable<Services['pending']> = {
      id,
      stop,
      timer: setTimeout(() => this.cancel(), 180000),
    };
    this.pending = attempt;
    const ticket = new Promise<{ id: string; url: string }>((resolve, reject) => {
      stop.signal.addEventListener('abort', () => reject(new ChatError(409, '登录已取消或超时')), {
        once: true,
      });
      void loginAccount(
        provider,
        () => this.store.deviceId(),
        stop.signal,
        (url) => resolve({ id, url }),
      ).then(
        (account) => {
          attempt.account = account;
        },
        () => {
          attempt.failed = true;
          reject(new ChatError(502, '无法启动登录，请检查本机回调端口是否被占用'));
        },
      );
    });
    try {
      return await ticket;
    } catch (e) {
      if (this.pending === attempt) this.cancel();
      throw e;
    }
  }

  private cancel() {
    const attempt = this.pending;
    if (!attempt) return;
    this.pending = undefined;
    clearTimeout(attempt.timer);
    attempt.stop.abort();
  }
  poll({ id, cancel }: { id: string; cancel: boolean }) {
    const attempt = this.pending;
    if (!attempt || attempt.id !== id) throw new ChatError(404, '登录已结束或超时');
    if (cancel) {
      this.cancel();
      return 'cancelled';
    }
    if (attempt.failed) {
      this.cancel();
      throw new ChatError(502, '授权未完成，请核对账户资格与网络后重新登录');
    }
    const { account, stop } = attempt;
    if (!account) return 'pending';
    clearTimeout(attempt.timer);
    this.pending = undefined;
    this.accounts.set(id, { account, stop });
    this.records.set(id, {
      id,
      label: account.provider === 'openai' ? 'ChatGPT' : 'Google AI Ultra',
      revision: 1,
      source: 'oauth',
      accountProvider: account.provider,
      billing: 'plan',
      baseUrl: account.baseUrl,
      models: account.models,
      enabled: true,
      checks: [],
      limits: [],
      tokenField: 'auto',
    });
    return 'connected';
  }
  close() {
    this.cancel();
    for (const { stop } of this.accounts.values()) stop.abort();
    this.accounts.clear();
  }

  private records = new Map<string, ServiceRecord>();
  private keys = new Map<string, string>();
  // Only reuse limits returned by explicit discovery for the same connection and credential.
  private catalogs = new Map<string, ServiceRecord['endpointLimits']>();
  private catalogKey(
    base: string,
    protocol: ServiceRecord['protocol'],
    secret?: string,
    id?: string,
  ) {
    return hash(JSON.stringify([base, protocol ?? 'chat-completions', secret, id]));
  }
  private rememberCatalog(key: string, result: Awaited<ReturnType<typeof listRemoteModels>>) {
    if (this.catalogs.size >= 32) this.catalogs.delete(this.catalogs.keys().next().value ?? '');
    this.catalogs.set(key, result.limits);
    return result.models;
  }
  private testing = new Set<string>();

  constructor(
    private store: ChatStore,
    private vault = systemCredentials,
  ) {
    for (const raw of store.loadServices()) {
      const s = serviceSchema.parse(raw);
      if (
        (s.source === 'anonymous' &&
          (s.billing !== 'local' || !allowsAnonymous(s.baseUrl, s.protocol))) ||
        !editable(s) ||
        normalize(s.baseUrl) !== s.baseUrl
      )
        throw new Error('模型服务配置无效');
      this.records.set(s.id, s);
      if (s.source === 'keyring') {
        try {
          const secret = vault.get(reference(s));
          if (secret) this.keys.set(s.id, secret);
        } catch {
          /* Keep history readable when the operating system's vault is locked. */
        }
      }
    }
  }

  // Preserve the original one-model API and startup environment bindings.
  attach(input: ConnectionInput, source: 'legacy' | 'environment' | 'demo') {
    const baseUrl = normalize(input.baseUrl);
    const existing = [...this.records.values()].find(
      (s) =>
        s.source !== 'oauth' &&
        !editable(s) &&
        s.baseUrl === baseUrl &&
        s.models.includes(input.model),
    );
    if (existing && source !== existing.source) throw new ChatError(409, '启动连接不能被覆盖');
    const s: ServiceRecord = {
      id: existing?.id ?? randomUUID(),
      revision: (existing?.revision ?? 0) + 1,
      label: source === 'demo' ? '本机演示' : source === 'environment' ? '启动环境' : '临时连接',
      models: [input.model],
      baseUrl,
      billing: source === 'demo' ? 'local' : 'metered',
      limits: [],
      tokenField: 'auto',
      source,
      enabled: true,
      checks: [],
    };
    this.records.set(s.id, s);
    this.keys.set(s.id, input.apiKey);
    return modelInfo(s, input.model);
  }

  list(): ServiceView[] {
    return [...this.records.values()].map((s) => {
      const effective = s.models.map((m) => {
        const info = resolveLimit(s, m);
        if (s.billing !== 'metered') delete info.price;
        return info;
      });
      const first = effective[0];
      if (!first) throw Error('Missing model');
      return {
        ...s,
        effective,
        contextWindow: first.contextWindow,
        maxTokens: first.maxTokens,
        hasKey: this.keys.has(s.id) || this.accounts.has(s.id),
      };
    });
  }
  preview(input: Pick<ServiceRecord, 'baseUrl' | 'models' | 'protocol'>) {
    const baseUrl = normalize(input.baseUrl);
    return input.models.map((model) => resolveLimit({ ...input, baseUrl, limits: [] }, model));
  }
  available() {
    return this.list()
      .filter((s) => s.enabled && (s.hasKey || s.source === 'anonymous'))
      .flatMap((s) => s.models.map((m) => modelInfo(s, m)));
  }

  resolve(key: string) {
    const info = this.available().find((m) => m.key === key);
    if (!info?.service) return;
    const service = this.records.get(info.service);
    const secret = this.keys.get(info.service);
    const session = this.accounts.get(info.service);
    if (service && session)
      return {
        info,
        config: { ...connection(service, info.name, 'managed'), account: session.account },
      };
    if (service?.source === 'anonymous')
      return { info, config: connection(service, info.name, 'local') };
    if (service && secret) return { info, config: connection(service, info.name, secret) };
  }

  private current(ref: { id: string; revision: number }) {
    const s = this.records.get(ref.id);
    if (!s) throw new ChatError(404, '连接不存在');
    if (s.revision !== ref.revision) throw new ChatError(409, '配置已经更新，请刷新后再操作');
    return s;
  }

  private commit(old: ServiceRecord | undefined, next: ServiceRecord | undefined, secret?: string) {
    const previous = old?.source === 'keyring' ? reference(old) : null;
    const target = next?.source === 'keyring' ? reference(next) : null;
    const priorKey = old ? this.keys.get(old.id) : undefined;
    const write = target && secret && (target !== previous || priorKey !== secret);
    let wrote = false;
    try {
      if (write && target && secret) {
        this.vault.set(target, secret);
        wrote = true;
      }
      if (previous && previous !== target) this.vault.remove(previous);
      if (next && editable(next)) this.store.storeService(next.id, serviceSchema.parse(next));
      else if (!next && old) this.store.removeService(old.id);
    } catch {
      try {
        if (wrote && target && target !== previous) this.vault.remove(target);
        if (previous && priorKey) this.vault.set(previous, priorKey);
      } catch {
        /* Never include a native credential error in a response. */
      }
      throw new ChatError(503, '无法更新系统凭据库或本机存储，请检查权限和解锁状态');
    }
    if (next) {
      this.records.set(next.id, next);
      if (next.source === 'anonymous') this.keys.delete(next.id);
      else if (secret) this.keys.set(next.id, secret);
    } else if (old) {
      this.records.delete(old.id);
      this.keys.delete(old.id);
    }
    return this.list();
  }

  save(input: SaveService) {
    const old = input.previous ? this.current(input.previous) : undefined;
    if (old && !editable(old)) throw new ChatError(403, '请从启动环境修改此连接');
    const { label, billing, models, maxTokens, contextWindow, tokenField, remember } = input;
    const baseUrl = normalize(input.baseUrl);
    const changed =
      old &&
      (old.baseUrl !== baseUrl ||
        (old.protocol ?? 'chat-completions') !== (input.protocol ?? 'chat-completions'));
    if (input.limits && (maxTokens !== undefined || contextWindow !== undefined))
      throw new ChatError(400, '请仅使用逐模型参数');
    const limits: ServiceRecord['limits'] = changed
      ? []
      : (input.limits ??
        (maxTokens !== undefined || contextWindow !== undefined
          ? models.map((model) => ({ model, maxTokens, contextWindow }))
          : (old?.limits.filter((v) => models.includes(v.model)) ?? [])));
    if (
      new Set(limits.map((v) => v.model)).size !== limits.length ||
      limits.some((v) => !models.includes(v.model))
    )
      throw new ChatError(400, '模型参数重复或模型未启用');

    if (
      input.protocol === 'gemini' &&
      models.some((id) => !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(id))
    )
      throw new ChatError(400, '请填写不带 models/ 前缀的 Gemini 模型 ID');
    const secret =
      input.apiKey ??
      (old &&
      old.billing === billing &&
      old.baseUrl === baseUrl &&
      (old.protocol ?? 'chat-completions') === (input.protocol ?? 'chat-completions')
        ? this.keys.get(old.id)
        : undefined);
    if (!secret && (remember || billing !== 'local' || !allowsAnonymous(baseUrl, input.protocol)))
      throw new ChatError(400, '需要输入 API 密钥。变更计费来源、协议或接口地址时不能沿用原密钥');
    if (secret && secret.length >= 6 && [label, baseUrl, ...models].some((v) => v.includes(secret)))
      throw new ChatError(400, '请勿在服务名称、接口地址或模型 ID 中填写密钥');
    const lookup = this.catalogKey(
      baseUrl,
      input.protocol,
      secret,
      input.apiKey ? undefined : old?.id,
    );
    const discovered =
      this.catalogs.get(lookup) ?? (!changed && !input.apiKey ? old?.endpointLimits : undefined);
    const endpointLimits = discovered?.filter((v) => models.includes(v.model)).slice(0, 100);
    for (const model of models)
      resolveLimit({ baseUrl, protocol: input.protocol, limits, endpointLimits }, model);
    const next: ServiceRecord = {
      endpointLimits,
      id: old?.id ?? randomUUID(),
      revision: (old?.revision ?? 0) + 1,
      label,
      protocol: input.protocol,
      baseUrl,
      billing,
      models,
      limits:
        billing !== 'metered' || (old && old.billing !== billing)
          ? limits.map(({ price: _price, ...v }) => v)
          : limits,
      tokenField,
      source: !secret ? 'anonymous' : remember ? 'keyring' : 'session',
      enabled: old?.enabled ?? true,
      checks: [],
    };
    return this.commit(old, next, secret);
  }

  action(input: ServiceAction) {
    const old = this.current(input);
    if (old.source === 'oauth' && input.action === 'remove') {
      this.accounts.get(old.id)?.stop.abort();
      this.accounts.delete(old.id);
      this.records.delete(old.id);
      return this.list();
    }
    if (!editable(old)) throw new ChatError(403, '此连接由启动环境管理');
    return this.commit(
      old,
      input.action === 'remove'
        ? undefined
        : { ...old, enabled: input.action === 'enable', revision: old.revision + 1 },
    );
  }

  async catalog(input: {
    protocol?: ServiceRecord['protocol'];
    baseUrl: string;
    apiKey?: string | undefined;
  }) {
    const base = normalize(input.baseUrl);
    if (!input.apiKey && !allowsAnonymous(base, input.protocol))
      throw new ChatError(400, '需要输入 API 密钥');
    return this.rememberCatalog(
      this.catalogKey(base, input.protocol, input.apiKey),
      await listRemoteModels(base, input.apiKey, input.protocol),
    );
  }
  async discover(input: Pick<ServiceRecord, 'id' | 'revision'>) {
    const s = this.current(input);
    const secret = this.keys.get(s.id);
    if (!s.enabled || (!secret && s.source !== 'anonymous') || !editable(s))
      throw new ChatError(409, '服务未启用或凭据不可用');
    const ids = await listRemoteModels(s.baseUrl, secret, s.protocol);
    this.current(input);
    return this.rememberCatalog(this.catalogKey(s.baseUrl, s.protocol, secret, s.id), ids);
  }

  async check(input: ServiceCheck) {
    const s = this.current(input);
    const config = this.resolve(modelInfo(s, input.model).key)?.config;
    if (!config || !s.models.includes(input.model) || input.confirm !== true)
      throw new ChatError(409, '请先启用服务并配置对应模型和密钥');
    const key = modelInfo(s, input.model).key;
    if (this.testing.has(key)) throw new ChatError(409, '该模型正在测试');
    this.testing.add(key);
    try {
      const report = await (input.kind === 'tools' ? testTools(config) : testConnection(config));
      const latest = this.current(input);
      const updated = {
        ...latest,
        checks: [
          ...latest.checks.filter((c) => c.model !== input.model || c.kind !== input.kind),
          report,
        ],
      };
      if (editable(updated)) this.store.storeService(s.id, serviceSchema.parse(updated));
      this.records.set(s.id, updated);
      return report;
    } finally {
      this.testing.delete(key);
    }
  }
}
