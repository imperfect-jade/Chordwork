import { accessSync, constants, mkdirSync, realpathSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { ChatError, type ProjectFolders } from '@chordwork/core';

function inspect(path: string) {
  const root = realpathSync.native(path);
  const stat = statSync(root, { bigint: true });
  if (!stat.isDirectory()) throw new Error();
  accessSync(root, constants.R_OK | constants.X_OK);
  return { root, host: hostname(), identity: [stat.dev, stat.ino, stat.birthtimeNs].join(':') };
}

// Only inspect the directory itself. Registering a project grants no access to its contents.
export const localFolders: ProjectFolders = {
  bind(path, create, reserved) {
    if (!isAbsolute(path) || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(path)))
      throw new ChatError(400, '请填写执行主机上的本地绝对路径');
    const root = resolve(path);
    if (create) {
      try {
        const target = join(realpathSync.native(dirname(root)), basename(root));
        if (reserved.some((p) => p.host === hostname() && !relative(target, p.root)))
          throw new ChatError(409, '该路径已绑定项目，请先检查原文件夹');
        mkdirSync(target, { mode: 0o700 });
      } catch (e) {
        if (e instanceof ChatError) throw e;
        if ((e as NodeJS.ErrnoException).code === 'EEXIST')
          throw new ChatError(409, '路径已存在，请使用已有文件夹');
        throw new ChatError(400, '无法创建文件夹，请检查上级目录和权限');
      }
    }
    try {
      return inspect(root);
    } catch {
      throw new ChatError(400, '找不到可访问的工作文件夹，请检查路径和权限');
    }
  },
  status(p) {
    if (p.host !== hostname()) return 'changed';
    try {
      const folder = inspect(p.root);
      return folder.identity === p.identity && folder.root === p.root ? 'ready' : 'changed';
    } catch {
      return 'missing';
    }
  },
};
