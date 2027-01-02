import {
  hasMuseNonDeliveryFailureCue,
  isMuseRegionRestrictedText,
  isMuseServiceBusyText,
  museLimitKind, limitLabels, type DialogueContent, type DialogueProbe, type DialogueTarget, type MuseDialogue, type ProjectTask,
} from '../../shared/collaboration';

export type ReadDialogue = (target: DialogueTarget, prompt?: string) => Promise<DialogueProbe>;
export type Subscription = {
  root: string;
  key: string;
  target: DialogueTarget;
  info: NonNullable<ProjectTask['sync']>;
  sample?: string;
  recorded?: string;
  prompt?: string;
};

const plain = (s: unknown): s is string => typeof s === 'string' &&
  !/(?:https?:\/\/|blob:|file:\/\/|www\.|\b(?:authorization|cookie|bearer|password|api[_ -]?key|token)\b|密[码碼]|验证码|驗證碼|密[钥鑰]|金鑰|パスワード|認証コード|秘密鍵)/i.test(s);
const strings = (a: string[], max: number) =>
  Array.isArray(a) && a.length <= max && a.every(s => plain(s) && s.length <= 240);

function validContent(r: DialogueContent) {
  return r && plain(r.text) && r.text.length <= 12000 && strings(r.options, 12) &&
    strings(r.expires, 20) && Array.isArray(r.media) && r.media.length <= 20 &&
    r.media.every(m => m && ['video', 'image', 'audio'].includes(m.kind) && plain(m.label) && m.label.length <= 160);
}

function validApproval(a: NonNullable<MuseDialogue['approval']>): boolean {
  if (!strings([a.file, a.size, a.expires], 3)) return false;
  if (a.approvalId !== undefined && (typeof a.approvalId !== 'string' || !/^[^\x00-\x1f\x7f\s]{1,160}$/.test(a.approvalId))) {
    return false;
  }
  if (a.title !== undefined && (!plain(a.title) || a.title.length > 240)) return false;
  if (a.summary !== undefined && (!plain(a.summary) || a.summary.length > 240)) return false;
  if (a.pendingCount !== undefined && (!Number.isInteger(a.pendingCount) || a.pendingCount < 1 || a.pendingCount > 50)) {
    return false;
  }
  if (a.canDecide !== undefined && typeof a.canDecide !== 'boolean') return false;
  if (a.requestedAt !== undefined && (typeof a.requestedAt !== 'string' || a.requestedAt.length > 64)) return false;
  return true;
}

export function validateDialogue(value: MuseDialogue) {
  if (!value || !['reply', 'answered', 'awaiting_decision', 'needs_approval', 'approval_closed', 'request_limit', 'failed'].includes(value.state) ||
      (value.limitKind !== undefined && !Object.hasOwn(limitLabels, value.limitKind)) ||
      !Array.isArray(value.replies) || !value.replies.every(r => validContent(r) &&
        ['manual', 'muse'].includes(r.source) && typeof r.at === 'string' &&
        (r.file === undefined || typeof r.file === 'string')) ||
      (value.approval && !validApproval(value.approval))) {
    throw new Error('对话记录格式不正确，请检查回执');
  }
}

export function manualReply(text: string, options: string[]): DialogueContent {
  if (!text.trim()) throw new Error('请粘贴 Muse 的回复');
  const expires = Array.from(text.matchAll(/(?:[过過]期(?:时间|時間)?|到期時間|有效期至|有效期限|有効期限|expires?(?: at| on)?)\s*[:：]?\s*\**(\d{4}-\d\d-\d\d \d\d:\d\d(?::\d\d)?(?:\s*(?:JST|GMT|UTC|CST))?)/gi), m => m[1]);
  return { text: text.trim(), options: options.map(s => s.trim()).filter(Boolean), expires, media: [] };
}

export function stopReason(sample: DialogueProbe) {
  if (!sample) return;
  if ('approval' in sample) return 'Muse 正在等待授权，请在原对话决定';
  if ('userTurn' in sample) return '原对话还有消息等待回复';
  const kind = 'limit' in sample ? sample.kind ?? 'unknown' : museLimitKind(sample.text);
  if (kind) return limitLabels[kind] + '，请查看原对话';
  if ('streaming' in sample && sample.streaming) return 'Muse 正在回复';
}

