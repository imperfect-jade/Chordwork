import type { DebugTurn, RequestTrace } from '@chordwork/client';

type Row = DebugTurn | RequestTrace;
export type TokenBar = Readonly<{
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  reportedInput: number | null;
  scaleMax: number;
}>;

export const input = (u: Row['usage']) => (u ? u.input + u.cacheRead + u.cacheWrite : null);
export function scaleFor(rows: readonly Row[]) {
  return rows.reduce((m, r) => Math.max(m, input(r.usage) ?? 0, r.usage?.output ?? 0), 1);
}

export function tokenBar(row: Row, scaleMax: number): TokenBar {
  const total = input(row.usage);
  const turn = 'seq' in row;
  const cacheRead = turn ? row.cacheUsage?.read : row.cacheReported ? row.usage?.cacheRead : null;
  const reportedInput = turn ? row.cacheUsage?.input : row.cacheReported ? total : null;
  return {
    input: total,
    output: row.usage?.output ?? null,
    cacheRead: cacheRead ?? null,
    reportedInput: reportedInput ?? null,
    scaleMax,
  };
}
