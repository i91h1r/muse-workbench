import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Gauge,
  Link2,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload,
} from 'lucide-react';
import { formatShortNodeName } from '../../../shared/nodeDisplay';
import type {
  AccountRecord,
  ManualProxyRecord,
  NodeSourceMeta,
  ProxyNodeSummary,
  ProxyProtocol,
} from '../../../shared/types';
import { proxyPrism } from '../utils/studioArtworks';
import { useAutoDismiss } from '../utils/useAutoDismiss';
import { ElasticTabStrip } from './ElasticTabStrip';
import { KineticCard } from './KineticCard';
import { MagneticButton } from './MagneticButton';
import { OdometerNumber } from './OdometerNumber';

interface NodePoolViewProps {
  nodes: ProxyNodeSummary[];
  accounts: AccountRecord[];
  manualProxies: ManualProxyRecord[];
  nodeSource: NodeSourceMeta | null;
  nodeSources: NodeSourceMeta[];
  defaultSubProxy: string;
  engineRunning: boolean;
  onImported: () => void;
  onRestartEngine: () => void;
}

function formatUpdatedAt(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16).replace('T', ' ');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

/**
 * 全舞台版「代理节点池」（非弹窗）：
 * 左侧：多标签节点矩阵（带滑动玻璃光束、地区快筛、已绑账号胶囊、单点测速）与多订阅/YAML/手动代理管理
 * 右侧：3D 光学棱镜星轨观测卡（测速时星轨平滑加速扫描）+ 节点源速览
 */
