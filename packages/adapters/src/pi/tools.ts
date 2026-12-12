import { ChatError, type TaskWorkspace, type ToolEvent, type WorkspaceFile } from '@chordwork/core';
import {
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  defineTool,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { directoryTools, type Invoke } from './directory.js';

function snapshot(text: string) {
  return { access: async () => {}, readFile: async () => Buffer.from(text) };
}

export function workspaceTools(
  cwd: string,
  workspace: TaskWorkspace,
  emit: (event: ToolEvent) => void,
  active: () => boolean,
): ToolDefinition[] {
  const files = new Map(workspace.files);
  const { directory, check } = workspace;
  const invoke: Invoke = async (id, action, signal, run, name) => {
    const file =
      name && name.length <= 4096 && (directory || files.has(name)) ? { file: name } : {};
    function report(state: ToolEvent['state']) {
      emit({ type: 'tool', id, action, state, ...file });
    }
    report('started');
    try {
      if (!active() || !signal) throw new Error('Inactive tool');
      signal.throwIfAborted();
      if (name && name.length > 4096) throw new ChatError(400, '路径过长');
      const result = await run(signal);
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
    const file = directory ? directory.open(name, mode) : files.get(name);
    if (!file || (mode !== 'read' && !file.replace)) throw new ChatError(403, 'Access denied');
    return file;
  }

  function writer(file: WorkspaceFile, before: string, signal: AbortSignal) {
    return async (_path: string, after: string) => {
      const status = await file.replace?.({ before, after }, signal);
      if (status === 'conflict') throw new ChatError(409, 'Baseline changed');
      if (status !== 'applied') throw new ChatError(403, 'Access denied');
    };
  }

  // Retain Pi's schemas, argument preparation and result metadata. Bind each call to one
  // authorized snapshot. SDK path resolution never chooses the host file.
  const read = createReadToolDefinition(cwd);
  const scopedRead: typeof read = {
    ...read,
    description:
      'Read authorized UTF-8 text by project-relative path. offset is a 1-based line, limit defaults to 100. Follow the returned offset to continue.',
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
          const tool = createReadToolDefinition(cwd, {
            operations: snapshot(await file.read(signal)),
          });
          const result = await tool
            .execute(
              id,
              { ...args, path: 'snapshot', limit: args.limit ?? 100 },
              signal,
              update,
              ctx,
            )
            .catch((error: unknown) => {
              if (error instanceof Error && error.message.startsWith('Offset '))
                throw new ChatError(416, '起始行超出文件范围');
              throw error;
            });
          if (result.details?.truncation?.firstLineExceedsLimit)
            throw new ChatError(413, '单行超出 Pi 读取上限，请用正文搜索定位或跳到下一行');
          signal.throwIfAborted();
          file.confirmRead?.();
          return result;
        },
        args.path,
      ),
  };
  const tools: ToolDefinition[] = [
    ...directoryTools(cwd, directory, files, invoke),
    defineTool(scopedRead),
  ];
  if (directory?.editable || [...files.values()].some((file) => file.replace)) {
    const edit = createEditToolDefinition(cwd);
    const scopedEdit: typeof edit = {
      ...edit,
      executionMode: 'sequential',
      execute: (id, args, signal, update, ctx) =>
        invoke(
          id,
          'edit',
          signal,
          async (signal) => {
            const file = open(args.path, 'edit');
            const before = await file.read(signal);
            // Pi may fall back to fuzzy matching. Only exact source fragments are authorized here.
            if (
              args.edits.some(({ oldText }) => !before.includes(oldText.replaceAll('\r\n', '\n')))
            )
              throw new ChatError(409, '原文不匹配，请重新读取当前副本');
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
      executionMode: 'sequential',
      description: directory
        ? 'Propose a new UTF-8 file in an existing authorized directory, or a complete rewrite after read. Use a project-relative path. Only the user can apply it to disk.'
        : 'Propose a complete rewrite of a selected editable copy. No new files.',
      execute: (id, args, signal, update, ctx) =>
        invoke(
          id,
          'write',
          signal,
          async (signal) => {
            const file = open(args.path, 'write');
            const before = await file.read(signal);
            const tool = createWriteToolDefinition(cwd, {
              operations: {
                // The host already verified the parent. Proposals never create directories.
                mkdir: async () => {},
                writeFile: writer(file, before, signal),
              },
            });
            return tool.execute(id, { ...args, path: `./${args.path}` }, signal, update, ctx);
          },
          args.path,
        ),
    };
    tools.push(defineTool(scopedEdit), defineTool(scopedWrite));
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
            content: [{ type: 'text' as const, text: await check(signal) }],
            details: undefined,
          })),
      }),
    );
  return tools;
}
