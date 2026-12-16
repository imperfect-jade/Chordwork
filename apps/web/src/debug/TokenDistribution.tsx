import { useId } from 'react';
import type { TokenBar } from './token-bar.js';
import './token-distribution.css';
export function Legend() {
  return (
    <div className="debugLegend">
      <span>输入</span>
      <span>其中缓存读取</span>
      <span>缓存未报告</span>
      <span>输出</span>
    </div>
  );
}
export function Bars({ input, output, cacheRead, reportedInput, scaleMax }: TokenBar) {
  const pattern = useId();
  const scale = 100 / scaleMax;
  const width = (input ?? 0) * scale;
  const read = cacheRead ?? 0;
  const covered = reportedInput ?? 0;
  return (
    <svg className="debugBars" viewBox="0 0 100 15" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <pattern id={pattern} patternUnits="userSpaceOnUse" width="4" height="4">
          <rect width="4" height="4" fill="#e2dfff" />
          <path d="M0 4 L4 0" stroke="#9287ec" strokeWidth="1.5" />
        </pattern>
      </defs>
      <rect width={width} height="6" fill="#9287ec" />
      <rect width={read * scale} height="6" fill="#5141b3" />
      <rect
        x={covered * scale}
        width={Math.max(0, width - covered * scale)}
        height="6"
        fill={`url(#${pattern})`}
      />
      <rect y="9" width={(output ?? 0) * scale} height="5" fill="#259e89" />
    </svg>
  );
}
