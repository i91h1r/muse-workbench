import React, { useEffect, useRef, useState } from 'react';

interface MuseMascotProps {
  size?: number;
  className?: string;
  /** 启用精密光学眼部微跟随与自然眨眼 */
  interactive?: boolean;
}

/**
 * 双镜缪斯（Twin-Lens Muse）原生矢量徽章：
 * 保留批准的 M 耳廓与双摄像头镜环几何，附带阻尼插值光标视线跟随与克制的自然眨眼。
 */
export const MuseMascot: React.FC<MuseMascotProps> = ({
  size = 32,
  className = '',
  interactive = true,
}) => {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const leftPupilRef = useRef<SVGCircleElement | null>(null);
  const rightPupilRef = useRef<SVGCircleElement | null>(null);
  const [blinking, setBlinking] = useState(false);

  useEffect(() => {
    if (!interactive) return;
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduceMotion) return;

    let rafId = 0;
    let targetX = 0;
    let targetY = 0;
    let currX = 0;
    let currY = 0;
    let animating = false;

    const tick = () => {
      currX += (targetX - currX) * 0.14;
      currY += (targetY - currY) * 0.14;
      const transform = `translate(${currX.toFixed(2)}px, ${currY.toFixed(2)}px)`;
      if (leftPupilRef.current) leftPupilRef.current.style.transform = transform;
      if (rightPupilRef.current) rightPupilRef.current.style.transform = transform;

      if (Math.abs(targetX - currX) > 0.02 || Math.abs(targetY - currY) > 0.02) {
        rafId = window.requestAnimationFrame(tick);
      } else {
        animating = false;
      }
    };

    const handlePointerMove = (e: PointerEvent) => {
      const el = rootRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const dx = e.clientX - cx;
      const dy = e.clientY - cy;
      const dist = Math.hypot(dx, dy) || 1;
      const clamp = Math.min(1, dist / 260);
      const maxOffset = 2.1;
      targetX = (dx / dist) * maxOffset * clamp;
      targetY = (dy / dist) * maxOffset * clamp;
      if (!animating) {
        animating = true;
        rafId = window.requestAnimationFrame(tick);
      }
    };

    window.addEventListener('pointermove', handlePointerMove, { passive: true });
    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [interactive]);

  useEffect(() => {
    if (!interactive) return;
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduceMotion) return;

    let blinkTimer = 0;
    let closeTimer = 0;

    const scheduleBlink = () => {
      const delay = 5200 + Math.random() * 4400;
      blinkTimer = window.setTimeout(() => {
        setBlinking(true);
        closeTimer = window.setTimeout(() => {
          setBlinking(false);
          scheduleBlink();
        }, 135);
      }, delay);
    };

    scheduleBlink();
    return () => {
      window.clearTimeout(blinkTimer);
      window.clearTimeout(closeTimer);
    };
  }, [interactive]);

  return (
    <div
      ref={rootRef}
      style={{ width: size, height: size }}
      className={`muse-mascot-shell relative rounded-[9px] overflow-hidden shrink-0 select-none ${className}`}
    >
      <svg
        width={size}
        height={size}
        viewBox="0 0 64 64"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        aria-hidden="true"
        className="block w-full h-full"
      >
        <defs>
          <linearGradient id="museObsidianBg" x1="6" y1="4" x2="58" y2="60" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#2A2B36" />
            <stop offset="52%" stopColor="#1B1C24" />
            <stop offset="100%" stopColor="#12131A" />
          </linearGradient>
          <radialGradient id="musePrismGlow" cx="25%" cy="18%" r="72%">
            <stop offset="0%" stopColor="#C4B5FD" stopOpacity="0.44" />
            <stop offset="52%" stopColor="#7DD3FC" stopOpacity="0.20" />
            <stop offset="100%" stopColor="#12131A" stopOpacity="0" />
          </radialGradient>
          <linearGradient id="museBodySilver" x1="16" y1="14" x2="48" y2="52" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#FFFFFF" />
            <stop offset="58%" stopColor="#F5F7FC" />
            <stop offset="100%" stopColor="#E4E8F2" />
          </linearGradient>
          <linearGradient id="museLensCoat" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="#A78BFA" />
            <stop offset="100%" stopColor="#38BDF8" />
          </linearGradient>
        </defs>

        <rect width="64" height="64" rx="16" fill="url(#museObsidianBg)" />
        <rect width="64" height="64" rx="16" fill="url(#musePrismGlow)" />
        <rect
          x="1"
          y="1"
          width="62"
          height="62"
          rx="15"
          stroke="rgba(255,255,255,0.18)"
          strokeWidth="1.2"
        />

        {/* M-eared Twin-Lens Muse silhouette */}
        <path
          d="M15 24.5 C15 16.5 18.2 13.5 21.8 14.2 C25.2 14.9 27.6 19.6 32 19.6 C36.4 19.6 38.8 14.9 42.2 14.2 C45.8 13.5 49 16.5 49 24.5 L49 38.2 C49 46.2 42.4 51 32 51 C21.6 51 15 46.2 15 38.2 Z"
          fill="url(#museBodySilver)"
        />

        {/* Twin Camera-Lens Eyes with calm blink transition */}
        <g
          style={{
            transformOrigin: '32px 35.5px',
            transform: blinking ? 'scaleY(0.12)' : 'scaleY(1)',
            transition: 'transform 115ms cubic-bezier(0.22, 1, 0.36, 1)',
          }}
        >
          {/* Left Optical Barrel */}
          <circle cx="24.4" cy="35.5" r="5.3" fill="#18181F" />
          <circle cx="24.4" cy="35.5" r="4.1" stroke="url(#museLensCoat)" strokeWidth="0.9" strokeOpacity="0.7" />
          <circle
            ref={leftPupilRef}
            cx="24.4"
            cy="35.5"
            r="2.0"
            fill="#FFFFFF"
            style={{ willChange: 'transform' }}
          />

          {/* Right Optical Barrel */}
          <circle cx="39.6" cy="35.5" r="5.3" fill="#18181F" />
          <circle cx="39.6" cy="35.5" r="4.1" stroke="url(#museLensCoat)" strokeWidth="0.9" strokeOpacity="0.65" />
          <circle
            ref={rightPupilRef}
            cx="39.6"
            cy="35.5"
            r="2.0"
            fill="#FFFFFF"
            style={{ willChange: 'transform' }}
          />
        </g>
      </svg>
    </div>
  );
};
