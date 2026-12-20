import { once } from 'node:events';
import { ChatError } from '@chordwork/core';
import { contains } from '../storage/paths.js';

// Include earlier waiters so a stream of child writes cannot starve their parent.
const writers = new Set<{ root: string; done: EventTarget; unknown: boolean }>();

export async function reserveWriter(root: string, signal: AbortSignal, onQueued?: () => void) {
  signal.throwIfAborted();
  const current = { root, done: new EventTarget(), unknown: false };
  const conflicts = [...writers].filter((w) => contains(root, w.root) || contains(w.root, root));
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
