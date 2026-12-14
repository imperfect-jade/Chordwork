import { json } from 'node:stream/consumers';
import {
  createFindTool,
  createGrepTool,
  type FindToolInput,
  type GrepToolInput,
} from '@earendil-works/pi-coding-agent';
import { exclusions } from './search-process.js';

// One request over stdin. Only the host supplies the validated root and
// exclusions. Neither paths nor patterns are interpolated into the command.
try {
  const input = (await json(process.stdin)) as {
    tool: 'find' | 'grep';
    root: string;
    args: FindToolInput | GrepToolInput;
    exclude: string[];
  };
  exclusions.push(...input.exclude);
  const tool = input.tool === 'find' ? createFindTool(input.root) : createGrepTool(input.root);
  const result = await tool.execute('search', { ...input.args, path: '.' });
  const block = result.content[0];
  if (block?.type !== 'text') throw new Error('Missing result');
  process.stdout.write(JSON.stringify({ text: block.text, truncated: !!result.details }));
} catch {
  // Never forward native stderr, which can include absolute paths or content.
  process.exitCode = 2;
}
