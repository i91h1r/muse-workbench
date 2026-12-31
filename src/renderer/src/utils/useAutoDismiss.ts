import { useEffect, useRef, useState } from 'react';

/**
 * 瞬态提示自动关闭 hook：默认成功提示 4 秒关闭、错误提示 7 秒关闭，
 * 鼠标悬停在提示条上时暂停倒计时，移开后继续关闭。
 */
export function useAutoDismiss(
  active: boolean,
  onDismiss: () => void,
  durationMs = 4000,
  resetKey?: string | null,
): { onMouseEnter: () => void; onMouseLeave: () => void } {
  const [paused, setPaused] = useState(false);
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;

  useEffect(() => {
    if (!active) {
      setPaused(false);
      return;
    }
    if (paused) return;
    const timer = window.setTimeout(() => {
      dismissRef.current();
    }, durationMs);
    return () => window.clearTimeout(timer);
  }, [active, paused, durationMs, resetKey]);

  return {
    onMouseEnter: () => setPaused(true),
    onMouseLeave: () => setPaused(false),
  };
}
