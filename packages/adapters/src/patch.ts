import { createHash } from 'node:crypto';
import { createTwoFilesPatch, diffLines, FILE_HEADERS_ONLY } from 'diff';

// Use the same line tokens as the unified patch. Don't block a write on an expensive diff.
export function recordedLines(before: string | null, after: string) {
  const parts = diffLines(before ?? '', after, { timeout: 80 });
  if (!parts) return null;
  let added = 0;
  let removed = 0;
  for (const part of parts) {
    if (part.added) added += part.count;
    if (part.removed) removed += part.count;
  }
  return { added, removed };
}

// Git blob IDs identify the text in the patch. Recovery uses the stored SHA-256 versions.
function blobId(text: string | null) {
  if (text === null) return '0'.repeat(40);
  return createHash('sha1')
    .update(`blob ${Buffer.byteLength(text)}\0`)
    .update(text)
    .digest('hex');
}

/** Null denotes an absent side, including creation or deletion of a zero-byte file. */
export function recordedPatch(path: string, before: string | null, after: string | null) {
  if (before === after) return '';
  const left = `a/${path}`;
  const right = `b/${path}`;
  const header = [`diff --git ${left} ${right}`];
  if (before === null) header.push('new file mode 100644');
  if (after === null) header.push('deleted file mode 100644');
  header.push(`index ${blobId(before)}..${blobId(after)}`);
  const patch = createTwoFilesPatch(
    before === null ? '/dev/null' : left,
    after === null ? '/dev/null' : right,
    before ?? '',
    after ?? '',
    undefined,
    undefined,
    { context: 3, headerOptions: FILE_HEADERS_ONLY },
  );
  return `${header.join('\n')}\n${patch}`;
}
