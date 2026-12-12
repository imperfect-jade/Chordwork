import { chmodSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { type ConnectionInput, localAddress, SERVER_PORT_FILE } from '@chordwork/contracts';
import { ChatApi } from './chat-api.js';
import { createLocalServer } from './server.js';

function publish(file: string, value: string) {
  const tmp = `${file}.${crypto.randomUUID()}`;
  writeFileSync(tmp, value, { mode: 0o600, flag: 'wx' });
  try {
    renameSync(tmp, file);
  } catch (error) {
    unlinkSync(tmp);
    throw error;
  }
}

export function start(initial?: ConnectionInput, demo?: { close: () => void }) {
  const configured = process.env.CHORDWORK_PORT;
  const preferred = localAddress(configured);
  const port = Number(new URL(preferred).port || 80);
  const root = process.env.CHORDWORK_HOME || join(homedir(), '.chordwork');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') process.umask(0o077);
  const db = join(root, 'chat.sqlite');
  let api: ChatApi;
  try {
    api = new ChatApi(db, initial, !!demo);
  } catch (error) {
    if (error instanceof Error && 'errcode' in error && error.errcode === 5)
      throw new Error(
        '数据目录已被占用。请用 npm run cli -- status 检查已有服务，用 npm run cli -- pair 获取新链接。',
      );
    throw error;
  }
  if (process.platform !== 'win32') chmodSync(db, 0o600);
  const server = createLocalServer(api);
  const published: string[] = [];
  let automatic = false;
  let stopping = false;

  async function shutdown() {
    if (stopping) return;
    stopping = true;
    server.close();
    server.closeAllConnections();
    for (const path of published.reverse()) {
      try {
        unlinkSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
          console.error('未能清理本地服务连接信息');
      }
    }
    await api.close();
    demo?.close();
  }
  server.on('error', (error: NodeJS.ErrnoException) => {
    if (stopping) return;
    const reason = error.code ?? 'UNKNOWN';
    if (
      !server.listening &&
      !automatic &&
      configured === undefined &&
      (reason === 'EADDRINUSE' || reason === 'EACCES')
    ) {
      automatic = true;
      console.warn(`默认地址 ${preferred} 无法监听（${reason}），正在由系统分配空闲端口。`);
      server.listen(0, '127.0.0.1');
      return;
    }
    const target = automatic ? '127.0.0.1 的系统分配端口' : preferred;
    console.error(
      `无法监听 ${target}（${reason}）。请检查 CHORDWORK_PORT，或取消该设置以自动选择端口。`,
    );
    process.exitCode = 1;
    void shutdown();
  });
  server.once('listening', () => {
    if (stopping) return;
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error();
      const actual = String(address.port);
      const origin = localAddress(actual);
      const auth = join(root, `cli-${actual}.token`);
      const marker = join(root, SERVER_PORT_FILE);
      publish(auth, api.cliToken);
      published.push(auth);
      publish(marker, actual);
      published.push(marker);
      const code = api.issueCode();
      console.log(
        `Chordwork  ${origin}/#pair=${code}\n浏览器一次性配对码  ${code}  ·  5 分钟内有效\n重新配对请执行 npm run cli -- pair`,
      );
    } catch {
      console.error('无法写入本地连接信息，请检查 CHORDWORK_HOME 目录权限');
      process.exitCode = 1;
      void shutdown();
    }
  });
  server.listen(port, '127.0.0.1');
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
