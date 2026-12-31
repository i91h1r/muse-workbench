import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, extname, isAbsolute } from 'node:path';
import type { WebContents } from 'electron';
import { setTimeout as delay } from 'node:timers/promises';
import type { DialogueProbe, SendResult } from '../../shared/collaboration';
import { detectMediaFromMagicBytes } from '../downloads/pageMediaScanner';
import { buildMuseDialogueScript, REACT, REPLY, STOP } from './museDialogue';
import { buildMuseTaskProbeScript } from './museTaskMonitor';

type Phase = 'inspect' | 'prepare' | 'submit' | 'verify' | 'attach' | 'check';
type Upload = { name: string; type: string; data?: string };

// 目录范围、用户授权由调用方检查。只向网页传递文件名、媒体类型与内容。
export async function loadUploads(paths: string[], maxTotalBytes = 32 * 1024 * 1024) {
  if (paths.length > 8) throw new Error('附件过多');
  const uploads: Upload[] = [];
  let remaining = maxTotalBytes;
  for (const path of paths) {
    const name = basename(path);
    const ext = extname(name).toLowerCase();
    if (!isAbsolute(path) || name.startsWith('.') || name !== name.trim() || /[\\:\x00-\x1f]/.test(name) ||
        uploads.some(f => f.name.normalize().toLowerCase() === name.normalize().toLowerCase())) throw new Error('附件名无效');
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > remaining) throw new Error('附件不可用');
      remaining -= stat.size;
      const bytes = Buffer.alloc(stat.size);
      if ((await file.read(bytes)).bytesRead !== stat.size || (await file.stat()).mtimeMs !== stat.mtimeMs) {
        throw new Error('附件已变动');
      }
      const kind = detectMediaFromMagicBytes(bytes);
      const header = bytes.toString('latin1', 0, 12);
      const type = ext === '.wav' && /^RIFF[\s\S]{4}WAVE/.test(header) ? 'audio/wav' :
        ext === '.mp3' && (header.startsWith('ID3') || bytes[0] === 255 && (bytes[1] & 224) === 224) ? 'audio/mpeg' :
        kind?.mimeType === 'video/mp4' && ext === '.mov' ? 'video/quicktime' :
        kind && kind.mimeType !== 'application/pdf' && (ext === kind.ext || ext === '.jpeg' && kind.ext === '.jpg') ? kind.mimeType : '';
      if (!type) throw new Error('附件格式无法确认');
      uploads.push({ name, type, data: bytes.toString('base64') });
    } finally {
      await file.close();
    }
  }
  return uploads;
}

