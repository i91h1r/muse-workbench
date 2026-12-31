import React, { useRef, useState } from 'react';

interface MagneticButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  /** 磁吸牵引强度（像素），默认 4.5 */
  pull?: number;
  /** 是否启用玻璃斜角流光扫过特效 */
  specular?: boolean;
}

interface ClickRipple {
  id: number;
  x: number;
  y: number;
}

/**
 * 磁吸手感 + 点击光学扩散波纹 + 斜角镜面流光按钮：
 * - 鼠标靠近时按钮产生克制顺滑的微磁吸牵引
 * - 点击瞬间从落点扩散出一圈柔和玻璃光环，绝无生硬抖动
 */
export const MagneticButton: React.FC<MagneticButtonProps> = ({
  pull = 4.5,
  specular = true,
  className = '',
  disabled,
  onPointerMove,
  onPointerLeave,
  onPointerDown,
  children,
  ...rest
}) => {
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const rippleIdRef = useRef(0);
  const [ripples, setRipples] = useState<ClickRipple[]>([]);

  const handlePointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const el = btnRef.current;
    if (el && !disabled) {
      const r = el.getBoundingClientRect();
      const nx = r.width > 0 ? (e.clientX - r.left) / r.width - 0.5 : 0;
      const ny = r.height > 0 ? (e.clientY - r.top) / r.height - 0.5 : 0;
      el.style.setProperty('--mag-x', `${(nx * pull * 2).toFixed(1)}px`);
      el.style.setProperty('--mag-y', `${(ny * pull * 2).toFixed(1)}px`);
    }
    onPointerMove?.(e);
  };

  const handlePointerLeave = (e: React.PointerEvent<HTMLButtonElement>) => {
    const el = btnRef.current;
    if (el) {
      el.style.setProperty('--mag-x', '0px');
      el.style.setProperty('--mag-y', '0px');
    }
    onPointerLeave?.(e);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    const el = btnRef.current;
    if (el && !disabled) {
      const r = el.getBoundingClientRect();
      const id = ++rippleIdRef.current;
      const x = e.clientX - r.left;
      const y = e.clientY - r.top;
      setRipples((prev) => [...prev.slice(-3), { id, x, y }]);
      window.setTimeout(() => {
        setRipples((prev) => prev.filter((item) => item.id !== id));
      }, 560);
    }
    onPointerDown?.(e);
  };

  return (
    <button
      ref={btnRef}
      disabled={disabled}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      onPointerDown={handlePointerDown}
      className={`magnetic-btn relative overflow-hidden ${
        specular ? 'btn-specular-sweep' : ''
      } ${className}`}
      {...rest}
    >
      {children}
      {ripples.map((rp) => (
        <span
          key={rp.id}
          aria-hidden="true"
          className="magnetic-ripple pointer-events-none"
          style={{ left: rp.x, top: rp.y }}
        />
      ))}
    </button>
  );
};
