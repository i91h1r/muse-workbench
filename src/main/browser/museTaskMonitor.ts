import type { AccountMuseTaskState } from '../../shared/types';
import { museLimitKind, limitLabels, type MuseLimitKind, type PublicUpload } from '../../shared/collaboration';
import { buildPublicUploadScript } from './museApproval';

export interface MusePageProbeSnapshot {
  url: string;
  isMusePage: boolean;
  isWorking: boolean;
  isExplicitIdle: boolean;
  isPaused?: boolean;
  approval?: PublicUpload;
  isError?: boolean;
  limitKind?: MuseLimitKind;
  errorLabel?: string | null;
  /** 对话流内当前未解除的原生额度上限升级卡片数量（如「1週間の動画生成上限に達しました」+ アップグレード） */
  quotaBannerCount?: number;
  quotaBannerText?: string | null;
  /** 从当前已登录的 muse.ai 页面探测到的账号邮箱（自动回填账号池展示） */
  detectedEmail?: string | null;
  /** 用户正在 muse.ai 登录页输入的邮箱（登录成功后自动落库） */
  pendingLoginEmail?: string | null;
  statusLabel: string | null;
  mediaCount: number;
  videoCount: number;
}

export interface MuseTaskCompletedEvent {
  accountId: string;
  tabId: string;
  shouldNotify: boolean;
  summary: string;
  newVideoCount: number;
  completedAt: string;
}

export interface MuseIngestResult {
  changed: boolean;
  completedEvent: MuseTaskCompletedEvent | null;
}

interface InternalTabTrack {
  lastUrl: string;
  sawWorking: boolean;
  isPaused: boolean;
  isError: boolean;
  idleStreak: number;
  baselineVideoCount: number;
  baselineMediaCount: number;
  lastWorkingLabel: string | null;
  lastPausedLabel: string | null;
  lastErrorLabel: string | null;
}

interface InternalAccountTrack {
  tabs: Map<string, InternalTabTrack>;
  unreadCompletedCount: number;
  lastCompletedAt: string | null;
  lastCompletedSummary: string | null;
  state: AccountMuseTaskState;
}

export function isMuseMonitorableUrl(rawUrl: string): boolean {
  if (!rawUrl || !rawUrl.startsWith('http')) return false;
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === 'muse.ai' || host.endsWith('.muse.ai');
  } catch {
    return false;
  }
}

export function formatMuseErrorStatusLabel(raw: string | null | undefined): string {
  const s = (raw || '').trim();
  if (!s) return '页面异常';
  const lower = s.toLowerCase();
  const kind = museLimitKind(s);
  if (kind) return limitLabels[kind];
  if (
    lower.includes('disconnect') ||
    lower.includes('offline') ||
    lower.includes('connection lost') ||
    lower.includes('unable to connect') ||
    lower.includes('network') ||
    lower.includes('timeout') ||
    s.includes('断开') ||
    s.includes('网络') ||
    s.includes('超时') ||
    /連線中斷|已中斷|已斷線|無法連線|網路|逾時|接続切れ|接続が切れ|接続でき|ネットワーク|연결 끊김|오프라인|네트워크|verbindung getrennt|hors ligne|déconnecté|sin conexión|desconectado|disconnesso|нет соединения|отключено/i.test(s)
  ) {
    return '连接已断开';
  }
  if (/[频頻]繁/.test(s) || s.includes('限流')) {
    return '请求受限';
  }
  if (lower.includes('fail') || lower.includes('error') || lower.includes('something went wrong') || s.includes('失败') || s.includes('报错') || s.includes('错误') || /エラー|失敗|錯誤|실패|오류|fehler|erreur|falló|falha|errore|ошибка/i.test(s)) {
    return '生成失败';
  }
  return s.length > 16 ? `${s.slice(0, 16)}…` : s;
}

export function formatMusePausedStatusLabel(raw: string | null | undefined): string {
  if (raw === '待你授权 · 公开链接') return raw;
  const s = (raw || '').trim();
  if (!s) return '任务已暂停';
  const lower = s.toLowerCase();
  if (
    lower.includes('approval') ||
    lower.includes('permission') ||
    /授权|授權|承認が必要|要承認|許可が必要|許可待ち|승인 필요|승인 대기|허가 필요|genehmigung|erlaubnis|autorisation|aprobación|aprovação|approvazione|разрешение/i.test(s)
  ) {
    return '待你授权';
  }
  if (lower.includes('waiting') || lower.includes('confirm') || s.includes('等待') || /确认|確認|承認待ち|確認待ち|대기|warten|en attente|esperando|aguardando|in attesa|ожидание/i.test(s)) {
    return '等待确认中';
  }
  return '任务已暂停';
}

