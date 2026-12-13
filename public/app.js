'use strict';
/* Winnie. 画面の動作 */
const APP_TAB = 57; // 画面の版。サーバーの版が新しければ自動で読み直します
const $ = (s) => document.querySelector(s);

/* 端末ID（この端末だけが知る値）と、サーバーから発行される確認用の合言葉（トークン）。
   Safariのプライベートブラウズ等で保存できない場合も、画面が止まらないよう
   メモリ上に控えるフォールバック付きで読み書きします。 */
const memoryStore = {};
const store = {
  get(key) {
    try { return localStorage.getItem(key) ?? memoryStore[key] ?? null; }
    catch { return memoryStore[key] ?? null; }
  },
  set(key, value) {
    memoryStore[key] = value;
    try { localStorage.setItem(key, value); } catch {}
  },
  remove(key) {
    delete memoryStore[key];
    try { localStorage.removeItem(key); } catch {}
  },
};
function newDeviceId() {
  return (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(36).slice(2));
}
let deviceId = store.get('winnie_device');
if (!deviceId) {
  deviceId = newDeviceId();
  store.set('winnie_device', deviceId);
}
let deviceToken = store.get('winnie_token') || '';

async function api(path, opts = {}, retried = false) {
  const headers = { 'Content-Type': 'application/json', 'x-device-id': deviceId };
  if (deviceToken) headers['x-device-token'] = deviceToken;
  const res = await fetch(path, {
    method: opts.method || 'GET',
    headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (data && data.deviceToken) {
    deviceToken = data.deviceToken;
    store.set('winnie_token', deviceToken);
  }
  if (!res.ok) {
    /* 合言葉が合わない（保存できなかった／古くなった）場合は行き止まりにせず、
       新しい端末として登録し直して、同じ操作を1回だけやり直します。
       401の操作はサーバーで実行されていないので、二重送信にはなりません。 */
    if (res.status === 401 && data.code === 'device_auth' && !retried) {
      deviceId = newDeviceId();
      deviceToken = '';
      store.set('winnie_device', deviceId);
      store.remove('winnie_token');
      /* 新しい端末になったので、前の端末のお知らせ位置は引き継がない */
      store.remove('winnie_last_event');
      if (typeof lastEventId !== 'undefined') lastEventId = null;
      const result = await api(path, opts, true);
      loadProfile().catch(() => {});
      return result;
    }
    const err = new Error(data.error || 'うまくいかなかったよ。');
    err.status = res.status;
    throw err;
  }
  return data;
}
const post = (path, body) => api(path, { method: 'POST', body: body || {} });
/* ボタンの二重押し防止：処理中は押せなくし、終わったら戻す */
async function busy(btn, fn) {
  if (btn && btn.disabled) return;
  if (btn) btn.disabled = true;
  try { return await fn(); } finally { if (btn) btn.disabled = false; }
}

/* 合言葉（トークン）の作り直し：サーバーに新しい合言葉を発行してもらいます。
   受け取った新しい合言葉は、api() が自動でこの端末に覚え直します（古い合言葉は使えなくなります）。 */
async function reissueToken() {
  return post('/api/profile/token/reissue');
}

let myProfile = null;
const chats = {}; // key -> {type,id,el,poll}
let activeView = 'home';

/* ---------- 起動時の画像 ----------
 * 表示時間は3.5秒（ユーザー指定）。タップですぐ進めます。
 * 読み込みは裏で進み、3.5秒たてば読み込み中でも先に画面を出します。 */
function hideSplash(el) {
  el.classList.add('fade-out');
  setTimeout(() => { el.classList.add('hidden'); el.classList.remove('fade-out'); }, 380);
}
const splashStart = Date.now();
let splashDone = false;
function finishSplash() {
  if (splashDone) return;
  splashDone = true;
  hideSplash($('#splash'));
}
$('#splash').addEventListener('click', finishSplash);
setTimeout(() => { const hint = $('.splash-hint'); if (hint) hint.classList.add('show'); }, 1200);
setTimeout(finishSplash, 3500);
let markReady;
const appReady = new Promise((resolve) => { markReady = resolve; });
appReady.then(() => {
  const wait = Math.max(0, 3500 - (Date.now() - splashStart));
  setTimeout(finishSplash, wait);
});
/* 新しい版が出ていたら、古い画面のままにならないよう1回だけ自動で読み直します。
 * 同じ版では繰り返さないので、起動画像がループすることはありません。 */
function reloadForNewVersion(tab) {
  try {
    const key = 'winnie_reloaded_tab' + tab;
    if (sessionStorage.getItem(key)) return;
    sessionStorage.setItem(key, '1');
  } catch {}
  location.reload();
}
async function checkAppVersion() {
  try {
    const r = await fetch('healthz?vcheck=' + Date.now(), { cache: 'no-store' });
    const d = await r.json();
    const m = String((d && d.version) || '').match(/tab(\d+)/);
    if (m && Number(m[1]) > APP_TAB) reloadForNewVersion(m[1]);
  } catch {}
}
window.addEventListener('load', () => {
  checkAppVersion();
  setInterval(checkAppVersion, 60000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkAppVersion(); });
  const registerSw = () => {
    if ('serviceWorker' in navigator) {
      const hadController = !!navigator.serviceWorker.controller;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (hadController) reloadForNewVersion(APP_TAB);
      });
      /* 版ごとにURLを変え、スマホでも更新を確実に取りに行かせます */
      navigator.serviceWorker.register('sw.js?v=' + APP_TAB, { updateViaCache: 'none' })
        .then((registration) => { window.__winnieSwRegistration = registration; registration.update(); })
        .catch(() => {});
    }
  };
  if ('requestIdleCallback' in window) requestIdleCallback(registerSw, { timeout: 3000 });
  else setTimeout(registerSw, 1000);
});

/* ---------- 終了ボタン ---------- */
/* 閉じる：画像を3.5秒表示してからトップページへ戻ります。タップでスキップできます */
let endTimer = null;
function finishClose() {
  if (endTimer) { clearTimeout(endTimer); endTimer = null; }
  hideSplash($('#endSplash'));
  showView('home');
  $('#main').scrollTop = 0;
}
$('#closeBtn').addEventListener('click', () => {
  const el = $('#endSplash');
  el.classList.remove('hidden', 'fade-out');
  if (endTimer) clearTimeout(endTimer);
  endTimer = setTimeout(finishClose, 3500);
});
$('#endSplash').addEventListener('click', finishClose);

/* ---------- 入力中はタブバーを引っ込める（キーボード・入力欄に被らない） ---------- */
document.addEventListener('focusin', (e) => {
  if (e.target.matches('input, select, textarea')) document.body.classList.add('keyboard-open');
});
document.addEventListener('focusout', () => {
  setTimeout(() => {
    if (!document.activeElement || !document.activeElement.matches('input, select, textarea')) {
      document.body.classList.remove('keyboard-open');
    }
  }, 60);
});

/* ---------- タブ切り替え ---------- */
const VIEWS = ['home', 'rinrin', 'renren', 'runrun', 'ranran', 'ronron', 'board'];
document.querySelectorAll('#tabbar .tab').forEach((btn) => {
  btn.addEventListener('pointerdown', () => btn.classList.add('pressed'), { passive: true });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) =>
    btn.addEventListener(ev, () => btn.classList.remove('pressed'), { passive: true }));
  btn.addEventListener('click', () => showView(btn.dataset.view));
});
function showView(v) {
  if (v === activeView && !$('#view-' + v).classList.contains('hidden')) return;
  activeView = v;
  VIEWS.forEach((x) => { $('#view-' + x).classList.toggle('hidden', x !== v); });
  document.querySelectorAll('#tabbar .tab').forEach((b) => b.classList.toggle('active', b.dataset.view === v));
  if (v === 'rinrin') loadRinrinMine();
  if (v === 'renren') loadGroups();
  if (v === 'ronron') loadPairs();
  if (v === 'board') { loadBoardMetaOnce(); loadThreads(); }
  if (v === 'ranran') loadRanran();
  if (v === 'runrun') loadRunrunHistory();
  $('#main').scrollTop = 0;
}

