import { ChatError, type TaskWorkspace, type ToolEvent } from '@chordwork/core';
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { directoryTools, type Invoke } from './directory.js';

export function workspaceTools(
  workspace: TaskWorkspace,
  emit: (event: ToolEvent) => void,
  active: () => boolean,
): ToolDefinition[] {
  const files = new Map(workspace.files);

  const invoke: Invoke = async (id, action, signal, run, name) => {
    const file = name && (workspace.directory || files.has(name)) ? { file: name } : {};
    function report(state: ToolEvent['state']) {
      emit({ type: 'tool', id, action, state, ...file });
    }
    report('started');
    let result: Awaited<ReturnType<typeof run>>;
    try {
      if (!active() || !signal) throw new Error('Inactive tool');
      signal.throwIfAborted();
      result = await run(signal);
    } catch (e) {
      if (e instanceof ChatError) {
        report(e.status === 409 ? 'conflict' : [400, 403].includes(e.status) ? 'denied' : 'failed');
        throw new Error(e.message);
      }
      const cancelled = signal?.aborted || !active();
      report(cancelled ? 'cancelled' : 'failed');
      throw new Error(cancelled ? 'Tool cancelled' : 'Tool failed');
    }
    if ('error' in result) {
      report(result.error);
      throw new Error(result.error === 'denied' ? 'Access denied' : 'Baseline changed');
    }
    report('completed');
    return { content: [{ type: 'text' as const, text: result.text }], details: undefined };
  };
  const name = Type.String({
    minLength: 1,
    maxLength: 4096,
    description: 'Exact file ID returned by cw_list or cw_search',
  });
  const tools: ToolDefinition[] = workspace.directory
    ? directoryTools(workspace.directory, invoke)
    : [
        defineTool({
          name: 'cw_list',
          label: '文件列表',
          description: 'List authorized files by ID.',
          parameters: Type.Object({}, { additionalProperties: false }),
          execute: (id, _, signal) =>
            invoke(id, 'list', signal, async () => ({ text: JSON.stringify([...files.keys()]) })),
        }),
        defineTool({
          name: 'cw_read',
          label: '读取文件',
          description: 'Read an authorized text file.',
          parameters: Type.Object({ name }, { additionalProperties: false }),
          execute: (id, { name }, signal) =>
            invoke(
              id,
              'read',
              signal,
              async (signal) => {
                const file = files.get(name);
                if (!file) return { error: 'denied' };
                return { text: await file.read(signal) };
              },
              name,
            ),
        }),
      ];
  if (workspace.directory?.edit || [...files.values()].some((file) => file.replace))
    tools.push(
      defineTool({
        name: 'cw_edit',
        label: '修改副本',
        description:
          'After cw_read, replace one exact fragment of the isolated copy. Include enough context to match once, or supply its 1-based starting line. Empty before is valid only for an empty file.',
        parameters: Type.Object(
          {
            name,
            before: Type.String(),
            after: Type.String(),
            line: Type.Optional(Type.Integer({ minimum: 1 })),
          },
          { additionalProperties: false },
        ),
        executionMode: 'sequential',
        execute: (id, { name, ...patch }, signal) =>
          invoke(
            id,
            'edit',
            signal,
            async (signal) => {
              if (workspace.directory?.edit) workspace.directory.edit(name, patch);
              else {
                const file = files.get(name);
                if (!file?.replace) return { error: 'denied' };
                const result = await file.replace(patch, signal);
                if (result !== 'applied') return { error: result };
              }
              return { text: 'Applied to isolated copy' };
            },
            name,
          ),
      }),
    );
  const check = workspace.check;
  if (check)
    tools.push(
      defineTool({
        name: 'cw_check',
        label: '验证修改',
        description: 'Run the pre-authorized workspace check.',
        parameters: Type.Object({}, { additionalProperties: false }),
        executionMode: 'sequential',
        execute: (id, _, signal) =>
          invoke(id, 'check', signal, async (signal) => ({ text: await check(signal) })),
      }),
    );
  return tools;
}
