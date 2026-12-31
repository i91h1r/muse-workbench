import React from 'react';
import type { NavMode } from './Sidebar';

interface AmbientAuroraStageProps {
  mode: NavMode;
  accentHex?: string;
}

const MODE_PALETTE: Record<NavMode, { lobeA: string; lobeB: string; lobeC: string }> = {
  workbench: {
    lobeA: 'rgba(139, 123, 255, 0.22)',
    lobeB: 'rgba(46, 201, 167, 0.20)',
    lobeC: 'rgba(244, 114, 182, 0.12)',
  },
  library: {
    lobeA: 'rgba(244, 114, 182, 0.19)',
    lobeB: 'rgba(251, 191, 36, 0.16)',
    lobeC: 'rgba(139, 123, 255, 0.16)',
  },
  projects: {
    lobeA: 'rgba(139, 123, 255, 0.23)',
    lobeB: 'rgba(46, 201, 167, 0.19)',
    lobeC: 'rgba(167, 139, 250, 0.15)',
  },
  'account-pool': {
    lobeA: 'rgba(110, 95, 242, 0.22)',
    lobeB: 'rgba(46, 201, 167, 0.22)',
    lobeC: 'rgba(56, 189, 248, 0.14)',
  },
  nodes: {
    lobeA: 'rgba(76, 94, 245, 0.21)',
    lobeB: 'rgba(45, 212, 191, 0.22)',
    lobeC: 'rgba(56, 189, 248, 0.15)',
  },
  settings: {
    lobeA: 'rgba(46, 201, 167, 0.21)',
    lobeB: 'rgba(124, 107, 255, 0.20)',
    lobeC: 'rgba(167, 139, 250, 0.14)',
  },
};

/**
 * 全舞台流动极光背景层：
 * - 随页面路由或当前聚焦账号缓慢流转变色，赋予琉璃工作台空间呼吸感
 * - 左侧 0..32px 严格透明渐变遮罩，绝对保持与左侧液态凹角导航桥 #F6F7FC 零色差衔接
 */
export const AmbientAuroraStage: React.FC<AmbientAuroraStageProps> = ({ mode, accentHex }) => {
  const palette = MODE_PALETTE[mode];

  return (
    <div
      aria-hidden="true"
      className="ambient-aurora-layer pointer-events-none absolute inset-0 z-0 overflow-hidden"
    >
      <span
        className="aurora-blob aurora-blob-a"
        style={{
          background: accentHex
            ? `radial-gradient(circle, ${accentHex}2c 0%, ${palette.lobeA} 45%, transparent 72%)`
            : `radial-gradient(circle, ${palette.lobeA} 0%, transparent 72%)`,
        }}
      />
      <span
        className="aurora-blob aurora-blob-b"
        style={{
          background: `radial-gradient(circle, ${palette.lobeB} 0%, transparent 72%)`,
        }}
      />
      <span
        className="aurora-blob aurora-blob-c"
        style={{
          background: `radial-gradient(circle, ${palette.lobeC} 0%, transparent 72%)`,
        }}
      />
    </div>
  );
};
