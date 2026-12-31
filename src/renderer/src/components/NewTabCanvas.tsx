import React, { useState } from 'react';
import {
  ArrowUpRight,
  Fingerprint,
  Globe,
  Mail,
  Play,
  Search,
  Sparkles,
} from 'lucide-react';
import type { AccountRecord, ManualProxyRecord } from '../../../shared/types';
import { formatAccountNodeLabel } from '../../../shared/nodeDisplay';
import { normalizeAddressInput } from '../../../shared/urlNavigation';
import { getAccountShortGlyph } from '../utils/pastelPalette';
import { resolveStudioArtwork } from '../utils/studioArtworks';
import { ChannelToken } from './ChannelToken';

interface NewTabCanvasProps {
  account: AccountRecord;
  accountIndex?: number;
  manualProxies?: ManualProxyRecord[];
  onNavigateUrl: (url: string) => void;
}

const QUICK_SITES = [
  {
    name: 'Muse.ai',
    subtitle: '视频与创意生成',
    url: 'https://muse.ai',
    accent: '#F43F5E',
    glow: 'rgba(244,63,94,0.16)',
    icon: Sparkles,
  },
  {
    name: 'Google',
    subtitle: '海外搜索引擎',
    url: 'https://www.google.com',
    accent: '#0284C7',
    glow: 'rgba(2,132,199,0.16)',
    icon: Search,
  },
  {
    name: 'Gmail',
    subtitle: '收验证码与邮件',
    url: 'https://mail.google.com',
    accent: '#EA580C',
    glow: 'rgba(234,88,12,0.16)',
    icon: Mail,
  },
  {
    name: 'ChatGPT',
    subtitle: 'AI 创作助手',
    url: 'https://chatgpt.com',
    accent: '#059669',
    glow: 'rgba(5,150,105,0.16)',
    icon: Globe,
  },
  {
    name: 'YouTube',
    subtitle: '参考视频浏览',
    url: 'https://www.youtube.com',
    accent: '#D97706',
    glow: 'rgba(217,119,6,0.16)',
    icon: Play,
  },
  {
    name: '指纹与 IP 核验',
    subtitle: 'BrowserLeaks 检测',
    url: 'https://browserleaks.com/javascript',
    accent: '#7C3AED',
    glow: 'rgba(124,58,237,0.16)',
    icon: Fingerprint,
  },
];

export const NewTabCanvas: React.FC<NewTabCanvasProps> = ({
  account,
  accountIndex = 0,
  manualProxies,
  onNavigateUrl,
}) => {
  const [input, setInput] = useState('');
  const [error, setError] = useState<string | null>(null);
  const artwork = resolveStudioArtwork(account.colorTag, accountIndex);
  const glyph = getAccountShortGlyph(account.name);
  const nodeLabel = formatAccountNodeLabel(account, manualProxies);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const res = normalizeAddressInput(input);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    setError(null);
    onNavigateUrl(res.url);
  };

  return (
    <div className="collector-stage-canvas flex-1 w-full h-full flex items-center justify-center p-8 overflow-y-auto app-no-drag">
      <div className="w-full max-w-[660px] space-y-6">
        <div className="text-center space-y-3">
          <div className="inline-flex items-center gap-2.5 pl-1.5 pr-4 py-1.5 rounded-full bg-white/90 backdrop-blur-xl border border-[#16151D]/[0.07] shadow-[0_10px_24px_-14px_rgba(22,21,29,0.18)] text-[12px] font-semibold text-[#3E4049]">
            <ChannelToken
              glyph={glyph}
              artwork={artwork}
              isFocused
              isOnline={account.runtimeState !== 'hibernated'}
            />
            <span className="font-extrabold text-[#16151D]">{account.name}</span>
            <span className="text-[#a5a7b2]">·</span>
            <span className="font-bold text-[#16151D]">{nodeLabel.withFlag}</span>
            {account.lastExitIp && (
              <>
                <span className="text-[#a5a7b2]">·</span>
                <span className="font-mono text-[11.5px] tabular-nums">{account.lastExitIp}</span>
              </>
            )}
            {account.lastExitTimezone && (
              <>
                <span className="text-[#a5a7b2]">·</span>
                <span>{account.lastExitTimezone}</span>
              </>
            )}
          </div>

          <h2 className="font-display text-[28px] font-extrabold tracking-[-0.03em] text-[#16151D]">
            独立隔离新标签页
          </h2>
          <p className="text-[12.5px] text-[#7C7E8C]">
            当前标签共享本账号独立代理节点、Cookie 与硬件指纹，与其他账号彻底隔离。
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-2">
          <div className="flex items-center gap-2 bg-white/92 backdrop-blur-xl rounded-full p-1.5 pl-4 shadow-[0_16px_38px_-16px_rgba(22,21,29,0.18)] border border-[#16151D]/[0.08] focus-within:ring-2 focus-within:ring-[#16151D] transition">
            <Search className="w-4 h-4 text-[#8c8e99] shrink-0" />
            <input
              autoFocus
              value={input}
              onChange={(e) => {
                setInput(e.target.value);
                if (error) setError(null);
              }}
              placeholder="输入任意网址（如 gmail.com、chatgpt.com）或搜索词，按回车打开..."
              className="flex-1 h-9 bg-transparent text-[13.5px] text-[#16151D] placeholder:text-[#9CA3AF] focus:outline-none"
            />
            <button
              type="submit"
              className="btn-ink-pill h-9 px-5 rounded-full text-[12.5px] font-bold shrink-0"
            >
              前往
            </button>
          </div>
          {error && (
            <div className="text-center text-[12px] text-[#B82047] font-semibold">{error}</div>
          )}
        </form>

        <div className="grid grid-cols-3 gap-3.5 pt-1">
          {QUICK_SITES.map((site) => {
            const Icon = site.icon;
            return (
              <button
                key={site.name}
                type="button"
                onClick={() => onNavigateUrl(site.url)}
                className="group relative overflow-hidden rounded-[22px] bg-white/88 hover:bg-white backdrop-blur-xl border-2 border-white p-4 text-left flex flex-col justify-between min-h-[110px] shadow-[0_14px_30px_-18px_rgba(22,21,29,0.16)] transition-[transform,box-shadow] duration-250 ease-[cubic-bezier(0.22,1,0.36,1)] hover:-translate-y-1 hover:shadow-[0_22px_38px_-16px_rgba(22,21,29,0.22)]"
              >
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute -top-6 -right-6 w-24 h-24 rounded-full blur-xl opacity-80 transition-opacity duration-300 group-hover:opacity-100"
                  style={{ background: site.glow }}
                />
                <div className="relative z-10 flex items-center justify-between">
                  <span
                    className="w-9 h-9 rounded-[12px] bg-[#16151D]/[0.045] flex items-center justify-center transition-colors group-hover:bg-[#16151D] group-hover:text-white"
                    style={{ color: site.accent }}
                  >
                    <Icon className="w-4 h-4 stroke-[2.2]" />
                  </span>
                  <ArrowUpRight className="w-4 h-4 text-[#16151D]/35 group-hover:text-[#16151D] transition-transform duration-250 group-hover:translate-x-0.5 group-hover:-translate-y-0.5" />
                </div>
                <div className="relative z-10 pt-2">
                  <div className="text-[13.5px] font-extrabold text-[#16151D]">{site.name}</div>
                  <div className="text-[11px] font-medium text-[#7C7E8C] mt-0.5">
                    {site.subtitle}
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
};
