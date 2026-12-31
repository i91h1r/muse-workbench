import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Download, FolderOpen, ShieldCheck, Upload, Zap } from 'lucide-react';
import type { AppSettings, ArchiveLayoutRule, ProxyNodeSummary } from '../../../shared/types';
import { privacyLens } from '../utils/studioArtworks';
import { useAutoDismiss } from '../utils/useAutoDismiss';
import { KineticCard } from './KineticCard';
import { MagneticButton } from './MagneticButton';

interface SettingsViewProps {
  settings: AppSettings;
  nodes: ProxyNodeSummary[];
  vaultDecryptFailed: boolean;
  onUpdated: () => void;
  onOpenNodePool: () => void;
}

/**
 * 收藏舞台版「偏好设置与安全备份」：
 * 左侧：半透明毛玻璃核心引擎与归档设置模块
 * 右侧：3D 黑曜钛金光圈镜头安全金库卡（承载 AES-256-GCM 跨台 Mac 加密迁移与恢复）
 */
export const SettingsView: React.FC<SettingsViewProps> = ({
  settings,
  nodes,
  vaultDecryptFailed,
  onUpdated,
  onOpenNodePool,
}) => {
  const [archiveRoot, setArchiveRoot] = useState(settings.archiveRoot);
  const [archiveLayout, setArchiveLayout] = useState<ArchiveLayoutRule>(settings.archiveLayout);
  const [subProxy, setSubProxy] = useState(settings.subscriptionFetchProxy ?? '');
  const [customMihomo, setCustomMihomo] = useState(settings.customMihomoPath ?? '');
  const [downloadProxyNodeName, setDownloadProxyNodeName] = useState(
    settings.downloadProxyNodeName ?? '',
  );

  const [exportIncludeSecrets, setExportIncludeSecrets] = useState(false);
  const [exportPassphrase, setExportPassphrase] = useState('');
  const [importPassphrase, setImportPassphrase] = useState('');
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const noticeHoverHandlers = useAutoDismiss(
    Boolean(notice),
    () => setNotice(null),
    notice?.kind === 'err' ? 7000 : 4000,
    notice ? `${notice.kind}:${notice.text}` : null,
  );

  useEffect(() => {
    setArchiveRoot(settings.archiveRoot);
    setArchiveLayout(settings.archiveLayout);
    setSubProxy(settings.subscriptionFetchProxy ?? '');
    setCustomMihomo(settings.customMihomoPath ?? '');
    setDownloadProxyNodeName(settings.downloadProxyNodeName ?? '');
  }, [settings]);

  const sortedNodes = useMemo(() => {
    const score = (n: ProxyNodeSummary): number => {
      const isDownloadTagged = /下载|高速|大带宽|download/i.test(n.name);
      const delay = typeof n.delayMs === 'number' && n.delayMs > 0 ? n.delayMs : 99999;
      return (isDownloadTagged ? 0 : 100000) + delay;
    };
    return [...nodes].sort((a, b) => score(a) - score(b));
  }, [nodes]);

  const groupedDownloadNodes = useMemo(() => {
    const groups = new Map<string, ProxyNodeSummary[]>();
    for (const n of sortedNodes) {
      const label =
        n.source === 'manual' ? '手动代理' : n.sourceName || '默认订阅源';
      const list = groups.get(label) ?? [];
      list.push(n);
      groups.set(label, list);
    }
    return Array.from(groups.entries());
  }, [sortedNodes]);

  const handleSaveSettings = async () => {
    setBusy(true);
    setNotice(null);
    await window.museApi.updateSettings({
      archiveRoot: archiveRoot.trim(),
      archiveLayout,
      subscriptionFetchProxy: subProxy.trim() || null,
      customMihomoPath: customMihomo.trim() || null,
      downloadProxyNodeName: downloadProxyNodeName.trim() || null,
    });
    setBusy(false);
    setNotice({ kind: 'ok', text: '偏好设置已保存' });
    onUpdated();
  };

  const handleExport = async () => {
    if (exportIncludeSecrets && !exportPassphrase.trim()) {
      setNotice({ kind: 'err', text: '加密备份需要设置口令' });
      return;
    }
    setBusy(true);
    setNotice(null);
    const res = await window.museApi.exportBackup({
      includeSecrets: exportIncludeSecrets,
      passphrase: exportIncludeSecrets ? exportPassphrase : undefined,
    });
    setBusy(false);
    if (res.cancelled) return;
    if (res.ok) {
      setExportPassphrase('');
      setNotice({ kind: 'ok', text: `已导出至 ${res.filePath}` });
    } else {
      setNotice({ kind: 'err', text: res.error || '导出失败' });
    }
  };

  const handleImport = async () => {
    setBusy(true);
    setNotice(null);
    const res = await window.museApi.importBackup({
      passphrase: importPassphrase.trim() || undefined,
    });
    setBusy(false);
    if (res.cancelled) return;
    if (res.ok) {
      setImportPassphrase('');
      setNotice({
        kind: 'ok',
        text: `恢复完成：${res.importedAccounts ?? 0} 个账号${res.importedNodeSource ? '、完整节点池' : ''}`,
      });
      onUpdated();
    } else {
      setNotice({ kind: 'err', text: res.error || '导入失败' });
    }
  };

  return (
    <div className="flex-1 min-w-0 h-full overflow-y-auto px-6 pt-3.5 pb-6 flex flex-col gap-4 bg-transparent text-[#1A1B2E] app-no-drag">
      {vaultDecryptFailed && (
        <div className="px-4 py-3 rounded-[20px] bg-[#FEF1C3] text-[#7A4D04] flex items-center justify-between gap-4 shrink-0">
          <span className="flex items-center gap-2 text-[12px] font-semibold">
            <AlertTriangle className="w-4 h-4 shrink-0 text-[#B57B05]" />
            本地钥匙串无法解密旧凭证，可在下方导入 .musebackup 或前往节点池重新导入。
          </span>
          <button
            type="button"
            onClick={onOpenNodePool}
            className="px-3.5 py-1 rounded-full bg-white text-[#1A1B2E] shrink-0 text-[11.5px] font-bold shadow-2xs"
          >
            前往节点池
          </button>
        </div>
      )}

      {notice && (
        <div
          {...noticeHoverHandlers}
          className={`px-4 py-2.5 rounded-[18px] text-[12px] font-semibold flex items-center justify-between gap-3 shrink-0 shadow-xs ${
            notice.kind === 'ok' ? 'bg-[#DEF6F0] text-[#0E7D67]' : 'bg-[#FFE6EE] text-[#B8204B]'
          }`}
        >
          <span className="truncate">{notice.text}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="text-[12px] opacity-70 hover:opacity-100 shrink-0"
          >
            关闭
          </button>
        </div>
      )}

      {/* TOP FULL-WIDTH HORIZONTAL ENCRYPTED MIGRATION VAULT STAGE */}
      <section className="turntable-hero-shell p-5 grid grid-cols-1 xl:grid-cols-[minmax(280px,1.05fr)_minmax(240px,1fr)_minmax(240px,1fr)] gap-4 items-center shrink-0">
        {/* Left: Sculptural Mechanical Aperture Portal + Title */}
        <div className="flex items-center gap-4 min-w-0">
          <div
            className={`relative w-[92px] h-[92px] rounded-[28px] p-[3px] shrink-0 bg-gradient-to-br from-[#2BBFA3] via-white to-[#6E5FF2] shadow-[0_16px_32px_-14px_rgba(78,68,165,0.42)] transition-all duration-500 ${
              exportIncludeSecrets || exportPassphrase.length > 0 || importPassphrase.length > 0
                ? 'vault-aperture-locked'
                : ''
            }`}
          >
            <div className="relative w-full h-full rounded-[25px] overflow-hidden bg-[#1D1E32]">
              <img
                src={privacyLens}
                alt=""
                draggable={false}
                className="w-full h-full object-cover scale-110 pointer-events-none transition-transform duration-500"
                style={{
                  transform:
                    exportIncludeSecrets || exportPassphrase.length > 0
                      ? 'scale(1.18) rotate(12deg)'
                      : 'scale(1.1)',
                }}
              />
              {/* Rotating Mechanical Aperture Dial */}
              <svg
                viewBox="0 0 100 100"
                className="vault-aperture-ring absolute inset-0 w-full h-full pointer-events-none"
                style={{
                  animationDuration: busy ? '2.2s' : exportIncludeSecrets ? '8s' : '22s',
                }}
                fill="none"
                aria-hidden="true"
              >
                <circle
                  cx="50"
                  cy="50"
                  r="41"
                  stroke={exportIncludeSecrets ? 'rgba(46,201,167,0.85)' : 'rgba(255,255,255,0.42)'}
                  strokeWidth="1.5"
                  strokeDasharray="4 6"
                />
                <circle
                  cx="50"
                  cy="50"
                  r={exportIncludeSecrets ? '28' : '33'}
                  stroke={exportIncludeSecrets ? '#6EE7B7' : 'rgba(139,123,255,0.65)'}
                  strokeWidth="1.6"
                  strokeDasharray="16 12"
                />
              </svg>
            </div>
          </div>
          <div className="min-w-0 space-y-1.5">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-white/90 border border-white text-[#128A72] text-[10.5px] font-extrabold shadow-2xs">
              <ShieldCheck className="w-3.5 h-3.5" />
              AES-256-GCM 跨台安全迁移
            </span>
            <div className="font-display text-[18px] font-extrabold tracking-[-0.025em] text-[#1A1B2E]">
              一键打包全部隔离舱与节点池
            </div>
            <p className="text-[11.5px] text-[#5D627E] leading-relaxed">
              支持导出加密迁移包（不落明文凭证），换 Mac 秒级恢复所有独立环境。
            </p>
          </div>
        </div>

        {/* Middle: Export Capsule */}
        <div className="rounded-[22px] bg-white/84 backdrop-blur-xl border border-white p-3.5 space-y-2.5 shadow-2xs">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[12px] font-extrabold text-[#1A1B2E] truncate">包含节点密钥与密码</div>
              <div className="text-[10.5px] text-[#6C7290] truncate">开启后生成 .musebackup</div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={exportIncludeSecrets}
              onClick={() => setExportIncludeSecrets((v) => !v)}
              className={`relative inline-flex h-[22px] w-[40px] shrink-0 items-center rounded-full transition-colors ${
                exportIncludeSecrets ? 'bg-[#2BBFA3]' : 'bg-[#D7D9EC]'
              }`}
            >
              <span
                className={`inline-block h-[16px] w-[16px] transform rounded-full bg-white shadow-sm transition-transform ${
                  exportIncludeSecrets ? 'translate-x-[20px]' : 'translate-x-[3px]'
                }`}
              />
            </button>
          </div>

          {exportIncludeSecrets && (
            <input
              type="password"
              value={exportPassphrase}
              onChange={(e) => setExportPassphrase(e.target.value)}
              placeholder="设置导出加密口令..."
              className="w-full h-8.5 rounded-full bg-[#F4F3FC] border border-[#6E5FF2]/16 px-3.5 text-[11.5px] text-[#1A1B2E] placeholder:text-[#8A8FA9] focus:outline-none focus:border-[#6E5FF2]"
            />
          )}

          <MagneticButton
            type="button"
            pull={4}
            specular
            disabled={busy}
            onClick={() => void handleExport()}
            className="spotlight-launch-btn btn-ink-pill w-full h-9 rounded-full disabled:opacity-45 text-[12px] font-extrabold flex items-center justify-center gap-1.5"
          >
            <Download className="w-3.5 h-3.5" />
            {exportIncludeSecrets ? '导出加密包 (.musebackup)' : '导出配置备份 (.json)'}
          </MagneticButton>
        </div>

        {/* Right: Restore Capsule */}
        <div className="rounded-[22px] bg-white/84 backdrop-blur-xl border border-white p-3.5 space-y-2.5 shadow-2xs">
          <div className="text-[12px] font-extrabold text-[#1A1B2E]">从备份恢复工作台</div>
          <input
            type="password"
            value={importPassphrase}
            onChange={(e) => setImportPassphrase(e.target.value)}
            placeholder="恢复 .musebackup 时填口令（JSON 留空）"
            className="w-full h-8.5 rounded-full bg-[#F4F3FC] border border-[#6E5FF2]/16 px-3.5 text-[11.5px] text-[#1A1B2E] placeholder:text-[#8A8FA9] focus:outline-none focus:border-[#6E5FF2]"
          />
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleImport()}
            className="w-full h-9 rounded-full bg-[#1C1D33] hover:bg-[#2B2D4E] text-white disabled:opacity-45 text-[12px] font-bold flex items-center justify-center gap-1.5 transition"
          >
            <Upload className="w-3.5 h-3.5" /> 选择备份文件恢复
          </button>
        </div>
      </section>

      {/* BOTTOM BALANCED DUAL FROSTED BENTO MODULES */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 flex-1 items-start">
        {/* Left Bento: Archive & Accelerated Download */}
        <KineticCard
          maxTilt={2.2}
          liftOnHover={false}
          staggerIndex={0}
          className="rounded-[26px] bg-white/82 backdrop-blur-xl border border-white/95 p-5 space-y-4 shadow-[0_16px_36px_-22px_rgba(78,68,165,0.2)]"
        >
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="font-display text-[15.5px] font-extrabold text-[#1A1B2E]">
                素材归档与高速下载通道
              </div>
              <div className="text-[11.5px] text-[#6C7290] mt-0.5">
                任意账号下载的视频与图片统一落盘到本机，支持独立高速节点提速
              </div>
            </div>
            <span className="px-2.5 py-1 rounded-full bg-[#ECE9FF] text-[#594AE0] text-[11px] font-bold shrink-0">
              自动归档
            </span>
          </div>

          <div className="divide-y divide-[#6E5FF2]/[0.08]">
            <div className="py-3.5 first:pt-1 flex items-center justify-between gap-3">
              <span className="text-[12.5px] font-bold text-[#1A1B2E] shrink-0">素材归档目录</span>
              <div className="flex items-center gap-2 min-w-0 flex-1 justify-end">
                <span
                  className="text-[#5D627E] text-[11.5px] font-mono truncate max-w-[220px]"
                  title={archiveRoot}
                >
                  {archiveRoot}
                </span>
                <button
                  type="button"
                  onClick={async () => {
                    const p = await window.museApi.pickArchiveDir();
                    if (p) setArchiveRoot(p);
                  }}
                  className="h-8 px-3 rounded-full bg-[#F0EFFB] hover:bg-[#6E5FF2] text-[#37336D] hover:text-white text-[11.5px] font-bold flex items-center gap-1 shrink-0 transition"
                >
                  <FolderOpen className="w-3.5 h-3.5" /> 更改
                </button>
              </div>
            </div>

            <div className="py-3.5 flex items-center justify-between gap-3">
              <span className="text-[12.5px] font-bold text-[#1A1B2E]">归档子目录结构</span>
              <select
                value={archiveLayout}
                onChange={(e) => setArchiveLayout(e.target.value as ArchiveLayoutRule)}
                className="h-8 bg-[#F0EFFB] hover:bg-[#E5E3FA] rounded-full px-3.5 text-[#1A1B2E] font-bold focus:outline-none text-[12px] cursor-pointer"
              >
                <option value="date_account">按日期 / 账号（默认）</option>
                <option value="account_date">按账号 / 日期</option>
                <option value="flat">平铺在同一目录</option>
              </select>
            </div>

            <div className="py-3.5 last:pb-1 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-[12.5px] font-bold text-[#1A1B2E] flex items-center gap-1.5">
                  <Zap className="w-3.5 h-3.5 text-[#6E5FF2]" />
                  高速下载专用节点
                </div>
                <div className="text-[10.5px] text-[#6C7290] mt-0.5">
                  仅用于抓资源与 8 线程提速，不影响账号各自隔离出口
                </div>
              </div>
              <select
                value={downloadProxyNodeName}
                onChange={(e) => setDownloadProxyNodeName(e.target.value)}
                className="h-8 bg-[#F0EFFB] hover:bg-[#E5E3FA] rounded-full px-3 text-[#1A1B2E] font-bold focus:outline-none text-[11.5px] max-w-[200px] shrink-0 cursor-pointer"
              >
                <option value="">默认：跟随账号节点</option>
                {downloadProxyNodeName &&
                  !sortedNodes.some((n) => n.name === downloadProxyNodeName) && (
                    <option value={downloadProxyNodeName}>
                      {downloadProxyNodeName}（当前源缺失）
                    </option>
                  )}
                {groupedDownloadNodes.length > 1
                  ? groupedDownloadNodes.map(([groupLabel, groupItems]) => (
                      <optgroup key={groupLabel} label={groupLabel}>
                        {groupItems.map((n) => (
                          <option key={n.name} value={n.name}>
                            {n.name}
                            {typeof n.delayMs === 'number' && n.delayMs > 0
                              ? ` (${n.delayMs}ms)`
                              : ''}
                          </option>
                        ))}
                      </optgroup>
                    ))
                  : sortedNodes.map((n) => (
                      <option key={n.name} value={n.name}>
                        {n.name}
                        {typeof n.delayMs === 'number' && n.delayMs > 0 ? ` (${n.delayMs}ms)` : ''}
                      </option>
                    ))}
              </select>
            </div>
          </div>
        </KineticCard>

        {/* Right Bento: Proxy Core & Subscription Fetcher */}
        <KineticCard
          maxTilt={2.2}
          liftOnHover={false}
          staggerIndex={2}
          className="rounded-[26px] bg-white/82 backdrop-blur-xl border border-white/95 p-5 space-y-4 shadow-[0_16px_36px_-22px_rgba(78,68,165,0.2)]"
        >
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="font-display text-[15.5px] font-extrabold text-[#1A1B2E]">
                网络内核与订阅拉取
              </div>
              <div className="text-[11.5px] text-[#6C7290] mt-0.5">
                默认内置 Apple Silicon arm64 mihomo 核心，无需打开第三方代理软件
              </div>
            </div>
            <span className="px-2.5 py-1 rounded-full bg-[#DEF6F0] text-[#0E7D67] text-[11px] font-bold shrink-0">
              本地核心
            </span>
          </div>

          <div className="divide-y divide-[#6E5FF2]/[0.08]">
            <div className="py-3.5 first:pt-1 flex items-center justify-between gap-3">
              <span className="text-[12.5px] font-bold text-[#1A1B2E] shrink-0">订阅拉取代理</span>
              <input
                value={subProxy}
                onChange={(e) => setSubProxy(e.target.value)}
                placeholder="默认留空直连，如 http://127.0.0.1:10808"
                className="flex-1 h-8 rounded-full bg-[#F0EFFB] focus:bg-white focus:ring-2 focus:ring-[#6E5FF2]/50 px-3.5 text-right text-[#1A1B2E] placeholder:text-[#969BB5] focus:outline-none text-[11.5px] font-mono transition"
              />
            </div>

            <div className="py-3.5 last:pb-1 flex items-center justify-between gap-3">
              <span className="text-[12.5px] font-bold text-[#1A1B2E] shrink-0">自定义 mihomo</span>
              <div className="flex items-center gap-2 flex-1 justify-end min-w-0">
                <input
                  value={customMihomo}
                  onChange={(e) => setCustomMihomo(e.target.value)}
                  placeholder="默认内置 arm64 核心"
                  className="flex-1 h-8 rounded-full bg-[#F0EFFB] focus:bg-white focus:ring-2 focus:ring-[#6E5FF2]/50 px-3.5 text-right text-[#1A1B2E] placeholder:text-[#969BB5] focus:outline-none text-[11.5px] font-mono transition"
                />
                <button
                  type="button"
                  onClick={async () => {
                    const p = await window.museApi.pickMihomoBinary();
                    if (p) setCustomMihomo(p);
                  }}
                  className="h-8 px-3 rounded-full bg-[#F0EFFB] hover:bg-[#6E5FF2] text-[#37336D] hover:text-white text-[11.5px] font-bold shrink-0 transition"
                >
                  选择
                </button>
              </div>
            </div>
          </div>

          <div className="flex justify-end pt-1">
            <MagneticButton
              type="button"
              pull={4.5}
              specular
              disabled={busy}
              onClick={() => void handleSaveSettings()}
              className="btn-iris-pill h-9.5 px-6 rounded-full text-[12.5px] font-extrabold disabled:opacity-40"
            >
              保存全部设置
            </MagneticButton>
          </div>
        </KineticCard>
      </div>
    </div>
  );
};
