import React, { useEffect, useMemo, useState } from 'react';
import { Eraser, Fingerprint, FolderOpen, Gauge, Trash2, X } from 'lucide-react';
import { suggestNextAccountName } from '../../../shared/accountNaming';
import { formatShortNodeName } from '../../../shared/nodeDisplay';
import type {
  AccountRecord,
  ManualProxyRecord,
  ProxyBindingMode,
  ProxyNodeSummary,
} from '../../../shared/types';
import { PASTEL_THEMES, resolvePastelTheme } from '../utils/pastelPalette';
import { useAutoDismiss } from '../utils/useAutoDismiss';

const TIMEZONE_OPTIONS = [
  'America/Los_Angeles',
  'America/New_York',
  'America/Chicago',
  'America/Toronto',
  'Asia/Tokyo',
  'Asia/Singapore',
  'Asia/Hong_Kong',
  'Asia/Taipei',
  'Asia/Seoul',
  'Europe/London',
  'Europe/Berlin',
  'Europe/Paris',
  'Australia/Sydney',
];

const LOCALE_OPTIONS = [
  { value: 'en-US', label: 'en-US（美国英语）' },
  { value: 'en-GB', label: 'en-GB（英国英语）' },
  { value: 'en-SG', label: 'en-SG（新加坡英语）' },
  { value: 'en-CA', label: 'en-CA（加拿大英语）' },
  { value: 'ja-JP', label: 'ja-JP（日语）' },
  { value: 'ko-KR', label: 'ko-KR（韩语）' },
  { value: 'zh-HK', label: 'zh-HK（香港繁中）' },
  { value: 'zh-TW', label: 'zh-TW（台湾繁中）' },
  { value: 'de-DE', label: 'de-DE（德语）' },
  { value: 'fr-FR', label: 'fr-FR（法语）' },
];

interface AccountModalProps {
  account: AccountRecord | null;
  accounts: AccountRecord[];
  existingNames: string[];
  nodes: ProxyNodeSummary[];
  manualProxies: ManualProxyRecord[];
  onClose: () => void;
  onSaved: (savedAccountId?: string, shouldReload?: boolean) => void;
}

