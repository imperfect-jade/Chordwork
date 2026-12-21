import { once } from 'node:events';
import { ChatError } from '@chordwork/core';
import { contains } from '../storage/paths.js';

// Include earlier waiters so a stream of child writes cannot starve their parent.
const writers = new Set<{
  root: string;
  done: EventTarget;
  unknown: boolean;
  preview: boolean;
}>();

export async function reserveWriter(
  root: string,
  signal: AbortSignal,
  onQueued?: () => void,
  preview = false,
) {
  signal.throwIfAborted();
  const current = { root, done: new EventTarget(), unknown: false, preview };
  // A live preview watches its inputs. It does not own the whole tree.
  // Still wait for earlier writes during startup and fail closed on unknown exit.
  const conflicts = [...writers].filter((w) => overlaps(root, w.root) && (!w.preview || w.unknown));
  writers.add(current);
  const release = (unknown = false) => {
    if (unknown) current.unknown = true;
    else writers.delete(current);
    current.done.dispatchEvent(new Event('release'));
  };
  try {
    let queued = false;
    for (const other of conflicts) {
      if (!writers.has(other)) continue;
      if (!other.unknown) {
        if (!queued) onQueued?.();
        queued = true;
        if (writers.has(other) && !other.unknown) await once(other.done, 'release', { signal });
      }
      if (other.unknown)
        throw new ChatError(
          409,
          '上次可写命令的退出状态未知，已阻止新的可写命令。请先核实进程已停止，再重启服务。',
        );
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

// Compare live handles, not process names, ports or project labels.
const previews = new Set<{ root: string }>();
const switching = new Set<string>();
const overlaps = (a: string, b: string) => contains(a, b) || contains(b, a);

export function trackPreview(root: string) {
  if ([...switching].some((path) => overlaps(root, path)))
    throw new ChatError(409, '工作区正在切换分支，请完成切换后再启动预览');
  const handle = { root };
  previews.add(handle);
  return () => previews.delete(handle);
}

export function reviewSwitch(root: string) {
  const affected = () => [...previews].filter((p) => overlaps(p.root, root));
  const reviewed = affected();
  return {
    warning: reviewed.length
      ? '此工作区有运行中的预览服务。切换分支可能触发热更新或使预览失效。可取消本次切换，或先在命令记录中停止预览后重新确认。继续切换不会自动停止预览。'
      : '',
    async apply<T>(signal: AbortSignal, execute: () => Promise<T>) {
      const release = await reserveWriter(root, signal);
      try {
        signal.throwIfAborted();
        const current = affected();
        if (current.length !== reviewed.length || current.some((p, i) => p !== reviewed[i]))
          throw new ChatError(409, '预览服务已变化，请重新确认分支切换影响');
        switching.add(root);
        return await execute();
      } finally {
        switching.delete(root);
        release();
      }
    },
  };
}
