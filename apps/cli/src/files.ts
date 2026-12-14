import { type ChatClient, changeLabel, type RecoveryTarget, type Turn } from '@chordwork/client';
import { getProject } from './projects.js';

export const fileUsage = `  files list <项目ID> [目录] | files read <项目ID> <路径>
  files search <项目ID> path|text <关键词> | files mkdir <项目ID> <目录>
  files create <项目ID> <路径> --stdin | files save <项目ID> <路径> <版本> --stdin
  files review <对话ID> <回合ID> <路径> | files undo <对话ID> <回合ID> <路径> --yes
  files undo-turn|restore <对话ID> <回合ID> [--path 路径]... [--confirm 预览确认码]
  旧版建议可用 files apply <对话ID> <回合ID> <路径> --yes
  授权读取后，模型可搜索 .env 等隐藏文件，也能按路径读取忽略项。`;

async function stdin(keepBom: boolean) {
  if (process.stdin.isTTY) throw new Error('请通过管道传入 UTF-8 文本');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error('文件超过 1 MiB');
    chunks.push(chunk);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: keepBom }).decode(
      Buffer.concat(chunks),
    );
  } catch {
    throw new Error('请输入有效的 UTF-8 文本');
  }
}

export async function fileCommand(
  client: ChatClient,
  args: string[],
  json: boolean,
  partial?: () => void,
  shownBinding?: number,
) {
  const [action, id, path, value, flag] = args;
  const output = (data: unknown, text: string) => (json ? JSON.stringify(data) : text);
  if (!id) throw new Error(fileUsage);
  const binding = async () => shownBinding ?? (await getProject(client, id)).bindingVersion;
  if (action === 'list' && args.length <= 3) {
    const data = await client.listFiles(id, path, await binding());
    const rows = data.entries.map((e) => e.path + (e.directory ? '/' : ''));
    return output(
      data,
      [
        ...rows,
        `共 ${rows.length} 项 · 跳过 ${data.skipped} 项${data.readOnly ? ' · 目录只读' : ''}`,
      ].join('\n'),
    );
  }
  if (!path) throw new Error(fileUsage);
  if (action === 'undo-turn' || action === 'restore') {
    const paths: string[] = [];
    let confirmation: string | undefined;
    for (let i = 3; i < args.length; i += 2) {
      const option = args[i];
      const value = args[i + 1];
      if (!value) throw new Error(fileUsage);
      if (option === '--path') paths.push(value);
      else if (option === '--confirm' && !confirmation && /^[a-f0-9]{64}$/u.test(value))
        confirmation = value;
      else throw new Error(fileUsage);
    }
    const { chat } = await client.history(id);
    if (!chat.projectId) throw new Error('找不到对话所属项目');
    const project = await getProject(client, chat.projectId);
    const target: RecoveryTarget = {
      chatId: id,
      turnId: path,
      mode: action === 'undo-turn' ? 'turn' : 'checkpoint',
      ...(paths.length && { paths }),
      bindingVersion: project.bindingVersion,
    };
    if (confirmation) {
      const result = await client.applyRecovery(target, confirmation);
      if (result.state !== 'completed') partial?.();
      return output(
        result,
        [
          `已处理 ${result.completed.length} 个文件`,
          ...result.completed,
          ...(result.error ? [result.error] : []),
          ...result.pending.map((entry) => `待核对 · ${entry}`),
        ].join('\n'),
      );
    }
    const preview = await client.previewRecovery(target);
    const labels = {
      restore: '恢复原内容',
      delete: '删除新建文件',
      unchanged: '已处于目标版本',
      conflict: '有冲突',
    };
    return output(
      preview,
      [
        ...(preview.warning ? [preview.warning] : []),
        ...(preview.entries.length ? [] : ['所选范围没有待恢复的文件']),
        ...preview.entries.map(
          (entry) =>
            `${labels[entry.action]} · ${entry.path}${entry.reason ? ` · ${entry.reason}` : ''}`,
        ),
        ...(preview.confirmation
          ? [`确认恢复请在同一命令追加 --confirm ${preview.confirmation}`]
          : []),
      ].join('\n'),
    );
  }
  if (action === 'search' && (path === 'text' || path === 'path') && value && args.length === 4) {
    const data = await client.searchFiles(id, value, path, undefined, await binding());
    const rows = data.hits.map((h) => (h.line ? `${h.path}:${h.line}  ${h.excerpt}` : h.path));
    return output(
      data,
      [
        ...rows,
        `${rows.length} 条结果 · 遵循忽略规则 · 跳过 ${data.skipped} 项${(data.truncated ?? data.incomplete) ? ' · 已截断' : ''}`,
      ].join('\n'),
    );
  }
  if (action === 'read' && args.length === 3) {
    const file = await client.readFile(id, path, await binding());
    return output(
      file,
      `${file.path} · ${file.version} · ${file.eol}${file.readOnly ? ' · 只读' : ''}\n${file.text}`,
    );
  }
  if (action === 'mkdir' && args.length === 3) {
    const created = await client.createDirectory(id, path, await binding());
    return output(created, `${created.path}/`);
  }
  if (
    (action === 'create' && args.length === 4 && value === '--stdin') ||
    (action === 'save' && args.length === 5 && value && flag === '--stdin')
  ) {
    const bindingVersion = await binding();
    const saved = await client.saveFile(
      id,
      path,
      await stdin(action === 'create'),
      action === 'create' ? null : value,
      bindingVersion,
    );
    return output(saved, `已保存 ${saved.path} · ${saved.version}`);
  }
  if (
    value &&
    ((action === 'review' && args.length === 4) ||
      ((action === 'apply' || action === 'undo') && args.length === 5 && flag === '--yes'))
  ) {
    const turnId = path;
    const { chat, turns } = await client.history(id);
    const turn = turns.find((t) => t.id === turnId);
    const change = turn?.changes?.find((c) => c.path === value);
    if (!chat.projectId || !change) throw new Error('此回合没有对应的文件建议');
    if (change.applied) {
      if (action === 'undo') {
        const project = await getProject(client, chat.projectId);
        await client.undoFile(turnId, value, change.applied.version, project.bindingVersion);
        return output({ path: value, undone: true }, `已撤销 ${value}`);
      }
      if (action !== 'review') throw new Error('本次修改已写入工作区');
      const diff = await client.diffFile(turnId, value);
      return output(
        { change, diff },
        change.applied.command
          ? `${changeLabel(change)} · 包含命令执行期间的变化，请核对是否有外部编辑。\n${diff}`
          : diff,
      );
    }
    if (action === 'undo' || turn?.status !== 'completed')
      throw new Error('此回合没有可撤销的直接写入');
    const project = await getProject(client, chat.projectId);
    if ((turn.bindingVersion ?? 0) < project.fileHistoryFrom) {
      if (action !== 'review') throw new Error('这份建议属于此前的工作文件夹');
      return output({ change, historical: true }, `${value} · 历史建议\n${change.text}`);
    }
    if (action === 'review') {
      const current = await client.reviewFile(chat.projectId, change, project.bindingVersion);
      const status =
        current === null
          ? '建议新建'
          : change.version === null
            ? '同名文件已存在'
            : current.version === change.version
              ? '原版本匹配'
              : '原版本已变化';
      return output(
        { current, change },
        `${value} · ${status}\n---- 磁盘 ----\n${current?.text ?? '（尚未创建）'}\n---- 建议 ----\n${change.text}`,
      );
    }
    const saved = await client.saveFile(
      chat.projectId,
      value,
      change.text,
      change.version,
      project.bindingVersion,
    );
    return output(saved, `已采用 ${saved.path} · ${saved.version}`);
  }
  throw new Error(fileUsage);
}

export function fileSummary(turn: Turn) {
  return [
    ...(turn.tools?.map((t) =>
      [
        t.search?.tool ?? t.action,
        t.file,
        t.state,
        t.search?.filtered && '有过滤项',
        t.search?.truncated && '已截断',
      ]
        .filter(Boolean)
        .join('  '),
    ) ?? []),
    ...(turn.changes?.map((c) =>
      c.applied
        ? `${changeLabel(c)}${c.applied.command ? ' · 含命令期间变更' : ''}  ${c.path} · 回合 ${turn.id} · 使用 files review 查看差异`
        : `${c.version === null ? '新建' : '修改'}建议  ${c.path} · 回合 ${turn.id} · 使用 files review 核对`,
    ) ?? []),
    ...(turn.recoveries?.map((recovery) =>
      [
        `${recovery.mode === 'turn' ? '撤销本轮' : '恢复历史检查点'} · 已处理 ${recovery.completed.length} 个文件`,
        ...recovery.completed,
        ...recovery.pending.map((path) => `待核对 · ${path}`),
        ...(recovery.error ? [recovery.error] : []),
      ].join('\n'),
    ) ?? []),
  ].join('\n');
}