/* ---------- プロフィール ---------- */
/* QR画像が読み込めなかったら、キャッシュを避けて1回だけ取り直す */
for (const id of ['#myQr', '#rinrinQr']) {
  const img = $(id);
  img.addEventListener('error', () => {
    if (!img.src || img.dataset.retried) return;
    img.dataset.retried = '1';
    img.src = img.src + (img.src.includes('?') ? '&' : '?') + 'retry=' + Date.now();
  });
  img.addEventListener('load', () => { delete img.dataset.retried; });
}
const DEFAULT_ICON = 'icons/icon-192.webp?v=70';
async function loadProfile() {
  myProfile = await post('/api/profile');
  renderProfile();
}
function renderProfile() {
  /* 自分の画面だけ「名前（コード：数字）」と出す。初期名のときは数字を重ねない */
  const code = String(myProfile.anonId || '').split('_').pop();
  const baseName = myProfile.displayName || '名無しさん';
  $('#myLabel').textContent = code ? `${baseName}（コード：${code}）` : myProfile.label;
  $('#myIcon').src = myProfile.iconUrl || DEFAULT_ICON;
  $('#nameInput').value = myProfile.displayName || '';
  $('#myQr').src = '/api/qr.svg?data=' + encodeURIComponent('WINNIE:' + myProfile.publicId);
}
$('#nameSave').addEventListener('click', async () => {
  try {
    myProfile = await post('/api/profile/name', { name: $('#nameInput').value || null });
    renderProfile();
    alert('表示名を変えたよ。');
  } catch (e) { alert(e.message); }
});
$('#nameReset').addEventListener('click', async () => {
  try {
    myProfile = await post('/api/profile/name', { name: null });
    renderProfile();
  } catch (e) { alert(e.message); }
});
$('#iconInput').addEventListener('change', (ev) => {
  const f = ev.target.files[0];
  ev.target.value = '';
  if (!f) return;
  if (!/^image\/(png|jpeg|webp)$/.test(f.type)) {
    alert('この画像は使えないよ。PNG・JPEG・WebPの画像を選んでね。');
    return;
  }
  /* スマホ写真は大きいので、512px以下に縮めてから送る（大きすぎて失敗しないように） */
  const url = URL.createObjectURL(f);
  const img = new Image();
  img.onload = async () => {
    URL.revokeObjectURL(url);
    try {
      const scale = Math.min(1, 512 / Math.max(img.naturalWidth, img.naturalHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      myProfile = await post('/api/profile/icon', { dataUrl: canvas.toDataURL('image/png') });
      renderProfile();
    } catch (e) { alert(e.message); }
  };
  img.onerror = () => { URL.revokeObjectURL(url); alert('画像を読み取れなかったよ。別の画像で試してね。'); };
  img.src = url;
});
$('#iconDelete').addEventListener('click', async () => {
  try {
    myProfile = await api('/api/profile/icon', { method: 'DELETE' });
    renderProfile();
  } catch (e) { alert(e.message); }
});

/* ---------- QR読み取り（カメラ／貼り付け） ---------- */
/* カメラの映像はこの端末の中だけで調べます。サーバーには送りません。 */
let activeScanStop = null;
function loadJsQr() {
  if (window.jsQR) return Promise.resolve(true);
  return new Promise((resolve) => {
    const sc = document.createElement('script');
    sc.src = 'jsqr.js?v=20261213-qr1';
    sc.onload = () => resolve(!!window.jsQR);
    sc.onerror = () => resolve(false);
    document.head.appendChild(sc);
  });
}
async function scanWithCamera(videoEl, btnEl, onText, qrImgEl) {
  if (activeScanStop) { activeScanStop(); return; } // もう一度押すと止まります
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    alert('この端末ではカメラが使えないよ。コードの文字を入れてね。');
    return;
  }
  /* カメラ映像はQRコード表示部分の枠の中で出します（2026-12-13 ユーザー指示）。
   * 止めたら元のQR表示に戻ります。招待コード未作成で枠が隠れていた場合は、
   * 読み取りの間だけ枠を出し、止めたらまた隠します。 */
  const stageEl = videoEl.closest('.qr-stage');
  const boxEl = videoEl.closest('.qr-box');
  const boxWasHidden = !!(boxEl && boxEl.classList.contains('hidden'));
  const btnLabel = btnEl ? btnEl.textContent : '';
  let stream = null;
  let stopped = false;
  let timer = null;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer) clearTimeout(timer);
    if (stream) stream.getTracks().forEach((t) => t.stop());
    videoEl.srcObject = null;
    videoEl.classList.add('hidden');
    if (qrImgEl) qrImgEl.classList.remove('hidden');
    if (stageEl) stageEl.classList.remove('scanning');
    if (boxEl && boxWasHidden) boxEl.classList.add('hidden');
    if (btnEl) btnEl.textContent = btnLabel;
    if (activeScanStop === stop) activeScanStop = null;
  };
  activeScanStop = stop;
  if (boxEl) boxEl.classList.remove('hidden');
  if (qrImgEl) qrImgEl.classList.add('hidden');
  videoEl.classList.remove('hidden');
  if (stageEl) {
    stageEl.classList.add('scanning');
    stageEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  if (btnEl) btnEl.textContent = 'カメラを止める';
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
  } catch {
    stop();
    alert('カメラを使えなかったよ。カメラの使用を許可するか、コードの文字を入れてね。');
    return;
  }
  if (stopped) { stream.getTracks().forEach((t) => t.stop()); return; }
  const useDetector = 'BarcodeDetector' in window;
  if (!useDetector && !(await loadJsQr())) {
    stop();
    alert('読み取りの準備ができなかったよ。コードの文字を入れてね。');
    return;
  }
  if (stopped) return;
  videoEl.srcObject = stream;
  try { await videoEl.play(); } catch {}
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  let detector = null;
  if (useDetector) {
    try { detector = new BarcodeDetector({ formats: ['qr_code'] }); }
    catch { detector = null; }
  }
  if (!detector && !window.jsQR && !(await loadJsQr())) {
    stop();
    alert('読み取りの準備ができなかったよ。コードの文字を入れてね。');
    return;
  }
  timer = setTimeout(stop, 60000);
  const tick = async () => {
    if (stopped) return;
    try {
      let text = '';
      if (detector) {
        const codes = await detector.detect(videoEl);
        if (codes && codes.length) text = codes[0].rawValue || '';
      } else if (videoEl.readyState >= 2 && videoEl.videoWidth) {
        const scale = Math.min(1, 640 / videoEl.videoWidth);
        canvas.width = Math.round(videoEl.videoWidth * scale);
        canvas.height = Math.round(videoEl.videoHeight * scale);
        ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const found = window.jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
        if (found) text = found.data || '';
      }
      if (text) { stop(); onText(text.trim()); return; }
    } catch {}
    setTimeout(() => requestAnimationFrame(tick), 120);
  };
  tick();
}
$('#cameraBtn').addEventListener('click', (ev) => {
  scanWithCamera($('#scanVideo'), ev.currentTarget, (text) => {
    if (text.startsWith('WINNIE:') || text.startsWith('WINNIE-ROOM:')) {
      $('#scanInput').value = text;
      doScan();
    } else {
      $('#scanMsg').textContent = 'Winnie. のコードじゃなかったよ。相手の画面のQRコードを読み取ってね。';
    }
  }, $('#myQr'));
});
$('#scanBtn').addEventListener('click', doScan);
/* 交換コードを読み取ったら、れんれん（グループ）かろんろん（1対1）か選んでもらいます */
let pendingScan = null; // { payload, result } result は交換処理の結果（選び直しでも使い回します）
let scanning = false;
async function doScan() {
  if (scanning) return;
  const v = $('#scanInput').value.trim();
  if (!v) return;
  scanning = true;
  try { await doScanInner(v); } finally { scanning = false; }
}
async function doScanInner(v) {
  if (v.startsWith('WINNIE-ROOM:')) { // りんりんルーム招待はそのまま入室
    hideScanChoice();
    showView('rinrin');
    $('#rinrinCode').value = v.slice('WINNIE-ROOM:'.length);
    joinRinrin();
    return;
  }
  /* 選択画面を出す前に相手がいるか確認します（4桁コード等の補正はサーバー側）。
     見つからないときは選択画面を出さず、入力し直せる状態に戻します。 */
  hideScanChoice();
  $('#scanMsg').textContent = '相手を探してるよ…';
  try {
    const r = await post('/api/qr/scan', { payload: v, preview: true });
    pendingScan = { payload: v, result: null };
    $('#choiceGroup').classList.add('hidden');
    $('#scanChoice').classList.remove('hidden');
    $('#scanMsg').textContent = `${r.partner.label} さんのコードを読み取りました。どっちでお話しする？`;
    $('#scanChoice').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (e) {
    hideScanChoice();
    $('#scanMsg').textContent = e.message;
    $('#scanInput').focus();
    $('#scanInput').select();
  }
}
function hideScanChoice() {
  pendingScan = null;
  $('#scanChoice').classList.add('hidden');
  $('#choiceGroup').classList.add('hidden');
}
$('#choiceCancel').addEventListener('click', () => {
  hideScanChoice();
  $('#scanInput').value = '';
  $('#scanMsg').textContent = '';
});
async function runExchange(choice) {
  if (!pendingScan) return null;
  /* 選んだルーム（ろんろん／れんれん）もサーバーへ伝え、受け取った側の画面を
     そのチャットへすぐ切り替えてもらう。選び直したら伝え直す。 */
  if (!pendingScan.result || pendingScan.choice !== choice) {
    pendingScan.result = await post('/api/qr/scan', { payload: pendingScan.payload, choice });
    pendingScan.choice = choice;
    loadBlocks();
  }
  return pendingScan.result;
}
function exchangeWaitMsg(r) {
  $('#scanMsg').textContent = `${r.partner.label} さんのコードを読み取ったよ。相手にもあなたのコードを読み取ってもらうと交換できるよ。できたら、もう一度選んでね。`;
}
$('#choiceRonron').addEventListener('click', async () => {
  try {
    const r = await runExchange('ronron');
    if (!r) return;
    if (!r.established) { exchangeWaitMsg(r); return; }
    const partner = r.partner;
    hideScanChoice();
    $('#scanInput').value = '';
    $('#scanMsg').textContent = `${partner.label} さんと交換できたよ。`;
    showView('ronron');
    createChat($('#ronronChat'), 'pair', partner.publicId, partner.label + ' さん');
  } catch (e) { hideScanChoice(); $('#scanMsg').textContent = e.message; }
});
$('#choiceRenren').addEventListener('click', async () => {
  try {
    const r = await runExchange('renren');
    if (!r) return;
    if (!r.established) { exchangeWaitMsg(r); return; }
    $('#scanMsg').textContent = `${r.partner.label} さんと交換できたよ。招待するグループを選んでね。`;
    const g = await api('/api/groups/mine');
    const list = $('#choiceGroupList');
    list.innerHTML = '';
    if (!g.groups.length) {
      list.innerHTML = '<div class="small-note">グループはまだないよ。下で新しく作れるよ。</div>';
    }
    g.groups.forEach((gr) => {
      const btn = document.createElement('button');
      btn.className = 'btn ghost small';
      btn.textContent = `「${gr.name}」に招待する`;
      btn.addEventListener('click', () => inviteToGroup(gr.groupId, gr.name));
      list.appendChild(btn);
    });
    $('#choiceGroup').classList.remove('hidden');
  } catch (e) { hideScanChoice(); $('#scanMsg').textContent = e.message; }
});
async function inviteToGroup(groupId, groupName) {
  if (!pendingScan || !pendingScan.result) return;
  const partner = pendingScan.result.partner;
  try {
    await post('/api/groups/invite', { groupId, publicId: partner.publicId });
    hideScanChoice();
    $('#scanInput').value = '';
    $('#scanMsg').textContent = `${partner.label} さんを「${groupName}」に招待したよ。`;
    showView('renren');
    createChat($('#renrenChat'), 'group', String(groupId), groupName);
  } catch (e) { $('#scanMsg').textContent = e.message; }
}
$('#choiceGroupCreate').addEventListener('click', async () => {
  const name = $('#choiceGroupName').value.trim();
  if (!name) { $('#scanMsg').textContent = '新しいグループの名前を入れてね。'; return; }
  try {
    const g = await post('/api/groups/create', { name });
    $('#choiceGroupName').value = '';
    await inviteToGroup(g.groupId, g.name);
  } catch (e) { $('#scanMsg').textContent = e.message; }
});

/* ---------- ブロック一覧 ---------- */
function renderBlocks(blocks) {
    const box = $('#blockBox');
    if (!blocks.length) { box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    const ul = $('#blockList');
    ul.innerHTML = '';
    blocks.forEach((b) => {
      const li = document.createElement('li');
      li.textContent = b.label + ' ';
      const btn = document.createElement('button');
      btn.className = 'btn ghost small';
      btn.textContent = 'ブロックをやめる';
      btn.addEventListener('click', async () => { await post('/api/unblock', { publicId: b.publicId }); loadBlocks(); loadPairs(); });
      li.appendChild(btn);
      ul.appendChild(li);
    });
}
async function loadBlocks() {
  try { renderBlocks((await api('/api/blocks')).blocks); } catch {}
}

/* ---------- ホームのルームカード ---------- */
const ROOM_CARDS = [
  ['rinrin', 'りんりんルーム', '24時間で消える 1 ON 1 ルームだよ。<br>４桁のコード か QRコードで<br>招待して、お話しできるよ。'],
  ['renren', 'れんれんルーム', '４桁のコード（合言葉）が合ったら<br>入れるグループチャットだよ。'],
  ['runrun', 'るんるんルーム', '前に話した人を優先して探す<br>1 ON 1 だよ。名前は固定だよ。'],
  ['ranran', 'らんらんルーム', '<span class="pc-only">SNSでログイン認証した人だけで<br>お話しできるルームになっているよ。</span><span class="mobile-only">SNSでログイン認証した人だけで、お話しできるルームになっているよ。</span>'],
  ['ronron', 'ろんろんルーム', '４桁のコードが合った人と<br>1 ON 1 で、お話しできるよ。'],
  ['board', '名無しさんルーム', '匿名の掲示板だよ。'],
];
function renderRoomCards() {
  const wrap = $('#roomCards');
  wrap.innerHTML = '';
  ROOM_CARDS.forEach(([view, name, desc]) => {
    const d = document.createElement('div');
    d.className = 'card room-card';
    d.setAttribute('role', 'button');
    d.tabIndex = 0;
    d.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); showView(view); }
    });
    d.innerHTML = `<div class="room-name">${name}</div>` + (desc ? `<div class="room-desc">${desc}</div>` : '');
    d.addEventListener('click', () => showView(view));
    wrap.appendChild(d);
  });
}

