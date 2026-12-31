import { strict as assert } from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { app, BrowserWindow, session, WebContentsView } from 'electron';
import { buildMuseDialogueScript } from '../../src/main/browser/museDialogue';
import { buildPublicUploadScript } from '../../src/main/browser/museApproval';
import { buildMuseTaskProbeScript } from '../../src/main/browser/museTaskMonitor';
import { buildPageMediaScanScript } from '../../src/main/downloads/pageMediaScanner';
import { collectMuseResult } from '../../src/main/browser/museResult';
import { accountProbeScript } from '../../src/main/browser/productionPage';
import { sendMusePrompt } from '../../src/main/browser/museComposer';

const profile = mkdtempSync(join(tmpdir(), 'muse-dialogue-test-'));
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.commandLine.appendSwitch('disable-background-networking');

app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest((req, done) => done({ cancel: /^https?:/.test(req.url) }));
  const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
  const wc = window.webContents;
  async function read(html: string) {
    const content = '<main aria-label="チャットメッセージ">' + html + '</main>';
    await wc.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(content));
    const original = await wc.executeJavaScript('document.body.innerHTML');
    const code = buildPublicUploadScript() + ' || ' + buildMuseDialogueScript();
    const value = await wc.executeJavaScriptInIsolatedWorld(1001, [{ code }]);
    assert.equal(await wc.executeJavaScript('document.body.innerHTML'), original);
    return value;
  }

  const me = '<div><p>自分: 测试草稿</p><button aria-label="返信"></button></div>';
  const muse = (s: string) => '<div><div>' + s + '</div><button aria-label="リアクションする"></button><button aria-label="返信"></button></div>';
  const video = (name: string, time: string) => '<button aria-label="アニメーション動画「' + name +
    '」を開く">動画の長さ: 0:06</button>，过期时间 <span>' + time + ' JST</span>。';
  const history = muse('之前的反馈') + me + muse('新版已生成') +
    muse(video('original.mp4', '2026-12-30 13:43:06') + video('web.mp4', '2026-12-30 13:43:07') +
      '<p>中段加速</p><button>接受新版</button><button>再修中段</button><a href="https://example.test/">临时链接</a>');
  const current = await read(history);
  assert.deepEqual(current.options, ['接受新版', '再修中段']);
  assert.deepEqual(current.media.map((item: {label: string}) => item.label), ['original.mp4', 'web.mp4']);
  assert.deepEqual(current.expires, ['2026-12-30 13:43:06 JST', '2026-12-30 13:43:07 JST']);
  assert.match(current.text, /新版已生成/);
  assert.doesNotMatch(current.text, /之前的反馈|草稿|临时链接/);
  assert.deepEqual(await read(history + me), { userTurn: true });
  assert.deepEqual((await read(history + me + muse('已修改'))).options, []);
  assert.equal((await read(history + '<button aria-label="停止生成"></button>')).streaming, true);
  const prompt = '<h2>Allow Muse to upload this file and create a public link?</h2>' +
    '<p>Muse 想将 shot_web.mp4 上传到 Muse 临时存储并创建公开下载链接。</p>' +
    '<div>Size 1890456 B</div><div>Visibility Anyone with the link can access this file</div><div>Expires In 48 hr</div>';
  const buttons = '<div><button>Allow</button><button>Deny</button></div>';
  assert.deepEqual(await read('<section>' + prompt + buttons + '</section>'), {
    approval: { file: 'shot_web.mp4', size: '1890456 B', expires: 'In 48 hr' },
  });
  assert.equal(await read('<section hidden>' + prompt + buttons + '</section>'), null);
  assert.equal(await read('<section>' + prompt + '</section>'), null);
  assert.equal(await read('<section>Microphone' + buttons + '</section>'), null);
  assert.deepEqual(await read(history + '<p role="alert">Insufficient credits</p>'), { limit: true, kind: 'quota' });
  assert.deepEqual(await read(me + '<div role="alert">本次请求已达到生成上限</div>'), { limit: true, kind: 'request' });
  assert.equal(await read('<div role="alert" hidden>额度已用完</div>'), null);
  console.log('PASS · active turn, media, options, streaming and public upload permission');
  // 不加作者或消息类型标记，单靠本地化的回复与表情按钮区分发言方。
  for (const ui of [
    {
      lang: 'zh-CN', me: '你', reply: '回复', react: '添加反应', latest: '新镜头已生成',
      video: '打开视频', image: '打开图片', expires: '过期时间', stop: '停止生成',
      choices: ['接受新版', '修改运镜'], share: '允许上传文件并创建公开下载链接吗？',
      allow: '允许', deny: '拒绝', duration: '48 小时',
    },
    {
      lang: 'zh-TW', me: '我', reply: '回覆', react: '新增回應', latest: '新鏡頭已產生',
      video: '開啟影片', image: '開啟圖片', expires: '過期時間', stop: '停止產生',
      choices: ['繼續下一段', '修改運鏡'], share: '允許上傳檔案並建立公開下載連結嗎？',
      allow: '允許', deny: '拒絕', duration: '48 小時',
    },
    {
      lang: 'ja', me: '自分', reply: '返信', react: 'リアクションを追加', latest: '新しい動画が完成しました',
      video: '動画を開く', image: '画像を開く', expires: '有効期限', stop: '生成を停止',
      choices: ['次へ進む', 'カメラの動きを修正'], share: 'ファイルをアップロードして公開リンクを作成しますか？',
      allow: '許可する', deny: '許可しない', duration: '48 時間',
    },
    {
      lang: 'en', me: 'You', reply: 'Reply to message', react: 'Add reaction', latest: 'The new shot is ready',
      video: 'Open video', image: 'Open image', expires: 'Expires at', stop: 'Stop generating',
      choices: ['Accept this version', 'Revise the camera move'], share: 'Allow upload and create a public link?',
      allow: 'Allow', deny: 'Deny', duration: 'In 48 hours',
    },
  ]) {
    const action = (label: string) => `<button aria-label="${label}"></button>`;
    const assistant = (body: string) => `<div><div>${body}</div>${action(ui.react)}${action(ui.reply)}</div>`;
    const own = `<div><p>${ui.me}: draft-01</p>${action(ui.reply)}</div>`;
    const date = '2026-12-30 13:43:06 JST';
    const conversation = assistant('old-01') + own + assistant(ui.latest) +
      assistant(action(ui.video + '「demo.mp4」') + action(ui.image + '「demo.png」') +
        `<p>${ui.expires}: <span>${date}</span></p>` + ui.choices.map(s => `<button>${s}</button>`).join(''));
    const result = await read(conversation);
    assert.equal(result?.text, ui.latest + '\n' + ui.expires + ': ' + date, ui.lang);
    assert.deepEqual(result.options, ui.choices, ui.lang);
    assert.deepEqual(result.media, [{ kind: 'video', label: 'demo.mp4' }, { kind: 'image', label: 'demo.png' }], ui.lang);
    assert.deepEqual(result.expires, [date], ui.lang);
    assert.equal(result.streaming, false, ui.lang);
    assert.equal((await read(conversation + action(ui.stop)))?.streaming, true, ui.lang);
    assert.deepEqual(await read(conversation + own), { userTurn: true }, ui.lang);

    const card = `<section><p>${ui.share}</p><p>demo.mp4 24 MB</p><p>${ui.duration}</p>` +
      `<button>${ui.allow}</button><button>${ui.deny}</button></section>`;
    assert.deepEqual(await read(conversation + card), {
      approval: { file: 'demo.mp4', size: '24 MB', expires: ui.duration },
    }, ui.lang);
    assert.deepEqual(await read(conversation + card.replace('<section>', '<section hidden>')), result, ui.lang);
  }
  console.log('PASS · zh-CN, zh-TW, ja, en · dialogue, options, media, expiry, streaming and upload consent');

  // 仅内存 HTML。独立会话拦截全部 HTTPS，绝不访问站点。
  const fixture = session.fromPartition('dialogue-test');
  const url = 'https://muse.ai/fixture';
  let served = 0;
  fixture.protocol.handle('https', request => {
    assert.equal(request.url, url);
    served++;
    return new Response('<meta charset="utf-8"><main aria-label="チャットメッセージ">' +
      muse('上一条回复') + '</main><form><textarea aria-label="メッセージ"></textarea>' +
      '<button type="button" aria-label="送信">发送</button></form><aside><button aria-pressed="false">承認</button></aside>', {
      headers: { 'Content-Type': 'text/html' },
    });
  });
  const view = new WebContentsView({ webPreferences: { session: fixture, sandbox: true, contextIsolation: true } });
  window.contentView.addChildView(view);
  view.setBounds({ x: 0, y: 0, width: 800, height: 600 });
  const page = view.webContents;
  await page.loadURL(url);
  window.hide();
  view.setVisible(false);
  view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
  window.contentView.removeChildView(view);
  const previous = await page.executeJavaScriptInIsolatedWorld(1001, [{ code: buildMuseDialogueScript() }]);
  assert.equal(previous.text, '上一条回复');
  const text = '保留原文。\n第二行 `示例` <test> "原文"';
  await page.executeJavaScript(`
    const input = document.querySelector('textarea'), send = document.querySelector('form button');
    window.clicks = 0;
    document.addEventListener('click', () => window.clicks++);
    send.onclick = () => {
      const user = document.createElement('div');
      user.dataset.role = 'user';
      user.textContent = input.value || input.innerText;
      document.querySelector('main').append(user);
      input.value = '';
    };
    input.value = '我的草稿';
  `);
  const submit = () => sendMusePrompt(page, url, text, previous);
  assert.equal(await submit(), 'draft');
  assert.equal(await page.executeJavaScript('input.value'), '我的草稿');
  await page.executeJavaScript('input.value = ""');
  assert.equal(await sendMusePrompt(page, url, text, { ...previous, text: '同网址的另一话题' }), 'missing');
  await page.executeJavaScript('document.body.insertAdjacentHTML("beforeend", ' + JSON.stringify('<section>' + prompt + buttons + '</section>') + ')');
  assert.equal(await submit(), 'blocked');
  await page.executeJavaScript('document.querySelector("section").remove()');
  await page.executeJavaScript('document.body.insertAdjacentHTML("beforeend", \'<div role="alert">Insufficient credits</div>\')');
  assert.equal(await submit(), 'quota');
  await page.executeJavaScript('document.querySelector("[role=alert]").remove()');
  await page.executeJavaScript('input.oninput = () => { document.querySelector("main").innerHTML = "切换了对话" }; true');
  assert.equal(await submit(), 'missing');
  await page.executeJavaScript('input.oninput = null; input.value = ""; document.querySelector("main").innerHTML = ' +
    JSON.stringify(muse('上一条回复')));
  assert.equal(await page.executeJavaScript('window.clicks'), 0);
  assert.equal(await submit(), 'sent');
  assert.equal(await page.executeJavaScript('document.querySelector("[data-role=user]").textContent'), text);
  assert.equal(await submit(), 'missing');
  assert.equal(await page.executeJavaScript('window.clicks'), 1);
  await page.executeJavaScript(`
    document.querySelector("[data-role=user]").remove();
    const editor = document.createElement("div");
    editor.setAttribute("aria-label","Message");
    editor.contentEditable = "true";
    editor.style.minHeight = "48px";
    input.replaceWith(editor);
    send.onclick = () => {
      const user = document.createElement("p");
      user.innerText = "自分: " + editor.innerText;
      const reply = document.createElement("button");
      reply.setAttribute("aria-label", "返信");
      user.append(reply);
      document.querySelector("main").append(user);
      editor.textContent = "";
    }; true;
  `);
  assert.equal(await submit(), 'sent');
  assert.equal(await page.executeJavaScript('window.clicks'), 2);
  assert.equal(served, 1);
  const setFixture = async (html: string) => {
    await page.executeJavaScript('document.body.innerHTML = ' + JSON.stringify(html));
  };
  const accountProbe = () => page.executeJavaScriptInIsolatedWorld(1001, [{ code: accountProbeScript('片段二') }]);
  for (const [login, balance] of [['登录','剩余额度'],['登入','剩餘額度'],['ログイン','残りクレジット'],['Log in','Remaining credits']]) {
    const form = '<form><textarea aria-label="Message"></textarea><button type="button">Send</button></form>';
    await setFixture('<button>' + login + '</button>' + form);
    assert.equal((await accountProbe()).state, 'login');
    await setFixture('<aside>' + balance + '：０</aside>' + form);
    assert.equal((await accountProbe()).state, 'quota');
    await setFixture('<header>' + balance + ' 12</header><main><div data-role="assistant">' + balance + ' 0</div></main>' + form);
    assert.deepEqual(await accountProbe(), {state:'ready',remaining:12});
    await setFixture('<header>' + balance + ' 10%</header><main><div data-role="user">上个片段</div></main>' + form);
    assert.deepEqual(await accountProbe(), {state:'blocked',remaining:undefined});
  }
  console.log('PASS · account checks in four languages, no estimates and no prior user turns');
  const statusRow = (label: string) =>
    '<aside style="position:fixed;right:0;top:0;width:260px;text-align:center"><div><h2>Muse</h2><p>' + label + '</p></div></aside>';
  const probeStatus = () => page.executeJavaScript(buildMuseTaskProbeScript());
  for (const [working, paused, idle, failed, disconnected, quota, request, rate, download, videoLabel] of [
    ['处理中', '等待确认', '已连接', '生成失败', '连接断开', '额度已用尽', '本次请求达到上限', '请求过于频繁', '下载', '视频'],
    ['處理中', '等待確認', '已連線', '生成失敗', '連線中斷', '額度已用盡', '本次請求達到上限', '請求過於頻繁', '下載', '影片'],
    ['Processing', 'Waiting for confirmation', 'Connected', 'Generation failed', 'Connection lost',
      'Insufficient credits', 'This request has reached its limit', 'Too many requests', 'Download', 'Video'],
    ['処理中', '確認待ち', '接続済み', '生成に失敗', '接続が切れました', 'クレジットが不足しています',
      'このリクエストは上限に達しました', 'リクエストが多すぎます', 'ダウンロード', '動画'],
  ]) {
    for (const [label, expected] of [[working, 'isWorking'], [paused, 'isPaused'], [idle, 'isExplicitIdle'],
      [failed, 'isError'], [disconnected, 'isError']]) {
      await setFixture(statusRow(label) + '<div role="alert" hidden>' + quota + '</div><main>' + quota + '</main>');
      const state = await probeStatus();
      assert.deepEqual(['isWorking', 'isPaused', 'isExplicitIdle', 'isError'].filter(k => state[k]), [expected], label);
      assert.equal(state.limitKind, undefined, label);
    }
    for (const [label, kind] of [[quota, 'quota'], [request, 'request'], [rate, 'rate']]) {
      await setFixture('<div role="dialog">' + label + '</div>');
      const state = await probeStatus();
      assert.equal(state.isError, true, label);
      assert.equal(state.limitKind, kind, label);
    }
    await setFixture('<video preload="none" aria-label="' + videoLabel + '" src="data:video/mp4;base64,AAAA"></video>' +
      '<a download href="/original.mp4">' + download + '</a><a download="片段.mp4" href="/other.mp4">' + download + '</a>');
    const media = await page.executeJavaScript(buildPageMediaScanScript());
    assert.deepEqual(media.map((m: {label: string}) => m.label), ['', '', '片段.mp4'], download);
  }
  // 模拟 pageTranslator 的原文缓存。节点改为新状态后，上一轮原文不应再次生效。
  await setFixture(statusRow('影片準備階段'));
  await page.executeJavaScript(`(() => {
    const node = document.querySelector('aside p').firstChild;
    const textMap = new WeakMap([[node, {orig: 'Preparing video project', translated: node.nodeValue, lang: 'zh-TW'}]]);
    globalThis[Symbol.for('__muse_tr_ctrl__')] = { textMap };
  })()`);
  assert.equal((await probeStatus()).isWorking, true);
  await page.executeJavaScript("document.querySelector('aside p').firstChild.nodeValue = '接続済み'");
  const changed = await probeStatus();
  assert.equal(changed.isExplicitIdle, true);
  assert.equal(changed.isWorking, false);
  assert.equal(changed.statusLabel, '接続済み');
  // 真实 muse.ai DOM 结构回归测试（使用 [aria-label="チャットメッセージ"] + .hatch-agent-bubble-bg，无 <main> 标签）
  await setFixture(
    statusRow('リンク済み') +
      '<header><p>1週間の動画生成上限</p><button type="button">Upgrade</button></header>' +
      '<div aria-label="チャットメッセージ"><div class="hatch-chat-groupable-bubble" style="width:460px"><p>1週間の動画生成上限に達しました。さらに動画を作成するには、今すぐアップグレードしてください。</p><div role="button">アップグレード</div></div></div>',
  );
  const withUpgradeBanner = await probeStatus();
  assert.equal(withUpgradeBanner.quotaBannerCount, 1);
  assert.ok(String(withUpgradeBanner.quotaBannerText).includes('動画生成上限'));
  // 升级卡滚出虚拟列表后，真实助手气泡里「工具只说「最近7天上限已达」」仍须被识别
  await setFixture(
    statusRow('リンク済み') +
      '<div aria-label="チャットメッセージ"><div class="hatch-chat-groupable-bubble"><div class="hatch-agent-bubble-bg" style="width:480px">视频额度这边没有确切恢复时间——工具只说「最近7天上限已达」，不给具体时刻，我查不到更细的。按这个说法推算：1 月 2 日下午起名额会陆续腾出来。</div></div></div>',
  );
  const textOnlyVideoLimit = await probeStatus();
  assert.equal(textOnlyVideoLimit.quotaBannerCount, 1);
  // 产出新视频后历史提示自动失效
  await setFixture(
    statusRow('リンク済み') +
      '<div aria-label="チャットメッセージ"><div class="hatch-chat-groupable-bubble"><div class="hatch-agent-bubble-bg" style="width:480px">视频额度这边没有确切恢复时间——工具只说「最近7天上限已达」</div></div><div data-hatch-video-wrapper="true" style="width:320px;height:240px"></div></div>',
  );
  const afterNewVideo = await probeStatus();
  assert.equal(afterNewVideo.quotaBannerCount, 0);
  assert.equal(served, 1);
  console.log('PASS · four-language task states, limits, media labels and translated status changes');
  for (const [editor, button, approve, deny] of [
    ['输入消息', '发送消息', '允许', '拒绝'],
    ['輸入訊息', '傳送訊息', '允許', '拒絕'],
    ['メッセージを入力', 'メッセージを送信', '許可する', '許可しない'],
    ['Message', 'Send message', 'Allow', 'Deny'],
  ]) {
    await setFixture('<main>' + muse('上一条回复') + '</main><form><textarea aria-label="' + editor +
      '"></textarea><button type="button">' + button + '</button></form><aside><button>' + approve + '</button><button>' + deny + '</button></aside>');
    assert.equal(await submit(), 'blocked', approve);
    assert.equal(await page.executeJavaScript('document.querySelector("textarea").value'), '');
    await page.executeJavaScript(`
      document.querySelector("aside").remove();
      document.querySelector("form button").onclick = () => {
        const user = document.createElement("p");
        user.dataset.role = "user";
        user.textContent = document.querySelector("textarea").value;
        document.querySelector("main").append(user);
      }; true;`);
    assert.equal(await submit(), 'sent', editor);
  }
  console.log('PASS · four-language composer, permission guard, visible echo');
  {
    const { writeFile, symlink } = await import('node:fs/promises');
    const photo = join(profile, '参考 图.png'), clip = join(profile, 'shot.mp4');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4z8DwHwAFAAH/F1FwBgAAAABJRU5ErkJggg==', 'base64');
    await writeFile(photo, png);
    await writeFile(clip, Buffer.from('000000186674797069736f6d0000020069736f6d69736f32', 'hex'));
    const files = [photo, clip];
    const sendFiles = (paths = files) => sendMusePrompt(page, url, text, previous, paths);
    const setupFiles = async (mode = '', ui = ['Attach files', 'Remove', 'Message', 'Send']) => {
      const [attach, remove, editor, send] = ui;
      await setFixture('<main>' + muse('上一条回复') + '</main><form>' +
        '<input type="file" accept="image/*,.mp4" hidden multiple>' +
        '<button type="button">' + attach + '</button><textarea aria-label="' + editor + '"></textarea>' +
        '<button type="button" id="submit">' + send + '</button><section></section></form>');
      await page.executeJavaScript(`(() => {
        const mode = ${JSON.stringify(mode)}, form = document.querySelector('form');
        const picker = form.querySelector('input'), area = form.querySelector('textarea'), box = form.querySelector('section');
        const main = document.querySelector('main');
        window.sent = 0; window.uploads = []; window.rushed = false;
        picker.onchange = () => {
          const list = Array.from(picker.files);
          window.uploads.push(list.map(f => [f.name,f.type,f.size]));
          for (const f of list) {
            const card = document.createElement('div');
            card.dataset.attachment = '';
            card.innerHTML = '<span></span><button type="button">' + ${JSON.stringify(remove)} + '</button>';
            card.firstChild.textContent = mode === 'wrong' ? 'other.png' : f.name;
            box.append(card);
          }
          if (mode === 'progress') {
            const p = document.createElement('progress');
            box.append(p);
            setTimeout(() => p.remove(), 800);
          }
          if (mode === 'approval') box.insertAdjacentHTML('beforeend','<button>允許</button><button>拒絕</button>');
          if (mode === 'failure') box.insertAdjacentHTML('beforeend','<div>アップロードに失敗</div>');
          if (mode === 'changed') main.textContent = '另一话题';
          if (mode === 'extra') box.append(box.firstChild.cloneNode(true));
          if (mode === 'mixed') box.firstChild.dataset.filename = 'other.mp4';
          if (mode === 'draft') area.value = '保留草稿';
          if (mode === 'replace') {
            const dt = new DataTransfer();
            list.forEach(f => dt.items.add(new File(['other'], f.name, {type:f.type})));
            picker.files = dt.files;
          }
          if (mode === 'reset') picker.value = '';
          if (mode === 'late') area.oninput = () => box.append(box.firstChild.cloneNode(true));
        };
        form.querySelector('#submit').onclick = () => {
          window.rushed = !!box.querySelector('progress');
          window.sent++;
          const user = document.createElement('p');
          user.dataset.role = 'user';
          user.textContent = area.value;
          main.append(user);
        };
      })()`);
    };
    for (const [mode, ...ui] of [
      ['progress', '上传文件', '移除', '输入消息', '发送'],
      ['reset', '上傳檔案', '刪除', '輸入訊息', '傳送訊息'],
      ['', 'ファイルを添付', '添付ファイルを削除', 'メッセージ', '送信'],
      ['', 'Attach files', 'Remove', 'Message', 'Send message'],
    ]) {
      await setupFiles(mode, ui);
      assert.equal(await sendFiles(), 'sent', ui[0]);
      assert.deepEqual(await page.executeJavaScript('[window.sent, window.rushed, window.uploads]'),
        [1, false, [[['参考 图.png', 'image/png', png.length], ['shot.mp4', 'video/mp4', 24]]]]);
    }
    const linked = join(profile, 'link.png'), wrong = join(profile, 'wrong.png');
    await symlink(photo, linked);
    await writeFile(wrong, 'plain text');
    await setupFiles();
    for (const paths of [[photo, photo], [linked], [wrong], ['relative.png']]) {
      assert.equal(await sendFiles(paths), 'attachment');
    }
    await page.executeJavaScript('document.querySelector("input").accept = "image/*"');
    assert.equal(await sendFiles(), 'attachment');
    await page.executeJavaScript('document.querySelector("input").accept = ""; document.querySelector("input").multiple = false');
    assert.equal(await sendFiles(), 'attachment');
    await page.executeJavaScript('document.querySelector("input").multiple = true; document.querySelector("textarea").value = "草稿"');
    assert.equal(await sendFiles(), 'draft');
    await page.executeJavaScript('document.querySelector("textarea").value = ""; document.querySelector("section").innerHTML = "<div data-attachment>old.png</div>"');
    assert.equal(await sendFiles(), 'attachment');
    assert.equal(await submit(), 'blocked');
    assert.deepEqual(await page.executeJavaScript('[window.sent, window.uploads.length]'), [0, 0]);
    for (const [mode, expected] of [['wrong', 'attachment'], ['mixed', 'attachment'], ['extra', 'attachment'], ['replace', 'attachment'],
      ['late', 'attachment'], ['changed', 'missing'], ['approval', 'blocked'], ['draft', 'draft'], ['failure', 'attachment']]) {
      await setupFiles(mode);
      const before = await page.executeJavaScript('window.clicks');
      assert.equal(await sendFiles(), expected, mode);
      assert.deepEqual(await page.executeJavaScript('[window.sent, window.uploads.length, window.clicks]'), [0, 1, before], mode);
    }
    assert.equal(served, 1);
    console.log('PASS · four-language local media, progress, drafts, mismatched files, unchanged topic and permission guards');
  }
  {
    const picture = '<img width="160" height="120" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4z8DwHwAFAAH/F1FwBgAAAABJRU5ErkJggg==">';
    const own = '<div data-role="user">雪地</div>';
    const scene = (result: string) => '<main>' + muse('旧图' + picture) + own +
      '<div data-role="assistant">完成' + result + '</div></main>';
    const probe = () => page.executeJavaScriptInIsolatedWorld(1001, [{ code: buildMuseDialogueScript() }]);
    await setFixture(scene(picture));
    const visible = await probe();
    const data = await collectMuseResult(page, url, '雪地', visible, 'image');
    assert.equal(Buffer.from(data!).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(await collectMuseResult(page, url, '其它任务', visible, 'image'), null);
    assert.equal(await collectMuseResult(page, url, '雪地', visible, 'video'), null);
    await setFixture(scene(picture + picture));
    assert.equal(await collectMuseResult(page, url, '雪地', await probe(), 'image'), null);
    await setFixture(scene('<button aria-label="影片「demo.mp4」">' + picture + '</button>'));
    assert.equal(await collectMuseResult(page, url, '雪地', await probe(), 'video'), null);
    await setFixture(scene(picture) + '<div role="alert">額度已用盡</div>');
    assert.equal(await collectMuseResult(page, url, '雪地', visible, 'image'), null);
    assert.equal(served, 1);
    console.log('PASS · only current-turn media, no thumbnails, stale prompts, alerts or ambiguous images');
  }
  {
    const form = '<form><textarea aria-label="メッセージ"></textarea><button type="button">送信</button></form>';
    const histProbe = () => page.executeJavaScriptInIsolatedWorld(1001, [{ code: accountProbeScript('新任务', true) }]);
    await setFixture(
      '<main><div data-role="user">历史消息</div><div role="status" aria-busy="true" aria-label="フォーマットされたメッセージを読み込み中" style="height:80px"></div><div role="status" aria-busy="true" aria-label="画像を読み込み中" style="height:80px"></div></main>' + form,
    );
    assert.equal((await histProbe()).state, 'ready');
    await setFixture(
      '<main><div role="status" aria-busy="true" aria-label="チャットを読み込み中"></div></main>' + form,
    );
    assert.equal((await histProbe()).state, 'loading');
    await setFixture(
      '<main><div role="status" aria-busy="true" aria-label="動画を生成中" style="height:40px"></div></main>' + form,
    );
    assert.equal((await histProbe()).state, 'busy');
    console.log('PASS · continuous-history hidden fallback ignores UI skeletons while honoring chat-loading and generation busy');
  }
  page.close();
  console.log('PASS · detached editor, topic guard, draft, permission, one verified send in memory');
  window.destroy();
  app.quit();
}).catch(e => { console.error(e); app.exit(1); });