export function nextDialogue(previous: MuseDialogue | undefined,
  sample: DialogueProbe | DialogueContent, source: 'muse' | 'manual', file?: string): MuseDialogue | undefined {
  const replies = previous?.replies ?? [];
  if (sample && 'limit' in sample) return { state: 'request_limit', limitKind: sample.kind, replies };
  if (sample && 'approval' in sample) {
    const approval = {
      file: sample.approval.file,
      size: sample.approval.size,
      expires: sample.approval.expires,
      ...(sample.approval.approvalId ? { approvalId: sample.approval.approvalId } : {}),
      ...(sample.approval.title ? { title: sample.approval.title } : {}),
      ...(sample.approval.summary ? { summary: sample.approval.summary } : {}),
      ...(sample.approval.pendingCount && sample.approval.pendingCount > 1 ? { pendingCount: sample.approval.pendingCount } : {}),
      ...(sample.approval.canDecide ? { canDecide: true } : {}),
      ...(sample.approval.requestedAt ? { requestedAt: sample.approval.requestedAt } : {}),
    };
    if (!validApproval(approval)) throw new Error('授权提示无法识别');
    return { state: 'needs_approval', approval, replies };
  }
  if (sample && 'userTurn' in sample) {
    return replies.length ? { state: 'answered', replies } :
      previous?.approval ? { state: 'approval_closed', replies } : previous;
  }
  // 弹窗消失只代表页面不再显示它，不能据此推断允许或拒绝。
  const idle: MuseDialogue | undefined = previous?.approval ? { state: 'approval_closed', replies } : previous;
  if (!sample || ('streaming' in sample && sample.streaming)) return idle;
  if (!validContent(sample)) throw new Error('请移除链接和登录信息，每条回复最多 12000 字、12 个选项');
  const { text, options, expires, media } = sample;
  const content = { text, options, expires, media: media.map(({ kind, label }) => ({ kind, label })) };
  const last = replies.at(-1);
  if (last && last.source === source && file === last.file &&
      JSON.stringify(content) === JSON.stringify({ text: last.text, options: last.options, expires: last.expires, media: last.media })) return idle;
  const limitKind = museLimitKind(text);
  const failed = !media.length && !options.length && text.length < 400 &&
    !/如果|可能|正在|[?？]|場合|処理中|만약|처리 중|wenn|falls|si |se |если|\b(?:if|may|might|processing)\b/i.test(text) &&
    /(?:生成|渲染|任[务務])失[败敗]|生成に失敗しました|생성에 실패|fehlgeschlagen|échec de la génération|error al generar|falha ao gerar|generazione non riuscita|ошибка генерации|(?:generation|render|job) (?:has )?failed|failed to (?:generate|render)/i.test(text);
  return {
    limitKind, state: limitKind ? 'request_limit' : failed ? 'failed' : options.length ? 'awaiting_decision' : 'reply',
    replies: [...replies, { ...content, source, at: new Date().toISOString(), file }],
  };
}

export function observe(link: Subscription, sample: DialogueProbe, task: ProjectTask) {
  const pending = sample && 'streaming' in sample && !sample.streaming ? JSON.stringify(sample) : undefined;
  const stable = pending && pending === link.sample;
  link.sample = pending;
  if (sample && 'streaming' in sample && !stable) {
    link.info.status = sample.streaming ? '正在生成' : '核对回复中';
    return task.muse?.approval ? nextDialogue(task.muse, null, 'muse') : task.muse;
  }
  link.info.status = !sample ? '暂未识别到回复' : 'userTurn' in sample ? '等待回复' : '同步中';
  if (pending && link.recorded === pending && !task.muse?.approval) return task.muse;
  if (stable) link.recorded = pending;
  return nextDialogue(task.muse, sample, 'muse');
}

