export * from './chat.js';
export * from './debug.js';
export * from './files.js';
export * from './git.js';
export * from './projects.js';
export * from './services.js';

export const DEFAULT_PORT = 41731;
export const SERVER_PORT_FILE = 'server.port';
export const HEALTH_PATH = '/v1/health';

export interface ServiceHealth {
  service: 'chordwork';
  apiVersion: 1;
  status: 'ok';
}

export function parseServiceHealth(value: unknown): ServiceHealth {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('service' in value) ||
    value.service !== 'chordwork' ||
    !('apiVersion' in value) ||
    value.apiVersion !== 1 ||
    !('status' in value) ||
    value.status !== 'ok'
  ) {
    throw new Error('无法识别 Chordwork 服务响应或协议版本');
  }
  return { service: value.service, apiVersion: value.apiVersion, status: value.status };
}

export function localAddress(port = String(DEFAULT_PORT)): string {
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) {
    throw new Error('CHORDWORK_PORT 必须是 1 到 65535 之间的整数');
  }
  return `http://127.0.0.1:${port}`;
}

export * from './memory.js';
