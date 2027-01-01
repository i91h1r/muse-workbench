import { setTimeout as delay } from 'node:timers/promises';
import type { WebContents } from 'electron';
import { outputMediaKind, type DialogueProbe, type ProjectTask } from '../../shared/collaboration';
import type { Inspection, PoolWorker } from '../collaboration/pool';
import { buildComposerScript, sendMusePrompt } from './museComposer';
import { buildMuseTaskProbeScript } from './museTaskMonitor';
import { collectMuseResult } from './museResult';
import { MUSE_HOME_URL } from './uaAndPolicy';
import { stopReason } from '../collaboration/dialogue';

// 只采信账号菜单内明确标注的余额。未展示、只有比例或文案不明确时不推算。
export function visibleBalance(text:string) {
  const normalized = text.normalize('NFKC').trim().replace(/\s+/g,' ');
  const match = normalized.match(/^(?:剩[余餘](?:[额額]度|[积積]分|[点點][数數])|(?:credits?|quota) remaining|remaining (?:credits?|quota)|残りクレジット|クレジット残高)\s*[:：]?\s*(\d{1,8})$/i)
    ?? normalized.match(/^(\d{1,8})\s*(?:credits? remaining|クレジット残り)$/i);
  return match ? Number(match[1]) : undefined;
}

export function accountProbeScript(prompt:string, allowHistory = false) {
  return String.raw`(() => {
    const visible=e=>!e.closest('[hidden],[inert],[aria-hidden="true"]') &&
      e.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}) && e.getBoundingClientRect().height>0;
    const shown=sel=>Array.from(document.querySelectorAll(sel)).filter(visible);
    const login=shown('button,[role="button"],h1,h2,a').some(e=>
      /^(?:登录|登入|登錄|登录或创建账户|登入或建立帳號|ログイン|サインイン|log in|sign in|log in or sign up)$/i.test((e.innerText||e.getAttribute('aria-label')||'').trim()));
    const balance=${visibleBalance.toString()};
    const fields=shown('header,nav,aside,[data-testid*="credit" i],[aria-label*="credit" i]').flatMap(e=>
      e.closest('main article,[data-role="assistant"],[data-role="user"],[data-message-id],form') ? [] :
        [...(e.innerText||'').split('\n'),e.getAttribute('aria-label')||'']);
    const counts=[...new Set(fields.map(balance).filter(x=>x!==undefined))];
    const remaining=counts.length===1?counts[0]:undefined;
    const page=${buildMuseTaskProbeScript()};
    const composer=${buildComposerScript('inspect',prompt,[],allowHistory)};
    const chatLoading=Array.from(document.querySelectorAll('[role="status"][aria-busy="true"]')).some(e=>
      /^(?:チャットを読み込み中|loading chat|正在加[载載](?:聊天|对话|對話)|[载載]入(?:聊天|對話))(?:…|\.{3})?$/i.test((e.getAttribute('aria-label')||'').trim()));
    if (login) return {state:'login'};
    if (page.approval || page.isPaused) return {state:'blocked',remaining};
    if (page.limitKind==='quota'||(page.quotaBannerCount||0)>0||remaining===0) return {state:'quota',remaining:0,errorText:page.quotaBannerText||page.errorLabel||undefined};
    if (page.limitKind==='rate') return {state:'rate',remaining};
    if (page.isWorking || composer==='busy') return {state:'busy',remaining};
    if (chatLoading) return {state:'loading',remaining};
    if (page.isError || composer==='draft' || composer==='uncertain') return {state:'blocked',remaining};
    return {state:composer==='ready'?'ready':'loading',remaining};
  })()`;
}

export function productionPage(wc:WebContents, task:ProjectTask, readDialogue:(url:string,prompt?:string)=>Promise<DialogueProbe>):PoolWorker {
  let url='';
  const current=()=>!wc.isDestroyed() && !wc.isLoadingMainFrame() && wc.getURL().startsWith('https://muse.ai/');
  const close=()=>{ if (!wc.isDestroyed()) wc.close({waitForBeforeUnload:false}); };
  const kind = outputMediaKind(task.output);
  wc.setWindowOpenHandler(()=>({action:'deny'}));
  wc.setAudioMuted(true);
  wc.setBackgroundThrottling(false);
  return {
    async inspect(){
      const timeout=setTimeout(close,45000);
      try {
        await wc.loadURL(MUSE_HOME_URL+'/').catch((err: unknown) => {
          const code = (err as { code?: string; errno?: number } | null)?.code;
          const errno = (err as { errno?: number } | null)?.errno;
          if (code === 'ERR_ABORTED' || errno === -3) return;
          throw err;
        });
        const code=accountProbeScript(task.prompt, true);
        let previous='';
        for (let i=0;i<50;i++) {
          if (wc.isDestroyed()) throw new Error('页面已关闭');
          if (wc.isLoadingMainFrame()) { await delay(350); continue; }
          if (!current()) return {state:'login',preview:null};
          const found:Omit<Inspection,'preview'>=await wc.executeJavaScriptInIsolatedWorld(1001,[{code}]);
          if (found.state!=='loading' && found.state===previous) {
            if (found.state!=='ready') return {...found,preview:null};
            url=wc.getURL();
            const preview=await readDialogue(url);
            if (preview && ('approval' in preview || 'text' in preview && preview.options.length)) return {state:'blocked',preview};
            if (stopReason(preview)) return {state:'busy',preview};
            return {...found,preview};
          }
          previous=found.state;
          await delay(350);
        }
        return {state:'blocked',preview:null};
      } finally { clearTimeout(timeout); }
    },
    async submit(preview,paths){
      if (!current() || wc.getURL()!==url) return {state:'missing'};
      return {state:await sendMusePrompt(wc,url,task.prompt,preview,paths,true)};
    },
    async read(){
      if (!current()) throw new Error('页面已变化');
      const active=wc.getURL();
      const sample=await readDialogue(active,task.prompt);
      url=active;
      return {sample};
    },
    collect:sample=>collectMuseResult(wc,url,task.prompt,sample,kind),
    close,
  };
}

