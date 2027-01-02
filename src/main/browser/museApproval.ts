// 只识别可操作的公开分享确认卡（兼容中/繁/英/日/韩/德/法/西/葡/意/俄多语言），不从聊天引用、隐藏历史或普通按钮推断授权。
export function buildPublicUploadScript(): string {
  return String.raw`(() => {
    const visible = e => !e.closest('[hidden],[inert],[aria-hidden="true"],[aria-disabled="true"],:disabled') &&
      e.checkVisibility({ checkOpacity:true, checkVisibilityCSS:true }) && e.getBoundingClientRect().height > 0;
    const buttons = Array.from(document.querySelectorAll('button,[role="button"]')).filter(visible);
    const label = b => (b.innerText || b.getAttribute('aria-label') || '').trim();
    const deny = buttons.filter(b =>
      /^(deny(?: all)?|reject(?: all)?|decline|don['’]t allow|do not allow|拒绝|拒絕|全部拒绝|全部拒絕|不允许|不允許|拒否|不許可|許可しない|すべて却下|거부|거절|모두 거부|허용 안 함|ablehnen|alle ablehnen|verweigern|nicht zulassen|refuser|tout refuser|ne pas autoriser|denegar|rechazar|no permitir|negar|recusar|não permitir|rifiuta|nega|non consentire|отклонить|запретить)$/i.test(label(b))
    );
    if (!deny.length) return null;
    for (const b of buttons) {
      if (!/^(allow(?: once| always| all)?|permit|approve|允许|允許|允许一次|允許一次|全部允许|全部允許|始终允许|始終允許|許可|許可する|一度だけ許可|一度だけすべて許可|すべて許可|허용|한 번 허용|모두 허용|zulassen|einmal zulassen|erlauben|autoriser|autoriser une fois|permitir|permitir una vez|permitir uma vez|consenti|consenti una volta|разрешить)$/i.test(label(b))) continue;
      for (let box = b.parentElement; box && box !== document.body; box = box.parentElement) {
        if (!deny.some(d => box.contains(d))) continue;
        const t = (box.innerText || '').trim();
        if (t.length > 1800) break;
        const hasUpload =
          /upload|上传|上傳|アップロード|업로드|hochladen|téléverser|importer|subir|cargar|enviar|carregar|caricare|загрузить/i.test(t);
        const hasPublicLink =
          /public (?:download )?link|anyone with (?:the )?link|anyone who has (?:the )?link|公开(?:下载)?链接|公開(?:下載)?(?:連結|鏈接)|拥有链接的任何人|擁有連結的任何人|知道链接的任何人|知道連結的任何人|公開(?:ダウンロード)?リンク|リンクにアクセスしたすべての人|リンクを(?:知っている|持っている)|공개\s*(?:다운로드\s*)?링크|링크가 있는 모든|öffentliche[rn]?\s*link|jeder mit (?:dem )?link|lien\s*public|toute personne (?:disposant|ayant) (?:du )?lien|enlace\s*público|cualquier persona con el enlace|link\s*público|qualquer pessoa com o link|link\s*pubblico|chiunque abbia il link|публичн\w*\s*ссылк|любой.{0,12}ссылк/i.test(t);
        if (!hasUpload || !hasPublicLink) continue;
        const file = t.match(/(?:^|[\s「“"'：:])([\p{L}\d_.()-]{1,160}\.[a-z0-9]{2,6})(?=$|[\s」”"'，。,;])/iu)?.[1] || '';
        const size = t.match(/\b[\d,.]+\s*(?:bytes?\b|[KMGT]?i?B\b|字节|字節|位元組|バイト|바이트|octets?\b|байт)/i)?.[0] || '';
        const expires = t.match(/(?:in\s*)?\d+\s*(?:hours?|hrs?|小时|小時|時間後?|days?|天|日|시간|일|stunden|tage|heures|jours|horas|días|dias|ore|giorni|часов|часа|дней)/i)?.[0] || '';
        return {approval:{file,size,expires}};
      }
    }
    return null;
  })()`;
}
