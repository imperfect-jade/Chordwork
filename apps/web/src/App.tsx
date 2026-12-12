import { getHealth, type ServiceHealth } from '@chordwork/client';
import { useCallback, useEffect, useState } from 'react';

type Connection =
  { state: 'checking' } | { state: 'online'; health: ServiceHealth } | { state: 'offline' };

export function App() {
  const [connection, setConnection] = useState<Connection>({ state: 'checking' });
  const check = useCallback(async () => {
    setConnection({ state: 'checking' });
    try {
      const health = await getHealth(window.location.origin);
      setConnection({ state: 'online', health });
    } catch {
      setConnection({ state: 'offline' });
    }
  }, []);

  useEffect(() => {
    void check();
  }, [check]);
  const labels = { checking: '正在检查', online: '本地服务已连接', offline: '无法连接本地服务' };

  return (
    <main>
      <header>
        <svg
          width="30"
          height="30"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M12 2 2 8l10 6 10-6-10-6ZM2 12l10 6 10-6M2 16l10 6 10-6" />
        </svg>
        Chordwork
        <small>M0 · 接入验证</small>
      </header>
      <section>
        <h1 aria-live="polite" className={connection.state}>
          {labels[connection.state]}
        </h1>
        <p>
          {connection.state === 'offline'
            ? '请确认服务仍在运行，然后重新检查。'
            : '当前仅验证本地连接，不会发起模型调用。'}
        </p>
        <dl>
          <div>
            <dt>服务地址</dt>
            <dd>{window.location.origin}</dd>
          </div>
          <div>
            <dt>接口版本</dt>
            <dd>{connection.state === 'online' ? `v${connection.health.apiVersion}` : '—'}</dd>
          </div>
          <div>
            <dt>终端检查</dt>
            <dd>npm run cli -- status</dd>
          </div>
        </dl>
        <button type="button" onClick={check} disabled={connection.state === 'checking'}>
          重新检查
        </button>
      </section>
    </main>
  );
}