export const NodePoolView: React.FC<NodePoolViewProps> = ({
  nodes,
  accounts,
  manualProxies,
  nodeSource,
  nodeSources,
  defaultSubProxy,
  engineRunning,
  onImported,
  onRestartEngine,
}) => {
  const effectiveSources = useMemo(
    () => (nodeSources.length > 0 ? nodeSources : nodeSource ? [nodeSource] : []),
    [nodeSources, nodeSource],
  );
  const subscriptionSources = useMemo(
    () => effectiveSources.filter((s) => s.kind === 'subscription'),
    [effectiveSources],
  );

  const [tab, setTab] = useState<'list' | 'subscription' | 'yaml' | 'manual'>(
    nodes.length > 0 ? 'list' : 'subscription',
  );
  const [sourceFilter, setSourceFilter] = useState<string>('ALL');
  const [regionFilter, setRegionFilter] = useState<string>('ALL');
  const [collapsedSources, setCollapsedSources] = useState<Set<string>>(() => new Set());
  const [yamlText, setYamlText] = useState('');
  const [subName, setSubName] = useState('');
  const [subUrl, setSubUrl] = useState('');
  const [subProxy, setSubProxy] = useState(defaultSubProxy || '');
  const [manualName, setManualName] = useState('');
  const [manualRaw, setManualRaw] = useState('');
  const [manualProtocol, setManualProtocol] = useState<ProxyProtocol>('socks5');
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const [refreshingSourceId, setRefreshingSourceId] = useState<string | null>(null);
  const [testingAll, setTestingAll] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const listRef = useRef<HTMLDivElement | null>(null);

  const messageHoverHandlers = useAutoDismiss(
    Boolean(message),
    () => setMessage(null),
    message?.kind === 'err' ? 7000 : 4000,
    message ? `${message.kind}:${message.text}` : null,
  );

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

  // Nodes filtered by currently selected subscription/source (used to keep region counters accurate!)
  const sourceScopedNodes = useMemo(() => {
    if (sourceFilter === 'ALL') return nodes;
    if (sourceFilter === '__MANUAL__') return nodes.filter((n) => n.source === 'manual');
    return nodes.filter((n) => n.sourceId === sourceFilter);
  }, [nodes, sourceFilter]);

  // Extract top Chinese regions within the selected source scope
  const topRegions = useMemo(() => {
    const counts = new Map<string, { flag: string; count: number }>();
    for (const n of sourceScopedNodes) {
      const formatted = formatShortNodeName(n.name);
      const region = formatted.shortName.split('-')[0] || '其他';
      const prev = counts.get(region);
      counts.set(region, { flag: formatted.flag || prev?.flag || '', count: (prev?.count ?? 0) + 1 });
    }
    return Array.from(counts.entries())
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 6);
  }, [sourceScopedNodes]);

  const scopedBoundCount = useMemo(() => {
    let count = 0;
    for (const n of sourceScopedNodes) {
      const list =
        n.source === 'manual' && n.manualProxyId
          ? boundAccountsByManualProxy.get(n.manualProxyId) ?? []
          : boundAccountsByNode.get(n.name) ?? [];
      if (list.length > 0) count += 1;
    }
    return count;
  }, [sourceScopedNodes, boundAccountsByNode, boundAccountsByManualProxy]);

  const telemetry = useMemo(() => {
    const validDelays = nodes
      .map((n) => n.delayMs)
      .filter((d): d is number => typeof d === 'number' && d > 0);
    const fastestMs = validDelays.length > 0 ? Math.min(...validDelays) : null;
    const boundNodeCount = boundAccountsByNode.size + boundAccountsByManualProxy.size;
    let conflictCount = 0;
    for (const list of boundAccountsByNode.values()) {
      if (list.length > 1) conflictCount += 1;
    }
    return { fastestMs, boundNodeCount, conflictCount, testedCount: validDelays.length };
  }, [nodes, boundAccountsByNode, boundAccountsByManualProxy]);

  // Top 4 regions latency summary for the stacked rounded-pill chart in the Observatory card
  const regionPillBars = useMemo(() => {
    const byRegion = new Map<string, { flag: string; delays: number[]; count: number }>();
    for (const n of nodes) {
      const formatted = formatShortNodeName(n.name);
      const region = formatted.shortName.split('-')[0] || '其他';
      const entry = byRegion.get(region) ?? { flag: formatted.flag, delays: [], count: 0 };
      entry.count += 1;
      if (typeof n.delayMs === 'number' && n.delayMs > 0) {
        entry.delays.push(n.delayMs);
      }
      byRegion.set(region, entry);
    }
    return Array.from(byRegion.entries())
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 6)
      .map(([region, info]) => {
        const minMs = info.delays.length > 0 ? Math.min(...info.delays) : null;
        // 5 stacked pills = fastest/strongest signal, 1 = high latency or untested
        const level =
          minMs === null
            ? 2
            : minMs < 90
              ? 5
              : minMs < 180
                ? 4
                : minMs < 350
                  ? 3
                  : 2;
        return {
          region: region.slice(0, 3),
          fullRegion: region,
          minMs,
          level,
        };
      });
  }, [nodes]);

  const filteredNodes = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = nodes.filter((n) => {
      if (sourceFilter !== 'ALL') {
        if (sourceFilter === '__MANUAL__') {
          if (n.source !== 'manual') return false;
        } else if (n.sourceId !== sourceFilter) {
          return false;
        }
      }

      const boundList =
        n.source === 'manual' && n.manualProxyId
          ? boundAccountsByManualProxy.get(n.manualProxyId) ?? []
          : boundAccountsByNode.get(n.name) ?? [];

      if (regionFilter === '__BOUND__') {
        if (boundList.length === 0) return false;
      } else if (regionFilter !== 'ALL') {
        const region = formatShortNodeName(n.name).shortName.split('-')[0] || '其他';
        if (region !== regionFilter) return false;
      }

      if (!q) return true;
      const shortName = formatShortNodeName(n.name).shortName.toLowerCase();
      const boundNames = boundList.map((a) => a.name.toLowerCase()).join(' ');
      return (
        n.name.toLowerCase().includes(q) ||
        shortName.includes(q) ||
        n.type.toLowerCase().includes(q) ||
        n.server.toLowerCase().includes(q) ||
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
  }, [nodes, search, sourceFilter, regionFilter, boundAccountsByNode, boundAccountsByManualProxy]);

  const hasMultipleCategories =
    effectiveSources.length > 1 || (effectiveSources.length >= 1 && manualProxies.length > 0);

  // Group filtered nodes cleanly by subscription/source when viewing "全部来源" across multiple sources
  const groupedFilteredNodes = useMemo(() => {
    const groups = new Map<
      string,
      {
        key: string;
        name: string;
        kind: 'subscription' | 'yaml' | 'manual';
        sourceMeta?: NodeSourceMeta;
        items: ProxyNodeSummary[];
      }
    >();

    const sourceById = new Map(effectiveSources.map((s) => [s.id, s]));

    for (const n of filteredNodes) {
      const isManual = n.source === 'manual';
      const key = isManual ? '__MANUAL__' : n.sourceId || '__DEFAULT__';
      let group = groups.get(key);
      if (!group) {
        const meta = !isManual && n.sourceId ? sourceById.get(n.sourceId) : undefined;
        group = {
          key,
          name: isManual ? '手动代理' : meta?.name || n.sourceName || '默认节点源',
          kind: isManual ? 'manual' : meta?.kind === 'subscription' ? 'subscription' : 'yaml',
          sourceMeta: meta,
          items: [],
        };
        groups.set(key, group);
      }
      group.items.push(n);
    }

    // Keep source display order consistent with effectiveSources, with manual proxies at the end
    const order = new Map<string, number>();
    effectiveSources.forEach((s, idx) => order.set(s.id, idx));
    order.set('__MANUAL__', effectiveSources.length + 10);

    return Array.from(groups.values()).sort(
      (a, b) => (order.get(a.key) ?? 999) - (order.get(b.key) ?? 999),
    );
  }, [filteredNodes, effectiveSources]);

  const toggleSourceCollapsed = useCallback((key: string) => {
    setCollapsedSources((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const handleImportYamlFile = async () => {
    setBusy(true);
    setMessage(null);
    const res = await window.museApi.importYamlFromDialog();
    setBusy(false);
    if (res.cancelled) return;
    if (res.ok) {
      setMessage({ kind: 'ok', text: `已导入 YAML 源，新增 ${res.nodeCount} 个节点` });
      setTab('list');
      onImported();
    } else {
      setMessage({ kind: 'err', text: res.error || '导入失败' });
    }
  };

  const handleImportYamlText = async () => {
    if (!yamlText.trim()) return;
    setBusy(true);
    setMessage(null);
    const res = await window.museApi.importYamlText(yamlText, '粘贴配置');
    setBusy(false);
    if (res.ok) {
      setMessage({ kind: 'ok', text: `已导入 YAML 源，新增 ${res.nodeCount} 个节点` });
      setYamlText('');
      setTab('list');
      onImported();
    } else {
      setMessage({ kind: 'err', text: res.error || '解析失败' });
    }
  };

  const handleImportSub = async () => {
    if (!subUrl.trim()) return;
    setBusy(true);
    setMessage(null);
    const res = await window.museApi.importSubscription(subUrl, {
      name: subName.trim() || undefined,
      proxyUrl: subProxy.trim() || undefined,
    });
    setBusy(false);
    if (res.ok) {
      setSubName('');
      setSubUrl('');
      setMessage({ kind: 'ok', text: `订阅已添加并同步，解析到 ${res.nodeCount} 个节点` });
      onImported();
    } else {
      setMessage({ kind: 'err', text: res.error || '拉取失败' });
    }
  };

  const handleRefreshSub = async (sourceId?: string) => {
    setBusy(true);
    setRefreshingSourceId(sourceId ?? '__ALL__');
    setMessage(null);
    const res = await window.museApi.refreshSubscription({
      sourceId,
      proxyUrl: subProxy.trim() || undefined,
    });
    setBusy(false);
    setRefreshingSourceId(null);
    if (res.ok) {
      const failNote =
        res.failedSources && res.failedSources.length > 0
          ? `；失败 ${res.failedSources.length} 个`
          : '';
      const warn =
        res.missingAccountIds && res.missingAccountIds.length > 0
          ? `（${res.missingAccountIds.length} 个账号原节点失效，已自动阻断）`
          : '';
      setMessage({
        kind: res.failedSources?.length ? 'err' : 'ok',
        text: `已刷新 ${res.refreshedCount ?? 1} 个订阅，共 ${res.nodeCount} 个节点${failNote}${warn}`,
      });
      onImported();
    } else {
      setMessage({ kind: 'err', text: res.error || '刷新失败' });
    }
  };

  const handleDeleteSource = async (src: NodeSourceMeta) => {
    const ok = window.confirm(
      `确定删除节点源「${src.name}」（${src.nodeCount} 个节点）吗？\n\n若已有账号绑定该来源的节点，删除后这些账号会自动阻断，需重新分配节点。`,
    );
    if (!ok) return;
    setBusy(true);
    setMessage(null);
    const res = await window.museApi.deleteNodeSource(src.id);
    setBusy(false);
    if (res.cancelled) return;
    if (res.ok) {
      if (sourceFilter === src.id) setSourceFilter('ALL');
      const warn =
        res.missingAccountIds && res.missingAccountIds.length > 0
          ? `（${res.missingAccountIds.length} 个账号需重新绑定节点）`
          : '';
      setMessage({ kind: 'ok', text: `已删除节点源「${src.name}」${warn}` });
      onImported();
    } else {
      setMessage({ kind: 'err', text: res.error || '删除失败' });
    }
  };

  const handleTestAll = async () => {
    setTestingAll(true);
    await window.museApi.testAllNodeDelays();
    setTestingAll(false);
  };

  const safeDecode = (s: string) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };

  const handleAddManualProxy = async () => {
    const raw = manualRaw.trim();
    if (!raw) return;
    let protocol: ProxyProtocol = manualProtocol;
    let host = '';
    let port = 0;
    let username: string | undefined;
    let password: string | undefined;

    const protoMatch = raw.match(/^(https?|socks5h?):\/\/(.+)$/i);
    if (protoMatch) {
      const p = protoMatch[1].toLowerCase();
      protocol = p.startsWith('socks5') ? 'socks5' : p === 'https' ? 'https' : 'http';
      const rest = protoMatch[2].replace(/\/+$/, '');
      const atIdx = rest.lastIndexOf('@');
      const hostPort = atIdx !== -1 ? rest.slice(atIdx + 1) : rest;
      if (atIdx !== -1) {
        const auth = rest.slice(0, atIdx);
        const c = auth.indexOf(':');
        username = safeDecode(c === -1 ? auth : auth.slice(0, c));
        password = c === -1 ? undefined : safeDecode(auth.slice(c + 1));
      }
      const lc = hostPort.lastIndexOf(':');
      host = hostPort.slice(0, lc);
      port = Number(hostPort.slice(lc + 1));
    } else {
      const parts = raw.split(':');
      if (parts.length >= 4) {
        host = parts[0];
        port = Number(parts[1]);
        username = parts[2];
        password = parts.slice(3).join(':');
      } else if (parts.length === 2) {
        host = parts[0];
        port = Number(parts[1]);
      }
    }

    if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
      setMessage({
        kind: 'err',
        text: '格式无效，请使用 socks5://user:pass@host:port 或 host:port:user:pass',
      });
      return;
    }

    setBusy(true);
    setMessage(null);
    const res = await window.museApi.saveManualProxy({
      name: manualName.trim() || `${host}:${port}`,
      protocol,
      host,
      port,
      username,
      password,
    });
    setBusy(false);
    if (res.ok) {
      setManualName('');
      setManualRaw('');
      setMessage({ kind: 'ok', text: '已添加到手动代理池' });
      onImported();
    } else {
      setMessage({ kind: 'err', text: res.error || '保存失败' });
    }
  };

  return (
    <div className="flex-1 min-w-0 h-full overflow-hidden px-6 pt-3.5 pb-5 flex flex-col gap-4">
      {message && (
        <div
          {...messageHoverHandlers}
          className={`px-4 py-2 rounded-2xl text-[12px] font-semibold flex items-center justify-between gap-3 shrink-0 shadow-xs ${
            message.kind === 'ok' ? 'bg-[#DEF6F0] text-[#0E7D67]' : 'bg-[#FFE6EE] text-[#B8204B]'
          }`}
        >
          <span className="truncate">{message.text}</span>
          <button
            type="button"
            onClick={() => setMessage(null)}
            className="opacity-70 hover:opacity-100 shrink-0"
          >
            关闭
          </button>
        </div>
      )}

      {/* TOP FULL-WIDTH PANORAMIC PRISM OBSERVATORY & REGION SIGNAL SKYLINE */}
      <section
        className={`turntable-hero-shell app-no-drag shrink-0 px-5 py-3.5 flex items-center justify-between gap-5 overflow-hidden ${
          testingAll ? 'orbit-mode-scan' : engineRunning ? 'orbit-mode-live' : 'orbit-mode-warn'
        }`}
      >
        {/* Left: Sculptural 3D Prism Portal + Live Engine Status + Odometer KPIs */}
        <div className="flex items-center gap-4 min-w-0">
          <div className="relative w-[78px] h-[78px] rounded-[24px] p-[3px] shrink-0 bg-gradient-to-br from-[#6E5FF2] via-white to-[#2BBFA3] shadow-[0_14px_28px_-12px_rgba(98,84,235,0.45)]">
            <div className="relative w-full h-full rounded-[21px] overflow-hidden bg-[#1D1E32]">
              <img
                src={proxyPrism}
                alt=""
                draggable={false}
                className="w-full h-full object-cover scale-110 pointer-events-none"
              />
              {/* Holographic Sonar Cone + Expanding Pulse Rings */}
              {engineRunning && (
                <span
                  aria-hidden="true"
                  className="radar-sweep-cone pointer-events-none absolute inset-[-24%] rounded-full"
                  style={{
                    opacity: testingAll ? 0.92 : 0.42,
                    animationDuration: testingAll ? '1.2s' : '6.4s',
                  }}
                />
              )}
              {testingAll && (
                <>
                  <span aria-hidden="true" className="radar-pulse-ring pointer-events-none" />
                  <span aria-hidden="true" className="radar-pulse-ring radar-pulse-ring-b pointer-events-none" />
                </>
              )}
              <svg
                viewBox="0 0 100 100"
                className="absolute inset-0 w-full h-full pointer-events-none"
                fill="none"
                aria-hidden="true"
              >
                <g className="orbit-dial-spin" style={{ transformOrigin: '50px 50px' }}>
                  <circle
                    cx="50"
                    cy="50"
                    r="40"
                    stroke="rgba(255,255,255,0.45)"
                    strokeWidth="1.2"
                    strokeDasharray="3 6"
                  />
                </g>
              </svg>
            </div>
          </div>

          <div className="space-y-2 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-white/90 border border-white text-[#1A1B2E] text-[11px] font-extrabold shadow-2xs">
                <span
                  className={`w-2 h-2 rounded-full ${
                    engineRunning ? 'bg-[#17B897]' : 'bg-[#EC5278]'
                  }`}
                />
                {engineRunning ? 'Mihomo 多槽位引擎就绪' : '代理引擎已停止'}
              </span>
              {!engineRunning && (
                <button
                  type="button"
                  onClick={onRestartEngine}
                  className="px-2.5 py-1 rounded-full bg-[#EC5278] text-white text-[11px] font-bold shadow-xs"
                >
                  重启引擎
                </button>
              )}
              <span className="text-[11px] font-semibold text-[#6C7290] hidden xl:inline">
                {effectiveSources.length} 个订阅源运行中
              </span>
            </div>

            <div className="flex items-center gap-4 tabular-nums">
              <div className="flex items-baseline gap-1.5">
                <OdometerNumber
                  value={nodes.length}
                  className="font-display text-[22px] font-extrabold text-[#1A1B2E] leading-none"
                />
                <span className="text-[11px] font-bold text-[#6C7290]">总节点</span>
              </div>
              <span className="w-px h-4 bg-[#6E5FF2]/15" />
              <div className="flex items-baseline gap-1.5">
                <span className="font-display text-[22px] font-extrabold text-[#128A72] leading-none">
                  {telemetry.fastestMs ? <OdometerNumber value={telemetry.fastestMs} /> : '--'}
                </span>
                <span className="text-[11px] font-bold text-[#6C7290]">最低 ms</span>
              </div>
              <span className="w-px h-4 bg-[#6E5FF2]/15" />
              <div className="flex items-baseline gap-1.5">
                <OdometerNumber
                  value={telemetry.boundNodeCount}
                  className="font-display text-[22px] font-extrabold text-[#594AE0] leading-none"
                />
                <span className="text-[11px] font-bold text-[#6C7290]">已绑槽位</span>
              </div>
            </div>
          </div>
        </div>

        {/* Center: Interactive Hi Thomas Stacked Rounded-Pill Region Signal Skyline */}
        {regionPillBars.length > 0 && (
          <div className="hidden lg:flex items-center gap-3 px-4 py-2 rounded-[20px] bg-white/74 border border-white/95 shadow-2xs shrink-0">
            <div className="text-[10.5px] font-extrabold text-[#6C7290] leading-tight pr-1 border-r border-[#6E5FF2]/12">
              地区信号
              <span className="block text-[9.5px] font-semibold opacity-75 mt-0.5">点击快筛</span>
            </div>
            <div className="flex items-end gap-2.5">
              {regionPillBars.map((item, idx) => {
                const isSelected = regionFilter === item.fullRegion && tab === 'list';
                return (
                  <button
                    key={item.fullRegion}
                    type="button"
                    onClick={() => {
                      setTab('list');
                      setRegionFilter(isSelected ? 'ALL' : item.fullRegion);
                    }}
                    title={`${item.fullRegion}${item.minMs ? ` 最低 ${item.minMs}ms` : ' 待测速'}（点击筛选）`}
                    className={`group flex flex-col items-center gap-1 px-1.5 py-1 rounded-[12px] transition cursor-pointer ${
                      isSelected ? 'bg-[#ECE9FF]' : 'hover:bg-white/90'
                    }`}
                  >
                    <div className="flex flex-col gap-[2px]">
                      {[5, 4, 3, 2, 1].map((slot) => {
                        const lit = slot <= item.level;
                        return (
                          <span
                            key={slot}
                            className="block w-4 h-[4px] rounded-full transition-all duration-300 group-hover:scale-x-110"
                            style={{
                              backgroundColor: lit
                                ? isSelected
                                  ? '#594AE0'
                                  : idx % 2 === 0
                                    ? '#6E5FF2'
                                    : '#2BBFA3'
                                : 'rgba(110,95,242,0.14)',
                              opacity: lit ? 0.94 : 0.7,
                            }}
                          />
                        );
                      })}
                    </div>
                    <span
                      className={`text-[10px] font-bold ${
                        isSelected ? 'text-[#594AE0]' : 'text-[#5D627E]'
                      }`}
                    >
                      {item.region}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Right: Speed Sweep + Refresh + Manage Sources */}
        <div className="flex items-center gap-2 shrink-0">
          <MagneticButton
            type="button"
            pull={4.5}
            specular
            disabled={testingAll || nodes.length === 0}
            onClick={() => void handleTestAll()}
            className="spotlight-launch-btn btn-iris-pill h-10 pl-4 pr-3.5 rounded-full disabled:opacity-45 text-[12px] font-extrabold flex items-center gap-1.5"
          >
            <Gauge className={`w-3.5 h-3.5 ${testingAll ? 'animate-spin' : ''}`} />
            {testingAll ? '全量扫频中...' : '全量并发测速'}
          </MagneticButton>

          {subscriptionSources.length > 0 && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleRefreshSub()}
              title="一键刷新全部订阅源"
              className="spotlight-orb-btn h-10 w-10 rounded-full bg-white/90 hover:bg-[#6E5FF2] border border-white text-[#594AE0] hover:text-white flex items-center justify-center shadow-xs shrink-0"
            >
              <RefreshCw
                className={`w-4 h-4 ${refreshingSourceId === '__ALL__' ? 'animate-spin' : ''}`}
              />
            </button>
          )}
        </div>
      </section>

      {/* BOTTOM FULL-WIDTH FINNOVA SUNKEN DECK WITH CENTERED INVERTED CURVED-NOTCH PRIMARY TABS */}
      <section className="aura-sunken-deck app-no-drag flex-1 min-h-0 px-4 pb-4 pt-0 flex flex-col overflow-hidden">
        <div className="relative grid grid-cols-[1fr_auto_1fr] items-start gap-2 shrink-0 min-h-[44px]">
          <div className="pt-2.5 pl-1 text-[13px] font-extrabold text-[#1A1B2E] truncate">
            {tab === 'list'
              ? `可用节点矩阵 (${filteredNodes.length})`
              : tab === 'subscription'
                ? '多订阅源管理'
                : tab === 'yaml'
                  ? 'YAML 节点导入'
                  : '独享手动代理池'}
          </div>

          <div className="aura-inverted-notch max-w-[580px] overflow-x-auto no-scrollbar">
            <ElasticTabStrip<'list' | 'subscription' | 'yaml' | 'manual'>
              activeId={tab}
              onChange={setTab}
              className="bg-transparent p-[2px]"
              items={[
                { id: 'list', label: `全部节点 (${nodes.length})` },
                { id: 'subscription', label: `订阅与源 (${effectiveSources.length})` },
                { id: 'yaml', label: '导入 YAML' },
                { id: 'manual', label: `手动代理 (${manualProxies.length})` },
              ]}
            />
          </div>

          <div className="pt-2 pr-0.5 flex justify-end">
            {tab === 'list' && (
              <div className="relative w-[220px]">
                <Search className="w-3.5 h-3.5 text-[#8A8FA9] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="搜节点、国家或已绑账号..."
                  className="w-full h-7.5 bg-white/84 hover:bg-white focus:bg-white border border-white focus:border-[#6E5FF2]/40 rounded-full pl-8 pr-3 text-[11.5px] text-[#1A1B2E] placeholder:text-[#969BB5] focus:outline-none transition"
                />
              </div>
            )}
          </div>
        </div>

        {/* TAB 1: FULL-WIDTH MULTI-COLUMN NODE CARDS MATRIX */}
        {tab === 'list' && (
          <div className="flex-1 min-h-0 pt-2 flex flex-col gap-2.5 overflow-hidden">
            {/* Compact Filter Bar: Subscription Sources + Region Chips */}
            <div className="flex items-center justify-between gap-2 flex-wrap shrink-0">
              {hasMultipleCategories && (
                <div className="flex items-center gap-1.5 flex-wrap">
                  <button
                    type="button"
                    onClick={() => {
                      setSourceFilter('ALL');
                      setRegionFilter('ALL');
                    }}
                    className={`h-7 px-3 rounded-full text-[11px] font-bold transition tabular-nums ${
                      sourceFilter === 'ALL'
                        ? 'bg-[#6E5FF2] text-white shadow-xs'
                        : 'bg-white/78 text-[#494E69] hover:bg-white'
                    }`}
                  >
                    全部来源 ({nodes.length})
                  </button>
                  {effectiveSources.map((src) => {
                    const active = sourceFilter === src.id;
                    return (
                      <button
                        key={src.id}
                        type="button"
                        onClick={() => {
                          setSourceFilter(src.id);
                          setRegionFilter('ALL');
                        }}
                        className={`h-7 px-3 rounded-full text-[11px] font-bold transition tabular-nums flex items-center gap-1.5 max-w-[180px] ${
                          active
                            ? 'bg-[#6E5FF2] text-white shadow-xs'
                            : 'bg-white/78 text-[#494E69] hover:bg-white'
                        }`}
                      >
                        <span
                          className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                            active ? 'bg-[#A7F3D0]' : 'bg-[#38BDF8]'
                          }`}
                        />
                        <span className="truncate">{src.name}</span>
                        <span className="opacity-80 shrink-0">({src.nodeCount})</span>
                      </button>
                    );
                  })}
                  {manualProxies.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setSourceFilter('__MANUAL__');
                        setRegionFilter('ALL');
                      }}
                      className={`h-7 px-3 rounded-full text-[11px] font-bold transition tabular-nums ${
                        sourceFilter === '__MANUAL__'
                          ? 'bg-[#6E5FF2] text-white shadow-xs'
                          : 'bg-white/78 text-[#494E69] hover:bg-white'
                      }`}
                    >
                      手动代理 ({manualProxies.length})
                    </button>
                  )}
                </div>
              )}

              <div className="flex items-center gap-1.5 flex-wrap">
                <button
                  type="button"
                  onClick={() => setRegionFilter('ALL')}
                  className={`px-2.5 py-1 rounded-full text-[11px] font-bold transition ${
                    regionFilter === 'ALL'
                      ? 'bg-[#1A1B2E] text-white'
                      : 'bg-white/70 text-[#5D627E] hover:bg-white'
                  }`}
                >
                  全部地区
                </button>
                <button
                  type="button"
                  onClick={() => setRegionFilter('__BOUND__')}
                  className={`px-2.5 py-1 rounded-full text-[11px] font-bold transition tabular-nums ${
                    regionFilter === '__BOUND__'
                      ? 'bg-[#6E5FF2] text-white'
                      : 'bg-[#ECE9FF] text-[#4C3CC8] hover:bg-[#E1DCFF]'
                  }`}
                >
                  已绑 ({scopedBoundCount})
                </button>
                {topRegions.slice(0, 5).map(([region, info]) => (
                  <button
                    key={region}
                    type="button"
                    onClick={() => setRegionFilter(region)}
                    className={`px-2.5 py-1 rounded-full text-[11px] font-bold transition tabular-nums ${
                      regionFilter === region
                        ? 'bg-[#1A1B2E] text-white'
                        : 'bg-white/70 text-[#5D627E] hover:bg-white'
                    }`}
                  >
                    {info.flag ? `${info.flag} ` : ''}
                    {region} ({info.count})
                  </button>
                ))}
              </div>
            </div>

            {/* Scrollable Multi-Column Visual Node Grid Grouped by Subscription */}
            <div ref={listRef} className="relative flex-1 min-h-0 overflow-y-auto pr-1 flex flex-col gap-3">
              {filteredNodes.length === 0 ? (
                <div className="flex-1 flex flex-col items-center justify-center py-12 text-[#6C7290] text-[12.5px] gap-2">
                  <span>{nodes.length === 0 ? '尚未导入代理节点' : '当前筛选下没有匹配节点'}</span>
                  {nodes.length === 0 && (
                    <button
                      type="button"
                      onClick={() => setTab('subscription')}
                      className="btn-ink-pill px-4 py-1.5 rounded-full text-[12px] font-semibold"
                    >
                      去添加订阅链接
                    </button>
                  )}
                </div>
              ) : (
                groupedFilteredNodes.map((group) => {
                  const showGroupHeader = sourceFilter === 'ALL' && groupedFilteredNodes.length > 1;
                  const isCollapsed = showGroupHeader && collapsedSources.has(group.key);

                  return (
                    <div key={group.key} className="flex flex-col gap-2">
                      {showGroupHeader && (
                        <div className="sticky top-0 z-20 px-3 py-1.5 rounded-[14px] bg-white/92 backdrop-blur-md border border-white flex items-center justify-between gap-2 shadow-2xs">
                          <button
                            type="button"
                            onClick={() => toggleSourceCollapsed(group.key)}
                            className="flex items-center gap-2 min-w-0 flex-1 text-left"
                          >
                            {isCollapsed ? (
                              <ChevronRight className="w-3.5 h-3.5 text-[#594AE0] shrink-0" />
                            ) : (
                              <ChevronDown className="w-3.5 h-3.5 text-[#594AE0] shrink-0" />
                            )}
                            <span
                              className={`px-2 py-[1px] rounded-full text-[10px] font-bold shrink-0 ${
                                group.kind === 'subscription'
                                  ? 'bg-[#E5E9FF] text-[#3E52D8]'
                                  : group.kind === 'manual'
                                    ? 'bg-[#DEF6F0] text-[#0E7D67]'
                                    : 'bg-[#ECE9FF] text-[#594AE0]'
                              }`}
                            >
                              {group.kind === 'subscription'
                                ? '订阅'
                                : group.kind === 'manual'
                                  ? '手动'
                                  : 'YAML'}
                            </span>
                            <span className="text-[12px] font-extrabold text-[#1A1B2E] truncate">
                              {group.name}
                            </span>
                            <span className="text-[11px] font-semibold text-[#6C7290] tabular-nums shrink-0">
                              {group.items.length} 个节点
                            </span>
                          </button>

                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => {
                                setSourceFilter(group.key);
                                setRegionFilter('ALL');
                              }}
                              className="px-2.5 py-0.5 rounded-full bg-[#F0EFFB] hover:bg-[#6E5FF2] text-[#37336D] hover:text-white text-[10.5px] font-bold transition"
                            >
                              仅看此源
                            </button>
                            {group.sourceMeta?.kind === 'subscription' && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void handleRefreshSub(group.sourceMeta!.id)}
                                title={`刷新「${group.name}」`}
                                className="w-6 h-6 rounded-full bg-[#F0EFFB] hover:bg-[#6E5FF2] text-[#37336D] hover:text-white disabled:opacity-40 flex items-center justify-center transition"
                              >
                                <RefreshCw
                                  className={`w-3 h-3 ${
                                    refreshingSourceId === group.sourceMeta.id ? 'animate-spin' : ''
                                  }`}
                                />
                              </button>
                            )}
                          </div>
                        </div>
                      )}

                      <div className={`accordion-grid ${isCollapsed ? 'is-collapsed' : ''}`}>
                        <div className="accordion-inner">
                          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2.5 py-0.5">
                            {group.items.map((n, rowIdx) => {
                              const formatted = formatShortNodeName(n.name);
                              const boundList =
                                n.source === 'manual' && n.manualProxyId
                                  ? boundAccountsByManualProxy.get(n.manualProxyId) ?? []
                                  : boundAccountsByNode.get(n.name) ?? [];
                              const isConflict = boundList.length > 1;
                              const boundLabel =
                                boundList.length > 2
                                  ? `${boundList
                                      .slice(0, 2)
                                      .map((a) => a.name)
                                      .join('、')} +${boundList.length - 2}`
                                  : boundList.map((a) => a.name).join('、');

                              const signalColor =
                                n.delayMs === -1
                                  ? '#EC5278'
                                  : n.delayMs && n.delayMs < 300
                                    ? '#17B897'
                                    : n.delayMs && n.delayMs < 800
                                      ? '#F59E0B'
                                      : n.delayMs
                                        ? '#EC5278'
                                        : '#CBD5E1';

                              const barPct =
                                n.delayMs && n.delayMs > 0
                                  ? Math.max(14, Math.min(100, Math.round(100 - (n.delayMs / 900) * 84)))
                                  : 0;

                              return (
                                <KineticCard
                                  key={n.name}
                                  maxTilt={4.2}
                                  conicActive={boundList.length > 0 && !isConflict}
                                  staggerIndex={Math.min(rowIdx, 10)}
                                  className="account-bento-tile p-3 flex flex-col justify-between gap-2"
                                >
                                  <div className="flex items-start justify-between gap-2">
                                    <div className="flex items-center gap-2 min-w-0">
                                      <span
                                        className="w-2.5 h-2.5 rounded-full shrink-0"
                                        style={{
                                          backgroundColor: signalColor,
                                          boxShadow: n.delayMs ? `0 0 8px ${signalColor}88` : 'none',
                                        }}
                                      />
                                      <span className="px-2 py-[2px] rounded-full bg-[#F1F0FF] text-[10.5px] font-extrabold text-[#3D367D] shrink-0">
                                        {formatted.withFlag}
                                      </span>
                                      <span className="font-mono uppercase text-[10px] font-bold text-[#8A8FA9] shrink-0">
                                        {n.type}
                                      </span>
                                    </div>

                                    <button
                                      type="button"
                                      onClick={() => void window.museApi.testNodeDelay(n.name)}
                                      className={`min-w-[58px] text-[11px] font-extrabold tabular-nums px-2.5 py-[3px] rounded-full transition shrink-0 ${
                                        n.delayMs === -1
                                          ? 'text-[#B8204B] bg-[#FFE6EE]'
                                          : n.delayMs
                                            ? n.delayMs < 500
                                              ? 'text-[#0E7D67] bg-[#DEF6F0]'
                                              : 'text-[#966504] bg-[#FEF1C3]'
                                            : 'text-[#4C3CC8] bg-[#F0EFFB] hover:bg-[#6E5FF2] hover:text-white'
                                      }`}
                                    >
                                      {n.delayMs === -1 ? '超时' : n.delayMs ? `${n.delayMs}ms` : '测速'}
                                    </button>
                                  </div>

                                  <div
                                    className="text-[12px] font-bold text-[#1A1B2E] truncate"
                                    title={n.name}
                                  >
                                    {n.name}
                                  </div>

                                  <div className="flex items-center justify-between gap-2 pt-1">
                                    <div className="flex-1 h-[5px] rounded-full bg-[#ECEBF7] overflow-hidden">
                                      <div
                                        className={`latency-waterfall-fill h-full rounded-full ${
                                          testingAll ? 'progress-liquid-wave' : ''
                                        }`}
                                        style={{
                                          width: `${testingAll ? 82 : barPct}%`,
                                          backgroundColor: testingAll ? undefined : signalColor,
                                          boxShadow:
                                            !testingAll && barPct > 0
                                              ? `0 0 8px ${signalColor}88`
                                              : 'none',
                                          transform: `scaleX(${testingAll ? 0.65 : barPct > 0 ? 1 : 0})`,
                                          transitionDelay: `${Math.min(rowIdx, 12) * 28}ms`,
                                        }}
                                      />
                                    </div>

                                    {boundList.length > 0 && (
                                      <span
                                        title={`已绑定账号：${boundList.map((a) => a.name).join('、')}`}
                                        className={`px-2 py-[1.5px] rounded-full text-[10px] font-extrabold whitespace-nowrap shrink-0 ${
                                          isConflict
                                            ? 'bg-[#FFE6EE] text-[#B8204B]'
                                            : 'bg-[#ECE9FF] text-[#4C3CC8]'
                                        }`}
                                      >
                                        {isConflict ? `冲突 ${boundLabel}` : `已绑 ${boundLabel}`}
                                      </span>
                                    )}
                                  </div>
                                </KineticCard>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}

        {/* TAB 2: MULTI-SUBSCRIPTION & SOURCE MANAGER */}
        {tab === 'subscription' && (
          <div className="flex-1 min-h-0 overflow-y-auto pt-3 pr-1 grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
            <div className="rounded-[22px] bg-white/82 backdrop-blur-xl border border-white p-4 space-y-3 shadow-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[13px] font-extrabold text-[#1A1B2E]">
                  已添加的节点源（多订阅叠加共存）
                </span>
                {subscriptionSources.length > 0 && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleRefreshSub()}
                    className="btn-ink-pill h-8 px-3.5 rounded-full disabled:opacity-45 text-[11.5px] font-bold flex items-center gap-1.5"
                  >
                    <RefreshCw
                      className={`w-3 h-3 ${refreshingSourceId === '__ALL__' ? 'animate-spin' : ''}`}
                    />
                    刷新全部
                  </button>
                )}
              </div>

              {effectiveSources.length === 0 ? (
                <div className="py-8 text-center text-[12px] text-[#767B98]">
                  右侧粘贴订阅链接即可添加首个节点源
                </div>
              ) : (
                <div className="divide-y divide-[#6E5FF2]/[0.08]">
                  {effectiveSources.map((src) => (
                    <div
                      key={src.id}
                      className="py-3 first:pt-1 last:pb-1 flex items-center justify-between gap-3"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 min-w-0">
                          <span
                            className={`px-2 py-0.5 rounded-full text-[10.5px] font-bold shrink-0 ${
                              src.kind === 'subscription'
                                ? 'bg-[#E5E9FF] text-[#3E52D8]'
                                : 'bg-[#ECE9FF] text-[#594AE0]'
                            }`}
                          >
                            {src.kind === 'subscription' ? '订阅' : 'YAML'}
                          </span>
                          <span className="text-[13px] font-bold text-[#1A1B2E] truncate">
                            {src.name}
                          </span>
                          {src.decryptFailed && (
                            <span className="px-2 py-0.5 rounded-full bg-[#FEF1C3] text-[#8A5A00] text-[10.5px] font-bold shrink-0">
                              需重导
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-[#767B98] mt-0.5 tabular-nums">
                          {src.nodeCount} 个节点 · 更新于 {formatUpdatedAt(src.updatedAt)}
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        {src.kind === 'subscription' && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleRefreshSub(src.id)}
                            className="h-8 px-3 rounded-full bg-[#F0EFFB] hover:bg-[#6E5FF2] disabled:opacity-45 text-[#37336D] hover:text-white text-[11.5px] font-bold flex items-center gap-1 transition"
                          >
                            <RefreshCw
                              className={`w-3 h-3 ${refreshingSourceId === src.id ? 'animate-spin' : ''}`}
                            />
                            刷新
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleDeleteSource(src)}
                          title="删除此节点源"
                          className="w-8 h-8 rounded-full bg-[#F0EFFB] hover:bg-[#FFE6EE] disabled:opacity-45 text-[#5D627E] hover:text-[#D1345B] flex items-center justify-center transition"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="rounded-[22px] bg-white/82 backdrop-blur-xl border border-white p-5 space-y-4 shadow-xs">
              <div className="flex items-center gap-2 text-[13.5px] font-extrabold text-[#1A1B2E]">
                <Link2 className="w-4 h-4 text-[#6E5FF2]" />
                添加新的订阅链接（叠加共存，不覆盖已有源）
              </div>
              <div className="space-y-3">
                <div className="space-y-1">
                  <label className="text-[11.5px] font-semibold text-[#5D627E]">
                    订阅备注名（可选）
                  </label>
                  <input
                    value={subName}
                    onChange={(e) => setSubName(e.target.value)}
                    placeholder="例如 主力机场、美西备用（留空自动编号）"
                    className="w-full h-10 rounded-2xl bg-[#F4F3FC] focus:bg-white focus:ring-2 focus:ring-[#6E5FF2]/45 px-3.5 text-[12.5px] text-[#1A1B2E] placeholder:text-[#969BB5] focus:outline-none transition"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[11.5px] font-semibold text-[#5D627E]">订阅地址</label>
                  <input
                    value={subUrl}
                    onChange={(e) => setSubUrl(e.target.value)}
                    placeholder="https://..."
                    className="w-full h-10 rounded-2xl bg-[#F4F3FC] focus:bg-white focus:ring-2 focus:ring-[#6E5FF2]/45 px-3.5 text-[12.5px] font-mono text-[#1A1B2E] placeholder:text-[#969BB5] focus:outline-none transition"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[11.5px] font-semibold text-[#5D627E]">
                    拉取订阅代理（默认留空直连，无需打开 v2rayN）
                  </label>
                  <input
                    value={subProxy}
                    onChange={(e) => setSubProxy(e.target.value)}
                    placeholder="留空直连拉取；仅当订阅域名被阻断时填 http://127.0.0.1:10808"
                    className="w-full h-10 rounded-2xl bg-[#F4F3FC] focus:bg-white focus:ring-2 focus:ring-[#6E5FF2]/45 px-3.5 text-[12px] font-mono text-[#1A1B2E] placeholder:text-[#969BB5] focus:outline-none transition"
                  />
                </div>
              </div>
              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={busy || !subUrl.trim()}
                  onClick={() => void handleImportSub()}
                  className="btn-ink-pill h-10 px-5 rounded-full disabled:opacity-40 text-[12.5px] font-bold flex items-center gap-1.5"
                >
                  <Plus className="w-4 h-4 stroke-[2.4]" />
                  {busy && !refreshingSourceId ? '拉取解析中...' : '添加并拉取订阅'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* TAB 3: IMPORT YAML */}
        {tab === 'yaml' && (
          <div className="flex-1 min-h-0 overflow-y-auto pt-3 pr-1 space-y-4">
            <div className="rounded-[22px] bg-white/82 backdrop-blur-xl border border-white p-5 flex items-center justify-between gap-4 shadow-xs">
              <div>
                <div className="text-[14px] font-extrabold text-[#1A1B2E]">选择本地 YAML 配置文件</div>
                <div className="text-[12px] text-[#6C7290] mt-0.5">
                  支持 v2rayN / Clash Meta 导出的配置，自动作为独立来源叠加进入节点池
                </div>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleImportYamlFile()}
                className="btn-ink-pill h-10 px-5 rounded-full disabled:opacity-40 text-[12.5px] font-bold flex items-center gap-1.5 shrink-0"
              >
                <Upload className="w-3.5 h-3.5" /> 选择文件
              </button>
            </div>

            <div className="rounded-[22px] bg-white/82 backdrop-blur-xl border border-white p-5 space-y-3 shadow-xs">
              <div className="text-[12.5px] font-bold text-[#5D627E]">或直接粘贴 YAML 配置片段</div>
              <textarea
                rows={8}
                value={yamlText}
                onChange={(e) => setYamlText(e.target.value)}
                placeholder={'proxies:\n  - name: ...'}
                className="w-full rounded-[18px] bg-[#F4F3FC] focus:bg-white focus:ring-2 focus:ring-[#6E5FF2]/45 p-4 font-mono text-[12px] text-[#1A1B2E] placeholder:text-[#969BB5] transition focus:outline-none"
              />
              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={busy || !yamlText.trim()}
                  onClick={() => void handleImportYamlText()}
                  className="btn-ink-pill h-10 px-6 rounded-full disabled:opacity-40 text-[12.5px] font-bold"
                >
                  解析导入
                </button>
              </div>
            </div>
          </div>
        )}

        {/* TAB 4: MANUAL PROXIES */}
        {tab === 'manual' && (
          <div className="flex-1 min-h-0 overflow-y-auto pt-3 pr-1 space-y-4">
            <div className="rounded-[22px] bg-white/82 backdrop-blur-xl border border-white p-5 space-y-3 shadow-xs">
              <div className="text-[13.5px] font-extrabold text-[#1A1B2E]">添加独享静态 / 住宅代理</div>
              <div className="flex items-center gap-2">
                <input
                  value={manualName}
                  onChange={(e) => setManualName(e.target.value)}
                  placeholder="备注名（如 美西住宅 01）"
                  className="flex-1 h-10 rounded-full bg-[#F4F3FC] focus:bg-white focus:ring-2 focus:ring-[#6E5FF2]/45 px-4 text-[12.5px] text-[#1A1B2E] placeholder:text-[#969BB5] focus:outline-none transition"
                />
                <select
                  value={manualProtocol}
                  onChange={(e) => setManualProtocol(e.target.value as ProxyProtocol)}
                  className="h-10 rounded-full bg-[#F4F3FC] px-3.5 text-[12px] font-bold text-[#1A1B2E]"
                >
                  <option value="socks5">SOCKS5</option>
                  <option value="http">HTTP</option>
                  <option value="https">HTTPS</option>
                </select>
                <button
                  type="button"
                  disabled={busy || !manualRaw.trim()}
                  onClick={() => void handleAddManualProxy()}
                  className="btn-ink-pill h-10 px-5 rounded-full disabled:opacity-40 text-[12.5px] font-bold flex items-center gap-1 shrink-0"
                >
                  <Plus className="w-3.5 h-3.5" /> 添加
                </button>
              </div>
              <input
                value={manualRaw}
                onChange={(e) => setManualRaw(e.target.value)}
                placeholder="socks5://user:pass@1.2.3.4:1080 或 host:port:user:pass"
                className="w-full h-10 rounded-full bg-[#F4F3FC] focus:bg-white focus:ring-2 focus:ring-[#6E5FF2]/45 px-4 font-mono text-[12px] text-[#1A1B2E] placeholder:text-[#969BB5] focus:outline-none transition"
              />
            </div>

            <div className="rounded-[22px] bg-white/82 backdrop-blur-xl border border-white divide-y divide-[#6E5FF2]/[0.08] shadow-xs overflow-hidden">
              {manualProxies.length === 0 ? (
                <div className="py-10 text-center text-[#767B98] text-[12.5px]">暂无手动代理</div>
              ) : (
                manualProxies.map((m) => {
                  const boundList = boundAccountsByManualProxy.get(m.id) ?? [];
                  return (
                    <div key={m.id} className="px-5 py-3.5 flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-[13px] font-bold text-[#1A1B2E] flex items-center gap-2 flex-wrap">
                          <span>{m.name}</span>
                          {boundList.length > 0 && (
                            <span
                              className={`px-2 py-0.5 rounded-full text-[10.5px] font-bold ${
                                boundList.length > 1
                                  ? 'bg-[#FFE6EE] text-[#B8204B]'
                                  : 'bg-[#ECE9FF] text-[#4C3CC8]'
                              }`}
                            >
                              已绑 {boundList.map((a) => a.name).join('、')}
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] font-mono text-[#767B98] tabular-nums mt-0.5">
                          {m.protocol.toUpperCase()} · {m.host}:{m.port}
                          {m.username ? ` · ${m.username}` : ''}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={async () => {
                          await window.museApi.deleteManualProxy(m.id);
                          onImported();
                        }}
                        className="w-8 h-8 rounded-full bg-[#F0EFFB] hover:bg-[#FFE6EE] text-[#5D627E] hover:text-[#D1345B] flex items-center justify-center shrink-0 transition"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}
      </section>
    </div>
  );
};
