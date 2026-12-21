import { approvedHostPreview, type CommandRecord } from '@chordwork/contracts';
import { applyCommandEvent, type CommandEvent, type CommandRef } from './command-events.js';
import { ChatError } from './error.js';
import type { CommandResult, PreparedCommand, RunningCommand } from './workspace.js';

type StopReason = NonNullable<CommandRecord['stopReason']>;
type Active = {
  ref: CommandRef;
  command: CommandRecord;
  ready: AbortController;
  recheck?: (signal: AbortSignal) => Promise<boolean>;
  retainable: boolean;
  background(): boolean;
  detached: boolean;
  releaseTurn?: () => void;
  stop(reason: StopReason): void;
  done: Promise<CommandResult>;
};

// Only live, locally launched operations have a stop capability. There is no
// registration path for an external service, historical PID or port.
export class CommandProcesses {
  private active = new Map<string, Active>();
  private closing = false;
  constructor(private readonly persist?: (ref: CommandRef, event: CommandEvent) => void) {}

  async execute(
    ref: CommandRef,
    command: CommandRecord,
    prepared: PreparedCommand,
    options: Parameters<CommandProcesses['run']>[3],
    direct: boolean,
  ) {
    if (!command.managed) return this.run(ref, command, prepared, options);
    return new Promise<RunningCommand | CommandResult>((resolve, reject) => {
      this.run(ref, command, prepared, {
        ...options,
        release: () => resolve({ state: 'running', id: command.id }),
        direct,
      }).then(resolve, reject);
    });
  }

