import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

export interface ElasticTabItem<T extends string = string> {
  id: T;
  label: React.ReactNode;
  title?: string;
}

interface ElasticTabStripProps<T extends string = string> {
  items: ReadonlyArray<ElasticTabItem<T>>;
  activeId: T;
  onChange: (id: T) => void;
  className?: string;
  pillClassName?: string;
  buttonClassName?: string;
  activeTextClassName?: string;
  inactiveTextClassName?: string;
  size?: 'sm' | 'md';
}

/**
 * 单一元素 GPU 弹性滑动标签条：
 * 点击切换时由一个高亮胶囊按弹簧过冲曲线丝滑追随目标项，
 * 使用 ResizeObserver 仅在容器真实尺寸变化时同步，避免打断正在执行的过渡动画。
 */
export function ElasticTabStrip<T extends string = string>({
  items,
  activeId,
  onChange,
  className = '',
  pillClassName = '',
  buttonClassName = '',
  activeTextClassName = 'text-white',
  inactiveTextClassName = 'text-[#5E6380] hover:text-[#1A1B2E]',
  size = 'sm',
}: ElasticTabStripProps<T>) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const btnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const hasInitRef = useRef(false);
  const [indicator, setIndicator] = useState<{
    left: number;
    width: number;
    ready: boolean;
    animated: boolean;
  }>({
    left: 0,
    width: 0,
    ready: false,
    animated: false,
  });

  const registerBtn = useCallback(
    (id: string) => (el: HTMLButtonElement | null) => {
      if (el) btnRefs.current.set(id, el);
      else btnRefs.current.delete(id);
    },
    [],
  );

  const measure = useCallback(
    (animate: boolean) => {
      const container = containerRef.current;
      const btn = btnRefs.current.get(activeId);
      if (!container || !btn) {
        setIndicator((prev) => (prev.ready ? { ...prev, ready: false } : prev));
        return;
      }
      const left = btn.offsetLeft;
      const width = btn.offsetWidth;
      setIndicator((prev) => {
        if (
          prev.ready &&
          Math.abs(prev.left - left) < 0.5 &&
          Math.abs(prev.width - width) < 0.5 &&
          prev.animated === animate
        ) {
          return prev;
        }
        return { left, width, ready: true, animated: animate };
      });
    },
    [activeId],
  );

  useLayoutEffect(() => {
    const animate = hasInitRef.current;
    hasInitRef.current = true;
    measure(animate);
  }, [activeId, items.length, measure]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let lastW = Math.round(container.clientWidth);
    const ro = new ResizeObserver(() => {
      const w = Math.round(container.clientWidth);
      if (w === lastW) return;
      lastW = w;
      measure(false);
    });
    ro.observe(container);
    return () => ro.disconnect();
  }, [measure]);

  const padCls = size === 'md' ? 'px-3.5 py-[6px] text-[12px]' : 'px-3 py-[5px] text-[11.5px]';

  return (
    <div
      ref={containerRef}
      role="tablist"
      className={`relative inline-flex items-center gap-0.5 p-[3px] rounded-full ${className}`}
    >
      <div
        aria-hidden="true"
        className={`elastic-tab-pill pointer-events-none absolute top-[3px] bottom-[3px] left-0 rounded-full ${
          indicator.animated ? 'is-animated' : ''
        } ${pillClassName}`}
        style={{
          width: `${indicator.width}px`,
          transform: `translate3d(${indicator.left}px, 0, 0)`,
          opacity: indicator.ready && indicator.width > 0 ? 1 : 0,
        }}
      />

      {items.map((item) => {
        const active = item.id === activeId;
        return (
          <button
            key={item.id}
            ref={registerBtn(item.id)}
            type="button"
            role="tab"
            aria-selected={active}
            title={item.title}
            onClick={() => onChange(item.id)}
            className={`relative z-10 rounded-full font-bold transition-colors duration-200 whitespace-nowrap shrink-0 tabular-nums ${padCls} ${
              active ? activeTextClassName : inactiveTextClassName
            } ${buttonClassName}`}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
}
