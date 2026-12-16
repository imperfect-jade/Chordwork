import { projectAccess } from '@chordwork/adapters';
import { ChatApi } from '../../apps/server/dist/chat-api.js';

export const liveShell = process.platform === 'win32' && process.env.CHORDWORK_TEST_MXC === '1';

// File and approval tests keep real project access. Only the foreground shell
// depends on the host's ability to start a process container.
export function projectApi(
  database,
  selectShell = async () => ({ notice: '测试环境未启用前台命令' }),
) {
  if (liveShell) return new ChatApi(database);
  return new ChatApi(database, undefined, false, undefined, undefined, (files) => ({
    ...projectAccess(files),
    selectShell,
  }));
}
