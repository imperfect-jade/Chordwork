export * from './chat.js';

import { HEALTH_PATH, parseServiceHealth, type ServiceHealth } from '@chordwork/contracts';

export { localAddress, SERVER_PORT_FILE, type ServiceHealth } from '@chordwork/contracts';

export async function getHealth(origin: string, signal?: AbortSignal): Promise<ServiceHealth> {
  const response = await fetch(new URL(HEALTH_PATH, origin), {
    redirect: 'error',
    signal: signal ?? AbortSignal.timeout(4000),
  });
  if (!response.ok) throw new Error(`服务返回 HTTP ${response.status}`);
  return parseServiceHealth(await response.json());
}
