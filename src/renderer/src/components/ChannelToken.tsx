import React, { useId } from 'react';
import { Check } from 'lucide-react';
import type { MuseWorkPhase } from '../../../shared/types';
import type { StudioArtworkSpec } from '../utils/studioArtworks';

interface ChannelTokenProps {
  glyph: string;
  artwork: StudioArtworkSpec;
  isFocused: boolean;
  isOnline: boolean;
  isPoppedOut?: boolean;
  isDupe?: boolean;
  hasProblem?: boolean;
  musePhase?: MuseWorkPhase;
  unreadCompletedCount?: number;
}

/**
 * 通道列表微缩光学镜环徽章（36×36）：
 * 呼应上方全息卡舱的雕塑微缺口与右侧星轨的精密光圈刻度环，
 * 取代平庸的纯色圆角方块。悬停或聚焦时外圈镀膜光圈如镜头对焦环般阻尼旋动。
 */
export const ChannelToken: React.FC<ChannelTokenProps> = ({
  glyph,
  artwork,
  isFocused,
  isOnline,
  isPoppedOut = false,
  isDupe = false,
  hasProblem = false,
  musePhase,
  unreadCompletedCount = 0,
}) => {
  const uid = useId().replace(/:/g, '');
  const ringGradId = `tok-ring-${uid}`;
  const activeDarkCore = isFocused || isOnline;
  const isWorking = musePhase === 'working';
  const hasUnreadComplete = unreadCompletedCount > 0;

  const ringStart = hasProblem || isDupe ? '#FB7185' : isWorking ? '#F59E0B' : artwork.orbitPrimary;
  const ringEnd = hasProblem || isDupe ? '#FBBF24' : isWorking ? '#FDE68A' : artwork.orbitSecondary;

  return (
    <div
      className={`channel-token relative w-[36px] h-[36px] rounded-[12px] shrink-0 select-none ${
        isFocused ? 'is-focused' : ''
      } ${activeDarkCore ? 'is-dark-core' : 'is-pearl-core'}`}
      style={{
        boxShadow: isFocused
          ? `0 8px 18px -6px ${artwork.focusGlow}, 0 0 0 1.5px #FFFFFF, 0 0 0 2.5px ${artwork.focusRing}`
          : activeDarkCore
            ? `0 6px 14px -6px rgba(20, 19, 29, 0.34), inset 0 1px 0 rgba(255, 255, 255, 0.3)`
            : '0 4px 10px -5px rgba(20, 19, 29, 0.16), inset 0 1px 0 rgba(255, 255, 255, 0.9)',
      }}
    >
      {/* Clipped Crystal Housing */}
      <div className="relative w-full h-full rounded-[12px] overflow-hidden flex items-center justify-center">
        {/* Layer 0: Softened 3D Studio Artwork Texture */}
        <img
          src={artwork.cardImage}
          alt=""
          draggable={false}
          className={`absolute inset-0 w-full h-full object-cover scale-125 pointer-events-none transition-opacity duration-300 ${
            isFocused ? 'opacity-85' : activeDarkCore ? 'opacity-65' : 'opacity-45'
          }`}
          style={{ objectPosition: artwork.cardObjectPosition }}
        />

        {/* Layer 1: Optical Glaze Tint */}
        <div
          className="absolute inset-0 pointer-events-none transition-opacity duration-300"
          style={{
            background: activeDarkCore
              ? `linear-gradient(145deg, rgba(28,30,38,0.46) 0%, rgba(20,21,28,0.78) 100%)`
              : `linear-gradient(145deg, rgba(255,255,255,0.82) 0%, rgba(246,247,249,0.92) 100%)`,
          }}
        />

        {/* Subtle Chromatic Corner Luminescence */}
        <div
          className="absolute inset-0 pointer-events-none"
          style={{
            background: `radial-gradient(28px circle at 18% 15%, ${ringStart}${
              activeDarkCore ? '52' : '38'
            }, transparent 72%)`,
          }}
        />

        {/* Sculpted Micro-Notch echoing the Holographic Collector Cards above */}
        <svg
          className="absolute top-[-0.5px] left-1/2 -translate-x-1/2 w-[16px] h-[3.8px] z-[4] pointer-events-none"
          viewBox="0 0 16 4"
          aria-hidden="true"
        >
          <path
            d="M0 0 C4 0 5 3.6 8 3.6 C11 3.6 12 0 16 0 Z"
            fill={activeDarkCore ? 'rgba(255,255,255,0.85)' : 'rgba(255,255,255,0.98)'}
          />
        </svg>

        {/* Layer 2: Rotating Precision Optical Aperture Ring (turns like a lens ring on hover/focus) */}
        <svg
          className="channel-token-ring absolute inset-0 w-full h-full z-[2] pointer-events-none"
          viewBox="0 0 36 36"
          fill="none"
          aria-hidden="true"
        >
          <defs>
            <linearGradient id={ringGradId} x1="4" y1="4" x2="32" y2="32" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor={ringStart} />
              <stop offset="55%" stopColor={activeDarkCore ? '#FFFFFF' : artwork.orbBg} />
              <stop offset="100%" stopColor={ringEnd} />
            </linearGradient>
          </defs>
          {/* Base hairline bezel */}
          <circle
            cx="18"
            cy="18"
            r="13.5"
            stroke={activeDarkCore ? 'rgba(255,255,255,0.16)' : 'rgba(22,21,29,0.10)'}
            strokeWidth="1"
          />
          {/* Coated Spectral Optical Arc */}
          <circle
            cx="18"
            cy="18"
            r="13.5"
            stroke={`url(#${ringGradId})`}
            strokeWidth={isFocused ? '1.7' : '1.4'}
            strokeLinecap="round"
            strokeDasharray={isFocused ? '46 39' : '32 53'}
            strokeDashoffset="6"
          />
          {/* Precision 4-point Leica vernier micro-ticks */}
          <line x1="18" y1="2.8" x2="18" y2="4.4" stroke={ringStart} strokeWidth="1.1" strokeLinecap="round" strokeOpacity="0.85" />
          <line x1="33.2" y1="18" x2="31.6" y2="18" stroke={ringEnd} strokeWidth="1.1" strokeLinecap="round" strokeOpacity="0.7" />
          <line x1="18" y1="33.2" x2="18" y2="31.6" stroke={ringStart} strokeWidth="1.1" strokeLinecap="round" strokeOpacity="0.55" />
          <line x1="2.8" y1="18" x2="4.4" y2="18" stroke={ringEnd} strokeWidth="1.1" strokeLinecap="round" strokeOpacity="0.7" />
        </svg>

        {/* Layer 3: Center Optical Lens Core with Razor-Sharp Tabular Serial */}
        <div
          className={`relative z-[3] w-[22px] h-[22px] rounded-full flex items-center justify-center transition-colors duration-300 ${
            activeDarkCore
              ? 'bg-[#18181B]/92 text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.28)]'
              : 'bg-white/95 text-[#18181B] shadow-[0_1px_3px_rgba(15,23,42,0.12),inset_0_1px_0_rgba(255,255,255,1)]'
          }`}
        >
          {/* Micro Optical Lens Specular Glint */}
          <span
            aria-hidden="true"
            className="pointer-events-none absolute top-[2.5px] left-[4px] w-[5px] h-[2.5px] rounded-full -rotate-25"
            style={{
              background: activeDarkCore
                ? 'rgba(255,255,255,0.34)'
                : 'rgba(255,255,255,0.9)',
            }}
          />
          <span className="text-[10.5px] font-extrabold leading-none tracking-[-0.02em] tabular-nums">
            {glyph}
          </span>
        </div>

        {/* Crisp Inner Rim Bevel */}
        <div
          className="pointer-events-none absolute inset-0 rounded-[12px] z-[5]"
          style={{
            boxShadow: activeDarkCore
              ? 'inset 0 0 0 1px rgba(255,255,255,0.18)'
              : 'inset 0 0 0 1px rgba(22,21,29,0.08)',
          }}
        />
      </div>

      {/* Top-Right Unread Completed Micro-Badge */}
      {hasUnreadComplete && (
        <span
          aria-hidden="true"
          className="absolute -top-[3px] -right-[3px] z-[7] min-w-[14px] h-[14px] px-[2px] rounded-full border-[1.5px] border-white text-white text-[8px] font-extrabold leading-none flex items-center justify-center tabular-nums"
          style={{
            background: 'linear-gradient(135deg, #EC6276 0%, #D9455D 100%)',
            boxShadow: '0 2px 6px rgba(217, 69, 93, 0.55)',
          }}
        >
          {unreadCompletedCount === 1 ? (
            <Check className="w-[8px] h-[8px] stroke-[3.2]" />
          ) : unreadCompletedCount > 9 ? (
            '9+'
          ) : (
            unreadCompletedCount
          )}
        </span>
      )}

      {/* Live Micro-Status Jewel on Bottom-Right Corner (Working / Online / Popout / Conflict) */}
      {(isWorking || isOnline || isDupe || hasProblem) && (
        <span
          aria-hidden="true"
          className={`absolute -bottom-[2px] -right-[2px] z-[6] w-[9px] h-[9px] rounded-full border-[1.8px] border-white ${
            isWorking && !hasProblem && !isDupe ? 'muse-work-dot' : ''
          }`}
          style={{
            backgroundColor:
              hasProblem || isDupe
                ? '#F43F5E'
                : isWorking
                  ? '#E5932A'
                  : isPoppedOut
                    ? '#38BDF8'
                    : '#10B981',
            boxShadow:
              hasProblem || isDupe
                ? '0 0 6px rgba(244,63,94,0.65)'
                : isWorking
                  ? undefined
                  : isPoppedOut
                    ? '0 0 6px rgba(56,189,248,0.65)'
                    : '0 0 6px rgba(16,185,129,0.65)',
          }}
        />
      )}
    </div>
  );
};