export function formatMuseWorkStatusLabel(raw: string | null | undefined): string {
  const s = (raw || '').trim();
  if (!s) return 'Muse 工作中';
  const lower = s.toLowerCase();
  if (lower.includes('preparing') || /准备|準備|준비|vorbereit|préparation|preparando|подготовка/i.test(s)) {
    return lower.includes('video') || /视频|影片|動画|비디오|vidéo|vídeo|видео/i.test(s)
      ? '准备视频项目中'
      : '准备项目中';
  }
  if (lower.includes('render') || /渲染|レンダリング|렌더링|rendu|renderizando|рендеринг/i.test(s)) return '视频渲染中';
  if (lower.includes('generat') || /生成|產生|作成中|생성|generier|génération|generando|gerando|generazione|генерация/i.test(s)) return '内容生成中';
  if (lower.includes('think') || /思考|考え中|생각|nachdenken|réflexion|pensando|думает/i.test(s)) return '深度思考中';
  if (lower.includes('analyz') || /分析|분석|analys|analizando|анализ/i.test(s)) return '素材分析中';
  if (lower.includes('upload') || /上[传傳]|アップロード|업로드|hochladen|téléversement|subiendo|enviando|caricamento|загрузка/i.test(s)) return '资源上传中';
  if (lower.includes('edit') || lower.includes('compos') || /剪[辑輯]|編集|편집|bearbeit|édition|editando|редактирование/i.test(s)) return '画面合成中';
  if (lower.includes('work') || lower.includes('process') || /处理|處理|処理|作業|工作|작업|처리|verarbeit|traitement|procesando|processando|elaborazione|обработка/i.test(s)) {
    return '任务处理中';
  }
  return s.length > 18 ? `${s.slice(0, 18)}…` : s;
}

/**
 * 注入到 muse.ai 页面的纯只读状态探测脚本：
 * - 不修改任何 DOM、不发网络请求、不影响指纹
 * - 兼容页面已开启实时翻译（优先同时读取 pageTranslator 保存在 textMap 中的英文原文与可见文案）
 */