/** 预检只聚焦编辑器。点发送后仅核对界面，不重发。 */
export function buildComposerScript(phase: Phase, prompt: string, files: Upload[] = [], allowHistory = false): string {
  return String.raw`(() => {
    const phase = ${JSON.stringify(phase)}, prompt = ${JSON.stringify(prompt)}, allowHistory = ${JSON.stringify(allowHistory)};
    const files = ${JSON.stringify(files)};
    if (!prompt.trim()) return 'blocked';
    const visible = el => !el.closest('[hidden],[inert],[aria-hidden="true"],.sr-only,.visually-hidden') &&
      el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}) && el.getBoundingClientRect().height > 0;
    const all = (sel, root = document) => Array.from(root.querySelectorAll(sel)).filter(visible);
    const button = 'button,[role="button"]';
    const buttons = all(button);
    const label = b => (b.getAttribute('aria-label') || b.title || b.innerText || '').trim();
    const disabled = el => !!el.closest(':disabled,[aria-disabled="true"],[aria-readonly="true"]') || getComputedStyle(el).pointerEvents === 'none';
    const hit = el => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.x+r.width/2, r.y+r.height/2));
    };
    // 被动核对用户消息。排除汇总历史、按钮、编辑区和普通助手引用；在发送前也执行同一检查。
    const chat = all('[aria-label="チャットメッセージ"],[aria-label="Chat messages" i],[aria-label="聊天消息"],[aria-label="聊天訊息"]')[0] || all('main,[role="main"]')[0] || document.body;
    const own = '[data-message-author-role="user"],[data-role="user"],[data-author="user"],[data-testid="user-message"],.user-message,div[class*="chat-user-bubble"]';
    const prefix = /^(自分|あなた|你|我|You|Me)\s*[:：]\s*/i;
    const rows = new Set();
    for (const e of all(own + ',' + button, chat)) {
      if (e.closest('aside,nav,form,[contenteditable],[role="dialog"],[data-role="assistant"],[data-message-author-role="assistant"],[class*="hatch-agent-bubble-bg"]')) continue;
      if (e.matches(own)) rows.add(e);
      else if (${REPLY}.test(label(e))) {
        for (let box=e.parentElement; box && box!==chat; box=box.parentElement) {
          if (box.matches(own) || all(button,box).some(b => ${REACT}.test(label(b)))) break;
          if (prefix.test(box.innerText.trimStart())) { rows.add(box); break; }
          if (all(button,box).filter(b => ${REPLY}.test(label(b))).length > 1) break;
        }
      }
    }
    const contents = box => {
      if (box.matches('button,[role="button"],[role="toolbar"],time,svg') || !visible(box)) return '';
      return Array.from(box.childNodes,n => n.nodeType===3 ? n.nodeValue :
        n.nodeType!==1 ? '' : n.nodeName==='BR' ? '\n' : contents(n) + (getComputedStyle(n).display === 'block' ? '\n' : '')).join('');
    };
    const echoes = Array.from(rows, el => {
      const value = contents(el).trim();
      return value === prompt.trim() || value.replace(prefix,'') === prompt.trim();
    });
    if (phase === 'verify') return echoes.at(-1) ? 'sent' : 'uncertain';
    if (echoes.includes(true) || (phase === 'inspect' && !allowHistory && rows.size)) return 'uncertain';
    if (all('dialog[open],[aria-modal="true"],[role="alertdialog"],[role="dialog"],[role="menu"],[data-awaiting-approval="true"]').length ||
        buttons.some(b => !(b.matches('[aria-pressed],[role="switch"]') && /^(承認|批准|approve)$/i.test(label(b))) &&
          /^(allow(?: once| always)?|deny|approve|confirm|reject|grant permission|authorize|同意|允许|允許|不允許|不允许|拒[绝絕]|授[权權]|确认|確認|批准|許可(?:する|しない)?|拒否|承認|不許可)$/i.test(label(b)))) return 'blocked';
    const uiSkeleton = el => {
      if (!el.matches('[role="status"][aria-busy="true"]') || el.closest('form')) return false;
      const txt = (el.getAttribute('aria-label') || el.innerText || '').trim();
      return /(?:を読み込み中|読み込み中|^loading\b|正在加[载載]|加[载載]中|正在[载載]入|[载載]入中)/i.test(txt) &&
        !/(?:生成|制作|製作|渲染|作成|generat|render|creat|making|upload|上[传傳]|アップロード)/i.test(txt);
    };
    if ((phase !== 'check' && all('progress,[aria-busy="true"],[data-streaming="true"],[role="progressbar"],[data-testid="hatch-composer-stop-button"]').some(el => !uiSkeleton(el))) ||
        buttons.some(b => ${STOP}.test(label(b)))) return 'busy';
    const input = /^(メッセージ(?:を入力)?|消息|訊息|输入消息|[输輸]入訊息|给\s*Muse\s*发消息|向\s*Muse\s*发送消息|[給向]\s*Muse\s*(?:發送|傳送|傳)訊息|(?:type |write |send )?(?:a )?message(?: (?:to )?muse)?)(?:…|\.{3})?$/i;
    const editors = all('textarea,[contenteditable="true"],[contenteditable=""],[contenteditable="plaintext-only"]').filter(e =>
      !e.closest('aside,nav,[role="search"]') &&
      ['aria-label','placeholder','aria-placeholder','data-placeholder'].some(a => input.test((e.getAttribute(a)||'').trim())));
    if (editors.length !== 1) return editors.length ? 'blocked' : 'missing';
    const editor = editors[0];
    if (editor.readOnly || disabled(editor) || !hit(editor)) return 'blocked';
    const send = /^(送信|メッセージを送信|发送|发送消息|(?:發送|傳送)(?:訊息|消息)?|send|send message)$/i;
    const composer = /^(ファイルを添付|メッセージを音声入力|添加附件|新增附件|附加檔案|上傳檔案|上传文件|附加文件|语音输入|語音輸入|attach(?: files?)?|voice input|dictate)$/i;
    let box = editor.closest('form,[data-testid="hatch-composer"]') || editor.parentElement;
    for (;box && !box.matches('body,main,[role="main"]');box=box.parentElement) {
      if (box.matches('form,[data-testid="hatch-composer"]') ||
          buttons.some(b => box.contains(b) && (send.test(label(b)) || composer.test(label(b))))) break;
    }
    if (!box || box.matches('body,main,[role="main"]') || box.querySelector('article,[role="log"],[data-message-id],.hatch-chat-groupable-bubble')) return 'missing';
    const local = buttons.filter(b => box.contains(b));
    const value = () => editor.matches('textarea') ? editor.value : editor.innerText;
    const hasDraft = () => editor.matches('textarea') ? value() : editor.textContent;
    const fields = Array.from(box.querySelectorAll('input[type="file"]'));
    const picker = fields[0];
    const markers = 'img,video,audio,[data-attachment],[data-filename],[data-file-name],[data-testid*="attachment"],[data-testid*="upload-preview"],[contenteditable="false"]';
    const remove = /^(?:remove|delete|detach|移除|删除|刪除|削除|添付を解除|ファイルを削除|添付ファイルを削除)|を削除$/i;
    const removers = local.filter(b => remove.test(label(b)));
    const attach = /^(?:ファイルを添付|添付ファイルを追加|添加附件|新增附件|附加檔案|上傳檔案|上传文件|附加文件|attach(?: files?)?|add (?:files?|attachments?)|upload files?)$/i;
    const marked = Array.from(box.querySelectorAll(markers)).filter(el =>
      !fields.includes(el) && !(el.matches(button) && attach.test(label(el))));
    const linked = box.closest('form');
    if (linked && Array.from(linked.elements).some(el => el.type === 'file' && !fields.includes(el) &&
        (files.length || el.files.length))) return files.length ? 'attachment' : 'blocked';
    if (!files.length || phase === 'attach') {
      if (marked.length || removers.length || fields.some(el => el.files.length)) return files.length ? 'attachment' : 'blocked';
    }
    if (files.length) {
      if (phase !== 'submit' && hasDraft()) return 'draft';
      if (!box.matches('form,[data-testid="hatch-composer"]') || fields.length !== 1 || picker.form !== linked ||
          picker.webkitdirectory || picker.hasAttribute('capture') || (files.length > 1 && !picker.multiple)) return 'attachment';
      const key = Symbol.for('muse-workbench-upload');
      const status = (editor.matches('textarea') ? box.innerText : box.innerText.replace(value(), '')) + ' ' + local.map(label).join(' ');
      if (all('[role="alert"],[data-status="error"],[data-state="error"],[aria-invalid="true"]', box).length ||
          /failed|error|失[败敗]|[错錯][误誤]|エラー|retry|重[试試]|再試行/i.test(status)) return 'attachment';
      if (all('progress,[aria-busy="true"],[role="progressbar"],[data-state="uploading"],[data-uploading="true"]', box).length ||
          /uploading|processing|上[传傳]中|正在上[传傳]|[处處]理中|アップロード中|送信中|処理中|\d\s*%/i.test(status)) {
        return phase === 'check' ? 'waiting' : 'attachment';
      }
      if (phase === 'attach') {
        const controls = local.filter(b => attach.test(label(b)));
        if (picker.matches(':disabled,[aria-disabled="true"]') || controls.length !== 1 || disabled(controls[0]) || !hit(controls[0])) return 'attachment';
        const accepts = picker.accept.toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
        const transfer = new DataTransfer();
        for (const f of files) {
          if (accepts.length && !accepts.some(a => a === '*/*' || a === f.type || a === f.type.split('/')[0]+'/*' ||
              a.startsWith('.') && f.name.toLowerCase().endsWith(a))) return 'attachment';
          const bytes = atob(f.data);
          const data = new Uint8Array(bytes.length);
          for (let i=0;i<bytes.length;i++) data[i] = bytes.charCodeAt(i);
          transfer.items.add(new File([data], f.name, {type:f.type}));
        }
        picker.files = transfer.files;
        globalThis[key] = new WeakSet([box, picker, ...picker.files]);
        picker.dispatchEvent(new Event('change', {bubbles:true}));
        return 'attached';
      }
      const owned = globalThis[key];
      if (!owned?.has(box) || !owned.has(picker) || (picker.files.length &&
          (picker.files.length !== files.length || Array.from(picker.files).some(f => !owned.has(f))))) return 'attachment';
      // 每个附件都要有独立的移除控件和完整名称。不能仅凭文件选择框或缩略图判定上传就绪。
      if (removers.length !== files.length || removers.some(disabled)) return 'attachment';
      const unseen = new Set(files.map(f => f.name.normalize()));
      const cards = [];
      for (const b of removers) {
        let card = b.parentElement;
        for (;card && card!==box;card=card.parentElement) {
          if (card.contains(editor) || removers.some(other => other!==b && card.contains(other))) break;
          const names = [card, ...all('*', card)].map(el => (el.innerText || '').trim().normalize());
          const found = [...unseen].filter(s => names.includes(s));
          if (found.length === 1) {
            if (card.querySelectorAll('img,video,audio').length > 1 || card.querySelector('[data-attachment]') ||
                [card, ...card.querySelectorAll('[data-filename],[data-file-name]')].some(el =>
                  [el.dataset.filename,el.dataset.fileName].some(s => s && s.normalize() !== found[0]))) return 'attachment';
            unseen.delete(found[0]);
            cards.push(card);
            break;
          }
        }
      }
      if (unseen.size || marked.some(el => !cards.some(card => card.contains(el)))) return 'attachment';
      if (phase === 'check') return 'confirmed';
    }
    if (phase === 'inspect') return hasDraft() ? 'draft' : 'ready';
    if (phase === 'prepare') {
      if (hasDraft()) return 'draft';
      editor.focus({preventScroll:true});
      return document.activeElement === editor && !hasDraft() ? 'ready' : 'blocked';
    }
    if (phase !== 'submit' || document.activeElement !== editor || value() !== prompt) return 'draft';
    const candidates = local.filter(b => send.test(label(b)));
    if (candidates.length !== 1) return candidates.length ? 'blocked' : 'missing';
    const target = candidates[0];
    if (disabled(target) || !hit(target) || target.closest('a,[role="link"]') ||
        (target.innerText.trim() && !send.test(target.innerText.trim()))) return 'blocked';
    if (value() !== prompt) return 'draft';
    target.click();
    return 'clicked';
  })()`;
}