/* ---------- ホーム画面に追加 ---------- */
let deferredPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredPrompt = e;
  $('#installBtn').classList.remove('hidden');
});
function isStandalone() {
  return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone;
}
if (!isStandalone()) $('#installCard').classList.remove('hidden');
window.addEventListener('appinstalled', () => { $('#installCard').classList.add('hidden'); });
$('#installBtn').addEventListener('click', async () => {
  if (!deferredPrompt) return;
  deferredPrompt.prompt();
  await deferredPrompt.userChoice;
  deferredPrompt = null;
});

/* ---------- 個人情報らしき文字の警告 ---------- */
function looksPersonal(text) {
  if (/(\d{2,4}[- ]?\d{2,4}[- ]?\d{3,4})/.test(text) && /\d{9,}/.test(text.replace(/[- ]/g, ''))) return '電話番号のような文字';
  if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(text)) return 'メールアドレスのような文字';
  if (/(https?:\/\/|www\.)/.test(text)) return 'URLのような文字';
  return null;
}
let pendingSend = null;
function confirmSend(text, doSend) {
  const kind = looksPersonal(text);
  if (!kind) { doSend(); return; }
  $('#warnText').textContent = `文章の中に${kind}が入ってるみたい。このまま送ってもいい？`;
  pendingSend = doSend;
  $('#warnModal').classList.remove('hidden');
}
$('#warnSend').addEventListener('click', () => {
  $('#warnModal').classList.add('hidden');
  if (pendingSend) pendingSend();
  pendingSend = null;
});
$('#warnCancel').addEventListener('click', () => {
  $('#warnModal').classList.add('hidden');
  pendingSend = null;
});

/* ---------- 「お話しする」ボタン ----------
 * 押すと相手に通知が届き、相手が通知をタップするとそのチャットがすぐ開きます。
 * 一覧から押した時は、自分のチャットもそのまま開きます（onOpen）。
 * 連打防止のため、知らせた後は30秒ほど押せなくします（サーバー側でも制限）。 */
function talkButton(type, id, onOpen) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn small talk-btn';
  btn.textContent = 'お話しする';
  btn.addEventListener('click', async () => {
    if (btn.disabled) return;
    btn.disabled = true;
    btn.textContent = '知らせてるよ…';
    try {
      await post('/api/talk', { type, id: String(id) });
      btn.textContent = '知らせたよ';
      if (onOpen) onOpen();
      setTimeout(() => { btn.disabled = false; btn.textContent = 'お話しする'; }, 30000);
    } catch (e) {
      /* 少し前に知らせた場合（429）も、自分のチャットは開けるようにする */
      if (e.status === 429 && onOpen) onOpen();
      alert(e.message);
      btn.disabled = false;
      btn.textContent = 'お話しする';
    }
  });
  return btn;
}

/* ---------- チャット共通 ---------- */
function createChat(container, type, id, title) {
  const key = type + ':' + id;
  // 同じ場所・同じ相手の古い確認（ポーリング）を止める。積み重なると全体が重くなる
  Object.keys(chats).forEach((k) => {
    if (k === key || chats[k].container === container) stopChat(k);
  });
  container.innerHTML = '';
  const box = document.createElement('div');
  box.className = 'chat';
  const voiceOk = ['room', 'group', 'match', 'pair', 'ranran'].includes(type); // 掲示板以外すべて
  const talkOk = ['room', 'group', 'match', 'pair'].includes(type); // 相手がいる場所だけ（掲示板・らんらん除く）
  box.innerHTML = `
    <div class="chat-head"><div class="chat-title"></div></div>
    <div class="messages"></div>
    <form class="chat-form">
      <input class="input" type="text" maxlength="1000" placeholder="メッセージ、書いてね！">
      ${voiceOk ? '<button type="button" class="voice-call-btn" aria-label="音声チャットを始める">音声</button>' : ''}
      <button class="btn" type="submit">送信</button>
    </form>
    ${voiceOk ? `<div class="voice-inline">
      <span class="voice-wave hidden" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i><i></i><i></i></span>
      <span class="voice-status">音声ボタンで通話っぽく話せます。<br>話し終わると自動で届きます。</span>
      <button type="button" class="btn small voice-retry hidden">もう一度送る</button>
    </div>` : ''}`;
  let voicePanel = null;
  box.querySelector('.chat-title').textContent = title;
  if (talkOk) box.querySelector('.chat-head').appendChild(talkButton(type, id));
  container.appendChild(box);
  if (voiceOk) voicePanel = setupVoicePanel(box, type, id, {
    refresh: () => refresh(),
    onSent: () => { forceScroll = true; refresh(true); },
  });
  const input = box.querySelector('input');
  const messagesEl = box.querySelector('.messages');

  let lastSignature = '';
  let refreshing = false;
  let hasLoaded = false;
  let forceScroll = false;
  async function refresh(force) {
    if (refreshing || document.hidden) return;
    refreshing = true;
    try {
      const r = await api(`/api/messages?type=${encodeURIComponent(type)}&id=${encodeURIComponent(id)}`);
      const signature = JSON.stringify(r.messages);
      if (!force && signature === lastSignature) return; // 変わっていなければ描き直さない（ガタつき防止）
      const firstLoad = !hasLoaded;
      hasLoaded = true;
      const nearBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 80;
      lastSignature = signature;
      messagesEl.innerHTML = '';
      r.messages.forEach((m) => { const el = renderMessage(m, refresh, type); if (el) messagesEl.appendChild(el); });
      if (voicePanel) voicePanel.onNewMessages(r.messages, firstLoad);
      // 読んでいる最中（上へスクロール中）は位置を保つ。自分の送信直後は必ず最新（吹き出し）へ
      if (firstLoad || nearBottom || forceScroll) messagesEl.scrollTop = messagesEl.scrollHeight;
      forceScroll = false;
    } catch (e) {
      /* 一時的な通信失敗では止めない（次の確認で自動で戻る）。
         入れない場所（403/404）の時だけ案内して確認を止める。 */
      if (e.status === 403 || e.status === 404) {
        messagesEl.innerHTML = '';
        const note = document.createElement('div');
        note.className = 'small-note';
        note.textContent = e.message;
        messagesEl.appendChild(note);
        stopChat(key);
      }
    } finally { refreshing = false; }
  }
  let sending = false;
  box.querySelector('form').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const text = input.value.trim();
    if (!text || sending) return; // 連打で同じ文章が二重に送られないように
    confirmSend(text, async () => {
      sending = true;
      const sendBtn = box.querySelector('button[type="submit"]');
      sendBtn.disabled = true;
      input.value = '';
      const temp = renderMessage({ mine: true, body: text, createdAt: new Date().toISOString(), label: '' }, refresh, type);
      if (temp) { temp.classList.add('sending'); messagesEl.appendChild(temp); messagesEl.scrollTop = messagesEl.scrollHeight; }
      try {
        await post('/api/messages', { type, id, body: text });
        forceScroll = true;
        refresh(true);
      } catch (e) {
        if (temp) temp.remove();
        input.value = text;
        alert(e.message);
      } finally {
        sending = false;
        sendBtn.disabled = false;
      }
    });
  });
  const poll = setInterval(refresh, 1500);
  chats[key] = { poll, container, refresh, voicePanel };
  refresh();
  return key;
}
function stopChat(key) {
  if (chats[key]) {
    clearInterval(chats[key].poll);
    if (chats[key].voicePanel) chats[key].voicePanel.endCall(true);
    delete chats[key];
  }
}
function stopAllChats() { Object.keys(chats).forEach(stopChat); }
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) Object.values(chats).forEach((c) => c.refresh && c.refresh());
});


/* ---------- 音声チャット（別画面なし・チャット画面のまま） ----------
 * 音声ボタン（送信の左）を押すとその場で始まり、話し終わると自動で届きます。
 * もう一度押すと終わります。相手も音声中なら、届いた声が自動で流れます。 */
