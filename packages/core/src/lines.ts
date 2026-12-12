import { ChatError } from './error.js';

export function readSlice(text: string, start: number, count: number, column: number) {
  const lines = text.split('\n');
  const first = lines[start - 1];
  if (first === undefined || column > first.length + 1)
    throw new ChatError(416, `读取位置超出文件范围，共 ${lines.length} 行`);
  const selected = lines.slice(start - 1, start - 1 + count);
  selected[0] = first.slice(column - 1);
  const block = selected.join('\n');
  const limit = 8192;
  if (block.length > limit) {
    const boundary = block.lastIndexOf('\n', limit);
    if (boundary >= 0) {
      const part = block.slice(0, boundary);
      return {
        start,
        column,
        text: part,
        next: start + part.split('\n').length,
        total: lines.length,
      };
    }
    const end = /[\uD800-\uDBFF]/.test(block.charAt(limit - 1)) ? limit - 1 : limit;
    return {
      start,
      column,
      text: block.slice(0, end),
      next: start,
      nextColumn: column + end,
      total: lines.length,
    };
  }
  const next = start + selected.length;
  return {
    start,
    column,
    text: block,
    next: next <= lines.length ? next : undefined,
    total: lines.length,
  };
}
