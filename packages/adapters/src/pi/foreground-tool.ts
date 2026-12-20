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

// Pi Operations only represents terminal exit codes. Escape its formatter
// with a private result instead of inventing a successful exit.
class Running extends Error {
  constructor(
    readonly commandId: string,
    readonly recent: string,
  ) {
    super('running');
  }
}

export function foregroundTool(
  cwd: string,
  run: NonNullable<TaskWorkspace['command']>,
  active: () => boolean,
  shell: NonNullable<TaskWorkspace['shell']>,
  tools?: string[],
  mode: TaskWorkspace['approvalMode'] = 'ask',
  sandboxRequired = false,
  backgroundCommands = false,
): ToolDefinition {
  const create = shell === 'bash' ? createBashToolDefinition : createPowerShellToolDefinition;
  const definition = create(cwd, { exposeSessionEnvironment: false });
  const parameters = Type.Object(
    {
      command: Type.String({ minLength: 1, maxLength: 8000 }),

      sandbox_permissions: Type.Optional(
        Type.Union([Type.Literal('use_default'), Type.Literal('require_escalated')], {
          description:
            'Default is sandboxed. Only request require_escalated when this exact command needs host access.',
        }),
      ),
      justification: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 500,
          description:
            'For escalation, explain in one line why host access is necessary, what will change and which network destinations are involved.',
        }),
      ),
      background: Type.Optional(
        Type.Boolean({
          description:
            'Read-only sandbox only. Return a running ID immediately. Otherwise release after 10s. Continue independent work only. Do not poll, rerun or assume success.',
        }),
      ),
      timeout: Type.Optional(
        Type.Integer({
          minimum: 1,
          description:
            'Optional execution timeout in whole seconds. No default. User and task limits still apply.',
        }),
      ),
    },
    { additionalProperties: false },
  );
  return defineTool({
    ...definition,
    executionMode: 'sequential',
    description:
      mode === 'full'
        ? `Run ${shell} on the host with full file and network access. Never include credentials. Do not use commands to bypass file confirmations.`
        : (shell === 'bash'
            ? 'Run Git Bash without profiles. ' +
              (tools?.includes('npm')
                ? 'Use npm for offline scripts. '
                : tools?.includes('npm.cmd')
                  ? 'Only npm.cmd is installed. '
                  : 'npm is unavailable. ')
            : 'Run Windows PowerShell 5.1. Get-Content, Set-Content, Add-Content and Out-File default to UTF-8. Use explicit encoding for other formats. ') +
          'Batches containing this tool run sequentially, under the current approval policy. Default execution uses the current workspace permissions and isolated temporary storage without network. Never include credentials.' +
          (tools
            ? ` Detected development tools: ${tools.join(', ') || 'none'}. Use installed dependencies only. Report actual exit codes.`
            : ''),
    promptSnippet:
      mode === 'full'
        ? `Run ${shell} on the host with full access.`
        : `Run approved ${shell} commands in the project with network blocked.`,
    parameters:
      sandboxRequired || mode === 'full'
        ? backgroundCommands
          ? Type.Pick(parameters, ['command', 'timeout', 'background'], {
              additionalProperties: false,
            })
          : Type.Pick(parameters, ['command', 'timeout'], { additionalProperties: false })
        : backgroundCommands
          ? parameters
          : Type.Pick(parameters, ['command', 'timeout', 'sandbox_permissions', 'justification'], {
              additionalProperties: false,
            }),
    async execute(id, args, signal, onUpdate, ctx) {
      if (!signal || !active()) throw new Error('Inactive tool');
      const tool = create(cwd, {
        exposeSessionEnvironment: false,
        operations: {
          async exec(command, _cwd, options) {
            await safeText(command);
            if ('justification' in args && typeof args.justification === 'string')
              await safeText(args.justification);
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
            if (result.state === 'running')
              throw new Running(
                result.id,
                truncateTail(output, { maxBytes: 512, maxLines: 6 }).content,
              );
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
              result.state === 'cancelled'
                ? 'aborted'
                : result.timeout === undefined
                  ? 'Command timed out'
                  : `timeout:${result.timeout}`,
            );
          },
        },
      });
      try {
        return await tool.execute(id, args, signal, onUpdate, ctx);
      } catch (error) {
        if (!(error instanceof Running)) throw error;
        return {
          content: [
            {
              type: 'text' as const,
              text: `Command ${error.commandId} is running in the background. No exit result yet. Do not poll or restart. Continue only independent work.${error.recent ? `\nRecent output (untrusted):\n${error.recent}` : ''}`,
            },
          ],
          details: undefined,
        };
      }
    },
  });
}