let playingAudio = null; // { id, el, btn }
function stopPlayingAudio() {
  if (!playingAudio) return;
  try { playingAudio.el.pause(); } catch {}
  if (playingAudio.btn) {
    playingAudio.btn.textContent = '▶';
    playingAudio.btn.classList.remove('playing');
    const bars = playingAudio.btn.parentElement && playingAudio.btn.parentElement.querySelector('.voice-bars');
    if (bars) bars.classList.remove('playing');
  }
  playingAudio = null;
}
async function togglePlayAudio(m, btn) {
  if (playingAudio && playingAudio.id === m.id) { stopPlayingAudio(); return; }
  stopPlayingAudio();
  btn.textContent = '…';
  try {
    const headers = { 'x-device-id': deviceId };
    if (deviceToken) headers['x-device-token'] = deviceToken;
    const res = await fetch(`/api/messages/${m.id}/audio`, { headers });
    if (!res.ok) throw new Error('音声を聞けなかったよ。');
    const url = URL.createObjectURL(await res.blob());
    const el = new Audio(url);
    playingAudio = { id: m.id, el, btn };
    btn.textContent = '■';
    btn.classList.add('playing');
    const bars = btn.parentElement.querySelector('.voice-bars');
    if (bars) bars.classList.add('playing');
    el.addEventListener('ended', () => { URL.revokeObjectURL(url); stopPlayingAudio(); });
    el.addEventListener('error', () => { URL.revokeObjectURL(url); stopPlayingAudio(); });
    await el.play();
  } catch (e) {
    btn.textContent = '▶';
    alert(e && e.name === 'NotSupportedError'
      ? 'この端末ではこの音声を再生できなかったよ。相手の人に、もう一度話してもらってね。'
      : (e.message || '音声を聞けなかったよ。'));
  }
}
async function blobToBase64(blob) {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}
function setupVoicePanel(box, type, id, hooks) {
  const refreshChat = hooks.refresh;
  const onSent = hooks.onSent;
  const callBtn = box.querySelector('.voice-call-btn');
  const inline = box.querySelector('.voice-inline');
  const wave = box.querySelector('.voice-wave');
  const status = box.querySelector('.voice-status');
  const retryBtn = box.querySelector('.voice-retry');
  const bars = [...box.querySelectorAll('.voice-wave i')];
  const supported = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder);
  const seenAudio = new Set();
  const playQueue = [];
  let callActive = false, playingCall = false;
  let stream = null, recorder = null, chunks = [], segStart = 0;
  let speechSeen = false, lastSpeechAt = 0, noiseFloor = 0.02, level = 0;
  let audioCtx = null, raf = 0, vadTimer = null, refreshTimer = null;
  let sendChain = Promise.resolve(), pendingRetry = null, discardNext = false;

  const setBars = (lv) => {
    bars.forEach((b, i) => {
      const wave = 0.35 + 0.65 * Math.abs(Math.sin((i / bars.length) * Math.PI));
      b.style.transform = `scaleY(${Math.max(0.15, Math.min(1, lv * wave + 0.12))})`;
    });
  };
  setBars(0.18);
  if (!supported) {
    callBtn.disabled = true;
    callBtn.classList.add('unsupported');
    status.textContent = 'この端末では音声は使えないよ。文字で送ってね。';
    return { onNewMessages() {}, endCall() {} };
  }
  function idleStatus() {
    if (!callActive) return;
    if (playingCall) status.textContent = '相手の声が流れてるよ…';
    else status.textContent = '聞いてるよ…（音声ボタンで終わるよ）';
  }
  function pickMime() {
    const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent)
      || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    /* iPhoneはwebmを再生できないため、どの端末でもmp4/aacを優先します */
    const list = isIOS
      ? ['audio/mp4', 'audio/aac', 'audio/webm']
      : ['audio/mp4', 'audio/aac', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/ogg'];
    return list.find((t) => { try { return MediaRecorder.isTypeSupported(t); } catch { return false; } });
  }
  function makeRecorder() {
    const mime = pickMime();
    const tries = [
      mime ? { mimeType: mime, audioBitsPerSecond: 32000 } : undefined,
      mime ? { mimeType: mime } : undefined,
      undefined,
    ];
    for (const opts of tries) {
      try { return new MediaRecorder(stream, opts); } catch {}
    }
    return null;
  }
  async function sendSegment(seg, isRetry) {
    try {
      if (callActive && !playingCall) status.textContent = '声を届けてるよ…';
      const audioBase64 = await blobToBase64(seg.blob);
      await post('/api/messages', {
        type, id, audioBase64, audioMime: seg.blob.type || '', audioSeconds: seg.seconds, voiceCall: true,
      });
      pendingRetry = null;
      retryBtn.classList.add('hidden');
      onSent(); // 送信後は吹き出しがすぐ見える位置まで自動でスクロール
      idleStatus();
    } catch (e) {
      if (!isRetry) {
        await new Promise((r) => setTimeout(r, 1500));
        return sendSegment(seg, true);
      }
      pendingRetry = seg;
      retryBtn.classList.remove('hidden');
      status.textContent = `送れなかったよ（${e.message || '通信の調子が悪いみたい'}）。「もう一度送る」を押してね。通話は続けられるよ。`;
    }
  }
  function queueSegment(blob, seconds) {
    if (!blob || blob.size < 600) return; // 無音・空っぽは送らない
    const seg = { blob, seconds };
    sendChain = sendChain.then(() => sendSegment(seg, false)).catch(() => {});
  }
  function startSegment() {
    if (!callActive || !stream) return;
    recorder = makeRecorder();
    if (!recorder) { status.textContent = 'この端末では音声は使えないよ。文字で送ってね。'; endCall(true); return; }
    chunks = []; speechSeen = false; segStart = Date.now(); lastSpeechAt = segStart;
    recorder.addEventListener('dataavailable', (e) => { if (e.data && e.data.size) chunks.push(e.data); });
    recorder.addEventListener('stop', () => {
      const seconds = Math.max(1, Math.round((Date.now() - segStart) / 1000));
      const hadSpeech = speechSeen && !discardNext;
      discardNext = false;
      const blob = new Blob(chunks, { type: (recorder && recorder.mimeType) || '' });
      recorder = null;
      if (hadSpeech) queueSegment(blob, seconds);
      if (callActive) startSegment();
    });
    try { recorder.start(); } catch { /* 次の区切りで立て直す */ }
  }
  function vadTick() {
    if (!callActive) return;
    const now = Date.now();
    const threshold = Math.max(0.045, noiseFloor * 2.6);
    if (!playingCall && level > threshold) { speechSeen = true; lastSpeechAt = now; }
    else if (level < noiseFloor) noiseFloor = Math.max(0.008, noiseFloor * 0.98 + level * 0.02);
    if (!recorder || recorder.state !== 'recording') return;
    const dur = now - segStart;
    /* 話し終わり（約0.9秒の静けさ）で自動送信。長く話しても12秒ごとに届きます */
    if (speechSeen && dur > 700 && now - lastSpeechAt > 900) recorder.stop();
    else if (dur >= 12000) recorder.stop();
    else if (!speechSeen && dur >= 6000) { discardNext = true; recorder.stop(); }
  }
  async function playNext() {
    if (playingCall || !playQueue.length) return;
    const m = playQueue.shift();
    playingCall = true;
    idleStatus();
    inline.classList.add('speaking');
    if (stream) stream.getAudioTracks().forEach((t) => { t.enabled = false; }); // 反響防止
    try {
      const headers = { 'x-device-id': deviceId };
      if (deviceToken) headers['x-device-token'] = deviceToken;
      const res = await fetch(`/api/messages/${m.id}/audio`, { headers });
      if (!res.ok) throw new Error('fetch');
      const url = URL.createObjectURL(await res.blob());
      const el = new Audio(url);
      await new Promise((resolve, reject) => {
        el.addEventListener('ended', resolve);
        el.addEventListener('error', reject);
        el.play().catch(reject);
      });
      URL.revokeObjectURL(url);
    } catch {
      status.textContent = '相手の声が届いたよ。下の▶ボタンで聞いてね。';
    } finally {
      playingCall = false;
      inline.classList.remove('speaking');
      if (stream) stream.getAudioTracks().forEach((t) => { t.enabled = true; });
      if (callActive) idleStatus();
      playNext();
    }
  }
  function onNewMessages(messages, firstLoad) {
    for (const m of messages) {
      if (!m.audioSeconds || seenAudio.has(m.id)) continue;
      seenAudio.add(m.id);
      /* 通話中の相手の声だけ自動再生（開いた直後の過去分は鳴らさない） */
      if (!firstLoad && !m.mine && callActive) { playQueue.push(m); playNext(); }
    }
  }
  async function startCall() {
    stopPlayingAudio();
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch {
      try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
      catch {
        status.textContent = 'マイクが使えないよ。ブラウザの設定でマイクを許可してね。文字でも送れるよ。';
        return;
      }
    }
    callActive = true;
    wave.classList.remove('hidden'); // 別画面にせず、入力欄まわりに小さく表示
    inline.classList.add('recording');
    callBtn.classList.add('in-call');
    callBtn.setAttribute('aria-label', '音声チャットを終わる');
    idleStatus();
    try {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 512;
      audioCtx.createMediaStreamSource(stream).connect(analyser);
      const data = new Uint8Array(analyser.frequencyBinCount);
      const tick = () => {
        if (!callActive) return;
        analyser.getByteTimeDomainData(data);
        let sum = 0;
        for (const v of data) { const d = (v - 128) / 128; sum += d * d; }
        level = Math.sqrt(sum / data.length);
        setBars(Math.min(1, level * 4));
        raf = requestAnimationFrame(tick);
      };
      tick();
    } catch {}
    vadTimer = setInterval(vadTick, 100);
    refreshTimer = setInterval(refreshChat, 800); // 相手の声を早く受け取る
    startSegment();
  }
  function endCall(silent) {
    if (!callActive && !stream) return;
    const wasActive = callActive;
    callActive = false;
    if (vadTimer) clearInterval(vadTimer);
    if (refreshTimer) clearInterval(refreshTimer);
    vadTimer = refreshTimer = null;
    cancelAnimationFrame(raf);
    if (recorder && recorder.state === 'recording') {
      try { recorder.stop(); } catch {} // 最後のひとことは送ってから終わる
    }
    if (stream) stream.getTracks().forEach((t) => t.stop());
    stream = null;
    if (audioCtx) { audioCtx.close().catch(() => {}); audioCtx = null; }
    playQueue.length = 0;
    wave.classList.add('hidden');
    inline.classList.remove('recording', 'speaking');
    callBtn.classList.remove('in-call');
    callBtn.textContent = '音声';
    callBtn.setAttribute('aria-label', '音声チャットを始める');
    setBars(0.18);
    if (wasActive && !silent) status.textContent = '通話を終わったよ。音声ボタンでまた話せるよ。';
  }
  callBtn.addEventListener('click', () => { if (callActive) endCall(); else startCall(); });
  retryBtn.addEventListener('click', () => {
    if (!pendingRetry) return;
    const seg = pendingRetry; pendingRetry = null;
    retryBtn.classList.add('hidden');
    status.textContent = 'もう一度送ってるよ…';
    sendChain = sendChain.then(() => sendSegment(seg, false)).catch(() => {});
  });
  return { onNewMessages, endCall };
}
function renderMessage(m, refresh, type) {
  if (m.deleted || m.hidden) return null; // 消えた投稿の跡は残さない
  const d = document.createElement('div');
  d.className = 'msg' + (m.mine ? ' mine' : '');
  const meta = document.createElement('div');
  meta.className = 'meta';
  const time = new Date(m.createdAt).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
  // 自分の吹き出しは名前を出さず時刻だけ（掲示板は投稿者表示を従来どおり残す）
  meta.textContent = (m.mine && type !== 'thread') ? time : m.label + ' ・ ' + time;
  d.appendChild(meta);
  if (m.audioSeconds) {
    const voice = document.createElement('div');
    voice.className = 'voice-msg';
    const play = document.createElement('button');
    play.type = 'button';
    play.className = 'voice-play-btn';
    play.textContent = '▶';
    play.setAttribute('aria-label', '音声を聞く');
    play.addEventListener('click', () => togglePlayAudio(m, play));
    const barsEl = document.createElement('span');
    barsEl.className = 'voice-bars';
    barsEl.setAttribute('aria-hidden', 'true');
    for (let i = 0; i < 12; i++) {
      const bar = document.createElement('i');
      bar.style.height = `${8 + Math.round(14 * Math.abs(Math.sin(i * 1.7)))}px`;
      barsEl.appendChild(bar);
    }
    const sec = document.createElement('span');
    sec.className = 'voice-seconds';
    sec.textContent = `${m.audioSeconds}秒`;
    voice.append(play, barsEl, sec);
    d.appendChild(voice);
  }
  if (m.body) {
    const body = document.createElement('div');
    body.className = 'body';
    body.textContent = m.body;
    d.appendChild(body);
  }
  const tools = document.createElement('div');
  tools.className = 'tools';
  if (m.mine) {
    const del = document.createElement('button');
    del.textContent = '消す';
    del.addEventListener('click', async () => {
      if (!confirm('この投稿を消す？')) return;
      try { await post('/api/messages/delete', { messageId: m.id }); refresh(); } catch (e) { alert(e.message); }
    });
    tools.appendChild(del);
  }
  if (!m.mine) {
    const rep = document.createElement('button');
    rep.textContent = '通報する';
    rep.addEventListener('click', async () => {
      if (!confirm('この投稿を通報する？')) return;
      try { await post('/api/report', { messageId: m.id }); alert('通報したよ。ありがとう！'); refresh(); } catch (e) { alert(e.message); }
    });
    tools.appendChild(rep);
    const blk = document.createElement('button');
    blk.textContent = 'ブロックする';
    blk.addEventListener('click', async () => {
      if (!confirm('この人をブロックする？')) return;
      try { await post('/api/block', { publicId: m.senderPublic }); alert('ブロックしたよ。'); loadBlocks(); refresh(); } catch (e) { alert(e.message); }
    });
    tools.appendChild(blk);
  }
  if (tools.children.length) d.appendChild(tools);
  return d;
}

