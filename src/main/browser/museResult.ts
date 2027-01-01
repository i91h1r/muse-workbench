import type { WebContents } from 'electron';
import type { DeliverableMediaKind, DialogueProbe } from '../../shared/collaboration';
import { buildComposerScript } from './museComposer';
import { buildMuseDialogueScript } from './museDialogue';
import { buildMuseTaskProbeScript } from './museTaskMonitor';

// 只取正在展示的本轮成品。资源地址不离开页面，下载前后都核对发言、回复和页面状态。
export async function collectMuseResult(wc: WebContents, url: string, prompt: string,
  sample: DialogueProbe, kind: DeliverableMediaKind): Promise<Uint8Array | null> {
  const current = () => !wc.isDestroyed() && !wc.isLoadingMainFrame() && wc.getURL() === url;
  if (!url.startsWith('https://muse.ai/') || !current()) return null;
  const code = `(async () => {
    const source = () => {
      if (location.href !== ${JSON.stringify(url)} || ${buildComposerScript('verify', prompt)} !== 'sent') return;
      const page = ${buildMuseTaskProbeScript()};
      if (page.isPaused || page.approval || page.isWorking || page.isError) return;
      return ${buildMuseDialogueScript({ sample, kind })};
    };
    const src = source();
    if (!src || typeof src !== 'string') return null;
    const cap = 128 * 1024 * 1024;
    if (src.startsWith('data:${kind}/')) {
      const comma = src.indexOf(',');
      if (comma < 0 || !src.slice(0, comma).endsWith(';base64') || src.length > cap * 4 / 3) return null;
      const raw = atob(src.slice(comma + 1));
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
      return bytes;
    }
    const u = new URL(src);
    if (u.username || u.password || u.port || !(
      src.startsWith('blob:https://muse.ai/') ||
      u.protocol === 'https:' && (u.hostname === 'muse.ai' || u.hostname.endsWith('.muse.ai'))
    )) return null;
    const response = await fetch(src, {
      credentials: 'same-origin', redirect: 'error', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(30000)
    });
    if (response.status !== 200 || !response.body || Number(response.headers.get('content-length')) > cap) return null;
    const reader = response.body.getReader(), chunks = [];
    let size = 0;
    for (;;) {
      const {value, done} = await reader.read();
      if (done) break;
      size += value.length;
      if (size > cap) { await reader.cancel(); return null; }
      chunks.push(value);
    }
    if (!size || source() !== src) return null;
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return bytes;
  })()`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      wc.executeJavaScriptInIsolatedWorld(1001, [{ code }]),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 32000); }),
    ]);
    return current() && result instanceof Uint8Array ? result : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
