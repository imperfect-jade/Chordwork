import type { ChatClient, HostInfo, SaveService, ServiceView } from '@chordwork/client';
import { clean } from './terminal.js';

const login: Record<HostInfo['harnesses'][number]['login'], string> = {
  'signed-in': '已登录，订阅与额度未知',
  'signed-out': '未登录',
  unknown: '无法查询',
  'api-key': 'API 密钥',
  builtin: '内置',
  unchecked: '未检查',
};

function showServices(list: ServiceView[]) {
  console.log('API 服务');
  if (!list.length) console.log('  未添加');
  for (const s of list) {
    const state = !s.enabled
      ? '已停用'
      : s.source === 'anonymous'
        ? '本地免密'
        : s.hasKey
          ? '已配置'
          : '缺少密钥';
    console.log(
      clean(
        `  ${s.id}  ${s.label} · ${state} · ${s.source} · ${s.source === 'oauth' ? '订阅登录' : `${s.billing} · ${s.protocol ?? 'chat-completions'}`} · ${s.baseUrl}`,
      ),
    );
    for (const { model, source, contextWindow, maxTokens, price } of s.effective) {
      const override = s.limits.find((v) => v.model === model);
      console.log(
        clean(
          `    ${model} · ${source === 'pi' ? 'Pi 目录' : source === 'endpoint' ? '服务商' : '估计值'} · 窗口 ${contextWindow}（${override?.contextWindow ? '手动' : '自动'}） · 输出 ${maxTokens}（${override?.maxTokens ? '手动' : '自动'}） · 输入空间 ${contextWindow - maxTokens}`,
        ),
      );
      if (s.billing === 'metered')
        console.log(
          price
            ? `    ${price.source === 'pi' ? 'Pi 内置' : '手动设置'} · ${price.currency}/百万 Token · 输入 ${price.input ?? '未知'} 输出 ${price.output ?? '未知'} 缓存读取 ${price.cacheRead ?? '未知'} 写入 ${price.cacheWrite ?? '未知'}`
            : '    价格未知',
        );
      const report = s.checks.find((c) => c.model === model && !c.kind);
      const tool = s.checks.find((c) => c.model === model && c.kind === 'tools');
      if (tool) console.log(clean(`    ${model} · 工具 · ${tool.detail}`));
      console.log(
        clean(
          `    ${model}  ${report ? `${report.detail} · ${new Date(report.at).toLocaleString()}` : '未测试'}`,
        ),
      );
    }
  }
}

export async function showResources(client: ChatClient, refresh = false, json = false) {
  const [services, host] = await Promise.all([client.services(), client.host(refresh)]);
  if (json) return console.log(JSON.stringify({ services, host }));
  console.log(
    clean(
      `${host.host} · ${host.platform} · ${host.checkedAt ? new Date(host.checkedAt).toLocaleString() : '尚未检查登录'}`,
    ),
  );
  showServices(services);
  console.log('本机 Harness 与账户');
  for (const h of host.harnesses) {
    const status = h.path || h.login === 'builtin' ? login[h.login] : '未检测到';
    console.log(clean(`  ${h.name} ${h.version ?? ''} · ${status}  ${h.path ?? ''}`));
  }
}

async function readProfile(): Promise<SaveService> {
  if (process.stdin.isTTY) throw new Error('请通过管道输入配置，勿在参数中填写密钥');
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > 65536) throw new Error('配置过大');
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(
      Buffer.concat(chunks)
        .toString()
        .replace(/^\uFEFF/, ''),
    );
    if (!data || typeof data !== 'object' || 'previous' in data) throw new Error();
    return {
      billing: 'metered',
      remember: false,
      tokenField: 'auto',

      ...data,
    };
  } catch {
    throw new Error('请输入完整的 JSON 服务配置，不包含 previous 字段');
  }
}

export async function manage(client: ChatClient, args: string[], json: boolean) {
  const [action, id, model, flag] = args;
  if (!args.length || (args.length === 1 && action === '--refresh'))
    return showResources(client, !!action, json);
  const display = (services: ServiceView[]) =>
    json ? console.log(JSON.stringify(services)) : showServices(services);
  if (action === 'login' && (id === 'openai' || id === 'google-ai-ultra') && args.length === 2) {
    if (id === 'google-ai-ultra')
      console.error(
        'Google 可能记录并人工审阅提示词与回复，请勿发送敏感数据。https://ai.google.dev/gemini-api/terms#unpaid-services',
      );
    const ticket = await client.login(id);
    console.error(
      `请在运行服务的本机浏览器打开链接，三分钟内完成授权。仅本次启动有效。\n${ticket.url}`,
    );
    let cancelled = false;
    const cancel = () => {
      cancelled = true;
    };
    process.once('SIGINT', cancel);
    try {
      while (!cancelled) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        if (cancelled) break;
        if ((await client.loginStatus(ticket.id)) === 'connected')
          return display(await client.services());
      }
    } finally {
      process.off('SIGINT', cancel);
      if (cancelled) await client.loginStatus(ticket.id, true).catch(() => {});
    }
    return;
  }
  if (action === 'add' && id === '--stdin' && args.length === 2)
    return display(await client.saveService(await readProfile()));
  const s = (await client.services()).find((s) => s.id === id);
  if (!s) throw new Error('请使用 services 查看服务 ID');
  const ref = { id: s.id, revision: s.revision };
  if (
    (action === 'test' || action === 'test-tools') &&
    model &&
    flag === '--live' &&
    args.length === 4
  ) {
    const result = await client.testService({
      ...ref,
      model,
      ...(action === 'test-tools' ? { kind: 'tools' as const } : {}),
      confirm: true,
    });
    console.log(json ? JSON.stringify(result) : clean(`${result.detail} · ${result.elapsed} ms`));
    if (!result.ok) process.exitCode = 1;
  } else if (action === 'discover' && args.length === 2) {
    const ids = await client.discover(ref);
    console.log(json ? JSON.stringify(ids) : clean(ids.join('\n')));
  } else if (action === 'edit' && model === '--stdin' && args.length === 3) {
    return display(await client.saveService({ ...(await readProfile()), previous: ref }));
  } else if (
    ((action === 'enable' || action === 'disable') && args.length === 2) ||
    (action === 'remove' && model === '--yes' && args.length === 3)
  ) {
    return display(await client.serviceAction({ ...ref, action }));
  } else throw new Error('请检查 services 参数。试调需 --live，移除需 --yes');
}
