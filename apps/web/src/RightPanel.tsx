import { type ReactNode, useEffect, useRef, useState } from 'react';

const minWidth = 300;
const maxWidth = 1080;
const dockedAt = 1000;
const widthKey = 'rightPanelWidth';

export default function RightPanel({ children, nav }: { children: ReactNode; nav: boolean }) {
  const [preferredWidth, setPreferredWidth] = useState(() => {
    const stored = Number(localStorage.getItem(widthKey));
    return stored >= minWidth && stored <= maxWidth
      ? stored
      : Math.min(720, Math.round(window.innerWidth * 0.46));
  });
  const [viewport, setViewport] = useState(window.innerWidth);
  const [dragWidth, setDragWidth] = useState<number>();
  const drag = useRef<AbortController>(null);
  const maximum =
    viewport <= dockedAt
      ? viewport
      : Math.min(maxWidth, Math.max(minWidth, viewport - (nav ? 264 : 0) - 390));
  const clamp = (width: number) => Math.round(Math.max(minWidth, Math.min(maximum, width)));
  const width = viewport <= 760 ? viewport : clamp(dragWidth ?? preferredWidth);

  useEffect(() => {
    function resized() {
      setViewport(window.innerWidth);
      drag.current?.abort();
      drag.current = null;
      setDragWidth(undefined);
    }
    window.addEventListener('resize', resized);
    return () => {
      window.removeEventListener('resize', resized);
      drag.current?.abort();
    };
  }, []);

  function save(width: number) {
    setPreferredWidth(width);
    localStorage.setItem(widthKey, String(width));
  }

  return (
    <div id="right-panel" className="rightPanel" style={{ width }}>
      {viewport > dockedAt && (
        <hr
          tabIndex={0}
          className="panelDivider"
          data-resizing={dragWidth !== undefined || undefined}
          aria-label="调整右侧栏宽度"
          aria-orientation="vertical"
          aria-controls="right-panel"
          aria-valuemin={minWidth}
          aria-valuemax={maximum}
          aria-valuenow={width}
          aria-valuetext={`${width} 像素`}
          onPointerDown={(event) => {
            if (event.button !== 0 || !event.isPrimary) return;
            event.preventDefault();
            drag.current?.abort();
            const controller = new AbortController();
            const { clientX: startX, pointerId } = event;
            const { signal } = controller;
            drag.current = controller;
            setDragWidth(width);
            const widthAt = (x: number) => clamp(width + startX - x);
            function stop() {
              controller.abort();
              drag.current = null;
              setDragWidth(undefined);
            }
            window.addEventListener(
              'pointermove',
              (move) => {
                if (move.pointerId !== pointerId) return;
                if (move.pointerType === 'mouse' && !(move.buttons & 1)) stop();
                else setDragWidth(widthAt(move.clientX));
              },
              { signal },
            );
            window.addEventListener(
              'pointerup',
              (up) => {
                if (up.pointerId !== pointerId) return;
                save(widthAt(up.clientX));
                stop();
              },
              { signal },
            );
            window.addEventListener(
              'pointercancel',
              (cancel) => {
                if (cancel.pointerId === pointerId) stop();
              },
              { signal },
            );
            window.addEventListener('blur', stop, { signal });
          }}
          onKeyDown={(event) => {
            const widths: Record<string, number> = {
              ArrowLeft: width + 24,
              ArrowRight: width - 24,
              Home: minWidth,
              End: maximum,
            };
            const next = widths[event.key];
            if (next === undefined) return;
            event.preventDefault();
            save(clamp(next));
          }}
        />
      )}
      {children}
    </div>
  );
}