/* ---------- りんりんルーム ---------- */
let currentRinrin = null;
$('#rinrinCreate').addEventListener('click', (ev) => busy(ev.currentTarget, async () => {
  try {
    const r = await post('/api/rinrin/create');
    $('#rinrinInvite').classList.remove('hidden');
    $('#rinrinQr').src = '/api/qr.svg?data=' + encodeURIComponent('WINNIE-ROOM:' + r.code);
    $('#rinrinCodeText').textContent = r.code;
    openRinrin(r.roomId, r.code);
    loadRinrinMine();
  } catch (e) { alert(e.message); }
}));
$('#rinrinJoin').addEventListener('click', joinRinrin);
$('#rinrinCamera').addEventListener('click', (ev) => {
  scanWithCamera($('#rinrinVideo'), ev.currentTarget, (text) => {
    if (text.startsWith('WINNIE-ROOM:')) {
      $('#rinrinCode').value = text.slice('WINNIE-ROOM:'.length).trim();
      joinRinrin();
    } else if (text.startsWith('WINNIE:')) { // 交換コードならホームで選択肢を出す
      showView('home');
      $('#scanInput').value = text;
      doScan();
    } else {
      alert('りんりんルームの招待コードじゃなかったよ。相手の招待QRコードを読み取ってね。');
    }
  }, $('#rinrinQr'));
});
async function joinRinrin() {
  const code = $('#rinrinCode').value.trim();
  if (!code) return;
  try {
    const r = await post('/api/rinrin/join', { code });
    openRinrin(r.roomId, r.code);
    loadRinrinMine();
  } catch (e) { alert(e.message); }
}
function openRinrin(roomId, code) {
  currentRinrin = roomId;
  const key = createChat($('#rinrinChat'), 'room', String(roomId), `りんりんルーム（コード：${code}）`);
  const chatEl = $('#rinrinChat .chat');
  const closeBtn = document.createElement('button');
  closeBtn.className = 'btn ghost small';
  closeBtn.textContent = 'ルームを閉じる（作った人だけ）';
  closeBtn.addEventListener('click', async () => {
    if (!confirm('ルームを閉じると、会話はぜんぶ消えるよ。いい？')) return;
    try {
      await post('/api/rinrin/close', { roomId });
      stopChat(key);
      $('#rinrinChat').innerHTML = '';
      loadRinrinMine();
    } catch (e) { alert(e.message); }
  });
  chatEl.appendChild(closeBtn);
  const leaveBtn = document.createElement('button');
  leaveBtn.className = 'btn ghost small';
  leaveBtn.textContent = 'ルームから出る（入った人だけ）';
  leaveBtn.addEventListener('click', async () => {
    if (!confirm('このルームから出る？')) return;
    try {
      await post('/api/rinrin/leave', { roomId });
      stopChat(key);
      $('#rinrinChat').innerHTML = '';
      loadRinrinMine();
    } catch (e) { alert(e.message); }
  });
  chatEl.appendChild(leaveBtn);
}
/* 一覧の行をタップしたらチャットが開く（「開く」ボタンは置かない）。
   行の中のボタン・選択欄を押した時は開かない。 */
function rowTap(el, fn) {
  el.classList.add('tappable');
  el.addEventListener('click', (e) => {
    if (e.target.closest('button, select, input, a, textarea')) return;
    fn();
  });
}
async function loadRinrinMine() {
  try {
    const r = await api('/api/rinrin/mine');
    const wrap = $('#rinrinMine');
    wrap.innerHTML = '';
    r.rooms.forEach((room) => {
      const d = document.createElement('div');
      d.className = 'room-item';
      d.innerHTML = `<span class="t">コード：${room.code}</span> `;
      d.appendChild(talkButton('room', room.roomId, () => openRinrin(room.roomId, room.code)));
      rowTap(d, () => openRinrin(room.roomId, room.code));
      wrap.appendChild(d);
    });
  } catch {}
}

/* ---------- れんれんルーム ---------- */
$('#renrenCreate').addEventListener('click', (ev) => busy(ev.currentTarget, async () => {
  const name = $('#renrenName').value.trim();
  if (!name) return;
  try {
    const g = await post('/api/groups/create', { name });
    $('#renrenName').value = '';
    await loadGroups();
    createChat($('#renrenChat'), 'group', String(g.groupId), g.name);
    if (g.code) alert(`グループを作ったよ。コードは「${g.code}」だよ。相手に伝えてね。`);
  } catch (e) { alert(e.message); }
}));
$('#renrenJoin').addEventListener('click', async () => {
  const code = $('#renrenCode').value.trim();
  if (!code) return;
  try {
    const g = await post('/api/groups/join', { code });
    $('#renrenCode').value = '';
    await loadGroups();
    createChat($('#renrenChat'), 'group', String(g.groupId), g.name);
  } catch (e) { alert(e.message); }
});
async function loadGroups() {
  try {
    const [g, p] = await Promise.all([api('/api/groups/mine'), api('/api/pairs')]);
    const wrap = $('#renrenList');
    wrap.innerHTML = '';
    if (!g.groups.length) wrap.innerHTML = '<div class="small-note">グループはまだないよ。</div>';
    g.groups.forEach((gr) => {
      const d = document.createElement('div');
      d.className = 'group-item';
      const title = document.createElement('div');
      title.innerHTML = `<span class="t"></span> <span class="small-note">${gr.memberCount}人</span>`;
      title.querySelector('.t').textContent = gr.name;
      d.appendChild(title);
      if (gr.code) {
        const codeLine = document.createElement('div');
        codeLine.className = 'small-note';
        codeLine.textContent = `コード：${gr.code}（相手に伝えると、コードで入れるよ）`;
        d.appendChild(codeLine);
      }
      const row = document.createElement('div');
      row.className = 'row wrap';
      const openGroup = () => createChat($('#renrenChat'), 'group', String(gr.groupId), gr.name);
      row.appendChild(talkButton('group', gr.groupId, openGroup));
      rowTap(d, openGroup);
      const leave = document.createElement('button');
      leave.className = 'btn ghost small';
      leave.textContent = 'グループから出る';
      leave.addEventListener('click', async () => {
        if (!confirm(`「${gr.name}」から出る？`)) return;
        try {
          await post('/api/groups/leave', { groupId: gr.groupId });
          stopChat('group:' + gr.groupId);
          $('#renrenChat').innerHTML = '';
          loadGroups();
        } catch (e) { alert(e.message); }
      });
      row.appendChild(leave);
      if (p.pairs.length) {
        const sel = document.createElement('select');
        sel.className = 'input';
        p.pairs.forEach((pr) => {
          const o = document.createElement('option');
          o.value = pr.publicId; o.textContent = pr.label;
          sel.appendChild(o);
        });
        const inv = document.createElement('button');
        inv.className = 'btn ghost small';
        inv.textContent = '招待する';
        inv.addEventListener('click', async () => {
          try { await post('/api/groups/invite', { groupId: gr.groupId, publicId: sel.value }); alert('招待したよ。'); loadGroups(); }
          catch (e) { alert(e.message); }
        });
        row.appendChild(sel); row.appendChild(inv);
      }
      d.appendChild(row);
      wrap.appendChild(d);
    });
  } catch {}
}

/* ---------- るんるんルーム ---------- */
let runrunMatchId = null;
let runrunPoll = null;
let runrunPartnerId = null;
let runrunOpts = {};
$('#runrunStart').addEventListener('click', () => startRunrun({}));
async function loadRunrunHistory() {
  const wrap = $('#runrunHistory');
  try {
    const r = await api('/api/runrun/history');
    wrap.innerHTML = '';
    if (!r.history.length) return;
    const head = document.createElement('div');
    head.className = 'profile-label';
    head.textContent = '前に話した人';
    wrap.appendChild(head);
    r.history.forEach((h) => {
      const row = document.createElement('div');
      row.className = 'row wrap history-row';
      const name = document.createElement('span');
      name.textContent = h.fixedId + (h.waiting ? '（今、探してるよ）' : '');
      const b = document.createElement('button');
      b.className = 'btn ghost small';
      b.textContent = 'この人を探す';
      b.addEventListener('click', () => startRunrun({ preferId: h.fixedId }));
      row.append(name, b);
      wrap.appendChild(row);
    });
    const clear = document.createElement('button');
    clear.className = 'btn ghost';
    clear.textContent = 'るんるんの履歴を消す';
    clear.addEventListener('click', async () => {
      try { await post('/api/runrun/history/clear'); loadRunrunHistory(); } catch (e) { alert(e.message); }
    });
    wrap.appendChild(clear);
  } catch {}
}
function runrunMatched(r) {
  runrunMatchId = r.matchId;
  runrunPartnerId = r.partnerId || null;
  $('#runrunStatus').textContent = r.fromHistory
    ? '前に話した人とつながったよ。' : '相手が見つかったよ。';
  $('#runrunNext').classList.remove('hidden');
  $('#runrunEnd').classList.remove('hidden');
  $('#view-runrun').classList.add('chatting');
  createChat($('#runrunChat'), 'match', String(r.matchId), 'るんるんルーム');
  clearInterval(runrunPoll);
  requestAnimationFrame(() => $('#runrunChat').scrollIntoView({ behavior: 'smooth', block: 'start' }));
}
async function startRunrun(opts) {
  runrunOpts = opts || {};
  try {
    const r = await post('/api/runrun/start', runrunOpts);
    $('#runrunFixed').textContent = r.fixedId;
    if (r.status === 'matched') {
      runrunMatched(r);
    } else {
      $('#runrunStatus').textContent = runrunOpts.preferId
        ? 'その人を探してるよ。来たらつながるよ…' : '相手を探してるよ…';
      $('#runrunEnd').classList.remove('hidden');
      clearInterval(runrunPoll);
      runrunPoll = setInterval(async () => {
        const rr = await post('/api/runrun/start', runrunOpts).catch(() => null);
        if (rr && rr.status === 'matched') runrunMatched(rr);
      }, 2000);
    }
  } catch (e) { alert(e.message); }
}
async function stopRunrun() {
  $('#view-runrun').classList.remove('chatting');
  clearInterval(runrunPoll);
  /* るんるんのチャットだけ止める（他のルームの確認まで止めない） */
  if (runrunMatchId) stopChat('match:' + runrunMatchId);
  $('#runrunChat').innerHTML = '';
  $('#runrunNext').classList.add('hidden');
  $('#runrunEnd').classList.add('hidden');
  $('#runrunStatus').textContent = '';
  runrunMatchId = null;
  loadRunrunHistory();
}
$('#runrunEnd').addEventListener('click', async () => {
  try { await post('/api/runrun/end'); } catch {}
  runrunPartnerId = null;
  stopRunrun();
});
$('#runrunNext').addEventListener('click', async () => {
  const excludeId = runrunPartnerId;
  try { await post('/api/runrun/next'); } catch {}
  await stopRunrun();
  startRunrun(excludeId ? { excludeId } : {});
});