const COMPLETED_SUCCESS_TEXT_RE =
  /(?<!生)成功(?!能)|已完成|已生成|已[产產]生|(?:生成|作成|処理|レンダリング|ダウンロード|変換)完了|生成しました|완료|생성되었|erfolgreich|terminé|completado|concluído|completato|успешно|\b(?:completed|successfully|succeeded)\b/i;

// 额度弹窗只说明账号状态。只有本轮明确拒绝或失败、且没有其它产出时，才能把片段派给备用账号。
export function confirmedQuotaFailure(reply: MuseDialogue) {
  if (reply.state !== 'request_limit' || reply.limitKind !== 'quota' ||
      reply.replies.some(r => r.media.length || r.options.length || r.source !== 'muse' ||
        COMPLETED_SUCCESS_TEXT_RE.test(r.text))) return false;
  const text = reply.replies.at(-1)?.text.normalize('NFKC') ?? '';
  if (!text || text.length > 2400 || museLimitKind(text) !== 'quota' ||
      /正在(?:生成|渲染|制作|排[队隊])|已进入排[队隊]|排[队隊](?:生成|渲染|制作|处理)|[队隊]列中|生成中|如果|可能|假[如設设]|[?？]|キュー|処理中|場合|대기열|처리 중|생성 중|wenn|falls|en cours|procesando|processando|in corso|в очереди|\b(?:if|may|might|queued|processing|generating|rendering)\b/i.test(text)) return false;
  return /(?:生成|任[务務]|[请請]求|渲染)(?:并|並)?(?:未(?:能)?|[没沒]有)(?:[启啟][动動]|[开開]始|提交)|(?:[没沒未])能(?:生成|[产產]出|制作|製作|渲染)|(?:[没沒]有|[无無])(?:可交付的|[产產]出|生成)|服[务務]端(?:直接)?拒[绝絕]|被服[务務]端拒[绝絕]|(?:生成|渲染|任[务務])失[败敗]|生成(?:に失敗|を開始でき|できませんでした)|생성에 실패|시작할 수 없|fehlgeschlagen|konnte nicht gestartet|échec|n['’]a pas pu (?:démarrer|générer)|no se pudo (?:iniciar|generar)|falha ao (?:iniciar|gerar)|impossibile (?:avviare|generare)|не удалось (?:запустить|сгенерировать)|(?:generation|render|job|request) (?:has |was |did |could )?(?:failed|not (?:start|submitted)|rejected)|server (?:directly )?rejected|no (?:deliverable|video|take) (?:was )?(?:produced|generated)|failed to (?:generate|start)|could not (?:be )?generated/i.test(text);
}

/**
 * 确认本轮因地区/国家限制完全未产出目标成品（允许 Muse 附带「改出静态图/反馈」等兜底选项按钮）。
 */
export function confirmedRegionRestrictionFailure(reply: MuseDialogue): boolean {
  if (
    reply.replies.some(
      (r) =>
        r.media.length > 0 ||
        r.source !== 'muse' ||
        COMPLETED_SUCCESS_TEXT_RE.test(r.text),
    )
  ) {
    return false;
  }
  const text = reply.replies.at(-1)?.text.normalize('NFKC') ?? '';
  if (!text || text.length > 2400) return false;
  return isMuseRegionRestrictedText(text);
}

/**
 * 确认本轮因上游生成服务临时繁忙/过载未能产出目标成品（允许 Muse 附带「重新生成」等快捷按钮）。
 * 严禁在仍处于排队/自动重试说明或已产出成品时误判。
 */
export function confirmedServiceBusyFailure(reply: MuseDialogue): boolean {
  if (
    reply.replies.some(
      (r) =>
        r.media.length > 0 ||
        r.source !== 'muse' ||
        COMPLETED_SUCCESS_TEXT_RE.test(r.text),
    )
  ) {
    return false;
  }
  const text = reply.replies.at(-1)?.text.normalize('NFKC') ?? '';
  if (!text || text.length > 2400) return false;
  if (!isMuseServiceBusyText(text)) return false;
  return hasMuseNonDeliveryFailureCue(text);
}
