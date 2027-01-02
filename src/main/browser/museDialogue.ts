import { museLimitKind, type DeliverableMediaKind, type DialogueProbe } from '../../shared/collaboration';

export const REACT = /^(?:リアクションする|リアクションを追加|React|Add (?:a )?reaction|React to message|添加反应|添加表情|表态|回应|表情回应|表態|回應|新增回應|新增表情符號|加入表情回應|添加反應|반응하기|반응 추가|Reagieren|Réagir|Reaccionar|Reagir|Reagisci|Отреагировать)$/i;
export const REPLY = /^(?:返信|返信する|メッセージに返信|Reply|Reply to message|回复|回覆|回复消息|回覆訊息|답장|답장하기|Antworten|Répondre|Responder|Rispondi|Ответить)$/i;
export const STOP = /^(?:stop(?: generating| response| generation)?|cancel generation|停止(?:生成|產生|回答|响应|回應|回覆)|中止生成|取消生成|生成を停止|応答を停止|生成を中止|回答を停止|停止|중지|생성 중지|Stoppen|Anhalten|Arrêter|Detener|Parar|Interrompi|Остановить)$/i;

/** 仅检查最后一轮可见消息。取回成品时在同一轮内选取媒体，普通同步不读取资源地址。 */
export function buildMuseDialogueScript(result?: { sample: DialogueProbe; kind: DeliverableMediaKind }): string {
  return String.raw`(() => {
    const skip = 'aside,nav,form,script,style,noscript,dialog,[role="dialog"],[role="menu"],[hidden],[inert],[aria-hidden="true"],.sr-only,.visually-hidden,[contenteditable="true"],input,textarea,select,svg';
    const visible = el => !el.closest(skip) && el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}) && el.getBoundingClientRect().height > 0;
    const area = selector => Array.from(document.querySelectorAll(selector)).find(visible);
    const classify = ${museLimitKind.toString()};
    for (const el of document.querySelectorAll('[role="alert"],[data-status="error"],[role="alertdialog"],[aria-modal="true"],[role="dialog"]')) {
      if (el.closest('[hidden],[inert],[aria-hidden="true"]') || !el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}) || !el.getBoundingClientRect().height) continue;
      const kind = classify(el.innerText || '');
      if (kind) return {limit:true,kind};
    }
    const scope = area('[aria-label="チャットメッセージ"],[aria-label="Chat messages" i],[aria-label="聊天消息"],[aria-label="聊天訊息"],[aria-label="채팅 메시지"],[aria-label="Chatnachrichten" i],[aria-label="Messages du chat" i],[aria-label="Mensajes del chat" i],[aria-label="Mensagens do chat" i]') ||
      area('[aria-label="チャットスレッド"],[aria-label="Chat thread" i],[aria-label="聊天会话"],[aria-label="聊天對話"],[aria-label="채팅 스레드"]') ||
      area('main,[role="main"]') || document.body;
    const assistant = '[data-message-author-role="assistant"],[data-role="assistant"],[data-author="assistant"],[data-role="agent"],[data-testid="assistant-message"],.assistant-message,[class*="hatch-agent-bubble-bg"]';
    const user = '[data-message-author-role="user"],[data-role="user"],[data-author="user"],[data-testid="user-message"],.user-message,div[class*="chat-user-bubble"]';
    const bubble = '[class*="hatch-chat-groupable-bubble"],[data-message-id],.chat-bubble,.bubble,.message,article,[role="article"]';
    const button = 'button,[role="button"]';
    const label = el => (el.getAttribute('aria-label') || el.title || '').trim();
    const react = ${REACT};
    const reply = ${REPLY};
    const action = b => react.test(label(b)) || reply.test(label(b));
    // 没有显式消息标记时，只从动作按钮向上找包含正文的最小容器，绝不把整个消息列表当作回复。
    function content(n) {
      if (n.nodeType === 3) return !!n.nodeValue.trim();
      if (n.nodeType !== 1 || !visible(n) || n.matches('time,[role="toolbar"]')) return false;
      if (n.matches(button)) return !label(n) && !!n.innerText.trim() || /動画|画像|音声|音频|音訊|video|image|audio|视频|影片|視訊|图片|圖片|[「『]/i.test(label(n));
      if (n.matches('img,video,audio')) return true;
      return Array.from(n.childNodes).some(content);
    }
    function enclosingRow(b) {
      for (let el = b.parentElement; el && el !== scope; el = el.parentElement) {
        if (el.matches('[role="toolbar"]')) continue;
        if (Array.from(el.childNodes).some(n => !n.contains(b) && content(n))) return el;
      }
    }
    const sets = new Map();
    for (const el of scope.querySelectorAll([user,assistant,bubble,button].join(','))) {
      if (!visible(el)) continue;
      const isAction = el.matches(button);
      if (isAction && !action(el)) continue;
      const box = el.closest(user + ',' + assistant) || el.closest(bubble) || enclosingRow(el);
      if (!box || box === scope || !scope.contains(box)) continue;
      const row = sets.get(box) || {box, agent:box.matches(assistant), own:box.matches(user)};
      if (isAction && react.test(label(el))) row.agent = true;
      sets.set(box,row);
    }
    const rows = [...sets.values()].filter(({box},i,all) => !box.contains(all[i+1]?.box || null));
    const self = r => r.own || !r.agent && /^(?:自分|あなた|你|我|You|Me)\s*[:：]/i.test((label(r.box) || r.box.innerText).trimStart().slice(0,16));
    const last = rows.at(-1);
    if (!last) return null;
    if (self(last)) return { userTurn:true };
    let start = rows.length - 1;
    if (last.agent) {
      while (rows[start-1]?.agent) start--;
      if (!start || !self(rows[start-1])) start = rows.length - 1;
    }
    const turn = rows.slice(start);
    const option = '[role="option"],[role="radio"],[data-testid*="suggestion"],[class*="border-dashed"]';
    const control = button + ',a,[role="link"],[role="menuitem"],[role="status"],[role="progressbar"],[role="toolbar"]';
    const secret = /(?:[a-z][\w+.-]*:\/\/|\/\/\S|www\.|\b(?:blob|data|mailto|file|javascript):|[\w.+-]+@[\w.-]+|(?:[a-z\d-]+\.)+(?:com|org|net|ai|io|cn|jp|dev|app|co|me|xyz)\b|\b(?:cookie|bearer|token|password|passwd|authorization|api[_ -]?key|session|otp|login)\b|登录|登入|口令|密[码碼]|验证码|驗證碼|密[钥鑰]|金鑰|凭证|憑證|令牌|パスワード|認証コード|秘密鍵|[a-z\d]{32,})/i;
    const safe = s => s.split(/\n/).map(line => line.trim()).filter(line => line && !secret.test(line)).join('\n').trim();
    const options = [], media = [], elements = [], counts = {video:0,image:0,audio:0};
    const video = 'video,[data-hatch-video-wrapper],[data-testid^="hatch-chat-attachment-presentation-video"]';
    const audioEl = 'audio,[data-hatch-audio-wrapper],[data-testid^="hatch-chat-attachment-presentation-audio"]';
    const name = s => {
      const file = s.match(/[「『“"]([^」』”"]+)[」』”"]/)?.[1] || s;
      return !secret.test(file) && /^[\p{L}\d _().-]{1,128}\.(?:mp4|mov|m4v|webm|jpe?g|png|webp|avif|gif|zip|pdf|wav|mp3|m4a|ogg|flac)$/iu.test(file) ? file : '';
    };
    const positive = /^(?:继续|繼續|接受|[采採]用|[确確][认認]|修改|再修|重做|重新生成|重新產生|保留|选择|選擇|同意|拒[绝絕]|改用|Accept|Continue|Use |Revise|Fix |Try |Keep |Choose |Confirm|次へ|続ける|修正|再生成|承認|やり直す|採用|確認|選択|계속|수락|확인|수정|다시 생성|Akzeptieren|Weiter|Bestätigen|Accepter|Continuer|Confirmer|Aceptar|Continuar|Confirmar|Aceitar|Accetta|Continua|Conferma|Принять|Продолжить|Подтвердить)|(?:に進む|を修正|を採用|してください|を続ける)$/i;
    const tools = /^(?:下[载載]|复制|複製|分享|预览|預覽|更多|重[试試]|播放|[暂暫]停|停止|回复|回覆|其他选项|其他選項|ダウンロード|共有|プレビュー|コピー|回答をコピー|再生|一時停止|返信|その他のオプション|動画の長さ|Download|Copy|Share|Play|Pause|Stop|Reply|More options|Video duration|다운로드|복사|공유|미리보기|재생|일시정지|더보기|Herunterladen|Kopieren|Teilen|Vorschau|Télécharger|Copier|Partager|Aperçu|Descargar|Copiar|Compartir|Vista previa|Baixar|Scarica|Condividi|Скачать|Копировать|Поделиться)/i;
    function read(el) {
      if (el.matches('br')) return '\n';
      if (!visible(el)) return '';
      const desc = el.matches(button) ? label(el) : '';
      if (desc && (tools.test(desc) || action(el))) return '';
      const filename = name(desc);
      const kind = el.matches(video) || /動画|视频|影片|視訊|open (?:animated )?video|\.(mp4|mov|m4v|webm)$/i.test(desc) || /\.(mp4|mov|m4v|webm)$/i.test(filename) ? 'video' :
        el.matches(audioEl) || /音声|音频|音訊|open audio|\.(wav|mp3|m4a|ogg|flac)$/i.test(desc) || /\.(wav|mp3|m4a|ogg|flac)$/i.test(filename) ? 'audio' :
        el.matches('img') || /画像|图片|圖片|open image/i.test(desc) || /\.(jpe?g|png|webp|avif|gif)$/i.test(filename) ? 'image' : '';
      if (kind) {
        const r = el.getBoundingClientRect();
        if (kind === 'video' || kind === 'audio' || desc || r.width >= 120 && r.height >= 90) {
          elements.push(el);
          counts[kind]++;
          media.push({kind,label:filename || (kind === 'video' ? '视频 ' : kind === 'audio' ? '音频 ' : '图片 ') + counts[kind]});
        }
        return '\n';
      }
      if (filename) return '\n' + filename + '\n';
      const style = getComputedStyle(el);
      const explicit = el.matches(option) || style.borderTopStyle === 'dashed';
      if (el !== last.box && (explicit || el.matches(control))) {
        const s = safe(el.innerText || '');
        if ((explicit || last.agent && el.matches(button) && positive.test(s)) &&
            s && s.length <= 240 && !s.includes('\n') && !tools.test(s) && !tools.test(desc) && !action(el)) options.push(s);
        return '\n';
      }
      const body = Array.from(el.childNodes, n => n.nodeType === 3 ? n.nodeValue : n.nodeType === 1 ? read(n) : '').join('');
      return style.display.startsWith('inline') ? body : '\n' + body + '\n';
    }
    const text = safe(turn.map(r => read(r.box)).join('\n'));
    if (!last.agent && !options.length || !text && !media.length && !options.length) return null;
    const expiry = /(?:[过過]期(?:时[间間]|時間)?|失效时间|失效時間|到期時間|有效(?:期)?至|有效期限|有効期限|期限切れ|expires?(?: at| on)?|expiration(?: date| time)?)\s*[:：]?\s*(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:JST|UTC|GMT|CST)(?:[+-]\d{1,2}(?::?\d{2})?)?)?)/gi;
    const expires = Array.from(text.matchAll(expiry), m => m[1]);
    const busy = '[aria-busy="true"],[data-streaming="true"]';
    const streaming = !!last.box.closest(busy) ||
      Array.from(last.box.querySelectorAll(busy + ',[role="progressbar"]')).some(visible) ||
      Array.from(document.querySelectorAll(button)).some(el =>
        el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}) && !el.closest('nav,aside,[hidden],[inert],[aria-hidden="true"]') &&
        (el.matches('[data-testid="hatch-composer-stop-button"]') ||
        [label(el),el.innerText].some(s => ${STOP}.test((s || '').trim()))));
    const sample = {text,options,expires,media,streaming};
    ${result ? `if (!start || !last.agent || !self(rows[start-1]) || streaming || options.length ||
        JSON.stringify(sample) !== ${JSON.stringify(JSON.stringify(result.sample))}) return null;
      const matches = elements.filter((_, i) => media[i].kind === '${result.kind}');
      if (matches.length !== 1) return null;
      const tag = '${result.kind === 'video' ? 'video' : result.kind === 'audio' ? 'audio' : 'img'}';
      const nodes = matches[0].matches(tag) ? matches : Array.from(matches[0].querySelectorAll(tag)).filter(visible);
      if (nodes.length !== 1) return null;
      const node = nodes[0];
      if (tag === 'img' && (!node.complete || !node.naturalWidth)) return null;
      return node.currentSrc || node.src || null;` : 'return sample;'}
  })()`;
}
