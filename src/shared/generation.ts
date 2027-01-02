import {
  AUDIO_OUTPUT_RE,
  VIDEO_OUTPUT_RE,
  type TaskInput,
} from './collaboration';

// 按 lichao199208/muse2api 4cbb627 的 app/muse_engine/prompts.py 移植。
// 附件按类型分别编号，位置按上传顺序计算。未指定的规格不向原文追加默认值。
// MIT · Copyright (c) 2026 MUSE2API Authors，见 resources/LICENSE.muse2api。
export function generationSettings({ duration, aspect_ratio, resolution }: TaskInput) {
  return {
    ...(duration !== undefined && { duration }),
    ...(aspect_ratio !== undefined && { aspect_ratio }),
    ...(resolution !== undefined && { resolution }),
  };
}

export function referenceLabels(references: string[]) {
  const counts = { 图: 0, 视频: 0, 音频: 0 };
  return references.map(file => {
    const kind = /\.(mp4|webm|mov)$/i.test(file) ? '视频' : AUDIO_OUTPUT_RE.test(file) ? '音频' : '图';
    return '[' + kind + ++counts[kind] + ']';
  });
}

export function validateGeneration(task: TaskInput) {
  const { duration, aspect_ratio, resolution } = task;
  if (duration === undefined && aspect_ratio === undefined && resolution === undefined) return;
  const video = VIDEO_OUTPUT_RE.test(task.output);
  const audio = AUDIO_OUTPUT_RE.test(task.output);
  if (!task.pool || task.pool === 'cli') throw new Error('独立生成参数仅适用于后台制作任务');
  if (duration !== undefined && (!(video || audio) || !Number.isSafeInteger(duration) || duration < 1)) {
    throw new Error('duration 仅适用于视频或音频，请填写正整数秒数');
  }
  if (resolution !== undefined && (!video || typeof resolution !== 'string' || !/^[1-9]\d{2,3}p$/i.test(resolution))) {
    throw new Error('resolution 仅适用于视频，请填写如 1080p 的分辨率');
  }
  if (aspect_ratio !== undefined && (audio || !['9:16','16:9','1:1'].includes(aspect_ratio))) {
    throw new Error('aspect_ratio 仅适用于图片或视频，请填写 9:16、16:9 或 1:1');
  }
  const labels = referenceLabels(task.references ?? []);
  for (const [label] of task.prompt.matchAll(/\[(?:图|视频|音频)\d+\]/g)) {
    if (!labels.includes(label)) throw new Error('提示词引用了未提供的附件 ' + label);
  }
}

export const PUBLIC_STORAGE_PROMPT_RE =
  /临时存储|臨時存儲|一時ストレージ|muse\s*(?:temp(?:orary)?\s*)?storage|48\s*(?:小时|小時|時間|hours?|hrs?|시간|stunden|heures|horas|ore|часов).{0,16}(?:下载|下載|ダウンロード|download|링크|link|lien|enlace|ссылк)|公开(?:下载)?链接|公開(?:下載)?(?:連結|鏈接)|公開(?:ダウンロード)?リンク|public\s*(?:download\s*)?link|temporary\s*storage|공개\s*(?:다운로드\s*)?링크|öffentliche[rn]?\s*link|lien\s*public|enlace\s*público|link\s*público|link\s*pubblico|публичн\w*\s*ссылк/i;

export const NO_PUBLIC_UPLOAD_GUARD =
  '直接生成并在对话中返回成品文件即可；严禁上传到 Muse 临时存储、创建公开下载链接或沿用历史记忆里的外链习惯（Do NOT upload to Muse Storage or create any public link）。';

export function generationPrompt(task: TaskInput) {
  const { duration, aspect_ratio, resolution, references, prompt } = task;
  if (task.pool !== 'accounts') return prompt;
  const lines: string[] = [];
  if (duration || aspect_ratio || resolution) {
    const video = VIDEO_OUTPUT_RE.test(task.output);
    const audio = AUDIO_OUTPUT_RE.test(task.output);
    const specs = [video ? '生成一段视频' : audio ? '生成一段音频' : '生成一张图片'];
    if (duration) specs.push('时长 ' + duration + ' 秒');
    if (aspect_ratio) specs.push(aspect_ratio + ({ '9:16': ' 竖屏', '16:9': ' 横屏', '1:1': ' 正方形' })[aspect_ratio]);
    if (resolution) specs.push(resolution);
    const refs = referenceLabels(references).map((label, i) => label + ' 是第 ' + (i + 1) + ' 个附件');
    const source = refs.length ? '只使用本次上传的素材，具体用途按下文执行。' + refs.join('，') + '。' :
      '本次根据文字独立生成，不引用历史素材。';
    lines.push(specs.join('，') + '。', source);
  }
  if (!PUBLIC_STORAGE_PROMPT_RE.test(prompt)) {
    lines.push(NO_PUBLIC_UPLOAD_GUARD);
  }
  return lines.length ? lines.join('\n') + '\n' + prompt : prompt;
}
