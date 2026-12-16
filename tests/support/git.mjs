import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';

export function initGit(cwd, initialize = true) {
  const home = dirname(cwd);
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'core.autocrlf=false',
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=test@example.invalid',
        ...args,
      ],
      {
        cwd,
        windowsHide: true,
        stdio: 'pipe',
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HOME: home,
          TEMP: home,
          LC_ALL: 'C',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: join(home, 'empty'),
          GIT_ATTR_NOSYSTEM: '1',
          GIT_OPTIONAL_LOCKS: '0',
          GIT_LITERAL_PATHSPECS: '1',
          GIT_TERMINAL_PROMPT: '0',
        },
      },
    );
  if (initialize) git('init', '-q', '-b', 'main');
  return git;
}