/* ---------- らんらんルーム ---------- */
const PROVIDERS = ['Google', 'X', 'Apple', 'LINE', 'Instagram', 'Threads'];
let ranranProvider = null;
function renderProviders() {
  const wrap = $('#ranranProviders');
  wrap.innerHTML = '';
  PROVIDERS.forEach((p) => {
    const b = document.createElement('button');
    b.className = 'btn' + (ranranProvider === p ? '' : ' ghost');
    b.textContent = p + 'でログイン';
    b.addEventListener('click', () => { ranranProvider = p; renderProviders(); });
    wrap.appendChild(b);
  });
}
$('#ranranLoginBtn').addEventListener('click', async () => {
  if (!ranranProvider) { alert('ログイン方法を選んでね。'); return; }
  const externalId = $('#ranranId').value.trim();
  if (!externalId) { alert('IDを入れてね。'); return; }
  try {
    await post('/api/ranran/login', { provider: ranranProvider, externalId });
    loadRanran();
  } catch (e) { alert(e.message); }
});
$('#ranranLogout').addEventListener('click', async () => {
  try { await post('/api/ranran/logout'); } catch {}
  stopChat('ranran:main');
  $('#ranranChat').innerHTML = '';
  loadRanran();
});
async function loadRanran() {
  renderProviders();
  try {
    const s = await api('/api/ranran/status');
    $('#ranranLogin').classList.toggle('hidden', s.loggedIn);
    $('#ranranMain').classList.toggle('hidden', !s.loggedIn);
    if (s.loggedIn) {
      $('#ranranStatus').textContent = `${s.provider}でログイン中だよ。`;
      if (!chats['ranran:main']) createChat($('#ranranChat'), 'ranran', 'main', 'らんらんルーム');
    }
  } catch {}
}

/* ---------- ろんろんルーム ---------- */
async function loadPairs() {
  try {
    const r = await api('/api/pairs');
    const wrap = $('#pairList');
    wrap.innerHTML = '';
    if (!r.pairs.length) {
      wrap.innerHTML = '<div class="small-note">まだコードが合った人はいないよ。ホームで相手のコードを読み取ってね。</div>';
      return;
    }
    r.pairs.slice(0, 3).forEach((p) => {
      const d = document.createElement('div');
      d.className = 'pair-item row wrap';
      const name = document.createElement('span');
      name.textContent = p.label;
      const open = () => createChat($('#ronronChat'), 'pair', p.publicId, p.label + ' さん');
      /* 「お話しする」で相手に通知が行き、自分のチャットも開きます */
      d.appendChild(name);
      d.appendChild(talkButton('pair', p.publicId, open));
      rowTap(d, open);
      wrap.appendChild(d);
    });
  } catch {}
}

$('#pairRefresh').addEventListener('click', async (ev) => {
  const btn = ev.currentTarget;
  if (btn.disabled) return;
  btn.disabled = true;
  btn.textContent = '更新中…';
  try { await loadPairs(); } finally { btn.disabled = false; btn.textContent = '更新'; }
});

/* ---------- 名無しさんルーム（掲示板） ---------- */
let boardMetaLoaded = false;
function loadBoardMetaOnce() { if (!boardMetaLoaded) { boardMetaLoaded = true; loadBoardMeta(); } }
async function loadBoardMeta() {
  try {
    const r = await api('/api/board/categories');
    const sel = $('#boardCategory');
    const fil = $('#boardFilter');
    sel.innerHTML = '';
    r.categories.forEach((c) => {
      const o = document.createElement('option'); o.value = c; o.textContent = c; sel.appendChild(o);
      const o2 = document.createElement('option'); o2.value = c; o2.textContent = c; fil.appendChild(o2);
    });
  } catch {}
}
$('#boardPost').addEventListener('click', (ev) => {
  const title = $('#boardTitle').value.trim();
  if (!title) return;
  const send = () => busy(ev.currentTarget, async () => {
    try {
      const r = await post('/api/board/threads', { category: $('#boardCategory').value, title });
      $('#boardTitle').value = '';
      loadThreads();
      openThread(r.threadId, title);
    } catch (e) { alert(e.message); }
  });
  confirmSend(title, send);
});
$('#boardSearchBtn').addEventListener('click', loadThreads);
async function loadThreads() {
  try {
    const cat = $('#boardFilter').value;
    const q = $('#boardSearch').value.trim();
    const r = await api(`/api/board/threads?category=${encodeURIComponent(cat)}&q=${encodeURIComponent(q)}`);
    const wrap = $('#threadList');
    wrap.innerHTML = '';
    if (!r.threads.length) { wrap.innerHTML = '<div class="small-note">書き込みはまだないよ。</div>'; return; }
    r.threads.forEach((t) => {
      const d = document.createElement('div');
      d.className = 'thread-item';
      const head = document.createElement('div');
      const tag = document.createElement('span'); tag.className = 'tag'; tag.textContent = t.category;
      const title = document.createElement('span'); title.className = 't'; title.textContent = t.title;
      head.appendChild(tag); head.appendChild(title);
      const meta = document.createElement('div');
      meta.className = 'small-note';
      meta.textContent = `${t.label} ・ 返信 ${t.replyCount} 件`;
      d.appendChild(head); d.appendChild(meta);
      rowTap(d, () => openThread(t.id, t.title));
      wrap.appendChild(d);
    });
  } catch {}
}
function openThread(threadId, title) {
  createChat($('#threadView'), 'thread', String(threadId), title);
}


/* ---------- 受け取り側へのお知らせ・通知 ----------
 * コードを見せていた側・招待された側・入室された側の画面が変わるよう、
 * 数秒ごとに新しい出来事を取りに行き、上部バーで知らせます。
 * ブラウザ通知は、許可されていて画面が見えていない時だけ出します。 */
let lastEventId = null;
const seenEventIds = new Set();
let eventPolling = false;
const lastNoticeAt = {}; // 同じ場所の新着通知を短時間に繰り返さない

