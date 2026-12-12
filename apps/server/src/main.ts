import { localAddress } from '@chordwork/contracts';
import { createLocalServer } from './server.js';

try {
  const origin = localAddress(process.env.CHORDWORK_PORT);
  const server = createLocalServer();
  server.on('error', (error: NodeJS.ErrnoException) => {
    console.error(
      error.code === 'EADDRINUSE' ? `${origin} 已被占用，请修改 CHORDWORK_PORT` : error.message,
    );
    process.exitCode = 1;
  });
  const { hostname, port } = new URL(origin);
  server.listen(Number(port || 80), hostname, () => {
    console.log(`Chordwork  ${origin}`);
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