export function buildMuseTaskProbeScript(): string {
  return `(() => {
    try {
      const href = String(location.href || '');
      const host = String(location.hostname || '').toLowerCase();
      const isMusePage = host === 'muse.ai' || host.endsWith('.muse.ai');
      if (!isMusePage) {
        return {
          url: href,
          isMusePage: false,
          isWorking: false,
          isExplicitIdle: false,
          statusLabel: null,
          mediaCount: 0,
          videoCount: 0,
        };
      }

      const upload = ${buildPublicUploadScript()};
      if (upload) return {
        url: href, isMusePage, isWorking: false, isExplicitIdle: false, isPaused: true,
        statusLabel: '待你授权 · 公开链接', mediaCount: 0, videoCount: 0, approval: upload.approval,
      };
      const txCtrl = globalThis[Symbol.for('__muse_tr_ctrl__')];
      const readRawAndVisible = (el) => {
        if (!el) return '';
        const visible = (el.innerText || el.textContent || '').trim();
        let orig = '';
        try {
          if (txCtrl && txCtrl.textMap) {
            const parts = [];
            const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
            let n = walker.nextNode();
            while (n) {
              const rec = txCtrl.textMap.get(n);
              const t = rec && rec.translated === n.nodeValue && rec.orig ? rec.orig : n.nodeValue || '';
              if (t.trim()) parts.push(t.trim());
              n = walker.nextNode();
            }
            orig = parts.join(' ').trim();
          }
        } catch {}
        return orig && orig !== visible ? orig + ' | ' + visible : visible;
      };

      const isVisible = (el) => {
        if (!el || el.nodeType !== 1) return false;
        try {
          if (typeof el.checkVisibility === 'function' && !el.checkVisibility()) return false;
          const st = getComputedStyle(el);
          if (!st || st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        } catch {
          return false;
        }
      };

      const WORKING_RE = /\\b(preparing|generating|rendering|working|thinking|creating|processing|analyzing|building|composing|editing|exporting|running|planning|searching|queued|starting|scripting|animating|storyboarding|executing)\\b|正在准备|正在準備|准备视频|準備影片|生成中|正在生成|正在產生|產生中|正在处理|正在處理|正在編輯|正在编辑|渲染中|正在渲染|思考中|处理中|處理中|工作中|规划中|規劃中|排[队隊]中|[执執]行中|正在上[传傳]|上[传傳]中|[编編][辑輯]中|合成中|動画プロジェクト|作成中|準備中|レンダリング|処理中|作業中|分析中|アップロード中|編集中|キュー待ち|生成しています|생성 중|작업 중|처리 중|준비 중|렌더링|분석 중|wird erstellt|generiert|arbeitet|verarbeitet|en cours|génération|traitement|generando|procesando|trabajando|gerando|processando|generazione|elaborazione|генерация|обработка/i;
      const IDLE_RE = /^(connected|ready|online|idle|done|completed|已连接|已連線|已連接|在线|線上|就绪|就緒|完成|已完成|生成完成|生成完畢|接続済み|リンク済み|待機中|待机中?|完了|生成完了|準備完了|연결됨|준비됨|온라인|대기 중|완료|verbunden|bereit|fertig|connecté|prêt|terminé|conectado|listo|completado|pronto|concluído|connesso|pronto|completato|подключено|готово)$/i;
      const PAUSED_RE = /\\b(paused|waiting for (?:your )?(?:input|confirmation|approval)|awaiting (?:confirmation|approval)|needs? (?:your )?(?:input|approval)|approval (?:required|needed)|permission required)\\b|已[暂暫]停|[暂暫]停中|需要授[权權]|待授[权權]|等待批准|等待認可|等待确认|等待確認|等待授[权權]|等待回复|等待回覆|一時停止|確認待ち|承認待ち|承認が必要です|要承認|許可が必要|入力待ち|일시 중지|승인 필요|승인 대기|확인 대기|허가 필요|pausiert|genehmigung erforderlich|erlaubnis erforderlich|en pause|autorisation requise|approbation requise|en pausa|aprobación requerida|se requiere aprobación|em pausa|aprovação necessária|in pausa|approvazione richiesta|приостановлено|требуется (?:разрешение|подтверждение)/i;
      const classify = ${museLimitKind.toString()};
      const ERROR_RE = /\\b(disconnected|connection lost|generation failed|failed to generate|something went wrong|unable to connect)\\b|连接断开|已断开|連線中斷|已中斷|已斷線|無法連線|生成失[败敗]|[请請]求失[败敗]|网络错误|網路錯誤|エラー|接続が切れ|接続できません|生成に失敗|연결 끊김|생성에 실패|오류가 발생|verbindung getrennt|fehlgeschlagen|etwas ist schiefgelaufen|déconnecté|échec de la génération|quelque chose s['’]est mal passé|desconectado|error al generar|algo salió mal|falha ao gerar|algo deu errado|disconnesso|generazione non riuscita|отключено|ошибка генерации/i;

      let isWorking = false;
      let isExplicitIdle = false;
      let isPaused = false;
      let isError = false;
      let errorLabel = null;
      let statusLabel = null;
      let quotaBannerCount = 0;
      let quotaBannerText = null;

      // 1. 优先读取右侧 Muse 侧栏头像下方状态行（如 "Preparing video project" <-> "Connected"）
      const candidates = document.querySelectorAll('h1, h2, h3, div, span, p');
      for (let i = 0; i < candidates.length; i++) {
        const el = candidates[i];
        if (!isVisible(el)) continue;
        const txt = (el.textContent || '').trim();
        if (txt !== 'Muse' && !(txCtrl && txt.length < 15 && readRawAndVisible(el).startsWith('Muse | '))) continue;
        const rect = el.getBoundingClientRect();
        // Muse 右侧信息栏通常在页面右侧且字号大于普通小标签
        if (rect.left < window.innerWidth * 0.45) continue;

        const scope = el.parentElement?.parentElement || el.parentElement;
        if (!scope) continue;
        const headingCenterX = (rect.left + rect.right) / 2;
        const siblings = scope.querySelectorAll('div, span, p');
        for (let j = 0; j < siblings.length; j++) {
          const sib = siblings[j];
          if (sib === el || !isVisible(sib)) continue;
          const sr = sib.getBoundingClientRect();
          if (sr.top < rect.bottom - 4 || sr.top > rect.bottom + 72 || sr.height > 52) continue;
          const sibCenterX = (sr.left + sr.right) / 2;
          if (Math.abs(sibCenterX - headingCenterX) > 180) continue;
          const combined = readRawAndVisible(sib);
          const firstSeg = combined.split(' | ')[0].trim();
          if (!firstSeg || firstSeg.length > 80 || firstSeg === 'Muse') continue;
          if (classify(combined) || ERROR_RE.test(combined)) {
            isError = true;
            errorLabel = classify(combined) ? combined : firstSeg;
            break;
          }
          if (PAUSED_RE.test(combined)) {
            isPaused = true;
            statusLabel = firstSeg;
            break;
          }
          if (IDLE_RE.test(firstSeg) || IDLE_RE.test((sib.textContent || '').trim())) {
            isExplicitIdle = true;
            statusLabel = firstSeg;
            break;
          }
          if (WORKING_RE.test(combined)) {
            isWorking = true;
            statusLabel = firstSeg;
            break;
          }
        }
        if (isWorking || isExplicitIdle || isPaused || isError) break;
      }

      // 1b. 仅检查显式 ARIA alert/status 报错横幅，避免误把普通聊天文案里的“error”当成报错
      if (!isError) {
        const alerts = document.querySelectorAll('[role="alert"],[data-status="error"],[role="alertdialog"],[role="dialog"],[aria-modal="true"]');
        for (let i = 0; i < alerts.length; i++) {
          const el = alerts[i];
          if (!isVisible(el)) continue;
          const combined = readRawAndVisible(el);
          if (!combined || combined.length > 180 && !classify(combined)) continue;
          if (classify(combined) || ERROR_RE.test(combined)) {
            isError = true;
            errorLabel = classify(combined) ? combined : combined.split(' | ')[0].trim();
            break;
          }
        }
      }

      // 1c. 检查对话流内 Muse 原生「视频/周额度上限 + 升级按钮」系统卡片（跨英/日/繁/简），
      // 以及实际 muse.ai 助手气泡（.hatch-agent-bubble-bg / .hatch-chat-groupable-bubble 等）中的明确视频周限额提示；
      // 仅匹配其后尚未出现新视频成品的有效提示，避免被多天前的历史提示误触发。
      {
        const UPGRADE_BTN_RE = /^(?:upgrade(?:\s+now|\s+plan)?|アップグレード|今すぐアップグレード|立即升级|升级(?:套餐|会员)?|升級(?:方案|會員)?)$/i;
        const VIDEO_QUOTA_SPECIFIC_RE = /video_daily_budget_exhausted|(?:video(?:\s+generation)?\s+limit|limit\s+of\s+videos?)\s+(?:for\s+the\s+(?:past|last|rolling)\s+7\s+days?|has\s+been\s+reached|reached|exceeded)|1週間の動画(?:生成)?上限|動画(?:生成)?上限に達し|動画生成は予算超過|(?:过去|過去|最近|近|滚动|滾動|本周|本週|每周|每週)\s*7\s*[天日].{0,10}(?:上限|视[频頻]|影片)|(?:视[频頻]|影片).{0,12}(?:周[额額]度|上限).{0,10}(?:用完|用尽|用盡|不足|没恢复|沒恢復|尚未恢复|尚未恢復|已[达達]|[达達]到|超[过過]|超出)|(?:视[频頻]|影片)[额額]度.{0,12}(?:上限|已[达達]|用完|用尽|用盡|不足|没恢复|沒恢復)/i;
        const chatScope =
          Array.from(
            document.querySelectorAll(
              '[aria-label="チャットメッセージ"],[aria-label="Chat messages" i],[aria-label="聊天消息"],[aria-label="聊天訊息"],[aria-label="チャットスレッド"],[aria-label="Chat thread" i],[aria-label="聊天会话"],[aria-label="聊天對話"],main,[role="main"]',
            ),
          ).find(isVisible) || document.body;
        const allVideos = Array.from(
          chatScope.querySelectorAll(
            'video,[data-hatch-video-wrapper],[data-testid^="hatch-chat-attachment-presentation-video"]',
          ),
        ).filter(isVisible);

        const ctaEls = chatScope.querySelectorAll('button, a, [role="button"]');
        const seenCards = new Set();
        let lastQuotaEl = null;
        for (let i = 0; i < ctaEls.length; i++) {
          const btn = ctaEls[i];
          if (!isVisible(btn)) continue;
          if (btn.closest('header, nav, aside')) continue;
          const btnRect = btn.getBoundingClientRect();
          if (btnRect.left > window.innerWidth * 0.78) continue;
          const btnRaw = readRawAndVisible(btn);
          const btnSegs = btnRaw.split(' | ').map((x) => x.trim()).filter(Boolean);
          if (!btnSegs.some((seg) => UPGRADE_BTN_RE.test(seg))) continue;

          let card = btn.parentElement;
          let matchedText = null;
          for (let depth = 0; depth < 5 && card && card !== document.body && card !== document.documentElement; depth++) {
            const cr = card.getBoundingClientRect();
            if (cr.height > 420 || cr.width > window.innerWidth * 0.85) break;
            const txt = readRawAndVisible(card);
            if (txt && txt.length <= 600 && classify(txt) === 'quota') {
              matchedText = txt;
              break;
            }
            card = card.parentElement;
          }
          if (!matchedText || !card || seenCards.has(card)) continue;
          seenCards.add(card);
          const hasNewerVideo = allVideos.some((v) => Boolean(card.compareDocumentPosition(v) & Node.DOCUMENT_POSITION_FOLLOWING));
          if (hasNewerVideo) continue;
          quotaBannerCount += 1;
          quotaBannerText = matchedText;
          lastQuotaEl = card;
        }

        const bubbleSel =
          '[class*="hatch-agent-bubble-bg"],[class*="hatch-chat-groupable-bubble"],[data-message-author-role="assistant"],[data-role="assistant"],[data-author="assistant"],[data-testid="assistant-message"],[data-message-id],.assistant-message';
        const userSel =
          '[class*="chat-user-bubble"],[data-message-author-role="user"],[data-role="user"],[data-author="user"],[data-testid="user-message"],.user-message';

        // 若未找到升级按钮卡片（例如升级卡已被滚出虚拟列表，或付费账号仅文本回复），
        // 优先扫描 muse.ai 助手消息气泡，若页面改版无匹配类名则回退到对话容器内的叶子文本块
        if (quotaBannerCount === 0) {
          const scanBlocks = (nodes) => {
            for (let i = 0; i < nodes.length; i++) {
              const el = nodes[i];
              if (!isVisible(el) || el.closest('header, nav, aside, form')) continue;
              if (el.matches(userSel) || el.closest(userSel)) continue;
              const r = el.getBoundingClientRect();
              if (r.height > 760 || r.width > window.innerWidth * 0.85 || r.left > window.innerWidth * 0.78) continue;
              const txt = readRawAndVisible(el);
              if (!txt || txt.length > 900) continue;
              if (!VIDEO_QUOTA_SPECIFIC_RE.test(txt) || classify(txt) !== 'quota') continue;
              const hasMatchingChild = Array.from(el.querySelectorAll('p, div')).some((ch) => {
                if (!isVisible(ch)) return false;
                const ct = readRawAndVisible(ch);
                return Boolean(ct && ct.length <= 900 && VIDEO_QUOTA_SPECIFIC_RE.test(ct) && classify(ct) === 'quota');
              });
              if (hasMatchingChild) continue;
              const hasNewerVideo = allVideos.some((v) => Boolean(el.compareDocumentPosition(v) & Node.DOCUMENT_POSITION_FOLLOWING));
              if (hasNewerVideo) continue;
              quotaBannerCount += 1;
              quotaBannerText = txt;
              lastQuotaEl = el;
            }
          };
          scanBlocks(chatScope.querySelectorAll(bubbleSel));
          if (quotaBannerCount === 0) {
            scanBlocks(chatScope.querySelectorAll('p, div'));
          }
        }

        // 若已检测到额度受限卡片/提示，顺带收集其后最新的助手回复气泡（例如用户追问“什么时候恢复？”后
        // Muse 给出的预计恢复日期），供 parseQuotaRetryAtFromText 自动解析恢复时间
        if (quotaBannerCount > 0 && lastQuotaEl) {
          const followups = [];
          const bubbles = chatScope.querySelectorAll(bubbleSel);
          for (let i = 0; i < bubbles.length; i++) {
            const b = bubbles[i];
            if (!isVisible(b) || b === lastQuotaEl || b.contains(lastQuotaEl) || lastQuotaEl.contains(b)) continue;
            if (b.closest('header, nav, aside, form') || b.matches(userSel) || b.closest(userSel)) continue;
            if (!(lastQuotaEl.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
            const br = b.getBoundingClientRect();
            if (br.left > window.innerWidth * 0.78 || br.width > window.innerWidth * 0.85) continue;
            const bt = readRawAndVisible(b);
            if (!bt || bt.length > 1400) continue;
            if (!followups.some((prev) => prev.includes(bt))) {
              followups.push(bt);
            }
          }
          if (followups.length > 0) {
            const tail = followups.slice(-2).join('\\n').slice(0, 1200);
            quotaBannerText = quotaBannerText ? quotaBannerText + '\\n' + tail : tail;
          }
        }
      }

      // 2. 补充检查聊天底部是否出现可见的“停止生成”按钮（Stop / Cancel）
      if (!isWorking) {
        const buttons = document.querySelectorAll('button');
        for (let i = 0; i < buttons.length; i++) {
          const btn = buttons[i];
          if (!isVisible(btn)) continue;
          const br = btn.getBoundingClientRect();
          if (br.top < window.innerHeight * 0.55) continue;
          const aria = (btn.getAttribute('aria-label') || '').trim();
          const title = (btn.getAttribute('title') || '').trim();
          const label = readRawAndVisible(btn);
          const merged = (aria + ' ' + title + ' ' + label).trim();
          if (/stop\\s+recording|停止录音|停止錄音|録音を停止/i.test(merged)) continue;
          const ariaTitleMatch = /\\b(stop|cancel|abort)\\b|停止|中止/i.test(aria + ' ' + title);
          const textMatch = /\\b(stop generating|stop response|cancel generation|abort)\\b|停止生成|停止產生|中止生成|生成を停止|応答を停止|生成を中止/i.test(label);
          if (ariaTitleMatch || textMatch) {
            isWorking = true;
            statusLabel = statusLabel || 'Generating';
            break;
          }
        }
      }

      // 3. 统计当前对话区已渲染的可见视频与大幅成品图数量
      let videoCount = 0;
      const videos = document.querySelectorAll('video');
      for (let i = 0; i < videos.length; i++) {
        if (isVisible(videos[i])) videoCount++;
      }

      let mediaCount = videoCount;
      const imgs = document.querySelectorAll('img');
      for (let i = 0; i < imgs.length; i++) {
        const img = imgs[i];
        if (!isVisible(img)) continue;
        const r = img.getBoundingClientRect();
        // 排除小头像/小图标，仅统计对话成片区较大尺寸图片
        if (r.width >= 160 && r.height >= 120 && r.left < window.innerWidth * 0.72) {
          mediaCount++;
        }
      }

      // 4. 自动识别当前已登录 muse.ai 页面的账户邮箱，或在登录页暂存用户输入的邮箱待登录完成后落库
      let detectedEmail = null;
      let pendingLoginEmail = null;
      const isLoginPath = /^\\/(?:login|sign-in|signin|oidc\\/logged-out|auth)\\b/i.test(String(location.pathname || ''));
      const EMAIL_RE = /^[a-z0-9._%+-]{1,64}@[a-z0-9.-]{2,190}\\.[a-z]{2,24}$/i;
      const BAD_DOMAINS = /(?:^|\\.)(?:muse\\.ai|meta\\.com|facebook\\.com|instagram\\.com|example\\.(?:com|org|net)|sentry\\.io|vercel\\.com|cloudflare\\.com|w3\\.org|schema\\.org|nextjs\\.org|localhost)$/i;
      const BAD_LOCAL = /^(?:no-?reply|do-not-reply|support|privacy|security|legal|abuse|help|admin|press|media|hello|contact|info|team|feedback|billing|mailer|postmaster|webmaster)(?:$|[.+_-])/i;
      const acceptEmail = (raw) => {
        const e = String(raw || '').trim().toLowerCase();
        if (!e || e.length > 120 || !EMAIL_RE.test(e)) return null;
        const at = e.indexOf('@');
        if (at <= 0) return null;
        if (BAD_LOCAL.test(e.slice(0, at)) || BAD_DOMAINS.test(e.slice(at + 1))) return null;
        return e;
      };
      if (isLoginPath) {
        const inputs = document.querySelectorAll('input[autocomplete~="username"], input[type="email"], input[name*="email" i]');
        for (let i = 0; i < inputs.length && !pendingLoginEmail; i++) {
          const inp = inputs[i];
          if (!isVisible(inp)) continue;
          const ok = acceptEmail(inp.value);
          if (ok) pendingLoginEmail = ok;
        }
      } else {
        try {
          const nf = globalThis.__next_f;
          if (Array.isArray(nf)) {
            const keyRe = /"(?:viewerEmail|primaryEmail|userEmail|accountEmail|loginEmail|emailAddress|email_address|email)"\\s*:\\s*"([^"\\\\\\s]{5,120})"/gi;
            for (let i = 0; i < nf.length && !detectedEmail; i++) {
              const entry = nf[i];
              const chunk = Array.isArray(entry) && typeof entry[1] === 'string' ? entry[1] : '';
              if (!chunk || !chunk.includes('@')) continue;
              keyRe.lastIndex = 0;
              let m;
              while ((m = keyRe.exec(chunk)) !== null) {
                const ok = acceptEmail(m[1]);
                if (ok) { detectedEmail = ok; break; }
              }
            }
          }
        } catch {}
        if (!detectedEmail) {
          const scopeSel = /^\\/(?:settings|account|profile)/i.test(String(location.pathname || ''))
            ? 'main, [role="main"], [role="dialog"], [role="menu"], [data-radix-popper-content-wrapper], aside, nav'
            : '[role="dialog"], [role="menu"], [data-radix-popper-content-wrapper], aside, nav, header';
          const chatExcludeSel = '[class*="hatch-agent-bubble"],[class*="chat-user-bubble"],[data-message-id],[data-message-author-role],textarea,pre,code';
          const scopes = document.querySelectorAll(scopeSel);
          for (let s = 0; s < scopes.length && !detectedEmail; s++) {
            const sc = scopes[s];
            if (!isVisible(sc)) continue;
            const els = sc.querySelectorAll('span, p, div, a, button, dd, td');
            for (let i = 0; i < els.length && !detectedEmail; i++) {
              const el = els[i];
              if (el.children.length > 0 || !isVisible(el)) continue;
              if (el.closest(chatExcludeSel)) continue;
              const t = (el.textContent || '').trim();
              if (!t || t.length > 100 || !t.includes('@') || /\\s/.test(t)) continue;
              const ok = acceptEmail(t);
              if (ok) detectedEmail = ok;
            }
          }
        }
      }

      return {
        url: href,
        isMusePage: true,
        isWorking,
        isExplicitIdle,
        isPaused,
        isError,
        limitKind: errorLabel ? classify(errorLabel) : undefined,
        errorLabel,
        quotaBannerCount,
        quotaBannerText,
        detectedEmail,
        pendingLoginEmail,
        statusLabel,
        mediaCount,
        videoCount,
      };
    } catch {
      return {
        url: String(location.href || ''),
        isMusePage: false,
        isWorking: false,
        isExplicitIdle: false,
        isPaused: false,
        isError: false,
        errorLabel: null,
        quotaBannerCount: 0,
        quotaBannerText: null,
        statusLabel: null,
        mediaCount: 0,
        videoCount: 0,
      };
    }
  })()`;
}

