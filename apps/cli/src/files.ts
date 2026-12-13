import type { ChatClient, FileAccess, RecoveryTarget, Turn } from '@chordwork/client';
import { flags } from './projects.js';

export const fileUsage = `  files list <项目ID> [目录] | files read <项目ID> <路径>
  files search <项目ID> path|text <关键词> | files mkdir <项目ID> <目录>
  files create <项目ID> <路径> --stdin | files save <项目ID> <路径> <版本> --stdin
  files review <对话ID> <回合ID> <路径> | files undo <对话ID> <回合ID> <路径> --yes
  files undo-turn|restore <对话ID> <回合ID> [--path 路径]... [--confirm 预览确认码]
  旧版建议可用 files apply <对话ID> <回合ID> <路径> --yes
  send 的项目文件选项  [--read 路径] [--edit 路径] --requests 上限  可能多次计费
  或选择一个目录  --explore 目录 或 --edit-dir 目录，须加 --requests 上限，. 表示项目根目录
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
) {
  const [action, id, path, value, flag] = args;
  const output = (data: unknown, text: string) => (json ? JSON.stringify(data) : text);
  if (!id) throw new Error(fileUsage);
  if (action === 'list' && args.length <= 3) {
    const data = await client.listFiles(id, path);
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
    const target: RecoveryTarget = {
      chatId: id,
      turnId: path,
      mode: action === 'undo-turn' ? 'turn' : 'checkpoint',
      ...(paths.length && { paths }),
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
    const data = await client.searchFiles(id, value, path);
    const rows = data.hits.map((h) => (h.line ? `${h.path}:${h.line}  ${h.excerpt}` : h.path));
    return output(
      data,
      [
        ...rows,
        `${rows.length} 条结果 · 跳过 ${data.skipped} 项${data.incomplete ? ' · 已截断' : ''}`,
      ].join('\n'),
    );
  }
  if (action === 'read' && args.length === 3) {
    const file = await client.readFile(id, path);
    return output(
      file,
      `${file.path} · ${file.version} · ${file.eol}${file.readOnly ? ' · 只读' : ''}\n${file.text}`,
    );
  }
  if (action === 'mkdir' && args.length === 3) {
    const created = await client.createDirectory(id, path);
    return output(created, `${created.path}/`);
  }
  if (
    (action === 'create' && args.length === 4 && value === '--stdin') ||
    (action === 'save' && args.length === 5 && value && flag === '--stdin')
  ) {
    const saved = await client.saveFile(
      id,
      path,
      await stdin(action === 'create'),
      action === 'create' ? null : value,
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
        await client.undoFile(turnId, value, change.applied.version);
        return output({ path: value, undone: true }, `已撤销 ${value}`);
      }
      if (action !== 'review') throw new Error('本次修改已写入工作区');
      const diff = await client.diffFile(turnId, value);
      return output({ change, diff }, diff);
    }
    if (action === 'undo' || turn?.status !== 'completed')
      throw new Error('此回合没有可撤销的直接写入');
    if (action === 'review') {
      const current = await client.reviewFile(chat.projectId, change);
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
    const saved = await client.saveFile(chat.projectId, value, change.text, change.version);
    return output(saved, `已采用 ${saved.path} · ${saved.version}`);
  }
  throw new Error(fileUsage);
}

export function sendOptions(args: string[]) {
  const selection: { path: string; editable: boolean }[] = [];
  const other: string[] = [];
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i];
    const value = args[i + 1];
    if (!name || !value || value.startsWith('--')) throw new Error('请检查发送参数');
    if (name === '--read' || name === '--edit')
      selection.push({ path: value, editable: name === '--edit' });
    else other.push(name, value);
  }
  const options = flags(other, [
    '--model',
    '--permission',
    '--project',
    '--requests',
    '--explore',
    '--edit-dir',
  ]);
  const folder = options.get('--explore') ?? options.get('--edit-dir');
  if (folder && (selection.length || (options.has('--explore') && options.has('--edit-dir'))))
    throw new Error('只读目录、可写目录和逐文件授权不可混用');
  const directory = folder
    ? { path: folder === '.' ? '' : folder, editable: options.has('--edit-dir') }
    : undefined;
  const maxRequests = Number(options.get('--requests'));
  const hasFiles = !!directory || selection.length > 0;

  if (
    (hasFiles || options.has('--requests')) &&
    (!Number.isInteger(maxRequests) || maxRequests < 1 || maxRequests > 12)
  )
    throw new Error('用 --requests 指定 1 到 12 次请求上限');
  return { options, access: hasFiles ? { selection, directory, maxRequests } : undefined };
}

export async function selectFiles(
  client: ChatClient,
  projectId: string | undefined,
  access: NonNullable<ReturnType<typeof sendOptions>['access']>,
): Promise<FileAccess> {
  if (!projectId) throw new Error('文件仅用于普通项目对话，请指定 --project');
  const entries: FileAccess['entries'] = [];
  for (const { path, editable } of access.selection) {
    const { version } = await client.readFile(projectId, path);
    entries.push({ path, editable, version });
  }
  return { entries, directory: access.directory, maxRequests: access.maxRequests };
}

export function fileSummary(turn: Turn) {
  return [
    ...(turn.files?.directory
      ? [
          `${turn.files.directory.editable ? '可写目录' : '只读目录'}  ${turn.files.directory.path || '项目根目录'}`,
        ]
      : []),
    ...(turn.files?.entries.map((e) => `${e.editable ? '可编辑' : '只读'}  ${e.path}`) ?? []),
    ...(turn.tools?.map((t) => [t.action, t.file, t.state].filter(Boolean).join('  ')) ?? []),
    ...(turn.changes?.map((c) =>
      c.applied
        ? `${c.applied.undone ? '已撤销' : '已写入'}  ${c.path} · 回合 ${turn.id} · 使用 files review 查看差异`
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
