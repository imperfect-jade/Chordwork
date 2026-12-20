import type { CommandRecord } from '@chordwork/contracts';
import { applyCommandEvent, type CommandEvent, type CommandRef } from './command-events.js';
import { ChatError } from './error.js';
import type { CommandResult, PreparedCommand } from './workspace.js';

type StopReason = NonNullable<CommandRecord['stopReason']>;
type Active = {
  ref: CommandRef;
  command: CommandRecord;
  retainable: boolean;
  stop(reason: StopReason): void;
  done: Promise<CommandResult>;
};

// Only live, locally launched operations have a stop capability. There is no
// registration path for an external service, historical PID or port.
export class CommandProcesses {
  private active = new Map<string, Active>();
  private closing = false;
  constructor(private readonly persist?: (ref: CommandRef, event: CommandEvent) => void) {}

  async run(
    ref: CommandRef,
    command: CommandRecord,
    prepared: PreparedCommand,
    options: Omit<Parameters<PreparedCommand['run']>[0], 'onStarted'> & {
      dispatched?(): void;
      changed?(): void;
    },
  ): Promise<CommandResult> {
    if (
      this.closing ||
      ref.id !== command.id ||
      command.dispatchedAt !== undefined ||
      command.retained ||
      command.backgroundAt !== undefined ||
      this.active.has(ref.id) ||
      command.state !== 'running'
    )
      throw new ChatError(409, '命令已派发或服务正在关闭');
    options.signal.throwIfAborted();
    const control = new AbortController();
    const record = (event: CommandEvent) => {
      if (!applyCommandEvent(command, event)) throw new ChatError(503, '无法核实命令事件');
      if (command.backgroundAt !== undefined) this.persist?.(ref, event);
      else if (event.kind === 'output') options.onData(event.text);
      else options.changed?.();
    };
    const stop = (reason: StopReason) => {
      if (control.signal.aborted || command.state !== 'running') return;
      control.abort();
      record({ kind: 'stop', reason, at: Date.now() });
    };
    const cancel = () => {
      if (!command.retained) stop('turn');
    };
    options.signal.addEventListener('abort', cancel, { once: true });
    command.dispatchedAt = Date.now();
    // Register before any executor callback, including synchronous launch failure.
    const done = Promise.resolve()
      .then(async (): Promise<CommandResult> => {
        options.dispatched?.();
        if (control.signal.aborted) return { state: 'cancelled' };
        return prepared.run({
          ...(options.onChanges && { onChanges: options.onChanges }),
          signal: control.signal,
          onStarted: () => {
            command.startedAt = Date.now();
            options.changed?.();
          },
          onData: (text) =>
            text &&
            record({ kind: 'output', offset: command.outputStart + command.output.length, text }),
        });
      })
      .then((result) => {
        if (result.state === 'exited')
          record({ kind: 'exit', at: Date.now(), exitCode: result.exitCode });
        else record({ kind: 'end', at: Date.now(), ...result });
        return result;
      })
      .catch((error) => {
        if (command.state === 'running')
          record({
            kind: 'end',
            state: control.signal.aborted ? 'cancelled' : 'failed',
            at: Date.now(),
          });
        throw error;
      })
      .finally(() => {
        options.signal.removeEventListener('abort', cancel);
        this.active.delete(ref.id);
      });
    this.active.set(ref.id, {
      ref,
      command,
      stop,
      done,
      retainable: command.execution === 'read-only' && !prepared.host && !prepared.outputDirectory,
    });
    return done;
  }

  private current(ref: CommandRef) {
    const item = this.active.get(ref.id);
    return item?.ref.chatId === ref.chatId && item.ref.turnId === ref.turnId ? item : undefined;
  }

  retain(ref: CommandRef, keep: boolean) {
    const item = this.current(ref);
    if (
      !item?.retainable ||
      item.command.startedAt === undefined ||
      item.command.stopRequestedAt !== undefined ||
      item.command.state !== 'running'
    )
      return false;
    item.command.retained = keep;
    return true;
  }

  stop(ref: CommandRef) {
    const item = this.current(ref);
    item?.stop('user');
    return item?.done;
  }

  cancelTurn(chatId: string, turnId: string) {
    for (const item of this.active.values())
      if (item.ref.chatId === chatId && item.ref.turnId === turnId && !item.command.retained)
        item.stop('turn');
  }

  async finishTurn(chatId: string, turnId: string) {
    const items = [...this.active.values()].filter(
      (item) => item.ref.chatId === chatId && item.ref.turnId === turnId,
    );
    // Freeze the latest retention decision before waiting for temporary jobs.
    for (const item of items) item.retainable = false;
    const temporary = items.filter((item) => !item.command.retained);
    for (const item of temporary) item.stop('turn');
    await Promise.allSettled(temporary.map((item) => item.done));
    for (const item of items)
      if (item.command.retained && item.command.state === 'running')
        item.command.backgroundAt = Date.now();
  }

  async close() {
    this.closing = true;
    const items = [...this.active.values()];
    await Promise.allSettled(
      items.map(async (item) => {
        try {
          item.stop('shutdown');
        } finally {
          await item.done;
        }
      }),
    );
  }
}
