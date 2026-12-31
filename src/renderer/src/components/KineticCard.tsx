import React, { useEffect, useRef } from 'react';

interface KineticCardProps extends React.HTMLAttributes<HTMLDivElement> {
  /** 3D 透视倾斜最大角度（度），默认 5.5 */
  maxTilt?: number;
  /** 是否点亮缓慢旋转的极光流光边框（用于当前焦点卡 / 选中卡） */
  conicActive?: boolean;
  /** 多米诺波纹入场序号（传入即启用级联浮现） */
  staggerIndex?: number;
  /** 是否开启悬浮微上浮 */
  liftOnHover?: boolean;
}

/**
 * 统一「3D 光学折射 × 鼠标追光玻璃高光边 × 极光流光边框」容器：
 * - 100% 通过 CSS 变量与 RAF 弹簧阻尼驱动 GPU transform，零 React 重渲染开销
 * - 鼠标掠过时沿卡片边缘折射出一道柔和虹彩光斑，离开时平滑回正
 */
export const KineticCard: React.FC<KineticCardProps> = ({
  maxTilt = 5.5,
  conicActive = false,
  staggerIndex,
  liftOnHover = true,
  className = '',
  style,
  onPointerMove,
  onPointerLeave,
  children,
  ...rest
}) => {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const animRef = useRef({
    tx: 0,
    ty: 0,
    cx: 0,
    cy: 0,
    hovering: false,
    raf: 0,
  });

  useEffect(() => {
    const state = animRef.current;
    return () => {
      if (state.raf) window.cancelAnimationFrame(state.raf);
    };
  }, []);

  const ensureLoop = () => {
    const state = animRef.current;
    if (state.raf) return;
    const step = () => {
      const el = cardRef.current;
      if (!el) {
        state.raf = 0;
        return;
      }
      state.cx += (state.tx - state.cx) * 0.16;
      state.cy += (state.ty - state.cy) * 0.16;
      el.style.setProperty('--krx', `${state.cx.toFixed(2)}deg`);
      el.style.setProperty('--kry', `${state.cy.toFixed(2)}deg`);

      const settled =
        !state.hovering && Math.abs(state.cx) < 0.04 && Math.abs(state.cy) < 0.04;
      if (settled) {
        el.style.setProperty('--krx', '0deg');
        el.style.setProperty('--kry', '0deg');
        state.raf = 0;
        return;
      }
      state.raf = window.requestAnimationFrame(step);
    };
    state.raf = window.requestAnimationFrame(step);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = cardRef.current;
    if (el) {
      const rect = el.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      const nx = rect.width > 0 ? px / rect.width - 0.5 : 0;
      const ny = rect.height > 0 ? py / rect.height - 0.5 : 0;

      el.style.setProperty('--kmx', `${px.toFixed(1)}px`);
      el.style.setProperty('--kmy', `${py.toFixed(1)}px`);
      el.style.setProperty('--k-glow', '1');

      animRef.current.hovering = true;
      animRef.current.tx = -ny * maxTilt * 2;
      animRef.current.ty = nx * maxTilt * 2;
      ensureLoop();
    }
    onPointerMove?.(e);
  };

  const handlePointerLeave = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = cardRef.current;
    if (el) {
      el.style.setProperty('--k-glow', '0');
    }
    animRef.current.hovering = false;
    animRef.current.tx = 0;
    animRef.current.ty = 0;
    ensureLoop();
    onPointerLeave?.(e);
  };

  const mergedStyle: React.CSSProperties = {
    ...(staggerIndex !== undefined
      ? ({ '--stagger-ms': `${Math.min(staggerIndex, 10) * 20}ms` } as React.CSSProperties)
      : {}),
    ...style,
  };

  return (
    <div
      ref={cardRef}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      style={mergedStyle}
      className={`kinetic-card ${liftOnHover ? 'kinetic-lift' : ''} ${
        conicActive ? 'is-conic-active' : ''
      } ${staggerIndex !== undefined ? 'cascade-tile-enter' : ''} ${className}`}
      {...rest}
    >
      <span aria-hidden="true" className="kinetic-card-foil pointer-events-none" />
      <span aria-hidden="true" className="kinetic-card-rim pointer-events-none" />
      {children}
    </div>
  );
};