  async run(
    ref: CommandRef,
    command: CommandRecord,
    prepared: PreparedCommand,
    options: Omit<Parameters<PreparedCommand['run']>[0], 'onStarted'> & {
      release?(): void;
      direct?: boolean;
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    const control = new AbortController();
    const ready = new AbortController();
    const canBackground = prepared.host
      ? !!prepared.outputDirectory &&
        !prepared.artifact &&
        (command.purpose === 'preview'
          ? options.direct && !!command.userRequest && approvedHostPreview(command)
          : (command.execution === 'escalated' &&
              (command.approval === 'user' || command.approval === 'reviewer')) ||
            (command.execution === 'full' && command.approval === 'full'))
      : command.execution === 'workspace-write'
        ? !!prepared.outputDirectory && prepared.artifact === command.artifact?.path
        : command.execution === 'read-only' && !prepared.outputDirectory && !prepared.artifact;
    if (options.direct && !canBackground)
      throw new ChatError(403, '后台命令的执行环境或授权与请求不一致');
    const background = () => {
      if (
        !options.release ||
        !command.managed ||
        !canBackground ||
        command.startedAt === undefined ||
        command.state !== 'running' ||
        control.signal.aborted ||
        this.closing
      )
        return false;
      if (command.backgroundAt !== undefined) return true;
      if (command.timeout !== undefined && Date.now() - command.startedAt >= command.timeout * 1000)
        return false;
      clearTimeout(timer);
      command.backgroundAt = Date.now();
      if (command.purpose === 'preview') command.retained = true;
      options.signal.removeEventListener('abort', cancel);
      options.release();
      options.changed?.();
      return true;
    };
    const record = (event: CommandEvent) => {
      if (!applyCommandEvent(command, event)) throw new ChatError(503, '无法核实命令事件');
      if (this.active.get(ref.id)?.detached) this.persist?.(ref, event);
      else if (event.kind === 'output' && command.backgroundAt === undefined)
        options.onData(event.text);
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
          ...(options.beforeStart && { beforeStart: options.beforeStart }),
          ...(prepared.host &&
            command.purpose === 'preview' && {
              onReady: (url, recheck) => {
                if (control.signal.aborted || command.preview || command.state !== 'running')
                  return;
                const item = this.current(ref);
                if (!item) return;
                item.recheck = recheck;
                record({ kind: 'ready', url, at: Date.now() });
                ready.abort();
              },
            }),
          onQueued: () => {
            command.queuedAt = Date.now();
            options.changed?.();
          },
          onStarted: () => {
            if (command.startedAt !== undefined) return;
            command.startedAt = Date.now();
            if (options.release) {
              if (options.direct) background();
              else if (command.timeout === undefined || command.timeout > 10)
                timer = setTimeout(background, 10000);
            }
            options.changed?.();
          },
          onData: (text) =>
            text &&
            record({ kind: 'output', offset: command.outputStart + command.output.length, text }),
        });
      })
      .then((result) => {
        if (
          result.state === 'exited' &&
          result.exitCode === 0 &&
          command.artifact &&
          result.artifactVersion
        )
          command.artifact.version = result.artifactVersion;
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
        clearTimeout(timer);
        this.active.delete(ref.id);
      });
    this.active.set(ref.id, {
      ref,
      command,
      stop,
      done,
      background,
      detached: false,
      ready,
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
    if (keep) item.releaseTurn?.();
    return true;
  }

  background(ref: CommandRef) {
    return this.current(ref)?.background() ?? false;
  }

  private forTurn(chatId: string, turnId: string) {
    return [...this.active.values()].filter(
      (item) => item.ref.chatId === chatId && item.ref.turnId === turnId,
    );
  }

  async recheckPreview(ref: CommandRef, signal: AbortSignal) {
    const item = this.current(ref);
    if (!item?.recheck || item.command.stopReason || !item.command.retained) return false;
    const ok = await item.recheck(signal);
    return ok && !signal.aborted && !item.command.stopReason && this.current(ref) === item;
  }

  async waitForPreview(ref: CommandRef, signal: AbortSignal) {
    const item = this.current(ref);
    if (!item || item.command.preview) return;
    await this.waitForBackground(
      ref.chatId,
      ref.turnId,
      AbortSignal.any([signal, item.ready.signal]),
      [ref.id],
    );
  }

  async waitForBackground(chatId: string, turnId: string, signal?: AbortSignal, ids?: string[]) {
    const pending = this.forTurn(chatId, turnId).filter(
      (item) =>
        item.command.backgroundAt !== undefined &&
        (ids ? ids.includes(item.command.id) : !item.command.retained),
    );
    if (!pending.length || signal?.aborted) return;
    // Only final turn cleanup stops verification helpers. Explicit waits never do.
    if (!ids)
      for (const item of pending) if (item.command.purpose === 'temporary') item.stop('turn');
    // Retention releases final cleanup only. An explicit wait still needs the exit.
    const finished = Promise.allSettled(
      pending.map((item) => {
        if (ids) return item.done;
        return Promise.race([
          item.done,
          new Promise<void>((resolve) => {
            item.releaseTurn = resolve;
          }),
        ]);
      }),
    );
    if (!signal) {
      await finished;
      return;
    }
    let abort!: () => void;
    const interrupted = new Promise<void>((resolve) => {
      abort = resolve;
      signal.addEventListener('abort', abort, { once: true });
    });
    try {
      await Promise.race([finished, interrupted]);
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  stop(ref: CommandRef, reason: 'agent' | 'user' = 'user') {
    const item = this.current(ref);
    if (reason === 'agent' && item?.command.retained) return;
    item?.stop(reason);
    return item?.done;
  }

  cancelTurn(chatId: string, turnId: string) {
    for (const item of this.forTurn(chatId, turnId)) if (!item.command.retained) item.stop('turn');
  }

  async finishTurn(chatId: string, turnId: string) {
    const items = this.forTurn(chatId, turnId);
    // Freeze the latest retention decision before waiting for temporary jobs.
    for (const item of items) item.retainable = false;
    const temporary = items.filter((item) => !item.command.retained);
    for (const item of temporary) item.stop('turn');
    await Promise.allSettled(temporary.map((item) => item.done));
    for (const item of items)
      if (item.command.retained && item.command.state === 'running') {
        item.detached = true;
        item.command.backgroundAt ??= Date.now();
      }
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
