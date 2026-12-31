// 只识别可操作的公开分享确认卡，不从聊天引用、隐藏历史或普通的 Allow 按钮推断授权。
export function buildPublicUploadScript(): string {
  return String.raw`(() => {
    const visible = e => !e.closest('[hidden],[inert],[aria-hidden="true"],[aria-disabled="true"],:disabled') &&
      e.checkVisibility({ checkOpacity:true, checkVisibilityCSS:true }) && e.getBoundingClientRect().height > 0;
    const buttons = Array.from(document.querySelectorAll('button,[role="button"]')).filter(visible);
    const label = b => (b.innerText || b.getAttribute('aria-label') || '').trim();
    const deny = buttons.filter(b => /^(deny|拒绝|拒絕|不允許|不允许|拒否|不許可|許可しない)$/i.test(label(b)));
    if (!deny.length) return null;
    for (const b of buttons) {
      if (!/^(allow(?: once| always)?|允许|允許|許可|許可する)$/i.test(label(b))) continue;
      for (let box = b.parentElement; box && box !== document.body; box = box.parentElement) {
        if (!deny.some(d => box.contains(d))) continue;
        const t = (box.innerText || '').trim();
        if (t.length > 1800) break;
        if (!/upload|上传|上傳|アップロード/i.test(t) ||
            !/public (?:download )?link|anyone with the link|公开(?:下载)?链接|公開(?:下載)?(?:連結|鏈接)|擁有連結的任何人|知道連結的任何人|公開(?:ダウンロード)?リンク|リンクを(?:知っている|持っている)/i.test(t)) continue;
        const file = t.match(/(?:^|[\s「“"'：:])([\p{L}\d_.()-]{1,160}\.[a-z0-9]{2,6})(?=$|[\s」”"'，。])/iu)?.[1] || '';
        const size = t.match(/\b[\d,.]+\s*(?:bytes?\b|[KMGT]?i?B\b|字节|位元組|バイト)/i)?.[0] || '';
        const expires = t.match(/(?:in\s*)?\d+\s*(?:hours?|hrs?|小时|小時|時間|days?|天|日)/i)?.[0] || '';
        return {approval:{file,size,expires}};
      }
    }
    return null;
  })()`;
}
