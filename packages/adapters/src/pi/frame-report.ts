import type { FrameReportGrant } from '@chordwork/core';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

const threshold = 1000 / 60;
const limit = 20;
export function frameReportTool(grant: FrameReportGrant, active: () => boolean) {
  return defineTool({
    name: 'summarize_frames',
    label: '帧时间分析',
    description:
      'Summarize the attached frame-time report in ms. Slow frames exceed the 60 FPS budget. Ranges are inclusive, numbered from 1. Only the first 20 ranges are returned.',
    parameters: Type.Object({ report: Type.Literal(grant.ref) }, { additionalProperties: false }),
    async execute(_id, { report }, signal) {
      if (!signal || signal.aborted || !active() || report !== grant.ref)
        throw new Error('Frame report unavailable');
      let values: readonly number[];
      try {
        values = grant.read(report, signal);
      } catch {
        throw new Error('Frame report unavailable or changed');
      }
      const slowRanges: [number, number][] = [];
      let averageMs = 0,
        slowFrames = 0,
        rangeCount = 0;
      for (const [i, value] of values.entries()) {
        averageMs += (value - averageMs) / (i + 1);
        if (value <= threshold) continue;
        slowFrames++;
        if (i === 0 || (values[i - 1] ?? 0) <= threshold) {
          rangeCount++;
          if (rangeCount <= limit) slowRanges.push([i + 1, i + 1]);
        } else if (rangeCount <= limit) {
          const last = slowRanges.at(-1);
          if (last) last[1] = i + 1;
        }
      }
      signal.throwIfAborted();
      if (!active()) throw new Error('Frame report unavailable');
      const truncated = rangeCount > limit;
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              frames: values.length,
              averageMs,
              slowFrames,
              rangeCount,
              slowRanges,
              truncated,
            }),
          },
        ],
        details: { truncation: { truncated } },
      };
    },
  });
}
