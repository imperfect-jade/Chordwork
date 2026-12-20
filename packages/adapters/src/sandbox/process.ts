import { finished } from 'node:stream/promises';
import { ChatError, type CommandResult } from '@chordwork/core';
import type { ContainerRequest, MxcProcess, WaitResult } from '@microsoft/mxc-sdk/v1';
import { inspectMxc } from './mxc.js';

export class UnconfirmedExit extends ChatError {}

export type MxcRuntime = Pick<
  typeof import('@microsoft/mxc-sdk/v1'),
  'getPlatformSupport' | 'probe' | 'spawn'
>;
type Consume = (stream: AsyncIterable<string>) => Promise<void>;

interface Execution {
  request: ContainerRequest;
  signal: AbortSignal;
  verify(): void;
  onStarted?: (() => void) | undefined;
  stdin?: string;
  stdout?: Consume;
  stderr?: Consume;
}

// Platform discovery can block Windows for seconds. Cache a successful
// detection per SDK only. Never cache a policy probe, scope or approval.
const platforms = new WeakMap<MxcRuntime, ReturnType<MxcRuntime['getPlatformSupport']>>();

async function preflight(request: ContainerRequest, runtime?: MxcRuntime) {
  const backend = request.containment?.type;
  if (backend !== 'processcontainer' && backend !== 'bubblewrap')
    throw new ChatError(503, '未指定支持的 MXC 后端');
  const sdk =
    runtime ??
    (await import('@microsoft/mxc-sdk/v1').catch(() => {
      throw new ChatError(503, '无法加载 MXC');
    }));
  const result = await inspectMxc(backend, request, {
    probe: sdk.probe,
    getPlatformSupport() {
      const cached = platforms.get(sdk);
      if (cached) return cached;
      const support = sdk.getPlatformSupport();
      if (support.isSupported && support.availableMethods.includes(backend))
        platforms.set(sdk, support);
      return support;
    },
  });
  if (result.status !== 'detected') throw new ChatError(503, 'MXC 无法落实本次隔离策略');
  return sdk;
}

async function send(child: MxcProcess, text: string) {
  const input = child.standardInput;
  if (!input) throw new Error('Missing stdin');
  const done = finished(input, { cleanup: true });
  input.end(text);
  await done;
}

async function read(child: MxcProcess, key: 'standardOutput' | 'standardError', consume: Consume) {
  const stream = child[key];
  if (!stream) throw new Error('Missing output stream');
  await consume(stream.setEncoding('utf8'));
}

export async function runMxc(options: Execution, runtime?: MxcRuntime): Promise<CommandResult> {
  const { request, signal, stdin, stdout, stderr } = options;
  signal.throwIfAborted();
  const sdk = await preflight(request, runtime);
  signal.throwIfAborted();
  options.verify();
  signal.throwIfAborted();
  let child: MxcProcess;
  try {
    child = await sdk.spawn(request);
  } catch {
    throw new ChatError(503, 'MXC 无法启动进程');
  }
  let stopping = false;
  let killFailed = false;
  let pipeFailed = false;
  let disposeFailed = false;
  let result: WaitResult;
  let drained: Promise<unknown> | undefined;
  function stop() {
    if (stopping) return;
    stopping = true;
    try {
      child.kill();
    } catch {
      killFailed = true;
    }
  }
  signal.addEventListener('abort', stop, { once: true });
  try {
    // wait() takes over unclaimed pipes. Attach readers before waiting, and
    // let each one finish even when a sibling fails during output filtering.
    const pipes: Promise<void>[] = [];
    options.onStarted?.();
    if (signal.aborted) stop();
    else {
      if (stdout) pipes.push(read(child, 'standardOutput', stdout));
      if (stderr) pipes.push(read(child, 'standardError', stderr));
      if (stdin !== undefined) pipes.push(send(child, stdin));
    }
    drained = Promise.all(
      pipes.map((pipe) =>
        pipe.catch(() => {
          pipeFailed = true;
          stop();
        }),
      ),
    );
    result = await child.wait();
    await drained;
    drained = undefined;
  } catch {
    stop();
    throw new UnconfirmedExit(503, 'MXC 无法确认进程执行结果');
  } finally {
    signal.removeEventListener('abort', stop);
    stopping = true;
    try {
      child.dispose();
    } catch {
      disposeFailed = true;
    }
    // If wait failed, dispose closes the native pipes. Finish any in-flight
    // output filtering before the caller records a terminal command state.
    if (drained) await drained;
  }
  if (killFailed) throw new ChatError(503, 'MXC 未确认进程停止');
  if (disposeFailed) throw new ChatError(503, 'MXC 无法释放进程');
  if (signal.aborted) return { state: 'cancelled', exitCode: result.exitCode };
  if (result.timedOut) return { state: 'timed-out', exitCode: result.exitCode };
  if (pipeFailed) throw new ChatError(503, 'MXC 进程管道异常');
  return { state: 'exited', exitCode: result.exitCode };
}
