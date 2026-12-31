import React from 'react';

interface OdometerNumberProps {
  value: string | number;
  className?: string;
  digitClassName?: string;
}

const DIGITS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];

/**
 * 机械垂直数字滚轮组件（Odometer）：
 * 切换账号编号、刷新节点延迟或更新统计数值时，每个数字按弹簧物理曲线独立纵滚过渡。
 * 每个数字格严格固定 1.08em 高度并使用精确 em 位移，避免 flex 拉伸导致的半字裁切。
 */
export const OdometerNumber: React.FC<OdometerNumberProps> = ({
  value,
  className = '',
  digitClassName = '',
}) => {
  const chars = String(value).split('');

  return (
    <span className={`inline-flex items-baseline tabular-nums ${className}`} aria-label={String(value)}>
      {chars.map((ch, idx) => {
        if (!/^\d$/.test(ch)) {
          return (
            <span
              key={`sep-${idx}-${ch}`}
              className={`inline-flex items-center h-[1.08em] leading-none ${digitClassName}`}
            >
              {ch}
            </span>
          );
        }
        const digit = Number(ch);
        return (
          <span
            key={`slot-${idx}`}
            aria-hidden="true"
            className={`odometer-slot relative inline-flex items-start overflow-hidden h-[1.08em] leading-none ${digitClassName}`}
          >
            <span
              className="odometer-digit-col flex flex-col"
              style={{
                transform: `translate3d(0, -${(digit * 1.08).toFixed(2)}em, 0)`,
              }}
            >
              {DIGITS.map((d) => (
                <span
                  key={d}
                  className="h-[1.08em] shrink-0 flex items-center justify-center leading-none"
                >
                  {d}
                </span>
              ))}
            </span>
          </span>
        );
      })}
    </span>
  );
};
