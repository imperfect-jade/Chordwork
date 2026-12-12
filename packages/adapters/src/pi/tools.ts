import type { TaskWorkspace, ToolEvent } from '@chordwork/core';
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

export function workspaceTools(
  workspace: TaskWorkspace,
  emit: (event: ToolEvent) => void,
  active: () => boolean,
): ToolDefinition[] {
  const files = new Map(workspace.files);

  async function invoke(
    id: string,
    action: ToolEvent['action'],
    signal: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<{ text: string } | { error: 'denied' | 'conflict' }>,
    name?: string,
  ) {
    const file = name !== undefined && files.has(name) ? { file: name } : {};
    function report(state: ToolEvent['state']) {
      emit({ type: 'tool', id, action, state, ...file });
    }
    report('started');
    let result: Awaited<ReturnType<typeof run>>;
    try {
      if (!active() || !signal) throw new Error('Inactive tool');
      signal.throwIfAborted();
      result = await run(signal);
    } catch {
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
  }

  const name = Type.String({ description: 'Exact file ID returned by cw_list' });
  const tools: ToolDefinition[] = [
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
  if ([...files.values()].some((file) => file.replace))
    tools.push(
      defineTool({
        name: 'cw_edit',
        label: '修改副本',
        description: 'Replace an authorized text file if its complete contents still match before.',
        parameters: Type.Object(
          { name, before: Type.String(), after: Type.String() },
          { additionalProperties: false },
        ),
        executionMode: 'sequential',
        execute: (id, { name, before, after }, signal) =>
          invoke(
            id,
            'edit',
            signal,
            async (signal) => {
              const file = files.get(name);
              if (!file?.replace) return { error: 'denied' };
              const result = await file.replace({ before, after }, signal);
              if (result !== 'applied') return { error: result };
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