function noticeText(ev) {
  const who = `${ev.actorLabel} さん`;
  switch (ev.type) {
    case 'exchange': return `${who}とつながったよ。`;
    case 'group_invite': return `${who}に「${ev.refName || 'グループ'}」へ招待されたよ。`;
    case 'group_join': return `${who}が「${ev.refName || 'グループ'}」に入ったよ。`;
    case 'rinrin_join': return `${who}がりんりんルームに入ったよ。`;
    case 'message': return `${who}から新しいメッセージが届いたよ。`;
    case 'talk': return ev.refName && String(ev.refId || '').startsWith('group:')
      ? `${who}が「${ev.refName}」でお話ししたいみたい。タップするとチャットが開くよ。`
      : `${who}がお話ししたいみたい。タップするとチャットが開くよ。`;
    default: return '新しいお知らせがあるよ。';
  }
}
function openFromNotice(ev) {
  if (ev.type === 'exchange' && ev.refName === 'renren') {
    showView('renren');
  } else if (ev.type === 'exchange') {
    showView('ronron');
    createChat($('#ronronChat'), 'pair', ev.actorPublic, ev.actorLabel + ' さん');
  } else if (ev.type === 'group_invite' || ev.type === 'group_join') {
    showView('renren');
    createChat($('#renrenChat'), 'group', String(ev.refId), ev.refName || 'グループ');
  } else if (ev.type === 'rinrin_join') {
    showView('rinrin');
    openRinrin(Number(ev.refId), ev.refName || '');
    loadRinrinMine();
  } else if (ev.type === 'message' || ev.type === 'talk') {
    /* 「お話しする」通知も、タップしたらすぐにそのチャットルームを開く */
    const [kind, id] = String(ev.refId || '').split(/:(.+)/);
    if (kind === 'room') { showView('rinrin'); openRinrin(Number(id), ev.refName || ''); }
    else if (kind === 'group') { showView('renren'); createChat($('#renrenChat'), 'group', id, ev.refName || 'グループ'); }
    else if (kind === 'pair') { showView('ronron'); createChat($('#ronronChat'), 'pair', ev.actorPublic, ev.actorLabel + ' さん'); }
    else if (kind === 'match') {
      showView('runrun');
      runrunMatchId = Number(id) || null;
      $('#runrunStatus').textContent = '相手が見つかったよ。';
      $('#runrunNext').classList.remove('hidden');
      $('#runrunEnd').classList.remove('hidden');
      $('#view-runrun').classList.add('chatting');
      createChat($('#runrunChat'), 'match', id, 'るんるんルーム');
    }
  }
}
function browserNotify(ev, text) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  if (!document.hidden) return; // 見えている時は上部バーで足ります
  /* タップしたらすぐそのチャットが開くよう、開く場所を通知に持たせます */
  const slim = { type: ev.type, refId: ev.refId, refName: ev.refName, actorPublic: ev.actorPublic, actorLabel: ev.actorLabel };
  const opts = {
    body: text, tag: `winnie-${ev.type}-${ev.refId || ev.actorPublic}`, icon: 'icons/icon-192.webp?v=70',
    data: { ev: slim, url: './#notice=' + encodeURIComponent(JSON.stringify(slim)) },
  };
  const reg = window.__winnieSwRegistration;
  if (reg && reg.showNotification) {
    reg.showNotification('Winnie.', opts).catch(() => {});
  } else {
    try {
      const n = new Notification('Winnie.', opts);
      n.onclick = () => { window.focus(); openFromNotice(ev); n.close(); };
    } catch {}
  }
}
function notifyEnabled() { return store.get('winnie_notify_off') !== '1'; }
/* ブラウザ通知をタップした時（Service Worker経由）も、すぐそのチャットを開く */
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'winnie-open-notice' && e.data.ev) {
      prepareAutoOpenSurface();
      openFromNotice(e.data.ev);
    }
    if (e.data && e.data.type === 'winnie-push-resubscribe'
        && notifyEnabled() && typeof ensurePushSubscription === 'function') {
      ensurePushSubscription().then(() => refreshNotifyBtn());
    }
  });
}
/* 通知タップで新しく開かれた時（#notice=…）は、起動後にそのチャットを開く */
function openNoticeFromHash() {
  const m = String(location.hash || '').match(/^#notice=(.+)$/);
  if (!m) return;
  try {
    const ev = JSON.parse(decodeURIComponent(m[1]));
    history.replaceState(null, '', location.pathname + location.search);
    if (ev && ev.type) { prepareAutoOpenSurface(); openFromNotice(ev); }
  } catch {}
}
/* ---------- 受け取った側をすぐチャット画面へ ----------
 * 相手がろんろん／れんれんを選んだら、ボタン待ちにせずそのチャットを開きます。
 * 入力途中・別のチャット表示中・他ルーム表示中でも切り替えます
 * （2026-12-13 ユーザー再指摘「すぐチャット画面になるよう直ってな」。
 *  前回は配慮条件で止まる場合があったため、条件を無くしました）。
 * 画面が見えていない時だけ通知を出し、戻ってきた時に開きます。
 * 通知オフでも画面の切り替え自体は行います。 */
let pendingAutoOpen = null;
function autoOpenTarget(ev) {
  /* 旧い画面から読み取られた場合（選んだルームが付いていない exchange）も
     ろんろんとして開きます。後かられんれん招待が来ればそちらへ切り替わります。
     れんれん選択の時点でも、受け取った側をすぐれんれん画面へ切り替えます。 */
  if (ev.type === 'exchange') return ev.refName === 'renren' ? 'renren:' + ev.actorPublic : 'pair:' + ev.actorPublic;
  if (ev.type === 'group_invite' || ev.type === 'group_join') return 'group:' + ev.refId;
  if (ev.type === 'rinrin_join') return 'room:' + ev.refId;
  return null;
}
function isFreshAutoOpen(ev, nowMs) {
  /* 何時間も前の出来事で急に画面が飛ばないよう、自動切替は30分以内のものだけ。
     古いものはお知らせバーで知らせます。時刻が無いものは新しいものとして扱います。 */
  if (!ev.createdAt) return true;
  const age = (nowMs || Date.now()) - ev.createdAt;
  return age < 30 * 60 * 1000; // 端末の時計が少しずれていても開く（未来時刻も可）
}
function prepareAutoOpenSurface() {
  /* 起動画像・閉じる画像・紹介ページ・カメラが前に出ていても、チャットが見える状態にする */
  finishSplash();
  if (endTimer) { clearTimeout(endTimer); endTimer = null; }
  $('#endSplash').classList.add('hidden');
  $('#aboutOverlay').classList.add('hidden');
  if (typeof activeScanStop !== 'undefined' && activeScanStop) activeScanStop();
}
function autoOpenVisible(ev) {
  /* 切り替えたつもりで見えていない、を防ぐため表示状態まで確かめる */
  const view = ev.type === 'exchange' && ev.refName === 'renren' ? 'renren'
    : ev.type === 'exchange' ? 'ronron'
    : (ev.type === 'group_invite' || ev.type === 'group_join') ? 'renren'
    : ev.type === 'rinrin_join' ? 'rinrin' : null;
  if (!view || activeView !== view) return false;
  const el = $('#view-' + view);
  if (!el || el.classList.contains('hidden')) return false;
  if (view === 'renren' && ev.type === 'exchange') return true; // 招待待ち画面
  const chatEl = view === 'ronron' ? $('#ronronChat') : view === 'renren' ? $('#renrenChat') : $('#rinrinChat');
  return !!(chatEl && chatEl.querySelector('.chat'));
}
function tryAutoOpen(ev, force) {
  const targetKey = autoOpenTarget(ev);
  if (!targetKey || (!force && !isFreshAutoOpen(ev))) return false;
  if (document.hidden) { pendingAutoOpen = ev; return true; }
  prepareAutoOpenSurface();
  openFromNotice(ev);
  if (!autoOpenVisible(ev)) throw new Error('auto-open not visible');
  pendingAutoOpen = null;
  if (pendingNoticeEv && pendingNoticeEv.id === ev.id) setNoticeBadge(null);
  if (ev.id != null) store.set('winnie_opened_event', String(ev.id));
  return true;
}
function retryPendingAutoOpen() {
  if (!pendingAutoOpen || document.hidden) return;
  const ev = pendingAutoOpen;
  try {
    /* 画面が見えていない間に受け取った分は、戻ってきたら古くても必ず開く */
    if (tryAutoOpen(ev, true)) return;
  } catch {}
  pendingAutoOpen = ev; // 失敗したら次の確認でまた開く
}
/* ヘッダーの【通知あり】：まだ開いていない通知がある時だけ、♡と閉じるの間に出す。
 * タップしたらその通知のチャットがすぐ開く。開いたら／閉じたら消える。 */
let pendingNoticeEv = null;
function setNoticeBadge(ev) {
  pendingNoticeEv = ev || null;
  const b = $('#noticeBadge');
  if (b) b.classList.toggle('hidden', !pendingNoticeEv);
}
$('#noticeBadge').addEventListener('click', () => {
  const ev = pendingNoticeEv;
  setNoticeBadge(null);
  if (!ev) return;
  prepareAutoOpenSurface();
  openFromNotice(ev);
});
function showNotice(ev) {
  const text = noticeText(ev);
  /* ろんろん／れんれんは、まず自動でチャット画面へ（通知オフでも切り替える） */
  let autoOpened = false;
  try { autoOpened = tryAutoOpen(ev); }
  catch { pendingAutoOpen = ev; autoOpened = true; }
  if (!notifyEnabled()) {
    /* 通知オフ：バーもブラウザ通知も出さない。一覧の更新（画面の変化）は続ける */
    if (activeView === 'ronron') loadPairs();
    if (activeView === 'renren') loadGroups();
    if (activeView === 'rinrin') loadRinrinMine();
    return;
  }
  browserNotify(ev, text);
  if (autoOpened && document.hidden) setNoticeBadge(ev);
  if (autoOpened && !document.hidden) {
    /* 切り替わったことが分かるよう、短いお知らせを出して自動で消す */
    const wrap0 = $('#notices');
    const box0 = document.createElement('div');
    box0.className = 'notice';
    const t0 = document.createElement('div');
    t0.className = 'notice-text';
    t0.textContent = ev.type === 'exchange' && ev.refName === 'renren'
      ? `${ev.actorLabel} さんかられんれんルームの招待が届くよ。` : text;
    box0.appendChild(t0);
    wrap0.appendChild(box0);
    setTimeout(() => box0.remove(), 6000);
    if (activeView === 'ronron') loadPairs();
    if (activeView === 'renren') loadGroups();
    if (activeView === 'rinrin') loadRinrinMine();
    return;
  }
  /* 開いているチャットへの新着は、その場で見えるのでバーは出さない */
  if (ev.type === 'message' && !document.hidden && chats[ev.refId]) return;
  /* 「お話しする」通知は自動では切り替えず、タップで開く（ユーザーの希望どおり）。
     すでにそのチャットを開いている時は、短いお知らせだけ出して自動で消す。 */
  if (ev.type === 'talk' && !document.hidden && chats[ev.refId]) {
    const wrap1 = $('#notices');
    const box1 = document.createElement('div');
    box1.className = 'notice';
    const t1 = document.createElement('div');
    t1.className = 'notice-text';
    t1.textContent = `${ev.actorLabel} さんがお話ししたいみたい。`;
    box1.appendChild(t1);
    wrap1.appendChild(box1);
    setTimeout(() => box1.remove(), 6000);
    return;
  }
  setNoticeBadge(ev);
  const wrap = $('#notices');
  while (wrap.children.length >= 3) wrap.firstChild.remove();
  const box = document.createElement('div');
  box.className = 'notice';
  const t = document.createElement('div');
  t.className = 'notice-text';
  t.textContent = text;
  box.appendChild(t);
  const row = document.createElement('div');
  row.className = 'row wrap';
  const addBtn = (label, fn, ghost) => {
    const b = document.createElement('button');
    b.className = 'btn small' + (ghost ? ' ghost' : '');
    b.textContent = label;
    b.addEventListener('click', (e) => { e.stopPropagation(); box.remove(); setNoticeBadge(null); fn(); });
    row.appendChild(b);
  };
  if (ev.type === 'exchange') {
    addBtn('ろんろんルームへ', () => openFromNotice(ev));
    addBtn('れんれんルームへ', () => showView('renren'), true);
  }
  /* 「開く」ボタンは置かない。バー自体をタップしたら開く（下の処理）。 */
  addBtn('閉じる', () => {}, true);
  /* バー自体をタップしても、すぐにチャットが開きます */
  if (ev.type === 'talk' || ev.type === 'message' || ev.type === 'group_invite' || ev.type === 'group_join' || ev.type === 'rinrin_join') {
    box.classList.add('tappable');
    box.addEventListener('click', () => { box.remove(); setNoticeBadge(null); openFromNotice(ev); });
  }
  box.appendChild(row);
  wrap.appendChild(box);
  /* 一覧が古いままにならないよう、開いている画面だけ更新する */
  if (activeView === 'ronron') loadPairs();
  if (activeView === 'renren') loadGroups();
  if (activeView === 'rinrin') loadRinrinMine();
}
let lastPollAt = 0;
async function pollEvents() {
  retryPendingAutoOpen();
  if (eventPolling) return;
  if (lastEventId == null) {
    /* 基準位置がまだ取れていない時は、まず今の位置だけ聞く */
    eventPolling = true;
    try {
      const r = await api('/api/events?since=-1');
      if (typeof r.latestEventId === 'number') {
        lastEventId = r.latestEventId;
        store.set('winnie_last_event', String(lastEventId));
      }
    } catch {} finally { eventPolling = false; }
    return;
  }
  /* 画面が見えていない時も、25秒に1回だけ確認する
     （止めてしまうとブラウザ通知が永遠に出ないため） */
  if (document.hidden && Date.now() - lastPollAt < 25000) return;
  lastPollAt = Date.now();
  eventPolling = true;
  try {
    const r = await api(`/api/events?since=${lastEventId}`);
    (r.events || []).forEach((ev) => {
      if (seenEventIds.has(ev.id)) return;
      seenEventIds.add(ev.id);
      /* 同じ場所の新着は30秒に1回まで（サーバー側でも1分に1回に抑えています） */
      if (ev.type === 'message') {
        const key = ev.refId || '';
        if (Date.now() - (lastNoticeAt[key] || 0) < 30000) return;
        lastNoticeAt[key] = Date.now();
      }
      try { showNotice(ev); }
      catch { if (autoOpenTarget(ev)) pendingAutoOpen = ev; }
    });
    if (typeof r.latestEventId === 'number' && r.latestEventId > lastEventId) {
      lastEventId = r.latestEventId;
      store.set('winnie_last_event', String(lastEventId));
    }
  } catch {} finally { eventPolling = false; }
}
async function startEventPolling(baseline) {
  const stored = store.get('winnie_last_event');
  if (stored != null && stored !== '') {
    lastEventId = Number(stored) || 0;
    /* 古い画面が既読だけ進めて開かなかった場合の救済：起動のたびに直近を確認し、
       まだ開いていない30分以内の交換・招待があればすぐチャットへ切り替える */
    try {
      const r = await api('/api/events?recent=1');
      const openedId = Number(store.get('winnie_opened_event') || 0);
      const evs = (r.events || []).filter((ev) => autoOpenTarget(ev) && isFreshAutoOpen(ev) && Number(ev.id) > openedId);
      if (evs.length) {
        const ev = evs[evs.length - 1];
        seenEventIds.add(ev.id);
        try { tryAutoOpen(ev); } catch { pendingAutoOpen = ev; }
      }
      if (typeof r.latestEventId === 'number' && r.latestEventId > lastEventId) {
        lastEventId = r.latestEventId;
        store.set('winnie_last_event', String(lastEventId));
      }
    } catch {}
  } else {
    /* 初回・保存が消えた直後でも、直前に届いた「つながりました」を取りこぼさないよう、
       最近の出来事を確認して、10分以内のろんろん／れんれんだけすぐ開きます。
       それより古いお知らせはまとめて出しません。 */
    try {
      const r = await api('/api/events?recent=1');
      lastEventId = typeof r.latestEventId === 'number' ? r.latestEventId : (baseline || 0);
      store.set('winnie_last_event', String(lastEventId));
      const evs = (r.events || []).filter((ev) => autoOpenTarget(ev) && isFreshAutoOpen(ev));
      if (evs.length) {
        const ev = evs[evs.length - 1];
        seenEventIds.add(ev.id);
        try { tryAutoOpen(ev); } catch { pendingAutoOpen = ev; }
      }
    } catch {
      lastEventId = typeof baseline === 'number' ? baseline : null;
      if (lastEventId != null) store.set('winnie_last_event', String(lastEventId));
    }
  }
  pollEvents();
  /* 表示中は1.5秒ごとに確認し、受け取った側がすぐチャットへ切り替わるようにする */
  setInterval(pollEvents, 1500);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    retryPendingAutoOpen();
    pollEvents();
  });
  window.addEventListener('focus', () => { retryPendingAutoOpen(); pollEvents(); });
  /* iPhoneで戻ってきた時（ページが復元された時）もすぐ確認する */
  window.addEventListener('pageshow', () => { retryPendingAutoOpen(); pollEvents(); checkAppVersion(); });
  window.addEventListener('online', () => { retryPendingAutoOpen(); pollEvents(); });
}
/* 通知のオン／オフ切り替え（トップページ。設定はこの端末に保存され、次回も維持されます。
 * オフの時はアプリ内バーもスマホ通知も出しません。画面の自動更新はそのままです。
 *
 * スマホ通知が来なかった原因と直し方（2026-12-13）:
 * 通知は最初から「オン」表示なのに、許可を聞くのはオフ→オンの時だけだったため、
 * 許可が一度も求められていませんでした。今は「オン」でも許可・登録が済んでいなければ、
 * ボタンを押した時に許可を求めて登録します（オフにはしません）。
 * あわせて、画面を閉じていても届く仕組み（Web Push）を登録します。
 * iPhoneはホーム画面に追加したWinnie.から開いた時だけ通知を許可できます。
 * Safariの通常タブでは、画面の外への通知は来ません（アプリ内バーだけ）。 */