/**
 * 纯函数式防抖任务状态机：
 * - 首次加载或切换聊天 URL 时建立基线，绝不把历史成片误报为刚完成
 * - 从 working 转回空闲需满足「出现新成片立即触发」或「连续 2 次明确空闲 / 3 次非工作态」防抖
 * - 当用户当前正盯着该账号窗口时静默完成（不加未读角标、不弹系统通知）
 */
export class MuseTaskTracker {
  private readonly tracks = new Map<string, InternalAccountTrack>();

  private recomputeAccountState(account: InternalAccountTrack, nowIso: string): boolean {
    let errorLabel: string | null = null;
    let workingLabel: string | null = null;
    let pausedLabel: string | null = null;
    for (const tab of account.tabs.values()) {
      if (tab.isError && !errorLabel) {
        errorLabel = tab.lastErrorLabel || '页面异常';
      }
      if (tab.sawWorking && !workingLabel) {
        workingLabel = tab.lastWorkingLabel || 'Muse 工作中';
      }
      if (tab.isPaused && (!pausedLabel || tab.lastPausedLabel === '待你授权 · 公开链接')) {
        pausedLabel = tab.lastPausedLabel || '任务已暂停';
      }
    }

    let nextPhase: AccountMuseTaskState['phase'] = 'idle';
    let nextStatusText: string | null = null;
    if (errorLabel) {
      nextPhase = 'error';
      nextStatusText = errorLabel;
    } else if (pausedLabel === '待你授权 · 公开链接') {
      nextPhase = 'paused';
      nextStatusText = pausedLabel;
    } else if (workingLabel) {
      nextPhase = 'working';
      nextStatusText = workingLabel;
    } else if (account.unreadCompletedCount > 0) {
      nextPhase = 'completed';
      nextStatusText = account.lastCompletedSummary;
    } else if (pausedLabel) {
      nextPhase = 'paused';
      nextStatusText = pausedLabel;
    }

    const prev = account.state;
    const changed =
      prev.phase !== nextPhase ||
      prev.statusText !== nextStatusText ||
      prev.unreadCompletedCount !== account.unreadCompletedCount ||
      prev.lastCompletedAt !== account.lastCompletedAt;

    if (changed) {
      account.state = {
        phase: nextPhase,
        statusText: nextStatusText,
        unreadCompletedCount: account.unreadCompletedCount,
        lastCompletedAt: account.lastCompletedAt,
        updatedAt: nowIso,
      };
    }
    return changed;
  }