export const AccountModal: React.FC<AccountModalProps> = ({
  account,
  accounts,
  existingNames,
  nodes,
  manualProxies,
  onClose,
  onSaved,
}) => {
  const suggested = useMemo(
    () => (account ? null : suggestNextAccountName(existingNames, 'Muse-')),
    [account, existingNames],
  );
  const initialTheme = account
    ? resolvePastelTheme(account.colorTag, 0)
    : PASTEL_THEMES[((suggested?.slotNumber ?? 1) - 1) % PASTEL_THEMES.length]!;
  const [name, setName] = useState(account?.name ?? suggested?.name ?? 'Muse-01');
  const [museEmail, setMuseEmail] = useState(account?.museEmail ?? '');
  const [groupName, setGroupName] = useState(account?.groupName ?? '默认分组');
  const [notes, setNotes] = useState(account?.notes ?? '');
  const [downloadDir, setDownloadDir] = useState<string>(account?.downloadDir ?? '');
  const [colorTag, setColorTag] = useState(initialTheme.key);
  const [proxyMode, setProxyMode] = useState<ProxyBindingMode>(account?.proxyMode ?? 'node');
  const [boundNodeName, setBoundNodeName] = useState(account?.boundNodeName ?? '');
  const [manualProxyId, setManualProxyId] = useState(account?.manualProxyId ?? '');
  const [nodeFilter, setNodeFilter] = useState('');
  const [sourceFilter, setSourceFilter] = useState<string>('ALL');
  const [testingNodes, setTestingNodes] = useState(false);

  const [liveFingerprint, setLiveFingerprint] = useState(account?.fingerprint ?? null);
  const [timezoneMode, setTimezoneMode] = useState<'auto' | 'manual'>(
    account?.fingerprint.timezoneMode ?? 'auto',
  );
  const [manualTimezone, setManualTimezone] = useState(
    account?.fingerprint.manualTimezone ?? 'America/Los_Angeles',
  );
  const [localeMode, setLocaleMode] = useState<'auto' | 'manual'>(
    account?.fingerprint.localeMode ?? 'auto',
  );
  const [manualLocale, setManualLocale] = useState(account?.fingerprint.manualLocale ?? 'en-US');
  const [regenerateFingerprint, setRegenerateFingerprint] = useState(false);
  const [resettingEnv, setResettingEnv] = useState(false);
  const [envNotice, setEnvNotice] = useState<string | null>(null);

  const [clearSessionOnDelete, setClearSessionOnDelete] = useState(true);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const envNoticeHoverHandlers = useAutoDismiss(Boolean(envNotice), () => setEnvNotice(null), 4500, envNotice);
  const errorHoverHandlers = useAutoDismiss(Boolean(error), () => setError(null), 7000, error);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving && !resettingEnv) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, saving, resettingEnv]);

  const selectedTheme = resolvePastelTheme(colorTag, 0);
  const yamlNodes = useMemo(() => nodes.filter((n) => n.source === 'yaml'), [nodes]);

  const boundAccountsByNode = useMemo(() => {
    const map = new Map<string, AccountRecord[]>();
    for (const acc of accounts) {
      if (acc.proxyMode === 'node' && acc.boundNodeName) {
        const list = map.get(acc.boundNodeName) ?? [];
        list.push(acc);
        map.set(acc.boundNodeName, list);
      }
    }
    return map;
  }, [accounts]);

  const boundAccountsByManualProxy = useMemo(() => {
    const map = new Map<string, AccountRecord[]>();
    for (const acc of accounts) {
      if (acc.proxyMode === 'manual' && acc.manualProxyId) {
        const list = map.get(acc.manualProxyId) ?? [];
        list.push(acc);
        map.set(acc.manualProxyId, list);
      }
    }
    return map;
  }, [accounts]);

  const sourceCategories = useMemo(() => {
    const map = new Map<string, { id: string; name: string; count: number }>();
    for (const n of yamlNodes) {
      const id = n.sourceId || '__DEFAULT__';
      const name = n.sourceName || '默认订阅源';
      const prev = map.get(id);
      map.set(id, { id, name, count: (prev?.count ?? 0) + 1 });
    }
    return Array.from(map.values());
  }, [yamlNodes]);

  const hasMultipleSources = sourceCategories.length > 1;

  const filteredNodes = useMemo(() => {
    const q = nodeFilter.trim().toLowerCase();
    const list = yamlNodes.filter((n) => {
      if (sourceFilter !== 'ALL') {
        const sid = n.sourceId || '__DEFAULT__';
        if (sid !== sourceFilter) return false;
      }
      if (!q) return true;
      const shortName = formatShortNodeName(n.name).shortName.toLowerCase();
      const boundNames = (boundAccountsByNode.get(n.name) ?? [])
        .map((a) => a.name.toLowerCase())
        .join(' ');
      return (
        n.name.toLowerCase().includes(q) ||
        shortName.includes(q) ||
        (n.sourceName ?? '').toLowerCase().includes(q) ||
        boundNames.includes(q)
      );
    });
    return list.sort((a, b) => {
      const aOk = typeof a.delayMs === 'number' && a.delayMs > 0;
      const bOk = typeof b.delayMs === 'number' && b.delayMs > 0;
      if (aOk && bOk) return (a.delayMs ?? 0) - (b.delayMs ?? 0);
      if (aOk) return -1;
      if (bOk) return 1;
      return 0;
    });
  }, [yamlNodes, sourceFilter, nodeFilter, boundAccountsByNode]);

  const groupedPickerNodes = useMemo(() => {
    const map = new Map<string, { id: string; name: string; items: ProxyNodeSummary[] }>();
    for (const n of filteredNodes) {
      const id = n.sourceId || '__DEFAULT__';
      const name = n.sourceName || '默认订阅源';
      let g = map.get(id);
      if (!g) {
        g = { id, name, items: [] };
        map.set(id, g);
      }
      g.items.push(n);
    }
    const order = new Map(sourceCategories.map((s, idx) => [s.id, idx]));
    return Array.from(map.values()).sort(
      (a, b) => (order.get(a.id) ?? 999) - (order.get(b.id) ?? 999),
    );
  }, [filteredNodes, sourceCategories]);

  const handleTestAllNodes = async () => {
    setTestingNodes(true);
    await window.museApi.testAllNodeDelays();
    setTestingNodes(false);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setError('请填写账号名称');
      return;
    }
    const envChanged =
      !account ||
      proxyMode !== account.proxyMode ||
      (proxyMode === 'node' ? boundNodeName || null : null) !== account.boundNodeName ||
      (proxyMode === 'manual' ? manualProxyId || null : null) !== account.manualProxyId ||
      timezoneMode !== account.fingerprint.timezoneMode ||
      (timezoneMode === 'manual' ? manualTimezone : null) !== account.fingerprint.manualTimezone ||
      localeMode !== account.fingerprint.localeMode ||
      (localeMode === 'manual' ? manualLocale : null) !== account.fingerprint.manualLocale ||
      regenerateFingerprint;

    setSaving(true);
    setError(null);
    const res = await window.museApi.saveAccount({
      id: account?.id,
      name: name.trim(),
      museEmail: museEmail.trim() || null,
      groupName: groupName.trim() || '默认分组',
      notes,
      colorTag,
      proxyMode,
      boundNodeName: proxyMode === 'node' ? boundNodeName || null : null,
      manualProxyId: proxyMode === 'manual' ? manualProxyId || null : null,
      downloadDir: downloadDir.trim() || null,
      regenerateFingerprint,
      fingerprint: {
        timezoneMode,
        manualTimezone: timezoneMode === 'manual' ? manualTimezone : null,
        localeMode,
        manualLocale: localeMode === 'manual' ? manualLocale : null,
      },
    });
    setSaving(false);
    if (!res.ok) {
      setError(res.error || '保存失败');
      return;
    }
    onSaved(res.account?.id, envChanged);
  };

  const handleDelete = async () => {
    if (!account) return;
    setSaving(true);
    await window.museApi.deleteAccount(account.id, clearSessionOnDelete);
    setSaving(false);
    onSaved();
  };

  const handleResetEnvironment = async (clearSessionData: boolean) => {
    if (!account) return;
    if (clearSessionData) {
      const ok = window.confirm(
        `确定清空「${account.name}」的独立 Cookie、缓存并生成全新硬件指纹吗？\n\n仅清除当前账号，不影响其他账号；清理后可直接在原位登录全新 muse.ai 账号。`,
      );
      if (!ok) return;
    }
    setResettingEnv(true);
    setError(null);
    setEnvNotice(null);
    let res = await window.museApi.resetAccountEnvironment({
      accountId: account.id,
      regenerateFingerprint: true,
      clearSessionData,
      force: false,
    });
    if (!res.ok && res.blockedByActiveDownloads) {
      const forceOk = window.confirm(
        `该账号有 ${res.blockedByActiveDownloads} 个文件正在下载，强制清理会中断下载，确定继续吗？`,
      );
      if (forceOk) {
        res = await window.museApi.resetAccountEnvironment({
          accountId: account.id,
          regenerateFingerprint: true,
          clearSessionData,
          force: true,
        });
      }
    }
    setResettingEnv(false);
    if (!res.ok) {
      if (!res.blockedByActiveDownloads) {
        setError(res.error || '刷新环境失败');
      }
      return;
    }
    if (res.account) {
      setLiveFingerprint(res.account.fingerprint);
    }
    setRegenerateFingerprint(false);
    setEnvNotice(
      clearSessionData
        ? '已清空该账号独立缓存与登录态，并换上全新硬件与浏览器指纹。'
        : '已生成全新硬件与浏览器指纹（当前登录态已保留，刷新页面即生效）。',
    );
  };

  return (
    <div
      className="modal-backdrop-enter fixed inset-0 z-50 bg-black/30 backdrop-blur-sm flex items-center justify-center p-4 app-no-drag"
      onClick={() => {
        if (!saving && !resettingEnv) onClose();
      }}
    >
      <form
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSave}
        className="modal-spring-enter w-full max-w-[560px] sheet-bento flex flex-col max-h-[88vh] overflow-hidden text-[#111216]"
      >
        {/* Pastel Tinted Sheet Header */}
        <div
          className="px-6 py-4 flex items-center justify-between transition-colors"
          style={{ backgroundColor: selectedTheme.bg }}
        >
          <div className="flex items-center gap-2.5">
            <span
              className="w-3 h-3 rounded-full"
              style={{ backgroundColor: selectedTheme.accent }}
            />
            <h2 className="font-display text-[17px] font-semibold text-[#111216]">
              {account ? account.name : '新增隔离账号'}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-full bg-white/85 hover:bg-white text-[#111216] flex items-center justify-center transition"
          >
            <X className="w-4 h-4 stroke-[2.2]" />
          </button>
        </div>

        <div className="px-6 py-5 space-y-5 text-[12.5px] overflow-y-auto flex-1">
          {error && (
            <div
              {...errorHoverHandlers}
              className="px-4 py-2.5 rounded-2xl bg-[#FBDCE4] text-[#9E1C44] font-medium flex items-center justify-between gap-2"
            >
              <span>{error}</span>
              <button
                type="button"
                onClick={() => setError(null)}
                className="text-[11.5px] opacity-70 hover:opacity-100 shrink-0"
              >
                关闭
              </button>
            </div>
          )}

          {/* Section 1: Basic Info & Macaron Card Color */}
          <div className="space-y-2">
            <div className="text-[12px] font-semibold text-[#585b66] px-1">身份与卡片主题色</div>
            <div className="bg-white rounded-[20px] divide-y divide-black/[0.05] shadow-[0_2px_10px_-4px_rgba(17,18,22,0.06)]">
              <div className="px-4 py-3 flex items-center justify-between gap-4">
                <label className="text-[#585b66] shrink-0 w-16 font-medium">别名</label>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例如 Muse-01"
                  className="flex-1 bg-transparent text-right text-[#111216] font-medium placeholder:text-[#a5a7b2] focus:outline-none"
                />
              </div>
              <div className="px-4 py-3 flex items-center justify-between gap-4">
                <label className="text-[#585b66] shrink-0 w-16 font-medium">登录账号</label>
                <input
                  value={museEmail}
                  onChange={(e) => setMuseEmail(e.target.value)}
                  placeholder="自动识别或手动填写，如 xxx@fexpost.com"
                  className="flex-1 bg-transparent text-right font-mono text-[12px] text-[#111216] placeholder:font-sans placeholder:text-[#a5a7b2] focus:outline-none"
                />
              </div>
              <div className="px-4 py-3 flex items-center justify-between gap-4">
                <label className="text-[#585b66] shrink-0 w-16 font-medium">分组</label>
                <input
                  value={groupName}
                  onChange={(e) => setGroupName(e.target.value)}
                  placeholder="默认分组"
                  className="flex-1 bg-transparent text-right text-[#111216] placeholder:text-[#a5a7b2] focus:outline-none"
                />
              </div>
              <div className="px-4 py-3 flex items-center justify-between gap-4">
                <label className="text-[#585b66] shrink-0 w-16 font-medium">备注</label>
                <input
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="可选，如登录邮箱提示"
                  className="flex-1 bg-transparent text-right text-[#111216] placeholder:text-[#a5a7b2] focus:outline-none"
                />
              </div>
              <div className="px-4 py-3 space-y-1.5">
                <div className="flex items-center justify-between gap-3">
                  <label className="text-[#585b66] shrink-0 w-16 font-medium">下载目录</label>
                  <div className="flex-1 min-w-0 flex items-center justify-end gap-1.5">
                    <span
                      title={downloadDir || '未指定，默认跟随偏好设置里的全局归档目录'}
                      className={`text-[12px] truncate ${
                        downloadDir ? 'text-[#111216] font-medium font-mono' : 'text-[#8b8e99]'
                      }`}
                    >
                      {downloadDir || '默认跟随全局目录'}
                    </span>
                    <button
                      type="button"
                      onClick={async () => {
                        const picked = await window.museApi.pickArchiveDir();
                        if (picked) setDownloadDir(picked);
                      }}
                      className="px-2.5 py-1 rounded-full bg-[#F3F2FE] hover:bg-[#6E5FF2] text-[#594AE0] hover:text-white text-[11px] font-semibold inline-flex items-center gap-1 shrink-0 transition"
                    >
                      <FolderOpen className="w-3 h-3" />
                      选择
                    </button>
                    {downloadDir && (
                      <button
                        type="button"
                        onClick={() => setDownloadDir('')}
                        title="清除专属目录，恢复跟随全局设置"
                        className="px-2 py-1 rounded-full bg-[#F3F4F6] hover:bg-[#FFE6EE] text-[#585b66] hover:text-[#B8204B] text-[11px] font-medium shrink-0 transition"
                      >
                        恢复默认
                      </button>
                    )}
                  </div>
                </div>
                {downloadDir && (
                  <div className="text-[10.5px] text-[#767B98] text-right">
                    该账号所有下载与嗅探保存将直接存进此文件夹（不再嵌套子目录），同时照常收入素材画廊。
                  </div>
                )}
              </div>
              <div className="px-4 py-3 flex items-center justify-between gap-4">
                <label className="text-[#585b66] shrink-0 w-16 font-medium">主题色</label>
                <div className="flex items-center gap-2">
                  {PASTEL_THEMES.map((t) => {
                    const active = selectedTheme.key === t.key;
                    return (
                      <button
                        key={t.key}
                        type="button"
                        onClick={() => setColorTag(t.key)}
                        title={t.label}
                        className={`w-6 h-6 rounded-full transition flex items-center justify-center ${
                          active ? 'ring-2 ring-[#111216] ring-offset-2 scale-110' : 'hover:scale-105'
                        }`}
                        style={{ backgroundColor: t.bg }}
                      >
                        <span
                          className="w-2 h-2 rounded-full"
                          style={{ backgroundColor: t.accent }}
                        />
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>

          {/* Section 2: Proxy & Network */}
          <div className="space-y-2">
            <div className="flex items-center justify-between px-1">
              <span className="text-[12px] font-semibold text-[#585b66]">网络出口</span>
              <div className="inline-flex rounded-full bg-[#F3F4F6] p-1 text-[11.5px]">
                {(
                  [
                    ['node', '节点池'],
                    ['manual', '手动代理'],
                    ['system', '系统网络'],
                  ] as const
                ).map(([m, label]) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setProxyMode(m)}
                    className={`px-3 py-1 rounded-full transition font-medium ${
                      proxyMode === m
                        ? 'bg-[#18181B] text-white shadow-xs'
                        : 'text-[#52525B] hover:text-[#18181B]'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {proxyMode === 'node' && (
              <div className="bg-white rounded-[20px] overflow-hidden shadow-[0_2px_10px_-4px_rgba(17,18,22,0.06)]">
                <div className="px-4 py-2.5 border-b border-black/[0.05] space-y-2 bg-[#FAF8F5]">
                  <div className="flex items-center gap-2">
                    <input
                      value={nodeFilter}
                      onChange={(e) => setNodeFilter(e.target.value)}
                      placeholder="筛选节点（如 美国-01、日本、订阅名或已绑账号）..."
                      className="flex-1 bg-transparent text-[#252C44] placeholder:text-[#a5a7b2] focus:outline-none text-[12px]"
                    />
                    <button
                      type="button"
                      disabled={testingNodes || yamlNodes.length === 0}
                      onClick={() => void handleTestAllNodes()}
                      className="px-3 py-1 rounded-full bg-white text-[11.5px] font-semibold text-[#252C44] shadow-2xs disabled:opacity-40 flex items-center gap-1 shrink-0 transition"
                    >
                      <Gauge className="w-3.5 h-3.5" />
                      {testingNodes ? '测速中...' : '测延迟'}
                    </button>
                  </div>

                  {hasMultipleSources && (
                    <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
                      <button
                        type="button"
                        onClick={() => setSourceFilter('ALL')}
                        className={`px-2.5 py-0.5 rounded-full text-[11px] font-bold transition tabular-nums ${
                          sourceFilter === 'ALL'
                            ? 'bg-[#18181B] text-white'
                            : 'bg-white text-[#52525B] hover:text-[#18181B] shadow-2xs'
                        }`}
                      >
                        全部 ({yamlNodes.length})
                      </button>
                      {sourceCategories.map((src) => (
                        <button
                          key={src.id}
                          type="button"
                          onClick={() => setSourceFilter(src.id)}
                          className={`px-2.5 py-0.5 rounded-full text-[11px] font-bold transition tabular-nums max-w-[160px] truncate ${
                            sourceFilter === src.id
                              ? 'bg-[#18181B] text-white'
                              : 'bg-white text-[#52525B] hover:text-[#18181B] shadow-2xs'
                          }`}
                          title={`${src.name} (${src.count})`}
                        >
                          {src.name} ({src.count})
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <div className="max-h-[224px] overflow-y-auto divide-y divide-black/[0.045]">
                  <button
                    type="button"
                    onClick={() => setBoundNodeName('')}
                    className={`w-full px-4 py-2.5 text-left text-[12px] flex items-center justify-between transition ${
                      boundNodeName === ''
                        ? 'bg-[#E5E0FE]/60 text-[#252C44] font-semibold'
                        : 'text-[#7c7e89] hover:bg-[#FAF8F5]'
                    }`}
                  >
                    <span>暂不绑定（保持阻断保护）</span>
                  </button>
                  {groupedPickerNodes.map((group) => {
                    const showHeader = sourceFilter === 'ALL' && groupedPickerNodes.length > 1;
                    return (
                      <React.Fragment key={group.id}>
                        {showHeader && (
                          <div className="sticky top-0 z-10 px-4 py-1.5 bg-[#F5F6F8]/95 backdrop-blur-sm text-[11px] font-extrabold text-[#18181B] flex items-center justify-between">
                            <span className="truncate">{group.name}</span>
                            <span className="text-[10.5px] font-semibold text-[#71717A] tabular-nums shrink-0">
                              {group.items.length} 个节点
                            </span>
                          </div>
                        )}
                        {group.items.map((n) => {
                          const selected = boundNodeName === n.name;
                          const boundList = boundAccountsByNode.get(n.name) ?? [];
                          const otherBound = boundList.filter((a) => a.id !== account?.id);
                          const isSelfBound = Boolean(
                            account && boundList.some((a) => a.id === account.id),
                          );
                          const otherLabel =
                            otherBound.length > 2
                              ? `${otherBound
                                  .slice(0, 2)
                                  .map((a) => a.name)
                                  .join('、')} +${otherBound.length - 2}`
                              : otherBound.map((a) => a.name).join('、');

                          return (
                            <button
                              key={n.name}
                              type="button"
                              onClick={() => setBoundNodeName(n.name)}
                              className={`w-full px-4 py-2.5 text-left text-[12px] flex items-center justify-between gap-2 transition ${
                                selected
                                  ? 'bg-[#DCE8FA]/80 text-[#252C44] font-semibold'
                                  : 'text-[#3E4049] hover:bg-[#FAF8F5]'
                              }`}
                            >
                              <div className="min-w-0 flex items-center gap-1.5 flex-1">
                                <span className="truncate" title={n.name}>
                                  {n.name}
                                </span>
                                {!showHeader && hasMultipleSources && n.sourceName && (
                                  <span className="px-1.5 py-0.2 rounded-full bg-[#F0ECE6] text-[#6e717c] text-[10px] font-medium shrink-0">
                                    {n.sourceName}
                                  </span>
                                )}
                              </div>
                              <div className="flex items-center gap-1.5 shrink-0">
                                {otherBound.length > 0 ? (
                                  <span
                                    title={`已被以下账号绑定：${otherBound.map((a) => a.name).join('、')}`}
                                    className="px-2 py-0.5 rounded-full bg-[#FEF1C3] text-[#8A5A00] text-[10.5px] font-semibold whitespace-nowrap"
                                  >
                                    已绑 {otherLabel}
                                  </span>
                                ) : isSelfBound ? (
                                  <span className="px-2 py-0.5 rounded-full bg-white/90 text-[#2F539B] text-[10.5px] font-semibold whitespace-nowrap">
                                    当前使用
                                  </span>
                                ) : null}
                                <span
                                  className={`text-[11px] tabular-nums font-semibold px-2 py-0.5 rounded-full ${
                                    n.delayMs === -1
                                      ? 'bg-[#FBDCE4] text-[#B82047]'
                                      : n.delayMs
                                        ? n.delayMs < 500
                                          ? 'bg-[#D2F6E1] text-[#0C6E43]'
                                          : 'bg-[#FEF1C3] text-[#966504]'
                                        : 'text-[#a5a7b2]'
                                  }`}
                                >
                                  {n.delayMs === -1 ? '超时' : n.delayMs ? `${n.delayMs}ms` : ''}
                                </span>
                              </div>
                            </button>
                          );
                        })}
                      </React.Fragment>
                    );
                  })}
                </div>
              </div>
            )}

            {proxyMode === 'manual' && (
              <div className="bg-white rounded-[20px] px-4 py-3.5 flex items-center justify-between gap-3 shadow-[0_2px_10px_-4px_rgba(17,18,22,0.06)]">
                <span className="text-[#585b66] font-medium shrink-0">已保存代理</span>
                <select
                  value={manualProxyId}
                  onChange={(e) => setManualProxyId(e.target.value)}
                  className="bg-transparent text-right text-[#111216] font-medium focus:outline-none max-w-[300px]"
                >
                  <option value="">请选择手动代理</option>
                  {manualProxies.map((m) => {
                    const otherBound = (boundAccountsByManualProxy.get(m.id) ?? []).filter(
                      (a) => a.id !== account?.id,
                    );
                    const suffix =
                      otherBound.length > 0
                        ? ` · 已绑 ${otherBound.map((a) => a.name).join('、')}`
                        : '';
                    return (
                      <option key={m.id} value={m.id}>
                        {m.name} ({m.host}:{m.port}){suffix}
                      </option>
                    );
                  })}
                </select>
              </div>
            )}

            {proxyMode === 'system' && (
              <div className="px-4 py-3 rounded-[18px] bg-[#FEF1C3] text-[#7A4D04] text-[12px] font-medium">
                系统网络模式下所有账号共享同一本机网络出口，不具备独立 IP 隔离。
              </div>
            )}
          </div>

          {/* Section 3: Fingerprint & Locale Isolation */}
          <div className="space-y-2">
            <div className="flex items-center justify-between px-1">
              <span className="text-[12px] font-semibold text-[#585b66]">指纹与时区语言隔离</span>
            </div>

            <div className="bg-white rounded-[20px] divide-y divide-black/[0.05] shadow-[0_2px_10px_-4px_rgba(17,18,22,0.06)]">
              <div className="px-4 py-3 flex items-center justify-between gap-3">
                <span className="text-[#585b66] font-medium">时区</span>
                <div className="flex items-center gap-2">
                  <select
                    value={timezoneMode}
                    onChange={(e) => setTimezoneMode(e.target.value as 'auto' | 'manual')}
                    className="bg-transparent text-[#111216] font-medium text-right focus:outline-none"
                  >
                    <option value="auto">随出口 IP 自动匹配</option>
                    <option value="manual">手动指定</option>
                  </select>
                  {timezoneMode === 'manual' && (
                    <select
                      value={manualTimezone}
                      onChange={(e) => setManualTimezone(e.target.value)}
                      className="bg-[#F5F1ED] rounded-full px-2.5 py-1 text-[#111216] text-[11.5px]"
                    >
                      {TIMEZONE_OPTIONS.map((tz) => (
                        <option key={tz} value={tz}>
                          {tz}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              </div>

              <div className="px-4 py-3 flex items-center justify-between gap-3">
                <span className="text-[#585b66] font-medium">语言</span>
                <div className="flex items-center gap-2">
                  <select
                    value={localeMode}
                    onChange={(e) => setLocaleMode(e.target.value as 'auto' | 'manual')}
                    className="bg-transparent text-[#111216] font-medium text-right focus:outline-none"
                  >
                    <option value="auto">随出口 IP 自动匹配</option>
                    <option value="manual">手动指定</option>
                  </select>
                  {localeMode === 'manual' && (
                    <select
                      value={manualLocale}
                      onChange={(e) => setManualLocale(e.target.value)}
                      className="bg-[#F5F1ED] rounded-full px-2.5 py-1 text-[#111216] text-[11.5px]"
                    >
                      {LOCALE_OPTIONS.map((loc) => (
                        <option key={loc.value} value={loc.value}>
                          {loc.label}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              </div>

              {liveFingerprint && (
                <div className="px-4 py-2.5 flex items-center justify-between text-[11.5px] text-[#7c7e89] tabular-nums bg-[#FAF8F5] rounded-b-[20px]">
                  <span>
                    {liveFingerprint.hardwareConcurrency} 核 · {liveFingerprint.deviceMemory}GB ·{' '}
                    {liveFingerprint.screen.width}×{liveFingerprint.screen.height} · #{liveFingerprint.seed.slice(0, 6)}
                  </span>
                  <span>
                    {liveFingerprint.webglRenderer.match(/Apple M[^,)]+/)?.[0] ?? 'Apple Metal'}
                  </span>
                </div>
              )}
            </div>

            {account && (
              <div className="rounded-[20px] bg-[#E5E0FE]/65 p-4 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-[12.5px] font-semibold text-[#111216]">
                      环境换新（旧号作废 / 原位换新号）
                    </div>
                    <div className="text-[11px] text-[#4A416E] mt-0.5">
                      缓存、Cookie 与指纹均按账号彻底隔离，重置仅作用于当前账号。
                    </div>
                  </div>
                </div>
                {envNotice && (
                  <div
                    {...envNoticeHoverHandlers}
                    className="px-3 py-2 rounded-xl bg-[#D2F6E1] text-[#0A5C38] text-[11.5px] font-medium flex items-center justify-between gap-2"
                  >
                    <span>{envNotice}</span>
                    <button
                      type="button"
                      onClick={() => setEnvNotice(null)}
                      className="opacity-70 hover:opacity-100 shrink-0"
                    >
                      关闭
                    </button>
                  </div>
                )}
                <div className="flex items-center gap-2 pt-0.5">
                  <button
                    type="button"
                    disabled={resettingEnv}
                    onClick={() => void handleResetEnvironment(false)}
                    className="flex-1 h-9 rounded-full bg-white hover:bg-white/90 disabled:opacity-45 text-[#111216] text-[12px] font-semibold flex items-center justify-center gap-1.5 shadow-2xs transition"
                  >
                    <Fingerprint className="w-3.5 h-3.5 text-[#6344DC]" />
                    {resettingEnv ? '刷新中...' : '仅刷新指纹'}
                  </button>
                  <button
                    type="button"
                    disabled={resettingEnv}
                    onClick={() => void handleResetEnvironment(true)}
                    className="flex-1 h-9 rounded-full bg-[#111216] hover:bg-[#25272F] disabled:opacity-45 text-white text-[12px] font-semibold flex items-center justify-center gap-1.5 transition"
                  >
                    <Eraser className="w-3.5 h-3.5" />
                    清缓存并换新指纹
                  </button>
                </div>
              </div>
            )}
          </div>

          {account && confirmDelete && (
            <div className="p-4 rounded-[20px] bg-[#FBDCE4] space-y-2.5">
              <div className="text-[#9E1C44] font-semibold">
                确认删除「{account.name}」？（已入库的素材文件会被保留）
              </div>
              <label className="flex items-center gap-2 text-[#4E3540] cursor-pointer">
                <input
                  type="checkbox"
                  checked={clearSessionOnDelete}
                  onChange={(e) => setClearSessionOnDelete(e.target.checked)}
                  className="accent-[#D13447]"
                />
                同时彻底清除本地 Cookie、缓存与浏览器环境目录
              </label>
              <div className="flex items-center gap-2 pt-0.5">
                <button
                  type="button"
                  disabled={saving}
                  onClick={handleDelete}
                  className="px-4 py-1.5 rounded-full bg-[#D13447] hover:bg-[#B82047] text-white text-[12px] font-semibold"
                >
                  确认删除
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDelete(false)}
                  className="px-4 py-1.5 rounded-full bg-white text-[#111216] text-[12px] font-medium"
                >
                  取消
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="px-6 py-4 border-t border-black/[0.06] flex items-center justify-between bg-white/70">
          {account && !confirmDelete ? (
            <button
              type="button"
              onClick={() => setConfirmDelete(true)}
              className="text-[12px] text-[#D13447] hover:opacity-80 flex items-center gap-1 font-semibold transition"
            >
              <Trash2 className="w-3.5 h-3.5" /> 删除账号
            </button>
          ) : (
            <div />
          )}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="btn-oat-pill px-5 py-2 rounded-full text-[12.5px] font-medium"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={saving}
              className="btn-ink-pill px-6 py-2 rounded-full disabled:opacity-40 text-[12.5px] font-semibold"
            >
              {saving ? '保存中...' : '保存更改'}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
};