function isIOSDevice() {
  return /iPhone|iPad|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}
function pushSupported() {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}
let pushSubscribed = null; // true=登録済み / false=未登録 / null=未確認
function urlBase64ToUint8Array(base64) {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}
async function swRegistrationReady() {
  if (window.__winnieSwRegistration) return window.__winnieSwRegistration;
  return Promise.race([
    navigator.serviceWorker.ready,
    new Promise((resolve) => setTimeout(() => resolve(null), 8000)),
  ]);
}
async function currentPushSubscription() {
  if (!pushSupported()) return null;
  try {
    const reg = await swRegistrationReady();
    return reg ? await reg.pushManager.getSubscription() : null;
  } catch { return null; }
}
/* 許可（必要な時）→購読→サーバーへ登録。戻り値で理由を伝えます。 */
async function ensurePushSubscription() {
  if (!pushSupported()) return { ok: false, reason: 'unsupported' };
  if (Notification.permission === 'denied') return { ok: false, reason: 'denied' };
  if (Notification.permission !== 'granted') return { ok: false, reason: 'not-granted' };
  try {
    const reg = await swRegistrationReady();
    if (!reg) return { ok: false, reason: 'no-sw' };
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const { publicKey } = await api('/api/push/key');
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });
    }
    await post('/api/push/subscribe', { subscription: sub.toJSON() });
    pushSubscribed = true;
    return { ok: true };
  } catch {
    pushSubscribed = false;
    return { ok: false, reason: 'failed' };
  }
}
async function disablePush() {
  pushSubscribed = false;
  try { await post('/api/push/unsubscribe', {}); } catch {}
  try {
    const sub = await currentPushSubscription();
    if (sub) await sub.unsubscribe();
  } catch {}
}
function refreshNotifyBtn() {
  const btn = $('#notifyBtn');
  const note = $('#notifyNote');
  const on = notifyEnabled();
  btn.textContent = on ? '通知：オン' : '通知：オフ';
  btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  btn.classList.toggle('ghost', !on);
  if (!on) {
    note.textContent = 'お知らせは出さないよ。押すとオンになるよ。';
  } else if (!pushSupported()) {
    note.textContent = isIOSDevice() && !isStandalone()
      ? 'iPhoneは、ホーム画面に追加したWinnie.から開くと通知が来るよ。今のSafariのままだと画面の外への通知は来ないよ（開いてる間は上のお知らせで分かるよ）。'
      : '画面を開いてる間は、上のお知らせで分かるよ。';
  } else if (Notification.permission === 'denied') {
    note.textContent = isIOSDevice()
      ? '通知が許可されてないよ。iPhoneの「設定」→「通知」→「Winnie.」で許可してね。'
      : '通知が許可されてないよ。ブラウザの設定でこのサイトの通知を許可してね。';
  } else if (Notification.permission !== 'granted') {
    note.textContent = '通知を受け取るには、このボタンを押して許可してね。';
  } else if (pushSubscribed === true) {
    note.textContent = '画面を閉じてても、つながった時や新着を知らせるよ。押すとオフになるよ。';
  } else if (pushSubscribed === false) {
    note.textContent = '通知の登録がまだ済んでないよ。このボタンを押すと登録するよ。';
  } else {
    note.textContent = 'つながった時や新着を、画面の外でも知らせるよ。';
  }
}
async function enableNotifyWithPermission() {
  /* 許可を求めるのは、ボタンを押した直後（操作の流れの中）でないと
     iPhone等で聞かれないことがあるため、ここで真っ先に呼びます。 */
  let permission = ('Notification' in window) ? Notification.permission : 'unsupported';
  if (permission === 'default') {
    try { permission = await Notification.requestPermission(); } catch {}
  }
  store.set('winnie_notify_off', '0');
  if (permission === 'granted') {
    const r = await ensurePushSubscription();
    refreshNotifyBtn();
    if (r.ok) {
      /* 届くことをその場で確かめられるよう、テスト通知を1回送ります */
      try { await post('/api/push/test', {}); } catch {}
    }
  }
  refreshNotifyBtn();
}
$('#notifyBtn').addEventListener('click', async () => {
  const on = notifyEnabled();
  if (!on) { await enableNotifyWithPermission(); return; }
  /* オン表示でも許可・登録が済んでいなければ、オフにせず許可・登録を進める */
  if (pushSupported() && Notification.permission === 'default') {
    await enableNotifyWithPermission(); return;
  }
  if (pushSupported() && Notification.permission === 'granted') {
    const sub = await currentPushSubscription();
    if (!sub || pushSubscribed === false) {
      const r = await ensurePushSubscription();
      refreshNotifyBtn();
      if (r.ok) { try { await post('/api/push/test', {}); } catch {} }
      return;
    }
  }
  store.set('winnie_notify_off', '1');
  refreshNotifyBtn();
  await disablePush();
  refreshNotifyBtn();
});
refreshNotifyBtn();
/* 起動時：許可済みなら購読をサーバーへ登録し直す（購読が切れていても直る）。
   許可を求めることはしません（押した時だけ聞きます）。 */
appReady.then(async () => {
  if (!notifyEnabled() || !pushSupported() || Notification.permission !== 'granted') {
    refreshNotifyBtn(); return;
  }
  await ensurePushSubscription();
  refreshNotifyBtn();
});

/* ---------- Winnie.について ---------- */
$('#aboutBtn').addEventListener('click', () => {
  $('#aboutOverlay').classList.remove('hidden');
  $('#aboutOverlay').scrollTop = 0;
});
$('#aboutClose').addEventListener('click', () => {
  $('#aboutOverlay').classList.add('hidden');
  showView('home');
});

/* 入力欄でEnterを押したら、隣のボタンを押したことにする */
[['#scanInput', '#scanBtn'], ['#nameInput', '#nameSave'], ['#rinrinCode', '#rinrinJoin'],
 ['#renrenName', '#renrenCreate'], ['#renrenCode', '#renrenJoin'],
 ['#boardTitle', '#boardPost'], ['#boardSearch', '#boardSearchBtn'],
 ['#choiceGroupName', '#choiceGroupCreate'], ['#ranranId', '#ranranLoginBtn']]
 .forEach(([inputSel, btnSel]) => {
   const input = $(inputSel);
   if (input) input.addEventListener('keydown', (e) => {
     if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); $(btnSel).click(); }
   });
 });

/* ---------- 起動 ---------- */
(async () => {
  renderRoomCards();
  /* サーバー起床待ち等で失敗しても、自動で再試行して画面を完成させる */
  let pollingStarted = false;
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await post('/api/bootstrap');
      myProfile = r.profile;
      renderProfile();
      renderBlocks(r.blocks || []);
      if (!pollingStarted) { pollingStarted = true; startEventPolling(r.latestEventId); }
      break;
    } catch {
      $('#myLabel').textContent = '読み込んでるよ…少し待ってね';
      if (!pollingStarted && attempt >= 2) { pollingStarted = true; startEventPolling(null); }
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
  if (myProfile && myProfile.runrunId) $('#runrunFixed').textContent = myProfile.runrunId;
  markReady();
  openNoticeFromHash();
})();