export async function sendMusePrompt(wc: WebContents, url: string, prompt: string, preview: DialogueProbe, files: string[] = [], allowEmpty = false): Promise<SendResult> {
  if (!url.startsWith('https://muse.ai/') || (preview ? !('text' in preview) || preview.streaming : !allowEmpty)) return 'missing';
  let uploads: Upload[] = [];
  let dispatched = false;
  const deadline = Date.now() + (files.length ? 30000 : 6500);
  const current = () => !wc.isDestroyed() && !wc.isLoadingMainFrame() && wc.getURL() === url && Date.now() < deadline;
  const run = async (phase: Phase) => {
    if (!current()) return 'missing';
    const code = `(() => {
      if (location.href !== ${JSON.stringify(url)} || Date.now() >= ${deadline} || !innerWidth || !innerHeight) return 'missing';
      if ('${phase}' !== 'verify') {
        const page = ${buildMuseTaskProbeScript()};
        if (!page.isMusePage || page.isPaused || page.approval) return 'blocked';
        if (page.isError) return page.limitKind || 'blocked';
        // check 阶段正在等待刚附上的参考文件完成上传，不可把上传中状态误判为上一轮仍在生成
        if ('${phase}' !== 'check' && page.isWorking) return 'busy';
        if (JSON.stringify(${buildMuseDialogueScript()}) !== ${JSON.stringify(JSON.stringify(preview))}) return 'missing';
      }
      if (Date.now() >= ${deadline}) return 'missing';
      const result = ${buildComposerScript(phase, prompt, uploads)};
      if (result !== 'ready') return result;
      // 聚焦与输入在同一轮页面事件中完成，不占用剪贴板，也不切换桌面焦点。
      return document.execCommand('insertText', false, ${JSON.stringify(prompt)}) ? 'ready' : 'blocked';
    })()`;
    return wc.executeJavaScriptInIsolatedWorld(1001, [{ code }]);
  };
  async function attempt(): Promise<SendResult> {
    if (files.length) {
      try { uploads = await loadUploads(files); }
      catch { return 'attachment'; }
      const attached = await run('attach');
      uploads = uploads.map(({ name, type }) => ({ name, type }));
      if (attached !== 'attached') return attached;
      for (let confirmed = 0; confirmed < 2;) {
        await delay(250);
        const state = await run('check');
        if (state === 'waiting') confirmed = 0;
        else if (state === 'confirmed') confirmed++;
        else return state;
      }
    }
    const prepared = await run('prepare');
    if (prepared !== 'ready') return prepared;
    await delay(180);
    dispatched = true;
    const clicked = await run('submit');
    if (clicked !== 'clicked') return clicked;
    do {
      await delay(200);
      if (await run('verify') === 'sent' && current()) return 'sent';
    } while (current());
    return 'uncertain';
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([attempt(), new Promise<SendResult>(resolve => {
      timer = setTimeout(() => resolve(files.length && !dispatched ? 'attachment' : 'uncertain'), deadline - Date.now());
    })]);
  } catch {
    return files.length && !dispatched ? 'attachment' : 'uncertain';
  } finally {
    clearTimeout(timer);
  }
}
