import { ChatError, type TaskWorkspace } from '@chordwork/core';
import {
  createBashToolDefinition,
  createPowerShellToolDefinition,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  defineTool,
  type ToolDefinition,
  truncateTail,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { safeText } from '../sensitive.js';

export function foregroundTool(
  cwd: string,
  run: NonNullable<TaskWorkspace['command']>,
  active: () => boolean,
  shell: NonNullable<TaskWorkspace['shell']>,
  tools?: string[],
  mode: TaskWorkspace['approvalMode'] = 'ask',
): ToolDefinition {
  const create = shell === 'bash' ? createBashToolDefinition : createPowerShellToolDefinition;
  const definition = create(cwd, { exposeSessionEnvironment: false });
  return defineTool({
    ...definition,
    executionMode: 'sequential',
    description:
      mode === 'full'
        ? `Run ${shell} on the host with full file and network access. Never include credentials. Track generated files using outputDirectory. Do not use commands to bypass file confirmations.`
        : (shell === 'bash'
            ? 'Run Git Bash without profiles. ' +
              (tools?.includes('npm')
                ? 'Use npm for offline scripts. '
                : tools?.includes('npm.cmd')
                  ? 'Only npm.cmd is installed. '
                  : 'npm is unavailable. ')
            : 'Run Windows PowerShell 5.1. Get-Content, Set-Content, Add-Content and Out-File default to UTF-8. Use explicit encoding for other formats. ') +
          'Batches containing this tool run sequentially, under the current approval policy. Project read-only except an approved output directory. Isolated temporary storage is writable for this command only. No network. Never include credentials.' +
          (tools
            ? ` Detected development tools: ${tools.join(', ') || 'none'}. Use installed dependencies only. Check script outputs before selecting an output directory. Report actual exit codes.`
            : ''),
    promptSnippet:
      mode === 'full'
        ? `Run ${shell} on the host with full access.`
        : `Run approved ${shell} commands in the project with network blocked.`,
    parameters: Type.Object({
      command: Type.String({ minLength: 1, maxLength: 8000 }),
      outputDirectory: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 4096,
          description:
            'Optional writable project-relative directory for generated files. Use / separators. Its parent must exist.',
        }),
      ),
      timeout: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: 60,
          description: 'Execution timeout in seconds. Default is 30.',
        }),
      ),
    }),
    async execute(id, args, signal, onUpdate, ctx) {
      if (!signal || !active()) throw new Error('Inactive tool');
      const tool = create(cwd, {
        exposeSessionEnvironment: false,
        operations: {
          async exec(command, _cwd, options) {
            await safeText(command);
            if (args.outputDirectory) await safeText(args.outputDirectory);
            signal.throwIfAborted();
            let output = '';
            let omitted = false;
            const result = await run(
              { ...args, command },
              {
                signal,
                onData(text) {
                  const next = output + text;
                  output = next.slice(-16000);
                  omitted ||= next.length > output.length;
                },
              },
            ).catch((error: unknown) => {
              if (signal.aborted) throw new Error('aborted');
              throw new Error(
                error instanceof ChatError ? error.message : 'Sandbox execution failed',
              );
            });
            // Pi receives the same bounded tail as the client without spilling raw logs to a host file.
            const tail = truncateTail(output, {
              maxBytes: DEFAULT_MAX_BYTES - 100,
              maxLines: DEFAULT_MAX_LINES - 3,
            });
            if (tail.content.trim() || omitted || tail.truncated)
              options.onData(
                Buffer.from(
                  `${omitted || tail.truncated ? '[Earlier output omitted]\n' : ''}${tail.content}`,
                ),
              );
            else if (result.state === 'exited')
              options.onData(Buffer.from(`[Exit code ${result.exitCode}. No visible output.]`));
            if (result.state === 'exited') return { exitCode: result.exitCode };
            throw new Error(
              result.state === 'cancelled' ? 'aborted' : `timeout:${args.timeout ?? 30}`,
            );
          },
        },
      });
      return tool.execute(id, args, signal, onUpdate, ctx);
    },
  });
}
