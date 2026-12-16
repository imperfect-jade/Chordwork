import { Component, type ComponentType, type ReactNode, useEffect, useState } from 'react';
import type { TokenBar } from './token-bar.js';

export type Chart = { Legend: ComponentType; Bars: ComponentType<TokenBar> };
export type ChartPlugin = { id: string; load: () => Promise<Chart> };
type Table = (chart?: Chart) => ReactNode;

function preference(key: string) {
  try {
    return { visible: localStorage.getItem(key) !== 'false', saved: true };
  } catch {
    return { visible: true, saved: false };
  }
}

export const chartId = 'chordwork.debug.token-distribution';
export function ChartPreference({
  id,
  children,
}: {
  id: string;
  children?: (visible: boolean) => ReactNode;
}) {
  const [{ visible, saved }, setPreference] = useState(() => preference(id));

  function toggle(next: boolean) {
    try {
      localStorage.setItem(id, String(next));
      setPreference({ visible: next, saved: true });
    } catch {
      setPreference({ visible: next, saved: false });
    }
  }
  return (
    <>
      <label className="debugChartToggle">
        <input type="checkbox" checked={visible} onChange={(e) => toggle(e.target.checked)} />
        显示 Token 分布图
      </label>
      {!saved && <small role="status">无法保存偏好，本次仍可切换。</small>}
      {children?.(visible)}
    </>
  );
}
export function ChartSlot({ plugin, children }: { plugin: ChartPlugin; children: Table }) {
  const [attempt, retry] = useState(0);
  return (
    <ChartPreference id={plugin.id}>
      {(visible) =>
        visible ? (
          <ChartBoundary key={attempt} retry={() => retry((n) => n + 1)} table={children}>
            <LoadChart plugin={plugin}>{children}</LoadChart>
          </ChartBoundary>
        ) : (
          children()
        )
      }
    </ChartPreference>
  );
}

// Use the same numeric table while loading. Never pass the host render function to the plugin.
function LoadChart({ plugin, children }: { plugin: ChartPlugin; children: Table }) {
  const [chart, setChart] = useState<Chart>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    plugin.load().then(
      (module) => {
        if (active) setChart(module);
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [plugin]);
  if (failed) throw new Error('Chart unavailable');
  return children(chart);
}

class ChartBoundary extends Component<{ children: ReactNode; table: Table; retry: () => void }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <>
        <div className="debugNotice" role="alert">
          Token 分布图暂不可用，仍可查看数值。
          <button type="button" onClick={this.props.retry}>
            重试图表
          </button>
        </div>
        {this.props.table()}
      </>
    );
  }
}
