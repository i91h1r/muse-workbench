import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  Circle,
  ExternalLink,
  FileUp,
  KeyRound,
  Loader2,
  MailPlus,
  RotateCcw,
  ShieldAlert,
  X,
  XCircle,
} from 'lucide-react';
import { allocateNextAccountNumbers, formatSlotNumber } from '../../../shared/accountNaming';
import {
  maskEmail,
  museOtpImportKey,
  OTP_FAILURE_LABELS,
  OTP_PARSE_REASON_LABELS,
  otpRetryDelayMs,
  parseMuseBatchOtp,
  planOtpBatchTargets,
  shouldAutoRetryOtp,
  type MuseAutoLoginEvent,
  type MuseAutoLoginFailure,
  type MuseBatchOtpItem,
  type OtpBatchMatchReason,
  type OtpPlannedTarget,
} from '../../../shared/museBatchImport';
import {
  summarizeMuseQuota,
  type AccountPoolMemberStatus,
  type MuseQuotaSnapshot,
} from '../../../shared/museQuota';
import type { AccountRecord } from '../../../shared/types';

type RowState = 'waiting' | 'running' | 'ok' | 'failed' | 'needs-human' | 'cancelled' | 'skipped';

interface OtpRow {
  id: string;
  line: number;
  email: string;
  inboxUrl?: string;
  password?: string;
  totpSecret?: string;
  importKey: string;
  accountName: string;
  targetAccountId?: string;
  action: 'create' | 'overwrite' | 'skip';
  matchReason: OtpBatchMatchReason;
  regenerateFingerprint?: boolean;
  accountId?: string;
  boundNodeName?: string | null;
  state: RowState;
  phase?: MuseAutoLoginEvent['phase'];
  retrying?: boolean;
  reason?: MuseAutoLoginFailure | 'window-closed';
  errorDetail?: string;
  attempts: number;
}

const PHASE_LABELS: Record<MuseAutoLoginEvent['phase'], string> = {
  opening: '正在打开 muse.ai 登录页...',
  'reading-baseline': '读取收件箱历史基线...',
  'submitting-email': '输入邮箱继续登录...',
  'submitting-password': '正在输入密码登录...',
  'polling-code': '轮询收件箱等待 6 位新验证码...',
  'submitting-code': '已收到验证码，正在提交登录...',
  'submitting-2fa': '正在离线生成并提交 2FA 动态码...',
  'needs-human': '触发人机验证，请点「打开窗口」完成',
  'signed-in': '登录成功，已自动解除冷却并刷新额度',
  'window-closed': '验证窗口已关闭',
};

function formatLoginModeBadge(item: {
  inboxUrl?: string;
  password?: string;
  totpSecret?: string;
}): string {
  if (item.password && item.totpSecret) return '密码+2FA';
  if (item.password && item.inboxUrl) return '密码+接码';
  if (item.totpSecret && item.inboxUrl) return '接码+2FA';
  return '邮箱接码';
}

const MATCH_REASON_BADGE: Record<OtpBatchMatchReason, string> = {
  'explicit-slot': '指定编号覆盖',
  'same-email-expired': '失效同邮箱重登',
  'same-email-force': '强制覆盖重登',
  'same-email-healthy': '已正常登录(跳过)',
  'replace-expired': '顶替失效槽位',
  'create-new': '新增/补位',
};

const PLACEHOLDER_BATCH = `# 直接粘贴即可，自动识别分隔符（| / ---- / ----- / 空格）并过滤教程/标题/邀请码行
# 支持「邮箱 + 密码 + 2FA（2fa.show / otpauth / Base32 密钥）」离线算码，以及各类临时邮箱接码
# 也支持行首指定编号覆盖：Muse-05 | 邮箱 | 密码 | 2FA 或收件箱链接
user01@merepost.com-----YourPass#2026----https://2fa.show/2fa/JBSWY3DPEHPK3PXP
Muse-05 | user05@fexpost.com | https://tempmail.plus/`;

const PLACEHOLDER_LOCKED = `# 粘贴要登录到该槽位的 1 条「邮箱 + 密码 + 2FA」或「邮箱 + 收件箱链接」
user05@merepost.com-----YourPass#2026----https://2fa.show/2fa/JBSWY3DPEHPK3PXP`;

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

interface MuseBatchOtpModalProps {
  nodeCount: number;
  accounts: AccountRecord[];
  museQuotas?: Record<string, MuseQuotaSnapshot>;
  globalPoolMembers?: Record<string, AccountPoolMemberStatus>;
  importedOtpKeys: string[];
  importedOtpBindings?: Record<string, string>;
  lockedTargetAccount?: AccountRecord | null;
  onBusyChange?: (busy: boolean) => void;
  onClose: () => void;
  onCompleted: () => void;
}