  ingest(
    accountId: string,
    snapshot: MusePageProbeSnapshot,
    options: { isViewedNow: boolean; tabId?: string; nowIso?: string },
  ): MuseIngestResult {
    const nowIso = options.nowIso ?? new Date().toISOString();
    const tabId = options.tabId ?? '__default__';
    if (!snapshot.isMusePage) {
      return { changed: false, completedEvent: null };
    }

    let account = this.tracks.get(accountId);
    if (!account) {
      account = {
        tabs: new Map<string, InternalTabTrack>(),
        unreadCompletedCount: 0,
        lastCompletedAt: null,
        lastCompletedSummary: null,
        state: {
          phase: 'idle',
          statusText: null,
          unreadCompletedCount: 0,
          lastCompletedAt: null,
          updatedAt: nowIso,
        },
      };
      this.tracks.set(accountId, account);
    }

    let tab = account.tabs.get(tabId);
    if (!tab) {
      tab = {
        lastUrl: snapshot.url,
        sawWorking: snapshot.isWorking,
        isPaused: Boolean(snapshot.isPaused),
        isError: Boolean(snapshot.isError),
        idleStreak: 0,
        baselineVideoCount: snapshot.videoCount,
        baselineMediaCount: snapshot.mediaCount,
        lastWorkingLabel: snapshot.isWorking ? formatMuseWorkStatusLabel(snapshot.statusLabel) : null,
        lastPausedLabel: snapshot.isPaused ? formatMusePausedStatusLabel(snapshot.statusLabel) : null,
        lastErrorLabel: snapshot.isError ? formatMuseErrorStatusLabel(snapshot.errorLabel || snapshot.statusLabel) : null,
      };
      account.tabs.set(tabId, tab);
      const changed = this.recomputeAccountState(account, nowIso);
      return { changed, completedEvent: null };
    }

    // 切换了不同聊天 URL -> 重置该标签页成片计数基线，防止加载旧会话历史视频误触发完成
    if (snapshot.url !== tab.lastUrl) {
      tab.lastUrl = snapshot.url;
      tab.baselineVideoCount = snapshot.videoCount;
      tab.baselineMediaCount = snapshot.mediaCount;
      tab.idleStreak = 0;
      tab.isError = Boolean(snapshot.isError);
      tab.lastErrorLabel = snapshot.isError
        ? formatMuseErrorStatusLabel(snapshot.errorLabel || snapshot.statusLabel)
        : null;
      tab.isPaused = Boolean(snapshot.isPaused);
      tab.lastPausedLabel = snapshot.isPaused
        ? formatMusePausedStatusLabel(snapshot.statusLabel)
        : null;
      if (snapshot.isWorking) {
        tab.sawWorking = true;
        tab.lastWorkingLabel = formatMuseWorkStatusLabel(snapshot.statusLabel);
      } else {
        tab.sawWorking = false;
        tab.lastWorkingLabel = null;
      }
      const changed = this.recomputeAccountState(account, nowIso);
      return { changed, completedEvent: null };
    }

    // 显式页面报错 -> 清空正在工作状态，绝不误触发“任务已完成”通知
    if (snapshot.isError) {
      tab.sawWorking = false;
      tab.idleStreak = 0;
      tab.lastWorkingLabel = null;
      tab.isPaused = false;
      tab.lastPausedLabel = null;
      tab.isError = true;
      tab.lastErrorLabel = formatMuseErrorStatusLabel(snapshot.errorLabel || snapshot.statusLabel);
      tab.baselineVideoCount = snapshot.videoCount;
      tab.baselineMediaCount = snapshot.mediaCount;
      const changed = this.recomputeAccountState(account, nowIso);
      return { changed, completedEvent: null };
    }

    // 显式暂停/等待确认 -> 暂挂工作态，不误报完成
    if (snapshot.isPaused) {
      tab.sawWorking = false;
      tab.idleStreak = 0;
      tab.lastWorkingLabel = null;
      tab.isError = false;
      tab.lastErrorLabel = null;
      tab.isPaused = true;
      tab.lastPausedLabel = formatMusePausedStatusLabel(snapshot.statusLabel);
      const changed = this.recomputeAccountState(account, nowIso);
      return { changed, completedEvent: null };
    }

    // 正在工作
    if (snapshot.isWorking) {
      tab.sawWorking = true;
      tab.idleStreak = 0;
      tab.isError = false;
      tab.lastErrorLabel = null;
      tab.isPaused = false;
      tab.lastPausedLabel = null;
      tab.lastWorkingLabel = formatMuseWorkStatusLabel(snapshot.statusLabel);
      const changed = this.recomputeAccountState(account, nowIso);
      return { changed, completedEvent: null };
    }

    // 正常恢复到非报错、非暂停态
    const clearedTransient = tab.isError || tab.isPaused;
    if (clearedTransient) {
      tab.isError = false;
      tab.lastErrorLabel = null;
      tab.isPaused = false;
      tab.lastPausedLabel = null;
    }

    // 非工作态：检查是否刚从工作态完成，或同会话突然出现新视频成片
    const newVideoCount = Math.max(0, snapshot.videoCount - tab.baselineVideoCount);
    const newMediaCount = Math.max(0, snapshot.mediaCount - tab.baselineMediaCount);
    const hasNewDeliverable = newVideoCount > 0 || newMediaCount > 0;

    if (tab.sawWorking) {
      tab.idleStreak += 1;
      const requiredStreak = snapshot.isExplicitIdle ? 2 : 3;
      const shouldComplete = hasNewDeliverable || tab.idleStreak >= requiredStreak;

      if (!shouldComplete) {
        return { changed: false, completedEvent: null };
      }

      // 正式确认完成！
      const finishedLabel = tab.lastWorkingLabel;
      tab.sawWorking = false;
      tab.idleStreak = 0;
      tab.lastWorkingLabel = null;
      tab.baselineVideoCount = snapshot.videoCount;
      tab.baselineMediaCount = snapshot.mediaCount;

      const summary =
        newVideoCount > 0
          ? `新生成 ${newVideoCount} 个视频成片`
          : newMediaCount > 0
            ? `新生成 ${newMediaCount} 个素材`
            : finishedLabel
              ? `${finishedLabel.replace(/中$/, '')}已完成`
              : 'Muse 任务已完成';

      const shouldNotify = !options.isViewedNow;
      account.lastCompletedAt = nowIso;
      if (shouldNotify) {
        account.unreadCompletedCount += 1;
        account.lastCompletedSummary = summary;
      } else {
        account.unreadCompletedCount = 0;
        account.lastCompletedSummary = null;
      }

      this.recomputeAccountState(account, nowIso);
      return {
        changed: true,
        completedEvent: {
          accountId,
          tabId,
          shouldNotify,
          summary,
          newVideoCount,
          completedAt: nowIso,
        },
      };
    }

    // 未观察到 working 状态时，绝不因异步加载历史会话或 SPA 切会话导致 videoCount 增加而误触发完成；
    // 静默同步当前成片基线即可。
    tab.baselineVideoCount = snapshot.videoCount;
    tab.baselineMediaCount = snapshot.mediaCount;

    if (clearedTransient) {
      const changed = this.recomputeAccountState(account, nowIso);
      return { changed, completedEvent: null };
    }

    return { changed: false, completedEvent: null };
  }

