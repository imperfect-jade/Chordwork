import { readFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { HEALTH_PATH, type ServiceHealth } from '@chordwork/contracts';
import type { ChatApi } from './chat-api.js';

const webRoot = new URL('../../web/dist/', import.meta.url);
const health: ServiceHealth = { service: 'chordwork', apiVersion: 1, status: 'ok' };

async function serveAsset(path: string, res: ServerResponse) {
  // Only expose bundled brand marks alongside the generated assets.
  const mark = /^\/providers\/[a-z]+\.(png|ico)$/.exec(path);
  if (mark) {
    const bytes = await readFile(new URL(path.slice(1), webRoot));
    res
      .writeHead(200, { 'Content-Type': mark[1] === 'png' ? 'image/png' : 'image/x-icon' })
      .end(bytes);
    return;
  }
  const file = path === '/' ? 'index.html' : path.slice(1);
  const page = file === 'index.html';
  if (!page && !/^assets\/[\w-]+\.(css|js|svg)$/.test(file)) {
    res.writeHead(404).end();
    return;
  }
  const bytes = await readFile(new URL(file, webRoot));
  const type = page
    ? 'text/html'
    : file.endsWith('.js')
      ? 'text/javascript'
      : file.endsWith('.svg')
        ? 'image/svg+xml'
        : 'text/css';
  res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` }).end(bytes);
}

export function createLocalServer(api?: ChatApi) {
  return createServer((request, response) => {
    const { headers, method, url = '' } = request;
    const host =
      request.socket.localPort === 80 ? '127.0.0.1' : `127.0.0.1:${request.socket.localPort}`;
    if (headers.host !== host || (headers.origin && headers.origin !== `http://${host}`)) {
      response.writeHead(403).end();
      return;
    }
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; frame-ancestors 'none'; base-uri 'none'",
    );
    response.setHeader('Cache-Control', 'no-store');
    const path = url.split('?')[0] ?? '';
    if (api && path.startsWith('/v1/') && path !== HEALTH_PATH) {
      api.handle(request, response, path);
      return;
    }
    if (method !== 'GET') {
      response.writeHead(405, { Allow: 'GET' }).end();
      return;
    }
    if (path === HEALTH_PATH) {
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(health));
      return;
    }
    serveAsset(path, response).catch((error: NodeJS.ErrnoException) => {
      response.writeHead(error.code === 'ENOENT' ? 404 : 500).end();
    });
  });
}
