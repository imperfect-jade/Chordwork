import { stripVTControlCharacters } from 'node:util';
export function clean(text: string) {
  return Array.from(stripVTControlCharacters(text))
    .filter((c) => c === '\n' || c === '\t' || (c >= ' ' && (c < '\x7f' || c > '\x9f')))
    .join('');
}
