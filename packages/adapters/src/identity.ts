import { realpathSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';

function aliases(path: string) {
  try {
    return [path, realpathSync.native(path)];
  } catch {
    return [path];
  }
}

function localIdentity(scratch?: string) {
  return {
    homes: aliases(homedir()),
    temps: [...aliases(tmpdir()), ...(scratch ? aliases(scratch) : [])],
    username: userInfo().username,
  };
}

function literal(value: string) {
  return value.replace(/[.*+?^$\x7b\x7d()|[\]\\]/g, '\\$&');
}

// Match only trusted prefixes. Keep the authorized project root verbatim.
// Both Windows and MSYS render paths, and tools may JSON-escape backslashes.
export function identityFilter(
  project: string,
  scratch?: string,
  identity = localIdentity(scratch),
) {
  const paths = new Map<string, string>();
  function add(path: string, label: string) {
    const slash = path.replaceAll('\\', '/').replace(/\/+$/, '');
    if (!slash) return;
    for (const name of [slash, slash.replace(/^([a-z]):\//i, '/$1/')]) {
      paths.set(name.toLowerCase(), label);
    }
  }
  for (const home of identity.homes) add(home, '<HOME>');
  for (const temp of identity.temps) add(temp, '<TEMP>');
  add(project, '');
  const roots = [...paths.keys()]
    .sort((a, b) => b.length - a.length)
    .map((name) => literal(name).replaceAll('/', String.raw`[\\/]+`));
  const prefix = new RegExp(`(?:${roots.join('|')})${String.raw`(?=$|[\\/\s"':;,)\]}])`}`, 'giu');
  const account = literal(identity.username);
  const owner = new RegExp(
    String.raw`^([bcdlps-][rwxstST-]{9}[+@.]?\s+\d+\s+|(?:USERNAME|USER|LOGNAME)=)` +
      account +
      '(?=\\s|$)',
    'gimu',
  );
  return (text: string) =>
    text
      .replace(prefix, (match) => paths.get(match.replace(/[\\/]+/g, '/').toLowerCase()) || match)
      .replace(owner, '$1<USER>');
}
