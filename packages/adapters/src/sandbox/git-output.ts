import { ChatError, type GitEntry } from '@chordwork/core';

function malformed(): never {
  throw new ChatError(502, 'Git 输出不完整或格式无法识别');
}
function fields(data: string) {
  if (!data) return [];
  if (!data.endsWith('\0')) malformed();
  return data.slice(0, -1).split('\0');
}

// Only split the fixed prefix. Names can start with spaces and rename records have two paths.
export function parseStatus(data: string, index?: Map<string, string>) {
  const rows = fields(data);
  const entries: GitEntry[] = [];
  let head: string | null | undefined;
  let branch: string | null | undefined;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] ?? '';
    if (row.startsWith('# branch.oid ')) {
      const value = row.slice(13);
      if (value !== '(initial)' && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)) malformed();
      head = value === '(initial)' ? null : value;
    } else if (row.startsWith('# branch.head ')) {
      const value = row.slice(14);
      branch = value === '(detached)' ? null : value;
    } else if (row.startsWith('? ')) entries.push({ path: row.slice(2), status: '??' });
    else if (!row.startsWith('# ')) {
      const kind = row[0];
      if (kind !== '1' && kind !== '2' && kind !== 'u') malformed();
      const pieces = row.split(' ');
      const path = pieces.slice(kind === '1' ? 8 : kind === '2' ? 9 : 10).join(' ');
      const status = pieces[1];
      const from = kind === '2' ? rows[++i] : undefined;
      if (!path || status?.length !== 2 || (kind === '2' && !from)) malformed();
      index?.set(path, pieces.slice(6, kind === 'u' ? 10 : 8).join(' '));
      entries.push({
        path,
        status,
        modes: pieces.slice(3, kind === 'u' ? 7 : 6),
        ...(from && { from }),
      });
    }
  }
  if (head === undefined || branch === undefined || branch === '') malformed();
  return { head, branch, entries };
}

export type Delta = { entry: GitEntry; before: string; after: string };

// git diff --raw --numstat -z emits raw records followed by line counts in the same order.
export function parseDiff(data: string) {
  const rows = fields(data);
  const result: Delta[] = [];
  let i = 0;
  while (rows[i]?.startsWith(':')) {
    const match = /^:(\d{6}) (\d{6}) ([a-f0-9]{40,64}) ([a-f0-9]{40,64}) ([A-Z])\d*$/.exec(
      rows[i++] ?? '',
    );
    if (!match) malformed();
    const [, left, right, before, after, status] = match;
    const from = status === 'R' || status === 'C' ? rows[i++] : undefined;
    const path = rows[i++];
    if (!left || !right || !before || !after || !status || !path) malformed();
    result.push({
      entry: { path, status, modes: [left, right], ...(from && { from }) },
      before,
      after,
    });
  }
  for (const { entry } of result) {
    const counts = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(rows[i++] ?? '');
    if (!counts) malformed();
    const [, added, removed, name] = counts;
    if (
      entry.from
        ? name !== '' || rows[i++] !== entry.from || rows[i++] !== entry.path
        : name !== entry.path
    )
      malformed();
    entry.lines =
      added === '-' || removed === '-' ? null : { added: Number(added), removed: Number(removed) };
  }
  if (i !== rows.length) malformed();
  // For an unmerged path, Git may emit U plus a second worktree M record.
  // Present a single conflict without counting conflict markers as normal edits.
  const conflicts = new Set<string>();
  for (const { entry } of result) {
    if (entry.status !== 'U') continue;
    conflicts.add(entry.path);
    delete entry.lines;
  }
  return result.filter(({ entry }) => entry.status === 'U' || !conflicts.has(entry.path));
}
