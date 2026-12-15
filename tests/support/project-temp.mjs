import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Windows runners may expose TEMP via an 8.3 alias. Project binding and
// file-write notifications use native paths, so derive fixture paths from one too.
export function projectTemp(prefix) {
  return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
}