  markAccountViewed(accountId: string): boolean {
    const account = this.tracks.get(accountId);
    if (!account) return false;
    if (account.unreadCompletedCount === 0 && account.state.phase !== 'completed') {
      return false;
    }
    account.unreadCompletedCount = 0;
    account.lastCompletedSummary = null;
    return this.recomputeAccountState(account, new Date().toISOString());
  }

  pruneAccountTabs(accountId: string, activeTabIds: ReadonlySet<string>): boolean {
    const account = this.tracks.get(accountId);
    if (!account) return false;
    let removed = false;
    for (const tabId of Array.from(account.tabs.keys())) {
      if (!activeTabIds.has(tabId)) {
        account.tabs.delete(tabId);
        removed = true;
      }
    }
    if (!removed) return false;
    return this.recomputeAccountState(account, new Date().toISOString());
  }

  pruneClosedAccounts(openAccountIds: ReadonlySet<string>): boolean {
    let changed = false;
    for (const accountId of Array.from(this.tracks.keys())) {
      if (!openAccountIds.has(accountId)) {
        this.tracks.delete(accountId);
        changed = true;
      }
    }
    return changed;
  }

  resetAccount(accountId: string): boolean {
    return this.tracks.delete(accountId);
  }

  getState(accountId: string): AccountMuseTaskState | null {
    return this.tracks.get(accountId)?.state ?? null;
  }

  snapshotAll(): Record<string, AccountMuseTaskState> {
    const out: Record<string, AccountMuseTaskState> = {};
    for (const [id, account] of this.tracks.entries()) {
      out[id] = { ...account.state };
    }
    return out;
  }
}
