import { AsyncLocalStorage } from 'node:async_hooks';
import { type ChildProcess, execFile } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { get } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';
import { promisify, stripVTControlCharacters } from 'node:util';
import type { CommandResult } from '@chordwork/core';

const exec = promisify(execFile);
const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
const spawnScope = new AsyncLocalStorage<symbol>();

// Logs only nominate URLs. Never send a request to a host or port based on text alone.
export function previewCandidates(text: string) {
  const matches = stripVTControlCharacters(text).matchAll(
    /(?:^|\s)http:\/\/(localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})(\/[^\s?#"'<>\\]*)?(?=\s|$)/gi,
  );
  const urls: string[] = [];
  for (const [, host, port, path] of matches) {
    if (!port || !Number(port) || Number(port) > 65535 || !host) continue;
    for (const address of host.toLowerCase() === 'localhost' ? ['127.0.0.1', '[::1]'] : [host]) {
      const url = `http://${address}:${Number(port)}${path ?? '/'}`;
      if (url.length <= 2048) urls.push(url);
    }
  }
  return urls;
}

async function tcpOwner(local: string, remote: string, signal: AbortSignal) {
  const { stdout } = await exec(join(system, 'netstat.exe'), ['-ano'], {
    windowsHide: true,
    signal,
    timeout: 4000,
  });
  for (const line of stdout.split('\n')) {
    const [protocol, from, to, , pid] = line.trim().split(/\s+/);
    if (protocol === 'TCP' && from === local && to === remote && pid && /^\d+$/.test(pid))
      return Number(pid);
  }
}

// Query the live Windows process tree without invoking a shell or reading command lines.
async function descendant(owner: number, root: number) {
  if (owner === root) return true;
  const { default: k } = await import('koffi');
  const kernel = k.load('kernel32.dll');
  const entry = k.struct({
    dwSize: 'uint32',
    cntUsage: 'uint32',
    th32ProcessID: 'uint32',
    th32DefaultHeapID: 'uintptr_t',
    th32ModuleID: 'uint32',
    cntThreads: 'uint32',
    th32ParentProcessID: 'uint32',
    pcPriClassBase: 'int32',
    dwFlags: 'uint32',
    szExeFile: k.array('uint16', 260),
  });
  const snapshot = kernel.func('intptr_t __stdcall CreateToolhelp32Snapshot(uint32, uint32)');
  const first = kernel.func('int __stdcall Process32FirstW(intptr_t, void *)');
  const next = kernel.func('int __stdcall Process32NextW(intptr_t, void *)');
  const open = kernel.func('intptr_t __stdcall OpenProcess(uint32, int, uint32)');
  const times = kernel.func(
    'int __stdcall GetProcessTimes(intptr_t, void *, void *, void *, void *)',
  );
  const close = kernel.func('int __stdcall CloseHandle(intptr_t)');
  const tree = new Map<number, number>();
  const buffer = Buffer.alloc(k.sizeof(entry));
  buffer.writeUInt32LE(buffer.length);
  const handle = snapshot(2, 0); // TH32CS_SNAPPROCESS
  if (Number(handle) === -1) return false;
  try {
    if (!first(handle, buffer)) return false;
    do {
      tree.set(
        buffer.readUInt32LE(k.offsetof(entry, 'th32ProcessID')),
        buffer.readUInt32LE(k.offsetof(entry, 'th32ParentProcessID')),
      );
    } while (next(handle, buffer));
  } finally {
    close(handle);
  }
  // Reject missing ancestors and recycled PIDs.
  let created: bigint | undefined;
  for (let pid = owner; pid; ) {
    const processHandle = open(0x1000, 0, pid); // PROCESS_QUERY_LIMITED_INFORMATION
    if (!processHandle) return false;
    try {
      const dates = Buffer.alloc(32);
      if (!times(processHandle, dates, dates.subarray(8), dates.subarray(16), dates.subarray(24)))
        return false;
      const start = dates.readBigUInt64LE();
      if (created !== undefined && start > created) return false;
      if (pid === root) return true;
      created = start;
    } finally {
      close(processHandle);
    }
    const parent = tree.get(pid);
    tree.delete(pid);
    pid = parent ?? 0;
  }
  return false;
}

async function check(url: string, child: ChildProcess, signal: AbortSignal) {
  const { hostname, port, pathname } = new URL(url);
  const address = hostname.replace(/[[\]]/g, '');
  const local = `${hostname}:${port || 80}`;
  const owner = await tcpOwner(local, hostname === '[::1]' ? '[::]:0' : '0.0.0.0:0', signal);
  if (!owner || !child.pid || !(await descendant(owner, child.pid)) || child.exitCode !== null)
    return false;
  const socket = connect({ host: address, port: Number(port || 80), signal });
  socket.on('error', () => {});
  try {
    await once(socket, 'connect', { signal });
    // Verify the accepted connection before sending HTTP. No redirects or environment proxy.
    if (
      (await tcpOwner(local, `${hostname}:${socket.localPort}`, signal)) !== owner ||
      socket.destroyed ||
      child.exitCode !== null
    )
      return false;
    return await new Promise<boolean>((resolve, reject) => {
      const request = get(
        {
          host: address,
          port: Number(port || 80),
          path: pathname,
          createConnection: () => socket,
          signal,
        },
        (response) => {
          const code = response.statusCode ?? 0;
          response.destroy();
          resolve(code >= 200 && code < 300);
        },
      );
      request.on('error', reject);
    });
  } finally {
    socket.destroy();
  }
}

export function hostPreviewProbe(
  signal: AbortSignal,
  ready: (url: string, recheck: (signal: AbortSignal) => Promise<boolean>) => void,
) {
  const key = Symbol();
  const events = channel('child_process');
  const end = new AbortController();
  const seen = new Set<string>();
  let shell: ChildProcess | undefined;
  let pending = Promise.resolve();
  function capture(value: unknown) {
    if (!shell && spawnScope.getStore() === key)
      shell = (value as { process: ChildProcess }).process;
  }
  return {
    async run(start: () => Promise<CommandResult>) {
      events.subscribe(capture);
      try {
        return await spawnScope.run(key, start);
      } finally {
        events.unsubscribe(capture);
        end.abort();
      }
    },
    output(text: string) {
      const child = shell;
      if (!child || end.signal.aborted || signal.aborted || seen.size >= 12) return;
      for (const url of previewCandidates(text)) {
        if (seen.has(url) || seen.size >= 12) continue;
        seen.add(url);
        pending = pending.then(async () => {
          if (end.signal.aborted || signal.aborted) return;
          const limit = AbortSignal.any([signal, end.signal, AbortSignal.timeout(18000)]);
          const ok = await check(url, child, limit).catch(() => false);
          if (ok && !limit.aborted && child.exitCode === null) {
            end.abort();
            try {
              ready(url, async (request) =>
                check(url, child, AbortSignal.any([signal, request])).catch(() => false),
              );
            } catch {
              console.error('无法发布预览就绪事件，原服务继续运行');
            }
          }
        });
      }
    },
  };
}