export const MuseBatchOtpModal: React.FC<MuseBatchOtpModalProps> = ({
  nodeCount,
  accounts,
  museQuotas = {},
  globalPoolMembers = {},
  importedOtpKeys,
  importedOtpBindings = {},
  lockedTargetAccount = null,
  onBusyChange,
  onClose,
  onCompleted,
}) => {
  const [text, setText] = useState('');
  const [namingMode, setNamingMode] = useState<'sequence' | 'email'>('sequence');
  const [prefix, setPrefix] = useState('Muse-');
  const [groupName, setGroupName] = useState(lockedTargetAccount?.groupName || '默认分组');
  const [proxyMode, setProxyMode] = useState<'node' | 'system'>(nodeCount > 0 ? 'node' : 'system');
  const [nodeFilter, setNodeFilter] = useState('');
  const [concurrency, setConcurrency] = useState<1 | 2>(1);
  const [addToGlobalPool, setAddToGlobalPool] = useState(true);
  const [overwriteHealthySameEmail, setOverwriteHealthySameEmail] = useState(false);
  const [replaceExpiredSlots, setReplaceExpiredSlots] = useState(false);
  const [regenerateFingerprintOnOverwrite, setRegenerateFingerprintOnOverwrite] = useState(false);

  const [rows, setRows] = useState<OtpRow[]>([]);
  const [running, setRunning] = useState(false);
  const [previewKeys, setPreviewKeys] = useState<string[]>([]);
  /** 用户在预览区手动指定的「邮箱(小写) -> 目标 accountId（或 __new__）」覆盖选择 */
  const [manualOverrides, setManualOverrides] = useState<Record<string, string>>({});

  const rowsRef = useRef<OtpRow[]>([]);
  const runCtrlRef = useRef<AbortController | null>(null);
  const drainingRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const onCompletedRef = useRef(onCompleted);
  onCompletedRef.current = onCompleted;

  const parsed = useMemo(() => parseMuseBatchOtp(text), [text]);
  const missingInboxErrors = useMemo(
    () => parsed.errors.filter((err) => err.reason === 'missing-inbox'),
    [parsed.errors],
  );
  const hardParseErrors = useMemo(
    () => parsed.errors.filter((err) => err.reason !== 'missing-inbox'),
    [parsed.errors],
  );
  const activeItems = useMemo(
    () => (lockedTargetAccount ? parsed.items.slice(0, 1) : parsed.items),
    [lockedTargetAccount, parsed.items],
  );
  const existingNames = useMemo(() => accounts.map((a) => a.name), [accounts]);
  const nextExampleName = useMemo(() => {
    const cleanPrefix = prefix || 'Muse-';
    const nextNum = allocateNextAccountNumbers(existingNames, cleanPrefix, 1, 1)[0] ?? 1;
    return `${cleanPrefix}${formatSlotNumber(nextNum)}`;
  }, [existingNames, prefix]);

  const expiredAccountIds = useMemo(() => {
    const set = new Set<string>();
    for (const acc of accounts) {
      const snap = museQuotas[acc.id];
      const summary = summarizeMuseQuota(snap);
      const member = globalPoolMembers[acc.id];
      if (summary.signedOut || snap?.errorCode === 'needs_renewal' || member?.state === 'login') {
        set.add(acc.id);
      }
    }
    return set;
  }, [accounts, museQuotas, globalPoolMembers]);

  // Compute non-reversible SHA-256 preview keys so user sees exact target slot before clicking start
  useEffect(() => {
    let cancelled = false;
    if (activeItems.length === 0) {
      setPreviewKeys([]);
      return;
    }
    void Promise.all(activeItems.map((item) => museOtpImportKey(item.email))).then((keys) => {
      if (!cancelled) setPreviewKeys(keys);
    });
    return () => {
      cancelled = true;
    };
  }, [activeItems]);

  const computeBatchPlan = (keys: string[]): OtpPlannedTarget[] => {
    if (activeItems.length === 0) return [];
    if (lockedTargetAccount) {
      const itemKey = keys[0] ?? '';
      const prevBoundKey = Object.entries(importedOtpBindings).find(
        ([, accId]) => accId === lockedTargetAccount.id,
      )?.[0];
      return [
        {
          action: 'overwrite',
          matchReason: 'explicit-slot',
          targetAccountId: lockedTargetAccount.id,
          accountName: lockedTargetAccount.name,
          isDifferentEmail: prevBoundKey !== undefined ? prevBoundKey !== itemKey : true,
        },
      ];
    }

    const accountById = new Map(accounts.map((a) => [a.id, a]));
    const forcedNewIdx = new Set<number>();
    const planItems: MuseBatchOtpItem[] = [];
    const planKeys: string[] = [];
    const planIndexMap: number[] = [];

    for (let idx = 0; idx < activeItems.length; idx++) {
      const item = activeItems[idx]!;
      const overrideId = manualOverrides[item.email.toLowerCase()];
      if (overrideId === '__new__') {
        forcedNewIdx.add(idx);
        continue;
      }
      const manualAcc =
        overrideId && overrideId !== '__auto__' ? accountById.get(overrideId) : undefined;
      planItems.push(manualAcc ? { ...item, targetHint: manualAcc.name } : item);
      planKeys.push(keys[idx] ?? '');
      planIndexMap.push(idx);
    }

    const plannedSubset = planOtpBatchTargets({
      items: planItems,
      importKeys: planKeys,
      accounts: accounts.map((a) => ({ id: a.id, name: a.name })),
      importedOtpBindings,
      expiredAccountIds,
      namingMode,
      prefix: prefix || 'Muse-',
      overwriteHealthySameEmail,
      replaceExpiredSlots,
    });

    const legacyOnly = new Set(
      importedOtpKeys.filter((k) => !Object.prototype.hasOwnProperty.call(importedOtpBindings, k)),
    );
    const out: Array<OtpPlannedTarget | null> = new Array(activeItems.length).fill(null);
    const takenNames = [...existingNames];

    for (let i = 0; i < planIndexMap.length; i++) {
      const origIdx = planIndexMap[i]!;
      const item = activeItems[origIdx]!;
      const p = plannedSubset[i]!;
      const k = keys[origIdx] ?? '';
      const overrideId = manualOverrides[item.email.toLowerCase()];
      const hasExplicitOverride = Boolean(overrideId && overrideId !== '__auto__');
      if (
        p.action === 'create' &&
        !item.targetHint &&
        !hasExplicitOverride &&
        k &&
        legacyOnly.has(k) &&
        !overwriteHealthySameEmail
      ) {
        out[origIdx] = {
          action: 'skip',
          matchReason: 'same-email-healthy',
          accountName: `已导入过 (${item.email.split('@')[0]?.slice(0, 12) || 'Muse'})`,
        };
      } else {
        out[origIdx] = p;
        if (p.action === 'create') takenNames.push(p.accountName);
      }
    }

    if (forcedNewIdx.size > 0) {
      const cleanPrefix = prefix || 'Muse-';
      const freshNums = allocateNextAccountNumbers(takenNames, cleanPrefix, forcedNewIdx.size, 1);
      let numPtr = 0;
      const takenLower = new Set(takenNames.map((n) => n.toLowerCase()));
      for (const origIdx of forcedNewIdx) {
        const item = activeItems[origIdx]!;
        let accountName: string;
        if (namingMode === 'sequence') {
          accountName = `${cleanPrefix}${formatSlotNumber(freshNums[numPtr++] ?? 1)}`;
        } else {
          const base =
            item.email
              .split('@')[0]
              ?.replace(/[^\w\u4e00-\u9fa5.-]+/g, '')
              .slice(0, 24) || 'Muse';
          accountName = base;
          for (let n = 2; takenLower.has(accountName.toLowerCase()); n++) {
            accountName = `${base}-${n}`;
          }
        }
        takenLower.add(accountName.toLowerCase());
        out[origIdx] = { action: 'create', matchReason: 'create-new', accountName };
      }
    }

    return out as OtpPlannedTarget[];
  };

  const previewPlan: OtpPlannedTarget[] = useMemo(() => {
    const keys = previewKeys.length === activeItems.length ? previewKeys : activeItems.map(() => '');
    return computeBatchPlan(keys);
  }, [
    activeItems,
    lockedTargetAccount,
    previewKeys,
    accounts,
    existingNames,
    importedOtpBindings,
    importedOtpKeys,
    expiredAccountIds,
    namingMode,
    prefix,
    overwriteHealthySameEmail,
    replaceExpiredSlots,
    manualOverrides,
  ]);

  const previewStats = useMemo(() => {
    let overwrite = 0;
    let create = 0;
    let skip = 0;
    let healthySameEmail = 0;
    for (const p of previewPlan) {
      if (p.action === 'overwrite') overwrite += 1;
      else if (p.action === 'create') create += 1;
      else skip += 1;
      if (p.matchReason === 'same-email-healthy' || p.matchReason === 'same-email-force') {
        healthySameEmail += 1;
      }
    }
    return { overwrite, create, skip, healthySameEmail };
  }, [previewPlan]);

  const patchRow = (id: string, next: Partial<OtpRow>) => {
    rowsRef.current = rowsRef.current.map((r) => (r.id === id ? { ...r, ...next } : r));
    setRows(rowsRef.current);
  };

  useEffect(() => {
    return window.museApi.onOtpProgress((evt) => {
      const target = rowsRef.current.find(
        (r) =>
          (evt.clientRequestId && r.id === evt.clientRequestId) ||
          r.accountId === evt.accountId ||
          (r.targetAccountId && r.targetAccountId === evt.accountId && r.state !== 'ok'),
      );
      if (!target) return;
      if (evt.phase === 'signed-in' && evt.signedIn) {
        patchRow(target.id, {
          accountId: evt.accountId,
          state: 'ok',
          phase: 'signed-in',
          retrying: false,
          reason: undefined,
          errorDetail: undefined,
        });
        onCompletedRef.current();
      } else if (evt.phase === 'window-closed' && target.state === 'needs-human') {
        patchRow(target.id, {
          accountId: evt.accountId,
          state: 'cancelled',
          phase: 'window-closed',
          reason: 'window-closed',
        });
      } else if (target.state === 'running' || target.state === 'needs-human') {
        patchRow(target.id, {
          accountId: evt.accountId,
          phase: evt.phase,
          retrying: false,
          ...(evt.phase === 'needs-human' ? { state: 'needs-human' } : {}),
        });
      }
    });
  }, []);

  const hasBusyRows =
    running ||
    rows.some((r) => r.state === 'waiting' || r.state === 'running' || r.state === 'needs-human');

  useEffect(() => {
    onBusyChange?.(hasBusyRows);
    return () => onBusyChange?.(false);
  }, [hasBusyRows, onBusyChange]);

  const cancelAllInFlight = () => {
    runCtrlRef.current?.abort();
    for (const r of rowsRef.current) {
      if (r.state === 'running' || r.state === 'needs-human' || r.state === 'waiting') {
        const cancelKey = r.accountId || r.targetAccountId || r.id;
        void window.museApi.cancelOtpAutoLogin(cancelKey).catch(() => undefined);
      }
    }
  };

  useEffect(() => {
    return () => {
      runCtrlRef.current?.abort();
      for (const r of rowsRef.current) {
        if (r.state === 'running' || r.state === 'needs-human' || r.state === 'waiting') {
          const cancelKey = r.accountId || r.targetAccountId || r.id;
          void window.museApi.cancelOtpAutoLogin(cancelKey).catch(() => undefined);
        }
      }
    };
  }, []);

  const runRow = async (row: OtpRow, signal: AbortSignal) => {
    let attempts = row.attempts;
    while (!signal.aborted) {
      attempts += 1;
      patchRow(row.id, {
        state: 'running',
        attempts,
        phase: 'opening',
        retrying: false,
        reason: undefined,
        errorDetail: undefined,
      });

      let res;
      try {
        res = await window.museApi.startOtpAutoLogin({
          clientRequestId: row.id,
          targetAccountId: row.targetAccountId,
          regenerateFingerprint: row.regenerateFingerprint,
          accountName: row.accountName,
          groupName: groupName.trim() || '默认分组',
          email: row.email,
          inboxUrl: row.inboxUrl,
          password: row.password,
          totpSecret: row.totpSecret,
          importKey: row.importKey,
          proxyMode,
          nodeKeywordFilter: proxyMode === 'node' ? nodeFilter.trim() || undefined : undefined,
          addToGlobalPool,
        });
      } catch (err) {
        res = {
          ok: false,
          reason: 'error' as const,
          errorMessage: err instanceof Error ? err.message : '登录过程发生异常',
        };
      }

      if (signal.aborted) {
        if (res.accountId) {
          void window.museApi.cancelOtpAutoLogin(res.accountId).catch(() => undefined);
        }
        patchRow(row.id, { state: 'cancelled', reason: 'cancelled' });
        return;
      }

      if (res.ok) {
        patchRow(row.id, {
          state: 'ok',
          accountId: res.accountId,
          boundNodeName: res.boundNodeName,
          phase: 'signed-in',
          reason: undefined,
          errorDetail: undefined,
        });
        onCompletedRef.current();
        return;
      }

      if (res.reason === 'needs-human' && res.canShow && res.accountId) {
        patchRow(row.id, {
          state: 'needs-human',
          accountId: res.accountId,
          boundNodeName: res.boundNodeName,
          phase: 'needs-human',
          reason: 'needs-human',
        });
        return;
      }

      if (res.reason === 'cancelled') {
        patchRow(row.id, { state: 'cancelled', reason: 'cancelled' });
        return;
      }

      const reason = res.reason ?? 'error';
      if (!shouldAutoRetryOtp(reason, attempts)) {
        patchRow(row.id, {
          state: 'failed',
          reason,
          errorDetail: res.errorMessage,
        });
        return;
      }

      patchRow(row.id, { retrying: true, reason, errorDetail: res.errorMessage });
      await waitAbortable(otpRetryDelayMs(attempts), signal);
    }
  };

  const drainQueue = async (signal: AbortSignal) => {
    const worker = async () => {
      while (!signal.aborted) {
        const next = rowsRef.current.find((r) => r.state === 'waiting');
        if (!next) return;
        patchRow(next.id, { state: 'running', phase: 'opening' });
        await runRow(next, signal);
      }
    };
    const count = lockedTargetAccount ? 1 : concurrency;
    await Promise.all(Array.from({ length: count }, () => worker()));
  };

  const startBatch = async () => {
    if (activeItems.length === 0 || drainingRef.current) return;
    const ctrl = new AbortController();
    runCtrlRef.current = ctrl;
    drainingRef.current = true;
    setRunning(true);

    try {
      const keys = await Promise.all(activeItems.map((item) => museOtpImportKey(item.email)));
      if (ctrl.signal.aborted) return;

      const plan = computeBatchPlan(keys);

      const initialRows: OtpRow[] = activeItems.map((item, idx) => {
        const importKey = keys[idx]!;
        const target = plan[idx]!;
        return {
          id: `otp-row-${idx}-${Date.now()}`,
          line: item.line,
          email: item.email,
          inboxUrl: item.inboxUrl,
          password: item.password,
          totpSecret: item.totpSecret,
          importKey,
          accountName: target.accountName,
          targetAccountId: target.action === 'overwrite' ? target.targetAccountId : undefined,
          action: target.action,
          matchReason: target.matchReason,
          regenerateFingerprint:
            target.action === 'overwrite' ? regenerateFingerprintOnOverwrite : undefined,
          state: target.action === 'skip' ? 'skipped' : 'waiting',
          attempts: 0,
        };
      });

      rowsRef.current = initialRows;
      setRows(initialRows);
      await drainQueue(ctrl.signal);
    } finally {
      if (runCtrlRef.current === ctrl) {
        drainingRef.current = false;
        setRunning(false);
      }
    }
  };

  const retryFailed = async (singleId?: string) => {
    if (drainingRef.current) return;
    const ctrl = new AbortController();
    runCtrlRef.current = ctrl;
    drainingRef.current = true;
    setRunning(true);

    try {
      for (const r of rowsRef.current) {
        const eligible = r.state === 'failed' || r.state === 'cancelled';
        if (singleId ? r.id === singleId && eligible : eligible) {
          const staleKey = r.accountId || r.targetAccountId;
          if (staleKey) {
            await window.museApi.cancelOtpAutoLogin(staleKey).catch(() => undefined);
          }
          patchRow(r.id, {
            state: 'waiting',
            accountId: undefined,
            phase: undefined,
            retrying: false,
            reason: undefined,
            errorDetail: undefined,
            attempts: 0,
          });
        }
      }
      await drainQueue(ctrl.signal);
    } finally {
      if (runCtrlRef.current === ctrl) {
        drainingRef.current = false;
        setRunning(false);
      }
    }
  };

  const handleCancelAll = () => {
    cancelAllInFlight();
    for (const r of rowsRef.current) {
      if (r.state === 'waiting' || r.state === 'running' || r.state === 'needs-human') {
        patchRow(r.id, { state: 'cancelled', reason: 'cancelled' });
      }
    }
  };

  const handleRequestClose = () => {
    if (hasBusyRows) {
      const ok = window.confirm('还有账号正在自动登录或等待人工验证，关闭将取消未完成的条目，确定关闭吗？');
      if (!ok) return;
      cancelAllInFlight();
    }
    onClose();
  };

  const handlePickFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const content = await file.text();
    setText(content);
    e.target.value = '';
  };

  const counts = rows.reduce<Record<RowState, number>>(
    (acc, r) => ({ ...acc, [r.state]: acc[r.state] + 1 }),
    { waiting: 0, running: 0, ok: 0, failed: 0, 'needs-human': 0, cancelled: 0, skipped: 0 },
  );

  const actionableCount = previewStats.overwrite + previewStats.create;

  return (
    <div
      className="modal-backdrop-enter fixed inset-0 z-50 bg-black/30 backdrop-blur-sm flex items-center justify-center p-4 app-no-drag"
      onClick={handleRequestClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="modal-spring-enter w-full max-w-[650px] max-h-[88vh] sheet-bento overflow-hidden text-[12.5px] text-[#111216] flex flex-col"
      >
        {/* Header */}
        <div className="px-6 py-4 bg-gradient-to-r from-[#E5E0FE] via-[#EDE9FE] to-[#DCF7F0] flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2.5">
            <span className="w-8 h-8 rounded-xl bg-[#6E5FF2] text-white flex items-center justify-center shadow-xs">
              {lockedTargetAccount ? <KeyRound className="w-4 h-4" /> : <MailPlus className="w-4 h-4" />}
            </span>
            <div>
              <h2 className="font-display text-[17px] font-bold text-[#1A1B2E]">
                {lockedTargetAccount
                  ? `原地自动重登 / 换号 · ${lockedTargetAccount.name}`
                  : '账号批量自动导入与覆盖重登'}
              </h2>
              <p className="text-[11px] text-[#5D627E]">
                {lockedTargetAccount
                  ? '支持邮箱接码与「邮箱+密码+2FA」本地离线算码，保留原编号、节点与项目授权'
                  : '支持邮箱接码与「邮箱+密码+2FA」本地离线算码，密码与密钥仅驻留内存不落盘'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleRequestClose}
            className="w-8 h-8 rounded-full bg-white/85 hover:bg-white text-[#111216] flex items-center justify-center"
          >
            <X className="w-4 h-4 stroke-[2.2]" />
          </button>
        </div>

        {/* Body */}
        <div className="px-6 py-4 overflow-y-auto space-y-3 flex-1 min-h-0">
          {rows.length === 0 ? (
            <>
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-[#1A1B2E]">
                    {lockedTargetAccount ? '输入该槽位的账号登录凭据' : '账号清单（每行一条）'}
                  </span>
                  {!lockedTargetAccount && (
                    <>
                      <button
                        type="button"
                        onClick={() => fileInputRef.current?.click()}
                        className="inline-flex items-center gap-1 px-3 py-1 rounded-full bg-white hover:bg-[#F3F2FC] border border-[#6E5FF2]/16 text-[#4C3CC8] text-[11.5px] font-bold transition"
                      >
                        <FileUp className="w-3.5 h-3.5" />
                        从文本文件导入
                      </button>
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept=".txt,.csv,text/plain"
                        onChange={(e) => void handlePickFile(e)}
                        className="hidden"
                      />
                    </>
                  )}
                </div>
                <textarea
                  rows={lockedTargetAccount ? 3 : 4}
                  spellCheck={false}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  placeholder={lockedTargetAccount ? PLACEHOLDER_LOCKED : PLACEHOLDER_BATCH}
                  className="w-full rounded-[18px] bg-white p-3 font-mono text-[12px] leading-relaxed text-[#1A1B2E] placeholder:text-[#9CA1B8] border border-[#6E5FF2]/14 focus:outline-none focus:border-[#6E5FF2]/45 resize-none"
                />
                <div className="flex items-center justify-between gap-2 text-[11.5px] px-1 flex-wrap">
                  <span className="font-bold text-[#0E7D67] tabular-nums">
                    {lockedTargetAccount
                      ? activeItems.length > 0
                        ? `将原地覆盖登录到 ${lockedTargetAccount.name}（${formatLoginModeBadge(activeItems[0]!)}）`
                        : '请粘贴 1 条「邮箱 + 密码 + 2FA」或「邮箱 | 收件箱链接」'
                      : `已识别 ${activeItems.length} 条${
                          activeItems.length > 0
                            ? `（原地覆盖 ${previewStats.overwrite} · 新增/补位 ${previewStats.create}${
                                previewStats.skip > 0 ? ` · 跳过 ${previewStats.skip}` : ''
                              }）`
                            : ''
                        }`}
                  </span>
                  <div className="flex items-center gap-2 flex-wrap justify-end">
                    {parsed.skippedProseLines > 0 && (
                      <span className="text-[11px] text-[#7A809C]">
                        已过滤 {parsed.skippedProseLines} 行说明/教程
                      </span>
                    )}
                    {missingInboxErrors.length > 0 && (
                      <span
                        className="text-[11px] text-[#B86812]"
                        title={missingInboxErrors
                          .map((err) => `第 ${err.line} 行：${OTP_PARSE_REASON_LABELS[err.reason]}`)
                          .join('\n')}
                      >
                        跳过 {missingInboxErrors.length} 条缺少接码/2FA
                      </span>
                    )}
                    {hardParseErrors.length > 0 && (
                      <span
                        className="text-[#C93352] truncate"
                        title={hardParseErrors
                          .map((err) => `第 ${err.line} 行：${OTP_PARSE_REASON_LABELS[err.reason]}`)
                          .join('\n')}
                      >
                        格式异常 {hardParseErrors.length} 行（
                        {hardParseErrors
                          .slice(0, 2)
                          .map((err) => `#${err.line} ${OTP_PARSE_REASON_LABELS[err.reason]}`)
                          .join('，')}
                        {hardParseErrors.length > 2 ? '…' : ''}）
                      </span>
                    )}
                  </div>
                </div>

                {/* Target Slot Live Preview with Per-Line Overwrite Picker */}
                {!lockedTargetAccount && previewPlan.length > 0 && (
                  <div className="rounded-2xl bg-white/90 border border-[#6E5FF2]/14 px-3 py-2 space-y-1.5 max-h-[168px] overflow-y-auto">
                    {expiredAccountIds.size > 0 && previewStats.create > 0 && !replaceExpiredSlots && (
                      <div className="text-[10.5px] text-[#B86812] bg-[#FFF4DF]/80 px-2.5 py-1 rounded-xl">
                        此前手动登录的账号尚无邮箱记录：如需覆盖已有编号（如未登录槽位），直接在右侧下拉选择目标编号，或开启下方「自动顶替失效槽位」。
                      </div>
                    )}
                    {previewPlan.slice(0, 30).map((planItem, idx) => {
                      const src = activeItems[idx];
                      if (!src) return null;
                      const emailKey = src.email.toLowerCase();
                      const currentVal =
                        manualOverrides[emailKey] ??
                        (planItem.action === 'overwrite' && planItem.targetAccountId
                          ? planItem.targetAccountId
                          : '__auto__');
                      const sortedAccounts = [...accounts].sort((a, b) => {
                        const ae = expiredAccountIds.has(a.id) ? 0 : 1;
                        const be = expiredAccountIds.has(b.id) ? 0 : 1;
                        return ae - be;
                      });
                      return (
                        <div
                          key={`${src.line}-${src.email}`}
                          className="flex items-center justify-between gap-2 text-[11px]"
                        >
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span
                              className={`px-1.5 py-[0.5px] rounded-full text-[10px] font-bold shrink-0 ${
                                planItem.action === 'overwrite'
                                  ? 'bg-[#FFF4DF] text-[#B86812]'
                                  : planItem.action === 'skip'
                                    ? 'bg-[#F1F0FA] text-[#6C7290]'
                                    : 'bg-[#DEF6F0] text-[#0E7D67]'
                              }`}
                            >
                              {MATCH_REASON_BADGE[planItem.matchReason]}
                            </span>
                            <span className="px-1.5 py-[0.5px] rounded-full text-[10px] font-bold shrink-0 bg-[#EFEBFD] text-[#594AE0]">
                              {formatLoginModeBadge(src)}
                            </span>
                            <span className="font-mono text-[#5D627E] truncate">
                              {maskEmail(src.email)}
                            </span>
                          </div>
                          <select
                            value={currentVal}
                            onChange={(e) => {
                              const v = e.target.value;
                              setManualOverrides((prev) => ({ ...prev, [emailKey]: v }));
                            }}
                            className="px-2 py-0.5 rounded-lg bg-[#F4F3FB] text-[#1A1B2E] font-bold text-[10.5px] max-w-[168px] focus:outline-none shrink-0"
                          >
                            <option value="__auto__">
                              {planItem.action === 'overwrite'
                                ? `覆盖 ${planItem.accountName}`
                                : planItem.action === 'skip'
                                  ? `跳过 (${planItem.accountName})`
                                  : `新增 ${planItem.accountName}`}
                            </option>
                            {sortedAccounts.map((acc) => (
                              <option key={acc.id} value={acc.id}>
                                覆盖 {acc.name}
                                {expiredAccountIds.has(acc.id) ? ' (未登录)' : ''}
                              </option>
                            ))}
                            <option value="__new__">强制新增槽位</option>
                          </select>
                        </div>
                      );
                    })}
                    {previewPlan.length > 30 && (
                      <div className="text-[10.5px] text-[#7A809C]">
                        另有 {previewPlan.length - 30} 条待处理（可在粘贴行首加「Muse-05 | 」批量指定编号）
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="bg-white rounded-[20px] divide-y divide-black/[0.05] shadow-2xs">
                {!lockedTargetAccount && (
                  <>
                    <div className="px-4 py-2.5 flex items-center justify-between gap-3">
                      <span className="text-[#585b66] font-semibold">新增账号命名</span>
                      <div className="flex items-center gap-2">
                        <select
                          value={namingMode}
                          onChange={(e) => setNamingMode(e.target.value as 'sequence' | 'email')}
                          className="px-2.5 py-1 rounded-lg bg-[#F4F3FB] text-[#1A1B2E] font-semibold focus:outline-none"
                        >
                          <option value="sequence">优先补空号（如 {nextExampleName}）</option>
                          <option value="email">使用邮箱前缀</option>
                        </select>
                        {namingMode === 'sequence' && (
                          <input
                            value={prefix}
                            onChange={(e) => setPrefix(e.target.value)}
                            className="w-24 px-2.5 py-1 rounded-lg bg-[#F4F3FB] text-right font-semibold focus:outline-none"
                            placeholder="Muse-"
                          />
                        )}
                      </div>
                    </div>

                    <div className="px-4 py-2.5 flex items-center justify-between gap-3">
                      <span className="text-[#585b66] font-semibold">默认分组</span>
                      <input
                        value={groupName}
                        onChange={(e) => setGroupName(e.target.value)}
                        className="w-40 bg-transparent text-right font-semibold text-[#1A1B2E] focus:outline-none"
                      />
                    </div>

                    <div className="px-4 py-2.5 flex items-center justify-between gap-3">
                      <span className="text-[#585b66] font-semibold">新槽位网络与代理</span>
                      <div className="flex items-center gap-2">
                        <select
                          value={proxyMode}
                          onChange={(e) => setProxyMode(e.target.value as 'node' | 'system')}
                          className="px-2.5 py-1 rounded-lg bg-[#F4F3FB] text-[#1A1B2E] font-semibold focus:outline-none"
                        >
                          <option value="node" disabled={nodeCount === 0}>
                            自动分配节点池 ({nodeCount})
                          </option>
                          <option value="system">使用系统网络</option>
                        </select>
                        {proxyMode === 'node' && (
                          <input
                            value={nodeFilter}
                            onChange={(e) => setNodeFilter(e.target.value)}
                            placeholder="地区词(留空全池)"
                            className="w-32 px-2.5 py-1 rounded-lg bg-[#F4F3FB] text-right text-[12px] focus:outline-none"
                          />
                        )}
                      </div>
                    </div>

                    <div className="px-4 py-2.5 flex items-center justify-between gap-3">
                      <span className="text-[#585b66] font-semibold">并发登录数</span>
                      <div className="inline-flex rounded-full bg-[#EFEAE4] p-0.5 text-[11.5px]">
                        {([1, 2] as const).map((n) => (
                          <button
                            key={n}
                            type="button"
                            onClick={() => setConcurrency(n)}
                            className={`px-3 py-1 rounded-full font-bold transition ${
                              concurrency === n ? 'bg-[#1A1B2E] text-white' : 'text-[#585b66]'
                            }`}
                          >
                            {n} 并发
                          </button>
                        ))}
                      </div>
                    </div>

                    {expiredAccountIds.size > 0 && (
                      <label className="px-4 py-2.5 flex items-center justify-between cursor-pointer">
                        <span className="text-[#585b66] font-semibold">
                          自动顶替当前未登录 / 失效槽位（{expiredAccountIds.size} 个）
                        </span>
                        <input
                          type="checkbox"
                          className="project-switch"
                          checked={replaceExpiredSlots}
                          onChange={(e) => setReplaceExpiredSlots(e.target.checked)}
                        />
                      </label>
                    )}

                    {previewStats.healthySameEmail > 0 && (
                      <label className="px-4 py-2.5 flex items-center justify-between cursor-pointer">
                        <span className="text-[#585b66] font-semibold">
                          强制覆盖已正常登录的同邮箱槽位
                        </span>
                        <input
                          type="checkbox"
                          className="project-switch"
                          checked={overwriteHealthySameEmail}
                          onChange={(e) => setOverwriteHealthySameEmail(e.target.checked)}
                        />
                      </label>
                    )}

                    <label className="px-4 py-2.5 flex items-center justify-between cursor-pointer">
                      <span className="text-[#585b66] font-semibold">新增账号成功后自动加入全局账号池</span>
                      <input
                        type="checkbox"
                        className="project-switch"
                        checked={addToGlobalPool}
                        onChange={(e) => setAddToGlobalPool(e.target.checked)}
                      />
                    </label>
                  </>
                )}

                {(lockedTargetAccount || previewStats.overwrite > 0) && (
                  <label className="px-4 py-2.5 flex items-center justify-between cursor-pointer">
                    <div>
                      <span className="text-[#585b66] font-semibold">
                        原地换号时同步刷新浏览器指纹
                      </span>
                      <p className="text-[10.5px] text-[#8A8FA9]">
                        替换被封号时建议开启（彻底隔离指纹）；仅原号重新登录可关闭
                      </p>
                    </div>
                    <input
                      type="checkbox"
                      className="project-switch"
                      checked={regenerateFingerprintOnOverwrite}
                      onChange={(e) => setRegenerateFingerprintOnOverwrite(e.target.checked)}
                    />
                  </label>
                )}
              </div>
            </>
          ) : (
            <div className="space-y-3">
              {/* Live Summary Chips */}
              <div className="flex flex-wrap items-center gap-2 text-[11.5px] font-bold">
                <span className="px-2.5 py-1 rounded-full bg-[#DEF6F0] text-[#0E7D67] tabular-nums">
                  成功 {counts.ok}
                </span>
                {counts.running > 0 && (
                  <span className="px-2.5 py-1 rounded-full bg-[#EFEBFD] text-[#594AE0] tabular-nums">
                    进行中 {counts.running}
                  </span>
                )}
                {counts['needs-human'] > 0 && (
                  <span className="px-2.5 py-1 rounded-full bg-[#FFF4DF] text-[#B86812] tabular-nums">
                    需人工验证 {counts['needs-human']}
                  </span>
                )}
                {counts.failed > 0 && (
                  <span className="px-2.5 py-1 rounded-full bg-[#FFE6EE] text-[#C93352] tabular-nums">
                    失败 {counts.failed}
                  </span>
                )}
                {counts.skipped > 0 && (
                  <span className="px-2.5 py-1 rounded-full bg-[#F1F0FA] text-[#646A87] tabular-nums">
                    已正常登录跳过 {counts.skipped}
                  </span>
                )}
              </div>

              {rows.length > 0 && counts.skipped === rows.length && (
                <div className="px-3.5 py-2.5 rounded-2xl bg-[#F4F3FB] text-[#535875] text-[12px] font-medium">
                  清单内所有邮箱对应的槽位当前均已正常登录。如需原地重登，请返回勾选「强制覆盖已正常登录的同邮箱槽位」。
                </div>
              )}

              {/* Rows List */}
              <div className="space-y-2 max-h-[44vh] overflow-y-auto pr-1">
                {rows.map((row) => (
                  <div
                    key={row.id}
                    className="rounded-2xl bg-white px-3.5 py-2.5 border border-[#6E5FF2]/10 flex items-center justify-between gap-3"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      {row.state === 'running' ? (
                        <Loader2 className="w-4 h-4 text-[#6E5FF2] animate-spin shrink-0" />
                      ) : row.state === 'ok' ? (
                        <CheckCircle2 className="w-4 h-4 text-[#179E84] shrink-0" />
                      ) : row.state === 'needs-human' ? (
                        <ShieldAlert className="w-4 h-4 text-[#E5932A] shrink-0" />
                      ) : row.state === 'failed' ? (
                        <XCircle className="w-4 h-4 text-[#EC5278] shrink-0" />
                      ) : (
                        <Circle className="w-4 h-4 text-[#B0B5CA] shrink-0" />
                      )}

                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-extrabold text-[#1A1B2E]">{row.accountName}</span>
                          <span
                            className={`px-1.5 py-[0.5px] rounded-full text-[10px] font-bold shrink-0 ${
                              row.action === 'overwrite'
                                ? 'bg-[#FFF4DF] text-[#B86812]'
                                : row.action === 'skip'
                                  ? 'bg-[#F1F0FA] text-[#6C7290]'
                                  : 'bg-[#DEF6F0] text-[#0E7D67]'
                            }`}
                          >
                            {MATCH_REASON_BADGE[row.matchReason]}
                          </span>
                          <span className="font-mono text-[11px] text-[#6C7290] truncate">
                            {maskEmail(row.email)}
                          </span>
                          {row.attempts > 1 && (
                            <span className="text-[10px] font-bold text-[#8A8FA9]">
                              第 {row.attempts} 次尝试
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-[#646A87] truncate mt-0.5">
                          {row.state === 'waiting'
                            ? '排队等待中...'
                            : row.state === 'skipped'
                              ? '对应槽位已正常登录，自动跳过'
                              : row.state === 'ok'
                                ? row.action === 'overwrite'
                                  ? '已原地覆盖登录，自动解除冷却并刷新周额度'
                                  : '已完成邮箱验证登录并加入工作台'
                                : row.state === 'running'
                                  ? row.retrying
                                    ? `第 ${row.attempts} 次尝试未成功（${row.errorDetail || (row.reason ? OTP_FAILURE_LABELS[row.reason] : '暂时异常')}），正在等待自动重试...`
                                    : row.phase
                                      ? PHASE_LABELS[row.phase]
                                      : '正在自动登录...'
                                  : row.errorDetail ||
                                    (row.reason ? OTP_FAILURE_LABELS[row.reason] : '登录未完成')}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {row.state === 'needs-human' && row.accountId && (
                        <button
                          type="button"
                          onClick={() => void window.museApi.showOtpAutoLoginWindow(row.accountId!)}
                          className="px-3 py-1 rounded-full bg-[#FFF4DF] hover:bg-[#FCE6BE] text-[#B86812] text-[11.5px] font-bold inline-flex items-center gap-1 transition"
                        >
                          <ExternalLink className="w-3 h-3" />
                          打开窗口验证
                        </button>
                      )}
                      {(row.state === 'failed' || row.state === 'cancelled') && !running && (
                        <button
                          type="button"
                          onClick={() => void retryFailed(row.id)}
                          className="px-2.5 py-1 rounded-full bg-[#F1F0FF] hover:bg-[#E4E1FD] text-[#4C3CC8] text-[11px] font-bold inline-flex items-center gap-1"
                        >
                          <RotateCcw className="w-3 h-3" />
                          重试
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-4 border-t border-black/[0.06] flex items-center justify-between gap-2 bg-white/75 shrink-0">
          {rows.length === 0 ? (
            <>
              <span className="text-[11px] text-[#7A809C]">
                覆盖失败绝不删原槽位；遇 Meta 人机验证会暂停等你手动通过。
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleRequestClose}
                  className="btn-oat-pill px-4 py-2 rounded-full font-semibold"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={activeItems.length === 0 || (!lockedTargetAccount && actionableCount === 0)}
                  onClick={() => void startBatch()}
                  className="btn-iris-pill px-5 py-2 rounded-full font-bold disabled:opacity-40"
                >
                  {lockedTargetAccount
                    ? `开始原地覆盖 ${lockedTargetAccount.name}`
                    : `开始执行 (${actionableCount})`}
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="flex items-center gap-2">
                {!hasBusyRows && (
                  <button
                    type="button"
                    onClick={() => {
                      rowsRef.current = [];
                      setRows([]);
                    }}
                    className="btn-oat-pill px-3.5 py-1.5 rounded-full text-[12px] font-semibold"
                  >
                    返回编辑清单
                  </button>
                )}
                {!running && (counts.failed > 0 || counts.cancelled > 0) && (
                  <button
                    type="button"
                    onClick={() => void retryFailed()}
                    className="px-3.5 py-1.5 rounded-full bg-[#F1F0FF] hover:bg-[#E4E1FD] text-[#4C3CC8] text-[12px] font-bold inline-flex items-center gap-1"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    重试失败项
                  </button>
                )}
              </div>
              <div className="flex items-center gap-2">
                {hasBusyRows && (
                  <button
                    type="button"
                    onClick={handleCancelAll}
                    className="px-4 py-2 rounded-full bg-[#FFE6EE] hover:bg-[#FBD4E0] text-[#C93352] font-bold"
                  >
                    全部取消
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleRequestClose}
                  className="btn-ink-pill px-5 py-2 rounded-full font-bold"
                >
                  {hasBusyRows ? '后台取消并关闭' : '完成'}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
