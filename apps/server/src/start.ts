import { chmodSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { type ConnectionInput, localAddress } from '@chordwork/contracts';
import { ChatApi } from './chat-api.js';
import { createLocalServer } from './server.js';

export function start(initial?: ConnectionInput, demo?: { close: () => void }) {
  const origin = localAddress(process.env.CHORDWORK_PORT);
  const port = Number(new URL(origin).port || 80);
  const root = process.env.CHORDWORK_HOME || join(homedir(), '.chordwork');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') process.umask(0o077);
  const db = join(root, 'chat.sqlite');
  const api = new ChatApi(db, initial, !!demo);
  if (process.platform !== 'win32') chmodSync(db, 0o600);
  const server = createLocalServer(api);
  const auth = join(root, `cli-${port}.token`);
  let wrote = false;
  let stopping = false;

  async function shutdown() {
    if (stopping) return;
    stopping = true;
    server.close();
    server.closeAllConnections();
    if (wrote) unlinkSync(auth);
    await api.close();
    demo?.close();
  }
  server.on('error', () => {
    console.error('无法监听本机端口，请检查 CHORDWORK_PORT');
    process.exitCode = 1;
    void shutdown();
  });
  server.listen(port, '127.0.0.1', () => {
    try {
      const tmp = `${auth}.${crypto.randomUUID()}`;
      writeFileSync(tmp, api.cliToken, { mode: 0o600, flag: 'wx' });
      renameSync(tmp, auth);
      wrote = true;
      const code = api.issueCode();
      console.log(
        `Chordwork  ${origin}/#pair=${code}\n浏览器一次性配对码  ${code}  ·  5 分钟内有效\n重新配对请执行 npm run cli -- pair`,
      );
    } catch {
      console.error('无法写入本地终端凭据');
      process.exitCode = 1;
      void shutdown();
    }
  });
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
