import { ChatError, type TaskWorkspace, type ToolEvent, type WorkspaceFile } from '@chordwork/core';
import {
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  defineTool,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { safeText } from '../sensitive.js';
import { directoryTools, type Invoke } from './directory.js';
import { gitTool, hiddenHistoryPath, reviewTools } from './review.js';

const filePath = Type.String({
  minLength: 1,
  maxLength: 4096,
  description:
    'Project-relative file path with / separators. No drive, leading slash or .. segments.',
});

function snapshot(text: string) {
  return { access: async () => {}, readFile: async () => Buffer.from(text) };
}

// Pi's buffer reader splits on LF and counts the empty field after a final
// separator. Omit that separator only in the read view, never in edit input.
function readView(text: string) {
  const terminated = text.endsWith('\n');
  const body = terminated ? text.slice(0, -1) : text;
  let lines = text ? 1 : 0;
  for (let i = body.indexOf('\n'); i !== -1; i = body.indexOf('\n', i + 1)) lines++;
  return { body, lines, terminated };
}

export function workspaceTools(
  cwd: string,
  workspace: TaskWorkspace,
  emit: (event: ToolEvent) => void,
  active: () => boolean,
): ToolDefinition[] {
  const { check } = workspace;
  async function receipt(path: string) {
    const item = workspace.recordedChange?.(path);
    const applied = item?.applied;
    const visible = !(await hiddenHistoryPath(path).catch(() => true));
    const data = {
      ...(visible && { path }),
      change: !applied
        ? 'unchanged'
        : item.version === null
          ? 'created'
          : applied.version === null
            ? 'deleted'
            : 'modified',
      ...(applied?.directory ? { directory: true } : applied && { lines: applied.lines ?? null }),
      ...(applied?.command && { includesCommandOutput: true }),
    };
    const notice = applied
      ? 'Net change recorded in Chordwork file history for this turn.'
      : 'No net change recorded for this path this turn.';
    return { type: 'text' as const, text: `${notice} ${JSON.stringify(data)}` };
  }
  const invoke: Invoke = async (id, action, signal, run, name) => {
    const file = name && name.length <= 4096 ? { file: name } : {};
    let search: ToolEvent['search'];
    function report(state: ToolEvent['state']) {
      emit({ type: 'tool', id, action, state, ...file, ...(search && { search }) });
    }
    report('started');
    try {
      if (!active() || !signal) throw new Error('Inactive tool');
      signal.throwIfAborted();
      if (name && name.length > 4096) throw new ChatError(400, '路径过长');
      const result = await run(signal, (summary) => {
        search = summary;
      });
      if (
        name &&
        workspace.recordedChange &&
        ['edit', 'write', 'delete', 'mkdir', 'copy', 'move'].includes(action)
      )
        result.content.push(await receipt(name));
      signal.throwIfAborted();
      report('completed');
      return result;
    } catch (e) {
      if (e instanceof ChatError) {
        report(e.status === 409 ? 'conflict' : [400, 403].includes(e.status) ? 'denied' : 'failed');
        throw new Error(e.message);
      }
      const cancelled = signal?.aborted || !active();
      report(cancelled ? 'cancelled' : 'failed');
      throw new Error(cancelled ? 'Tool cancelled' : 'Tool failed');
    }
  };

  function open(name: string, mode: 'read' | 'edit' | 'write'): WorkspaceFile {
    const file = workspace.open(name, mode);
    if (mode !== 'read' && !file.replace) throw new ChatError(403, 'Access denied');
    return file;
  }

  function writer(file: WorkspaceFile, before: string, signal: AbortSignal) {
    return async (_path: string, after: string) => {
      await safeText(after);
      signal.throwIfAborted();
      const status = await file.replace?.({ before, after }, signal);
      if (status === 'conflict') throw new ChatError(409, 'Baseline changed');
      if (status !== 'applied') throw new ChatError(403, 'Access denied');
    };
  }

  // Retain Pi's argument preparation and result metadata. Bind each call to one
  // authorized snapshot. SDK path resolution never chooses the host file.
  const read = createReadToolDefinition(cwd);
  const scopedRead = defineTool({
    ...read,
    parameters: Type.Object({
      path: filePath,
      offset: Type.Optional(
        Type.Integer({ minimum: 1, description: '1-based first line. Default 1.' }),
      ),
      limit: Type.Optional(
        Type.Integer({
          minimum: 1,
          description: 'Number of lines. Default 100. Follow the continuation offset.',
        }),
      ),
    }),
    description:
      'Read project UTF-8 text up to 1 MiB. Each page defaults to 100 lines, capped at 2000 lines or 50 KiB. Follow the returned offset to continue.',
    execute: (id, args, signal, update, ctx) =>
      invoke(
        id,
        'read',
        signal,
        async (signal) => {
          for (const n of [args.offset, args.limit])
            if (n !== undefined && (!Number.isSafeInteger(n) || n < 1))
              throw new ChatError(400, '行号和行数必须为正整数');
          const file = open(args.path, 'read');
          const view = readView(await safeText(await file.read(signal)));
          const offset = args.offset ?? 1;
          const limit = Math.min(args.limit ?? 100, DEFAULT_MAX_LINES);
          if (offset > Math.max(1, view.lines))
            throw new ChatError(416, `EOF：起始行超出文件范围，文件共 ${view.lines} 行`);
          const tool = createReadToolDefinition(cwd, { operations: snapshot(view.body) });
          const result = await tool.execute(
            id,
            { path: 'snapshot', offset, limit },
            signal,
            update,
            ctx,
          );
          if (result.details?.truncation?.firstLineExceedsLimit)
            throw new ChatError(413, '单行超出 Pi 读取上限，请用正文搜索定位或跳到下一行');
          signal.throwIfAborted();
          const block = result.content[0];
          if (block?.type !== 'text') throw new ChatError(502, 'Pi 未返回文件文本');
          const count = result.details?.truncation?.outputLines ?? limit;
          if (!view.lines) block.text = '[空文件 · 0 行]';
          else if (offset + count - 1 >= view.lines) {
            if (view.terminated && Buffer.byteLength(block.text) < DEFAULT_MAX_BYTES)
              block.text += '\n';
            if (!block.text.trim()) block.text += `[空白行 · 第 ${offset} 至 ${view.lines} 行]`;
          }
          result.structuredContent = block.text;
          file.confirmRead?.(offset, count);
          return result;
        },
        args.path,
      ),
  });
  const tools: ToolDefinition[] = [...directoryTools(cwd, workspace, invoke), scopedRead];
  if (workspace.git) tools.push(gitTool(workspace.git, invoke, filePath, workspace.editGit));
  if (workspace.review) tools.push(...reviewTools(workspace.review, invoke, filePath));
  if (workspace.editable) {
    const edit = createEditToolDefinition(cwd);
    const scopedEdit: typeof edit = {
      ...edit,
      parameters: Type.Object({ ...edit.parameters.properties, path: filePath }),
      description:
        'Edit only text covered by read in this version. Wait for read results before editing. Each oldText must be exact, unique and non-overlapping. Read again after partial edits.',
      executionMode: 'sequential',
      execute: (id, args, signal, update, ctx) =>
        invoke(
          id,
          'edit',
          signal,
          async (signal) => {
            const file = open(args.path, 'edit');
            const before = await safeText(await file.read(signal));
            // Pi may fall back to fuzzy matching. Only exact source fragments are authorized here.
            for (const { oldText } of args.edits) {
              const fragment = oldText.replaceAll('\r\n', '\n');
              const start = before.indexOf(fragment);
              if (start === -1) throw new ChatError(409, '原文不匹配，请重新读取当前文件');
              file.checkEdit?.(start, start + fragment.length);
            }
            const tool = createEditToolDefinition(cwd, {
              operations: {
                ...snapshot(before),
                writeFile: writer(file, before, signal),
              },
            });
            return tool
              .execute(id, { ...args, path: `./${args.path}` }, signal, update, ctx)
              .catch((error: unknown) => {
                if (error instanceof ChatError || signal.aborted) throw error;
                if (
                  error instanceof Error &&
                  /^(Found \d+ occurrences|edits\[|oldText must|No changes made|Could not find )/.test(
                    error.message,
                  )
                )
                  throw new ChatError(409, '请提供唯一且不重叠的原文，并确认替换前后的内容不同');
                throw error;
              });
          },
          args.path,
        ),
    };
    const write = createWriteToolDefinition(cwd);
    const scopedWrite: typeof write = {
      ...write,
      parameters: Type.Object({ ...write.parameters.properties, path: filePath }),
      executionMode: 'sequential',
      description:
        'Create UTF-8 text (up to 1 MiB), including missing parent directories. To replace a file, wait for all read results covering its current version this turn. For partial changes use edit.',
      execute: (id, args, signal, update, ctx) =>
        invoke(
          id,
          'write',
          signal,
          async (signal) => {
            const file = open(args.path, 'write');
            const before = await safeText(await file.read(signal));
            const tool = createWriteToolDefinition(cwd, {
              operations: {
                mkdir: async () => {
                  const parent = args.path.slice(0, Math.max(0, args.path.lastIndexOf('/')));
                  if (parent && workspace.mkdir) {
                    if (Buffer.byteLength(args.content) > 1024 * 1024)
                      throw new ChatError(413, '文本文件超过 1 MiB');
                    await safeText(args.content);
                    workspace.mkdir(parent, signal);
                  }
                },
                writeFile: writer(file, before, signal),
              },
            });
            return tool.execute(id, { ...args, path: `./${args.path}` }, signal, update, ctx);
          },
          args.path,
        ),
    };
    tools.push(defineTool(scopedEdit), defineTool(scopedWrite));
    const transfer = workspace.transfer;
    if (transfer)
      for (const name of ['move', 'copy'] as const) {
        tools.push(
          defineTool({
            name,
            label: name === 'move' ? '移动文件' : '复制文件',
            description: `${name === 'move' ? 'Move or rename' : 'Copy'} one regular file byte-for-byte. Specify complete project-relative source and destination file names. Missing parent directories are created. Overwriting requires one user confirmation. Never retry a denial.`,
            parameters: Type.Object(
              { source: filePath, destination: filePath },
              { additionalProperties: false },
            ),
            executionMode: 'sequential',
            execute: (id, { source, destination }, signal) =>
              invoke(
                id,
                name,
                signal,
                async (signal) => ({
                  content: [
                    {
                      type: 'text' as const,
                      text: await transfer(name, source, destination, signal),
                    },
                    ...(name === 'move' && workspace.recordedChange ? [await receipt(source)] : []),
                  ],
                  details: undefined,
                }),
                destination,
              ),
          }),
        );
      }
    const mkdir = workspace.mkdir;
    if (mkdir)
      tools.push(
        defineTool({
          name: 'mkdir',
          label: '创建目录',
          description:
            'Create a project directory and missing parents. Existing directories are unchanged.',
          parameters: Type.Object({ path: filePath }, { additionalProperties: false }),
          executionMode: 'sequential',
          execute: (id, { path }, signal) =>
            invoke(
              id,
              'mkdir',
              signal,
              async (signal) => {
                mkdir(path, signal);
                return {
                  content: [
                    {
                      type: 'text' as const,
                      text: 'Directory ready. New directories are recorded in file history.',
                    },
                  ],
                  details: undefined,
                };
              },
              path,
            ),
        }),
      );
    const remove = workspace.remove;
    if (remove)
      tools.push(
        defineTool({
          name: 'delete',
          label: '删除文件或目录',
          description:
            'Delete one existing file or directory (including all descendants) after the user confirms the exact scope. Files over 2 MiB have no backup. Never retry a denied deletion.',
          parameters: Type.Object({ path: filePath }, { additionalProperties: false }),
          executionMode: 'sequential',
          execute: (id, { path }, signal) =>
            invoke(
              id,
              'delete',
              signal,
              async (signal) => ({
                content: [{ type: 'text' as const, text: await remove(path, signal) }],
                details: undefined,
              }),
              path,
            ),
        }),
      );
  }
  if (check)
    tools.push(
      defineTool({
        name: 'cw_check',
        label: '验证修改',
        description: 'Run the pre-authorized workspace check.',
        parameters: Type.Object({}, { additionalProperties: false }),
        executionMode: 'sequential',
        execute: (id, _, signal) =>
          invoke(id, 'check', signal, async (signal) => ({
            content: [{ type: 'text' as const, text: await safeText(await check(signal)) }],
            details: undefined,
          })),
      }),
    );
  return tools;
}
