'use strict';
/* Winnie. Render+Neon版 検証（pg-mem = Postgres互換のメモリ内DBで実行）
   実Postgresではない点に注意。2クライアント会話・認証・制限・管理画面を確認する。 */
process.env.ADMIN_PASSWORD = 'test-admin-pass';
const { newDb } = require('pg-mem');
const { createApp } = require('../server.js');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`  ○ ${name}`); }
  else { fail++; console.log(`  × ${name}${extra ? ' — ' + extra : ''}`); }
}

async function main() {
  const db = newDb();
  const { Pool } = db.adapters.createPg();
  const pool = new Pool();
  const { app, initSchema, cleanup } = createApp(pool);
  await initSchema();
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;

  async function call(client, method, path, body) {
    const headers = { 'Content-Type': 'application/json' };
    if (client) {
      headers['x-device-id'] = client.deviceId;
      if (client.token) headers['x-device-token'] = client.token;
    }
    const r = await fetch(base + path, {
      method, headers, body: body ? JSON.stringify(body) : undefined, redirect: 'manual',
    });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    if (client && json && json.deviceToken) client.token = json.deviceToken;
    return { status: r.status, json, text, headers: r.headers };
  }
  const A = { deviceId: 'device-aaaa-0001', token: null };
  const B = { deviceId: 'device-bbbb-0002', token: null };
  const C = { deviceId: 'device-cccc-0003', token: null };

  console.log('[基本・ヘッダー]');
  let r = await call(null, 'GET', '/healthz');
  check('healthz 200', r.status === 200 && r.json.ok === true);
  check('X-Content-Type-Options', r.headers.get('x-content-type-options') === 'nosniff');
  check('X-Frame-Options DENY', r.headers.get('x-frame-options') === 'DENY');
  check('Permissions-Policy', (r.headers.get('permissions-policy') || '').includes('camera=(self)') && (r.headers.get('permissions-policy') || '').includes('microphone=(self)'));
  check('CSP あり', (r.headers.get('content-security-policy') || '').includes("default-src 'self'"));
  r = await call(null, 'GET', '/');
  check('トップページ 200', r.status === 200 && r.text.includes('Winnie.'));

  console.log('[認証]');
  r = await call(A, 'POST', '/api/profile', {});
  check('新規プロフィール＋トークン発行', r.status === 200 && !!A.token && /^名無しさん_\d{4}$/.test(r.json.anonId));
  check('APIはno-store', (r.headers.get('cache-control') || '').includes('no-store'));
  const savedToken = A.token;
  A.token = 'wrong-token';
  r = await call(A, 'POST', '/api/profile', {});
  check('誤トークンは401＋復旧用コード', r.status === 401 && r.json.code === 'device_auth');
  A.token = null;
  r = await call(A, 'POST', '/api/profile', {});
  check('トークン無しは401（旧形式扱いにならない）', r.status === 401);
  A.token = savedToken;
  r = await call(A, 'POST', '/api/profile/token/reissue', {});
  check('トークン再発行', r.status === 200 && A.token && A.token !== savedToken);
  const newToken = A.token; A.token = savedToken;
  r = await call(A, 'POST', '/api/profile', {});
  check('旧トークンは再発行後401', r.status === 401);
  A.token = newToken;
  // 旧形式プロフィール（token_hash NULL）は端末IDだけでは入れない
  await pool.query(
    `INSERT INTO winnie.profiles (device_id, anon_id, public_id, created_at) VALUES ('legacy-device-99','名無しさん_9999','legacyPublicId1',$1)`,
    [Date.now()]);
  r = await call({ deviceId: 'legacy-device-99', token: null }, 'POST', '/api/profile', {});
  check('旧形式プロフィールは401でトークン未発行', r.status === 401 && !(r.json && r.json.deviceToken));

  console.log('[2クライアント会話：りんりんルーム]');
  r = await call(B, 'POST', '/api/profile', {});
  check('Bのプロフィール発行', r.status === 200 && !!B.token);
  r = await call(A, 'POST', '/api/rinrin/create', {});
  check('Aがルーム作成', r.status === 200 && r.json.roomId && r.json.code);
  const roomId = r.json.roomId, code = r.json.code;
  r = await call(B, 'POST', '/api/rinrin/join', { code: 'ZZZZZZZZ' });
  check('りんりん コード不一致は入室できない', r.status === 404);
  r = await call(B, 'POST', '/api/rinrin/join', { code });
  check('Bがコードで入室', r.status === 200 && r.json.roomId === roomId);
  r = await call(A, 'GET', '/api/events?since=0');
  check('りんりん入室が作った側へお知らせされる',
    r.status === 200 && r.json.events.some((e) => e.type === 'rinrin_join' && String(e.refId) === String(roomId)));
  r = await call(C, 'POST', '/api/profile', {});
  r = await call(C, 'POST', '/api/rinrin/join', { code });
  check('3人目は満員で403', r.status === 403);
  r = await call(A, 'POST', '/api/messages', { type: 'room', id: String(roomId), body: 'こんにちは、Bさん' });
  check('Aが送信', r.status === 200 && !!r.json.id);
  r = await call(B, 'GET', `/api/messages?type=room&id=${roomId}`);
  check('BがAのメッセージを受信', r.status === 200 && r.json.messages.some((m) => m.body === 'こんにちは、Bさん' && !m.mine));
  r = await call(B, 'POST', '/api/messages', { type: 'room', id: String(roomId), body: '届いてます！' });
  check('Bが返信', r.status === 200);
  r = await call(A, 'GET', `/api/messages?type=room&id=${roomId}`);
  check('AがBの返信を受信（双方向会話成立）', r.status === 200 && r.json.messages.some((m) => m.body === '届いてます！' && !m.mine));
  r = await call(C, 'GET', `/api/messages?type=room&id=${roomId}`);
  check('部外者Cは読めない403', r.status === 403);

  console.log('[QR交換・ろんろん／れんれん]');
  const aPub = (await call(A, 'GET', '/api/qr/mine')).json.publicId;
  const bPub = (await call(B, 'GET', '/api/qr/mine')).json.publicId;
  r = await call(A, 'POST', '/api/messages', { type: 'pair', id: bPub, body: 'まだ送れないはず' });
  check('コード未一致ペアへは403', r.status === 403);
  r = await call(A, 'POST', '/api/qr/scan', { payload: `WINNIE:${bPub}` });
  check('コード一致で即成立（片方向でOK）', r.status === 200 && r.json.established === true);
  r = await call(A, 'POST', '/api/messages', { type: 'pair', id: bPub, body: 'ろんろん、こんにちは' });
  check('コード一致後はペア送信OK', r.status === 200);
  r = await call(B, 'GET', '/api/events?since=0');
  check('コードを受け取った側へ交換成立がお知らせされる',
    r.status === 200 && r.json.events.some((e) => e.type === 'exchange' && e.actorPublic === aPub));
  const exchangeCount = r.json.events.filter((e) => e.type === 'exchange').length;
  await call(A, 'POST', '/api/qr/scan', { payload: `WINNIE:${bPub}` });
  r = await call(B, 'GET', '/api/events?since=0');
  check('同じ交換のお知らせは重複しない',
    r.json.events.filter((e) => e.type === 'exchange').length === exchangeCount);
  r = await call(B, 'GET', '/api/events?since=0');
  check('新着メッセージが相手側へお知らせされる',
    r.json.events.some((e) => e.type === 'message' && e.refId === `pair:${aPub}`));
  const msgEventCount = r.json.events.filter((e) => e.type === 'message' && e.refId === `pair:${aPub}`).length;
  await call(A, 'POST', '/api/messages', { type: 'pair', id: bPub, body: '続けて送ります' });
  r = await call(B, 'GET', '/api/events?since=0');
  check('新着のお知らせは連続で増えない（1分に1回まで）',
    r.json.events.filter((e) => e.type === 'message' && e.refId === `pair:${aPub}`).length === msgEventCount);
  r = await call(B, 'GET', '/api/pairs');
  check('相手側の一覧にも出る', r.status === 200 && r.json.pairs.some((p) => p.publicId === aPub));
  r = await call(B, 'GET', `/api/messages?type=pair&id=${aPub}`);
  check('相手側でも同じ会話が見える', r.status === 200 && r.json.messages.some((m) => m.body === 'ろんろん、こんにちは'));
  console.log('[4桁コード補正]');
  const G = { deviceId: 'device-gggg-0008', token: null };
  await call(G, 'POST', '/api/profile', {});
  const bAnon = (await call(B, 'POST', '/api/profile', {})).json.anonId;
  const bDigits = bAnon.slice(-4);
  const fullDigits = bDigits.replace(/\d/g, (d) => String.fromCharCode(0xff10 + Number(d)));
  r = await call(G, 'POST', '/api/qr/scan', { payload: bDigits, preview: true });
  check('4桁数字だけで相手が見つかる（preview）', r.status === 200 && r.json.partner.publicId === bPub);
  r = await call(G, 'POST', '/api/qr/scan', { payload: `  名無しさん_${fullDigits}  `, preview: true });
  check('名無しさん_XXXX・全角・空白でも見つかる', r.status === 200 && r.json.partner.publicId === bPub);
  r = await call(G, 'POST', '/api/qr/scan', { payload: `（コード：${bDigits}）` });
  check('記号混じりでも成立してチャット可能', r.status === 200 && r.json.established === true);
  r = await call(G, 'POST', '/api/messages', { type: 'pair', id: bPub, body: '4桁コードからこんにちは' });
  check('4桁コード成立後はペア送信OK', r.status === 200);
  const gDigits = (await call(G, 'POST', '/api/profile', {})).json.anonId.slice(-4);
  r = await call(G, 'POST', '/api/qr/scan', { payload: gDigits, preview: true });
  check('自分の4桁コードは案内400', r.status === 400 && /自分のコード/.test(r.json.error));
  r = await call(G, 'POST', '/api/qr/scan', { payload: '0000', preview: true });
  check('無い4桁コードは404＋確認案内', r.status === 404 && /コードを確かめて/.test(r.json.error));
  const H = { deviceId: 'device-hhhh-0009', token: null };
  await call(H, 'POST', '/api/profile', {});
  let scanLast = 0;
  for (let i = 0; i < 11; i++) scanLast = (await call(H, 'POST', '/api/qr/scan', { payload: '0000', preview: true })).status;
  check('読み取り試行は1分10回まで・11回目は429', scanLast === 429, `last=${scanLast}`);

  r = await call(A, 'POST', '/api/groups/create', { name: 'テストグループ' });
  const gid = r.json.groupId;
  check('グループ作成', r.status === 200 && !!gid);
  r = await call(A, 'POST', '/api/groups/invite', { groupId: gid, publicId: bPub });
  check('交換済み相手を招待OK', r.status === 200);
  r = await call(B, 'GET', '/api/events?since=0');
  check('グループ招待が招待された側へお知らせされる',
    r.json.events.some((e) => e.type === 'group_invite' && String(e.refId) === String(gid)));
  const cPub = (await call(C, 'GET', '/api/qr/mine')).json.publicId;
  r = await call(A, 'POST', '/api/groups/invite', { groupId: gid, publicId: cPub });
  check('未交換の相手は招待403', r.status === 403);
  r = await call(A, 'GET', '/api/groups/mine');
  const gCode = r.json.groups.find((g) => g.groupId === gid)?.code;
  check('グループにコードが付く', !!gCode);
  r = await call(C, 'POST', '/api/groups/join', { code: 'ZZZZZZZZ' });
  check('コード不一致は入室404', r.status === 404);
  r = await call(C, 'POST', '/api/groups/join', { code: gCode.toLowerCase() });
  check('コード一致で入室OK（未交換でも）', r.status === 200 && r.json.groupId === gid);
  r = await call(C, 'POST', '/api/messages', { type: 'group', id: String(gid), body: 'れんれん、こんにちは' });
  check('コード入室後にチャット送信OK', r.status === 200);
  r = await call(A, 'GET', '/api/events?since=0');
  check('グループへのコード入室が既存メンバーへお知らせされる',
    r.json.events.some((e) => e.type === 'group_join' && String(e.refId) === String(gid)));

  console.log('[るんるん・らんらん・掲示板]');
  const D = { deviceId: 'device-dddd-0004', token: null };
  const E = { deviceId: 'device-eeee-0005', token: null };
  await call(D, 'POST', '/api/profile', {});
  await call(E, 'POST', '/api/profile', {});
  r = await call(D, 'POST', '/api/runrun/start', {});
  check('るんるん待機', r.status === 200 && r.json.status === 'waiting' && /^名無しさん_\d{4}$/.test(r.json.fixedId));
  r = await call(E, 'POST', '/api/runrun/start', {});
  check('るんるんマッチ成立', r.status === 200 && r.json.status === 'matched' && !!r.json.matchId);
  const eFixed = r.json.fixedId;
  await call(D, 'POST', '/api/runrun/end', {});
  const Frun = { deviceId: 'device-ffff-0007', token: null };
  await call(Frun, 'POST', '/api/profile', {});
  r = await call(Frun, 'POST', '/api/runrun/start', {});
  const fFixed = r.json.fixedId;
  check('履歴なしの相手が先に待機', r.json.status === 'waiting');
  r = await call(E, 'POST', '/api/runrun/start', { excludeId: fFixed });
  check('履歴相手が後から待機', r.json.status === 'waiting');
  r = await call(D, 'POST', '/api/runrun/start', {});
  check('履歴相手を優先してマッチ', r.json.status === 'matched' && r.json.partnerId === eFixed && r.json.fromHistory === true);
  r = await call(D, 'GET', '/api/runrun/history');
  check('前に話した人一覧に履歴相手', r.json.history.some((h) => h.fixedId === eFixed));
  r = await call(A, 'GET', '/api/runrun/history');
  check('全ルーム履歴（掲示板の相手も含む）', r.json.history.length > 0);
  await call(D, 'POST', '/api/runrun/end', {});
  await call(Frun, 'POST', '/api/runrun/end', {});
  r = await call(A, 'GET', '/api/messages?type=ranran&id=main');
  check('らんらん未ログインは403', r.status === 403);
  r = await call(A, 'POST', '/api/ranran/login', { provider: 'Google', externalId: 'dummy-ext-id' });
  check('らんらんログイン（試作）', r.status === 200);
  r = await call(A, 'POST', '/api/board/threads', { category: '雑談', title: 'テストスレッド' });
  check('掲示板スレッド作成', r.status === 200 && !!r.json.threadId);
  const tid = r.json.threadId;
  r = await call(B, 'POST', '/api/messages', { type: 'thread', id: String(tid), body: '返信テスト' });
  check('掲示板へ返信', r.status === 200);

  console.log('[通報・ブロック・アイコン]');
  r = await call(B, 'POST', '/api/messages', { type: 'thread', id: String(tid), body: '通報対象' });
  const targetId = r.json.id;
  for (const u of [A, C, D]) await call(u, 'POST', '/api/report', { messageId: targetId });
  r = await call(A, 'GET', `/api/messages?type=thread&id=${tid}`);
  check('3人通報で自動非表示（一覧に跡が残らない）', !r.json.messages.some((m) => m.id === targetId));
  r = await call(B, 'POST', '/api/messages', { type: 'thread', id: String(tid), body: '消す投稿' });
  const delId = r.json.id;
  await call(B, 'POST', '/api/messages/delete', { messageId: delId });
  r = await call(A, 'GET', `/api/messages?type=thread&id=${tid}`);
  check('削除した投稿は一覧に跡が残らない', !r.json.messages.some((m) => m.id === delId));
  const png1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
  r = await call(A, 'POST', '/api/profile/icon', { dataUrl: png1x1 });
  check('アイコン登録（DB保存）', r.status === 200 && r.json.hasIcon === true);
  const iconRes = await fetch(base + r.json.iconUrl);
  check('アイコン配信', iconRes.status === 200 && (iconRes.headers.get('content-type') || '').includes('image/png'));
  check('アイコンURLは内容で版付け＋長期キャッシュ',
    /\?v=[0-9a-f]{12}$/.test(iconRes.url) &&
    (iconRes.headers.get('cache-control') || '').includes('immutable'));
  r = await call(A, 'DELETE', '/api/profile/icon');
  check('アイコン削除', r.status === 200 && r.json.hasIcon === false);
  r = await call(A, 'POST', '/api/bootstrap', {});
  check('bootstrapでプロフィール＋ブロック一覧を1回で取得',
    r.status === 200 && !!r.json.profile && Array.isArray(r.json.blocks));
  const qrRes = await fetch(base + '/api/qr.svg?data=WINNIE:test');
  check('QR画像はキャッシュ可能', qrRes.status === 200 &&
    (qrRes.headers.get('cache-control') || '').includes('max-age=604800'));

  console.log('[レート制限]');
  const F = { deviceId: 'device-ffff-0006', token: null };
  await call(F, 'POST', '/api/profile', {});
  await call(F, 'POST', '/api/ranran/login', { provider: 'X', externalId: 'f-ext' });
  let okCount = 0, lastStatus = 0;
  for (let i = 0; i < 11; i++) {
    const rr = await call(F, 'POST', '/api/messages', { type: 'ranran', id: 'main', body: `連投${i}` });
    if (rr.status === 200) okCount++;
    lastStatus = rr.status;
  }
  check('1分10件まで許可・11件目は429', okCount === 10 && lastStatus === 429, `ok=${okCount} last=${lastStatus}`);

  console.log('[エラー補正・不具合検証]');
  const P = { deviceId: 'device-pppp-0010', token: null };
  const Q = { deviceId: 'device-qqqq-0011', token: null };
  const R = { deviceId: 'device-rrrr-0012', token: null };
  for (const c of [P, Q, R]) await call(c, 'POST', '/api/profile', {});
  // 部外者は他人のルームの投稿を通報できない
  r = await call(P, 'POST', '/api/rinrin/create', {});
  const pRoom = r.json.roomId, pCode = r.json.code;
  await call(Q, 'POST', '/api/rinrin/join', { code: pCode });
  r = await call(P, 'POST', '/api/messages', { type: 'room', id: String(pRoom), body: '部屋の中だけの話' });
  const pMsg = r.json.id;
  r = await call(R, 'POST', '/api/report', { messageId: pMsg });
  check('部外者は他人のルームの投稿を通報できない403', r.status === 403);
  r = await call(Q, 'GET', `/api/messages?type=room&id=${pRoom}`);
  check('部外者の通報で投稿が消えていない', r.json.messages.some((m) => m.id === pMsg));
  // りんりん退出で席が空く
  r = await call(Q, 'POST', '/api/rinrin/leave', { roomId: pRoom });
  check('りんりんルームから出られる', r.status === 200);
  r = await call(Q, 'GET', `/api/messages?type=room&id=${pRoom}`);
  check('出た後は読めない403', r.status === 403);
  r = await call(R, 'POST', '/api/rinrin/join', { code: pCode });
  check('退出で空いた席に別の人が入れる', r.status === 200);
  r = await call(P, 'POST', '/api/rinrin/leave', { roomId: pRoom });
  check('作った方は退出ではなく閉じる案内400', r.status === 400);
  // コード総当たり制限
  const S = { deviceId: 'device-ssss-0013', token: null };
  await call(S, 'POST', '/api/profile', {});
  let joinLast = 0;
  for (let i = 0; i < 11; i++) joinLast = (await call(S, 'POST', '/api/rinrin/join', { code: 'ZZZZZZZZ' })).status;
  check('りんりん入室の試行は1分10回まで・11回目は429', joinLast === 429, `last=${joinLast}`);
  const T = { deviceId: 'device-tttt-0014', token: null };
  await call(T, 'POST', '/api/profile', {});
  let gJoinLast = 0;
  for (let i = 0; i < 11; i++) gJoinLast = (await call(T, 'POST', '/api/groups/join', { code: 'ZZZZZZZZ' })).status;
  check('グループ入室の試行は1分10回まで・11回目は429', gJoinLast === 429, `last=${gJoinLast}`);
  // グループ退出
  r = await call(P, 'POST', '/api/groups/create', { name: '退出テスト' });
  const pGid = r.json.groupId, pGCode = r.json.code;
  await call(Q, 'POST', '/api/groups/join', { code: pGCode });
  r = await call(Q, 'POST', '/api/groups/leave', { groupId: pGid });
  check('グループから出られる', r.status === 200);
  r = await call(Q, 'GET', `/api/messages?type=group&id=${pGid}`);
  check('グループを出た後は読めない403', r.status === 403);
  // 最新500件が見える（501件目以降が隠れない）
  const pPub = (await call(P, 'GET', '/api/qr/mine')).json.publicId;
  for (let i = 1; i <= 505; i++) {
    await pool.query(
      `INSERT INTO winnie.messages (channel_type, channel_id, sender, sender_public, sender_label, body, created_at)
       VALUES ('thread',$1,$2,$3,'検証',$4,$5)`,
      [String(tid), P.deviceId, pPub, '検証' + i, Date.now() + i]);
  }
  r = await call(Q, 'GET', `/api/messages?type=thread&id=${tid}`);
  check('500件を超えても最新の投稿が見える',
    r.json.messages.length === 500 && r.json.messages[r.json.messages.length - 1].body === '検証505');
  // 掲示板の返信数に非表示・削除済みを含めない
  r = await call(A, 'POST', '/api/board/threads', { category: '質問', title: '返信数テスト' });
  const tid2 = r.json.threadId;
  r = await call(B, 'POST', '/api/messages', { type: 'thread', id: String(tid2), body: '消える返信' });
  await call(B, 'POST', '/api/messages/delete', { messageId: r.json.id });
  r = await call(A, 'GET', '/api/board/threads');
  check('返信数に削除済みを含めない', r.json.threads.find((t) => t.id === tid2).replyCount === 0);
  // QR生成はWinnie.のコードだけ
  const evilQr = await fetch(base + '/api/qr.svg?data=' + encodeURIComponent('https://example.com/'));
  check('知らないURLのQRは作らない400', evilQr.status === 400);
  // 壊れたJSON・知らないAPI
  const badJson = await fetch(base + '/api/profile', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-device-id': P.deviceId, 'x-device-token': P.token },
    body: '{bad',
  });
  check('壊れた内容は400で案内', badJson.status === 400);
  r = await call(P, 'GET', '/api/nonexistent');
  check('知らないAPIはJSONの404', r.status === 404 && !!r.json.error);
  // アイコンの中身検証・名前の制御文字
  r = await call(P, 'POST', '/api/profile/icon', {
    dataUrl: 'data:image/png;base64,' + Buffer.from('<html>not image</html>').toString('base64'),
  });
  check('画像でないアイコンは400', r.status === 400);
  r = await call(P, 'POST', '/api/profile/name', { name: 'あ\nいう' });
  check('名前の制御文字は取り除かれる', r.status === 200 && !/[\n]/.test(r.json.displayName));
  // お知らせが20件を超えても続きを取れる
  const U = { deviceId: 'device-uuuu-0015', token: null };
  await call(U, 'POST', '/api/profile', {});
  for (let i = 0; i < 25; i++) {
    await pool.query(
      `INSERT INTO winnie.events (recipient, type, actor_device, actor_public, created_at) VALUES ($1,'exchange',$2,$3,$4)`,
      [U.deviceId, P.deviceId, pPub, Date.now()]);
  }
  r = await call(U, 'GET', '/api/events?since=0');
  const firstLatest = r.json.latestEventId;
  check('お知らせ20件で切れても続きの位置が進みすぎない',
    r.json.events.length === 20 && firstLatest === Math.max(...r.json.events.map((e) => e.id)));
  r = await call(U, 'GET', `/api/events?since=${firstLatest}`);
  check('お知らせの続きが取れる', r.json.events.length === 5);
  // 待ち行列の幽霊とつながらない
  const V = { deviceId: 'device-vvvv-0016', token: null };
  const W = { deviceId: 'device-wwww-0017', token: null };
  await call(V, 'POST', '/api/profile', {});
  await call(W, 'POST', '/api/profile', {});
  r = await call(V, 'POST', '/api/runrun/start', {});
  check('るんるん待機（幽霊検証）', r.json.status === 'waiting');
  await pool.query(`UPDATE winnie.match_queue SET created_at = $1 WHERE device_id = $2`,
    [Date.now() - 3600000, V.deviceId]);
  r = await call(W, 'POST', '/api/runrun/start', {});
  check('1時間前の待ち行列とはつながらない', r.json.status === 'waiting');
  r = await call(V, 'POST', '/api/runrun/start', {});
  check('戻ってきたら今待っている人とつながる', r.json.status === 'matched');
  await call(V, 'POST', '/api/runrun/end', {});

  console.log('[受け取り側の自動切替：ろんろん／れんれん]');
  const I = { deviceId: 'device-iiii-0010', token: null };
  const J = { deviceId: 'device-jjjj-0011', token: null };
  const K = { deviceId: 'device-kkkk-0012', token: null };
  await call(I, 'POST', '/api/profile', {});
  await call(J, 'POST', '/api/profile', {});
  await call(K, 'POST', '/api/profile', {});
  const iPub = (await call(I, 'GET', '/api/qr/mine')).json.publicId;
  const jPub = (await call(J, 'GET', '/api/qr/mine')).json.publicId;
  const kPub = (await call(K, 'GET', '/api/qr/mine')).json.publicId;
  r = await call(I, 'POST', '/api/qr/scan', { payload: `WINNIE:${jPub}`, choice: 'ronron' });
  check('ろんろん選択で成立', r.status === 200 && r.json.established === true);
  r = await call(J, 'GET', '/api/events?since=0');
  check('受け取り側へ「ろんろん」と分かるお知らせ（自動切替用）',
    r.json.events.some((e) => e.type === 'exchange' && e.refName === 'ronron' && e.actorPublic === iPub));
  const ronronCount = r.json.events.filter((e) => e.type === 'exchange' && e.refName === 'ronron').length;
  await call(I, 'POST', '/api/qr/scan', { payload: `WINNIE:${jPub}`, choice: 'ronron' });
  r = await call(J, 'GET', '/api/events?since=0');
  check('成立済みでもろんろん選択のたび知らせる（すぐ開ける）',
    r.json.events.filter((e) => e.type === 'exchange' && e.refName === 'ronron').length === ronronCount + 1);
  r = await call(I, 'POST', '/api/qr/scan', { payload: `WINNIE:${kPub}`, choice: 'renren' });
  check('れんれん選択でも成立', r.status === 200 && r.json.established === true);
  r = await call(K, 'GET', '/api/events?since=0');
  check('れんれん選択でも受け手へ知らせる（れんれん画面へすぐ切替・ろんろん誤開なし）',
    r.json.events.some((e) => e.type === 'exchange' && e.refName === 'renren'));
  r = await call(I, 'POST', '/api/groups/create', { name: '自動切替グループ' });
  const gid2 = r.json.groupId;
  r = await call(I, 'POST', '/api/groups/invite', { groupId: gid2, publicId: kPub });
  check('れんれんへ招待OK', r.status === 200);
  r = await call(K, 'GET', '/api/events?since=0');
  check('招待された側へグループのお知らせ（自動切替用）',
    r.json.events.some((e) => e.type === 'group_invite' && String(e.refId) === String(gid2)));
  const inviteCount = r.json.events.filter((e) => e.type === 'group_invite').length;
  await call(I, 'POST', '/api/groups/invite', { groupId: gid2, publicId: kPub });
  r = await call(K, 'GET', '/api/events?since=0');
  check('既にメンバーでも招待のたび知らせる（すぐ開ける）',
    r.json.events.filter((e) => e.type === 'group_invite').length === inviteCount + 1);

  /* 起動直後でも直前の出来事を取りこぼさない（recent） */
  r = await call(K, 'GET', '/api/events?recent=1');
  check('recentで直前の招待が取れる（起動直後の取りこぼし防止）',
    r.status === 200 && r.json.events.some((e) => e.type === 'group_invite' && String(e.refId) === String(gid2)) &&
    typeof r.json.latestEventId === 'number');
  r = await call(null, 'GET', '/healthz');
  check('healthzに画面の版が入る（旧キャッシュ検知用）', r.json.version === 'tab82');

  /* 画面側ロジック（app.jsから関数を取り出して実行） */
  const fs = require('fs');
  const appSrc = fs.readFileSync(require('path').join(__dirname, '..', 'public', 'app.js'), 'utf8');
  function extractFn(name) {
    const i = appSrc.indexOf('function ' + name + '(');
    if (i < 0) return null;
    let depth = 0;
    for (let j = appSrc.indexOf('{', i); j < appSrc.length; j++) {
      if (appSrc[j] === '{') depth++;
      else if (appSrc[j] === '}' && --depth === 0) return appSrc.slice(i, j + 1);
    }
    return null;
  }
  const autoOpenTarget = eval('(' + extractFn('autoOpenTarget').replace('function autoOpenTarget', 'function') + ')');
  const isFreshAutoOpen = eval('(' + extractFn('isFreshAutoOpen').replace('function isFreshAutoOpen', 'function') + ')');
  check('画面: ろんろん選択は1対1チャットが対象',
    autoOpenTarget({ type: 'exchange', refName: 'ronron', actorPublic: 'p1' }) === 'pair:p1');
  check('画面: 旧画面からの読み取り（選択なし）でも1対1チャットが対象',
    autoOpenTarget({ type: 'exchange', refName: null, actorPublic: 'p1' }) === 'pair:p1');
  check('画面: れんれん招待はグループチャットが対象',
    autoOpenTarget({ type: 'group_invite', refId: 7 }) === 'group:7');
  check('画面: グループ入室もグループチャットが対象',
    autoOpenTarget({ type: 'group_join', refId: 7 }) === 'group:7');
  check('画面: 新着メッセージは自動切替の対象外',
    autoOpenTarget({ type: 'message', refId: 'pair:p1' }) === null);
  const nowMs = Date.now();
  check('画面: 30分以内の出来事は自動切替する',
    isFreshAutoOpen({ createdAt: nowMs - 20 * 60 * 1000 }, nowMs) === true);
  check('画面: 古い出来事は自動切替しない（バーで知らせる）',
    isFreshAutoOpen({ createdAt: nowMs - 60 * 60 * 1000 }, nowMs) === false);
  check('画面: れんれん選択の時点でも受け手が切り替わる',
    autoOpenTarget({ type: 'exchange', refName: 'renren', actorPublic: 'p1' }) === 'renren:p1');
  check('画面: りんりん入室でも作成側がチャットへ切り替わる',
    autoOpenTarget({ type: 'rinrin_join', refId: 3 }) === 'room:3');
  check('画面: 起動のたび直近を確認して未開封を救済する',
    appSrc.includes('winnie_opened_event') && appSrc.includes("api('/api/events?recent=1')"));
  check('画面: iPhone復帰（pageshow）でもすぐ確認する',
    appSrc.includes("'pageshow'"));
  check('画面: 切り替えた画面が見えているか確かめる',
    appSrc.includes('autoOpenVisible'));
  check('画面: 画面の版がサーバーと一致（旧キャッシュ誤検知なし）',
    appSrc.includes('const APP_TAB = 57;'));
  check('画面: 入力途中・別チャット中でも止める条件が無い',
    !appSrc.includes('autoOpenBusy'));
  check('画面: 失敗したら次の確認で開き直す（pending再試行）',
    appSrc.includes('retryPendingAutoOpen'));
  check('画面: 新しい版を検知して自動で読み直す',
    appSrc.includes('checkAppVersion') && appSrc.includes('reloadForNewVersion'));
  check('画面: Service WorkerのURLに版が付く',
    appSrc.includes("'sw.js?v=' + APP_TAB"));


  console.log('[音声チャット：掲示板以外すべて]');
  const webmBytes = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(200, 7)]);
  const webmUrl = 'data:audio/webm;codecs=opus;base64,' + webmBytes.toString('base64');
  const V1 = { deviceId: 'device-voice-01', token: null };
  const V2 = { deviceId: 'device-voice-02', token: null };
  await call(V1, 'POST', '/api/profile', {});
  await call(V2, 'POST', '/api/profile', {});
  r = await call(V1, 'POST', '/api/rinrin/create', {});
  const vRoom = r.json.roomId, vCode = r.json.code;
  await call(V2, 'POST', '/api/rinrin/join', { code: vCode });
  r = await call(V1, 'POST', '/api/messages', { type: 'room', id: String(vRoom), audioDataUrl: webmUrl, audioSeconds: 5 });
  check('りんりん: 音声を送れる', r.status === 200 && !!r.json.id);
  const voiceId = r.json.id;
  r = await call(V2, 'GET', `/api/messages?type=room&id=${vRoom}`);
  check('りんりん: 相手に音声（5秒）が届く',
    r.status === 200 && r.json.messages.some((m) => m.id === voiceId && m.audioSeconds === 5 && !m.mine));
  r = await call(V2, 'GET', `/api/messages/${voiceId}/audio`);
  check('りんりん: 相手が音声を再生できる（形式・中身）',
    r.status === 200 && (r.headers.get('content-type') || '').includes('audio/webm') && r.text.length > 100);
  r = await call(C, 'GET', `/api/messages/${voiceId}/audio`);
  check('部外者は音声を聞けない403', r.status === 403);
  r = await call(V1, 'POST', '/api/messages', {
    type: 'room', id: String(vRoom),
    audioDataUrl: 'data:audio/webm;base64,' + Buffer.from('not-audio-data').toString('base64'), audioSeconds: 3 });
  check('音声でないものは400', r.status === 400);
  r = await call(V1, 'POST', '/api/ranran/login', { provider: 'Google', externalId: 'voice-ext' });
  r = await call(V1, 'POST', '/api/messages', { type: 'ranran', id: 'main', audioDataUrl: webmUrl, audioSeconds: 60 });
  check('らんらん: 音声を送れる（掲示板以外すべて）', r.status === 200 && !!r.json.id);
  r = await call(A, 'POST', '/api/board/threads', { category: '雑談', title: '音声テスト掲示板' });
  const vThread = r.json.threadId || r.json.id;
  r = await call(A, 'POST', '/api/messages', { type: 'thread', id: String(vThread), audioDataUrl: webmUrl, audioSeconds: 3 });
  check('名無しさん掲示板: 音声は送れない400', r.status === 400);
  r = await call(V1, 'POST', '/api/messages/delete', { messageId: voiceId });
  check('自分の音声を消せる', r.status === 200);
  r = await call(V2, 'GET', `/api/messages/${voiceId}/audio`);
  check('消した音声は聞けない404', r.status === 404);
  check('画面: 音声パネルは掲示板以外すべて（らんらん含む）',
    appSrc.includes("'room', 'group', 'match', 'pair', 'ranran'"));
  check('画面: 別画面なし・入力欄まわりに小さな波形と状態表示',
    !appSrc.includes('voice-orb') && !appSrc.includes('voice-panel')
    && appSrc.includes('voice-inline') && appSrc.includes('voice-wave')
    && appSrc.includes('聞いてるよ…'));
  check('画面: マイク許可なしの平易な案内',
    appSrc.includes('マイクが使えないよ') && appSrc.includes('文字でも送れるよ'));

  console.log('[音声：iPhone録音の受け付け＋通話っぽく]');
  const mp4Bytes = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypM4A '), Buffer.alloc(300, 3)]);
  r = await call(V1, 'POST', '/api/messages', { type: 'room', id: String(vRoom),
    audioDataUrl: 'data:application/octet-stream;base64,' + mp4Bytes.toString('base64'), audioSeconds: 4 });
  check('iPhone想定: 申告形式がoctet-streamでも中身で受け付ける', r.status === 200 && !!r.json.id, JSON.stringify(r.json));
  const mp4Id = r.json.id;
  r = await call(V2, 'GET', `/api/messages/${mp4Id}/audio`);
  check('iPhone想定: mp4として再生できる', r.status === 200 && (r.headers.get('content-type') || '').includes('audio/mp4'));
  r = await call(V1, 'POST', '/api/messages', { type: 'room', id: String(vRoom),
    audioDataUrl: 'data:;base64,' + mp4Bytes.toString('base64'), audioSeconds: 4 });
  check('iPhone想定: 形式が空のdata URLでも送れる', r.status === 200 && !!r.json.id);
  r = await call(V1, 'POST', '/api/messages', { type: 'room', id: String(vRoom),
    audioBase64: webmBytes.toString('base64'), audioMime: '', audioSeconds: 3, voiceCall: true });
  check('通話区切り: base64＋形式なしでも送れる', r.status === 200 && !!r.json.id);
  const aacBytes = Buffer.concat([Buffer.from([0xff, 0xf1, 0x50, 0x80]), Buffer.alloc(300, 5)]);
  r = await call(V1, 'POST', '/api/messages', { type: 'room', id: String(vRoom),
    audioBase64: aacBytes.toString('base64'), audioMime: 'audio/aac', audioSeconds: 3 });
  check('AAC形式も受け付ける', r.status === 200 && !!r.json.id);
  r = await call(V1, 'POST', '/api/messages', { type: 'room', id: String(vRoom),
    audioBase64: Buffer.from('not-audio').toString('base64'), audioSeconds: 3 });
  check('音声でないものは理由つき400', r.status === 400 && /形/.test(r.json.error || ''));
  let segOk = 0;
  for (let i = 0; i < 12; i++) {
    r = await call(V1, 'POST', '/api/messages', { type: 'room', id: String(vRoom),
      audioBase64: webmBytes.toString('base64'), audioSeconds: 2, voiceCall: true });
    if (r.status === 200) segOk++;
  }
  check('通話区切り: 1分に10区切りを超えても送れる', segOk === 12, 'ok=' + segOk);
  check('画面: 通話っぽく自動送信・自動再生・音声ボタン再押しで終了・ミュート/終了ボタンなし',
    appSrc.includes('聞いてるよ…（音声ボタンで終わるよ）')
    && appSrc.includes('相手の声が流れてるよ')
    && appSrc.includes("callBtn.addEventListener('click', () => { if (callActive) endCall(); else startCall(); })")
    && !appSrc.includes('voice-mute') && !appSrc.includes('voice-end')
    && appSrc.includes('audioBase64'));
  check('画面: 送信後は吹き出しへ自動スクロール＋自動再生は初回以外',
    appSrc.includes('forceScroll = true') && appSrc.includes('const firstLoad = !hasLoaded'));
  check('画面: iPhoneで再生できるmp4を優先録音',
    appSrc.includes("['audio/mp4', 'audio/aac', 'audio/webm;codecs=opus'"));
  check('画面: 音声ボタンは送信ボタンの左・案内文はメッセージ、書いてね！・説明は短くチャット外・別画面なし',
    appSrc.indexOf('voice-call-btn') > 0
    && appSrc.indexOf('voice-call-btn') < appSrc.indexOf('type="submit">送信')
    && appSrc.includes('placeholder="メッセージ、書いてね！"')
    && appSrc.includes('音声ボタンで通話っぽく話せます。<br>話し終わると自動で届きます。')
    && appSrc.indexOf('voice-inline') > appSrc.indexOf('type="submit">送信'));
  check('画面: 送れなかった理由と再送ボタン',
    appSrc.includes('送れなかったよ（') && appSrc.includes('もう一度送る'));

  console.log('[「お話しする」通知]');
  const T1 = { deviceId: 'device-talk-001', token: null };
  const T2 = { deviceId: 'device-talk-002', token: null };
  const T3 = { deviceId: 'device-talk-003', token: null };
  r = await call(T1, 'POST', '/api/profile', {}); const t1Pub = r.json.publicId;
  r = await call(T2, 'POST', '/api/profile', {}); const t2Pub = r.json.publicId;
  r = await call(T3, 'POST', '/api/profile', {}); const t3Pub = r.json.publicId;
  r = await call(T1, 'POST', '/api/talk', { type: 'pair', id: t2Pub });
  check('お話しする: コード未一致の相手には403', r.status === 403);
  await call(T1, 'POST', '/api/qr/scan', { payload: `WINNIE:${t2Pub}`, choice: 'ronron' });
  await call(T1, 'POST', '/api/qr/scan', { payload: `WINNIE:${t3Pub}`, choice: 'ronron' });
  r = await call(T1, 'POST', '/api/talk', { type: 'pair', id: t2Pub });
  check('お話しする: 交換済み相手へ通知OK', r.status === 200 && r.json.notified === 1, JSON.stringify(r.json));
  r = await call(T2, 'GET', '/api/events?since=0');
  check('お話しする: 相手にtalk通知（タップで開く場所付き）',
    r.json.events.some((e) => e.type === 'talk' && e.refId === `pair:${t1Pub}` && e.actorPublic === t1Pub));
  r = await call(T1, 'POST', '/api/talk', { type: 'pair', id: t2Pub });
  check('お話しする: 連打は30秒制限で429', r.status === 429);
  r = await call(T1, 'POST', '/api/groups/create', { name: 'お話しグループ' });
  const tGid = r.json.groupId;
  await call(T1, 'POST', '/api/groups/invite', { groupId: tGid, publicId: t2Pub });
  await call(T1, 'POST', '/api/groups/invite', { groupId: tGid, publicId: t3Pub });
  r = await call(T1, 'POST', '/api/talk', { type: 'group', id: String(tGid) });
  check('お話しする: グループの他メンバー全員へ通知', r.status === 200 && r.json.notified === 2, JSON.stringify(r.json));
  r = await call(T3, 'GET', '/api/events?since=0');
  check('お話しする: グループ通知にグループ名と開く場所',
    r.json.events.some((e) => e.type === 'talk' && e.refId === `group:${tGid}` && e.refName === 'お話しグループ'));
  r = await call(C, 'POST', '/api/talk', { type: 'group', id: String(tGid) });
  check('お話しする: 部外者はグループへ通知できない403', r.status === 403);
  r = await call(T1, 'POST', '/api/rinrin/create', {});
  const tRoom = r.json.roomId, tCode = r.json.code;
  r = await call(T1, 'POST', '/api/talk', { type: 'room', id: String(tRoom) });
  check('お話しする: 相手がまだいないルームは400案内', r.status === 400);
  await call(T2, 'POST', '/api/rinrin/join', { code: tCode });
  r = await call(T1, 'POST', '/api/talk', { type: 'room', id: String(tRoom) });
  check('お話しする: りんりんの相手へ通知OK', r.status === 200 && r.json.notified === 1);
  r = await call(T2, 'GET', '/api/events?since=0');
  check('お話しする: りんりん通知に開く場所',
    r.json.events.some((e) => e.type === 'talk' && e.refId === `room:${tRoom}`));
  r = await call(T1, 'POST', '/api/board/threads', { category: '雑談', title: 'お話しテスト掲示板' });
  const tThread = r.json.threadId || r.json.id;
  r = await call(T1, 'POST', '/api/talk', { type: 'thread', id: String(tThread) });
  check('お話しする: 掲示板は対象外400', r.status === 400);
  r = await call(T1, 'POST', '/api/talk', { type: 'ranran', id: 'main' });
  check('お話しする: らんらんは対象外400', r.status === 400);
  await call(T2, 'POST', '/api/block', { publicId: t1Pub });
  r = await call(T1, 'POST', '/api/talk', { type: 'pair', id: t2Pub });
  check('お話しする: ブロック相手には送れない403', r.status === 403);
  check('画面: お話しするボタン（一覧・チャット見出し、掲示板/らんらん除く）',
    appSrc.includes('function talkButton') && appSrc.includes("post('/api/talk'")
    && appSrc.includes("'room', 'group', 'match', 'pair'")
    && appSrc.includes("talkButton('pair'") && appSrc.includes("talkButton('group'")
    && appSrc.includes("talkButton('room'"));
  check('画面: 通知タップですぐチャットが開く（バー・ブラウザ通知）',
    appSrc.includes("ev.type === 'message' || ev.type === 'talk'")
    && !appSrc.includes("addBtn('チャットを開く'") && !appSrc.includes("addBtn('グループを開く'") && !appSrc.includes("addBtn('開く'") && !appSrc.includes("textContent = '開く'")
    && appSrc.includes('function rowTap') && appSrc.includes('winnie-open-notice')
    && appSrc.includes('openNoticeFromHash'));
  const swSrc = fs.readFileSync(require('path').join(__dirname, '..', 'public', 'sw.js'), 'utf8');
  check('画面: ブラウザ通知タップで画面を前に出して開く（SW）',
    swSrc.includes('notificationclick') && swSrc.includes('winnie-shell-v82'));
  const indexSrc = fs.readFileSync(require('path').join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const styleSrc = fs.readFileSync(require('path').join(__dirname, '..', 'public', 'style.css'), 'utf8');
  check('画面: ホーム画面追加の案内はAndroidの前でPC版だけ改行',
    indexSrc.includes('ホーム画面に追加した『Winnie.』から開いて')
    && indexSrc.includes('選んでね。<br class="pc-br">Androidの人は、')
    && styleSrc.includes('.pc-br { display: none; }')
    && styleSrc.includes('@media (min-width: 700px) { .pc-br { display: inline; } }')
    && indexSrc.includes('相手に読み取ってもらうと、<br class="mobile-br">お話しできるようになるよ。')
    && styleSrc.includes('.mobile-br { display: none; }')
    && styleSrc.includes('@media (max-width: 699px) { .mobile-br { display: inline; } }')
    && appSrc.includes('<span class="pc-only">SNSでログイン認証した人だけで<br>お話しできるルームになっているよ。</span><span class="mobile-only">SNSでログイン認証した人だけで、お話しできるルームになっているよ。</span>')
    && indexSrc.includes('<p class="note"><span class="pc-only">SNSでログイン認証した人だけで<br>お話しできるルームになっているよ。</span><span class="mobile-only">SNSでログイン認証した人だけで、お話しできるルームになっているよ。</span><br>書き込みは7日で消えるよ。</p>')
    && indexSrc.includes('SNSでログイン認証した人だけでお話しできる「らんらん」'));
  check('画面: アイコン・ファビコン・SEO（ウィニー）',
    indexSrc.includes('<title>Winnie.（ウィニー）｜登録不要の匿名メッセージアプリ</title>')
    && indexSrc.includes('rel="icon" href="favicon.ico?v=70"')
    && indexSrc.includes('rel="apple-touch-icon" sizes="180x180" href="icons/apple-touch-icon.png?v=70"')
    && indexSrc.includes('"alternateName":"ウィニー"')
    && indexSrc.includes('icons/icon-192.webp?v=70')
    && indexSrc.includes('<li>会員登録はいらないよ。</li>')
    && indexSrc.includes('<li>メール認証もいらないよ。</li>')
    && indexSrc.includes('<li>ログイン認証の必要なﾙｰﾑがあるよ。</li>'));
  check('画面: AIO・LLMO・AEO（llms.txt・FAQ構造化データ・AIクローラー許可）',
    indexSrc.includes('"@type":"FAQPage"')
    && indexSrc.includes('Winnie.（ウィニー）とは何ですか？')
    && indexSrc.includes('rel="alternate" type="text/plain" title="llms.txt" href="llms.txt"')
    && require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'llms.txt'), 'utf8').includes('# Winnie.（ウィニー）')
    && require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'robots.txt'), 'utf8').includes('User-agent: GPTBot')
    && require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'robots.txt'), 'utf8').includes('User-agent: ClaudeBot'));
  const serverSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8');
  check('セキュリティ v1.1.2: IP制限・管理者ランダムセッション・Origin検証・DB証明書検証',
    serverSrc.includes('ip_rate_log') && serverSrc.includes("rateOkIp(req, 'scan', 120)")
    && serverSrc.includes('admin_sessions') && serverSrc.includes('adminOriginOk')
    && serverSrc.includes("rejectUnauthorized: process.env.PGSSL !== 'insecure'"));
  check('画面: ヘッダーに【通知あり】（♡と閉じるの間・通知がある時だけ・タップで開く）',
    indexSrc.indexOf('class="logo"') < indexSrc.indexOf('id="noticeBadge"')
    && indexSrc.indexOf('id="noticeBadge"') < indexSrc.indexOf('id="closeBtn"')
    && indexSrc.includes('【通知あり】') && indexSrc.includes('notice-badge hidden')
    && appSrc.includes('function setNoticeBadge') && appSrc.includes("$('#noticeBadge').addEventListener('click'")
    && appSrc.includes('setNoticeBadge(ev)') && appSrc.includes('setNoticeBadge(null)')
    && appSrc.includes('24時間で消える 1 ON 1 ルームだよ。<br>４桁のコード か QRコードで<br>招待して、お話しできるよ。')
    && indexSrc.includes('<p class="note">24時間で消える 1 ON 1 ルームだよ。<br>４桁のコード か QRコードで<br>招待して、お話しできるよ。</p>')
    && indexSrc.includes('「りんりん」は24時間で消える 1 ON 1 ルームだよ。４桁のコード か QRコードで招待して、お話しできるよ。')
    && appSrc.includes('４桁のコード（合言葉）が合ったら<br>入れるグループチャットだよ。')
    && indexSrc.includes('<p class="note">４桁のコード（合言葉）が合ったら<br>入れるグループチャットだよ。</p>')
    && indexSrc.includes('４桁のコード（合言葉）が合ったら入れるグループチャットの「れんれん」')
    && appSrc.includes('４桁のコードが合った人と<br>1 ON 1 で、お話しできるよ。')
    && indexSrc.includes('<p class="note">４桁のコードが合った人と<br>1 ON 1 で、お話しできるよ。<br>コードの読み取りはホームからしてね。</p>')
    && indexSrc.includes('４桁のコードが合った人と1 ON 1でお話しできる「ろんろん」'));

console.log('[スマホ通知（Web Push）]');
  const P1 = { deviceId: 'device-push-001', token: null };
  const P2 = { deviceId: 'device-push-002', token: null };
  await call(P1, 'POST', '/api/profile', {});
  const p1Pub = (await call(P1, 'GET', '/api/qr/mine')).json.publicId;
  r = await call(P2, 'POST', '/api/profile', {});
  r = await call(P1, 'GET', '/api/push/key');
  check('push: 公開鍵が取れる（87文字）', r.status === 200 && typeof r.json.publicKey === 'string' && r.json.publicKey.length === 87);
  const vapidPub = r.json.publicKey;
  r = await call(P1, 'GET', '/api/push/key');
  check('push: 公開鍵は毎回同じ（DB保存）', r.json.publicKey === vapidPub);
  const fakeKeys = { p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 3)]).toString('base64url'),
    auth: Buffer.alloc(16, 5).toString('base64url') };
  r = await call(P1, 'POST', '/api/push/subscribe',
    { subscription: { endpoint: 'https://web.push.apple.com/test-endpoint-1', keys: fakeKeys } });
  check('push: iPhone想定の購読を登録できる', r.status === 200 && r.json.ok === true, JSON.stringify(r.json));
  r = await call(P1, 'POST', '/api/push/subscribe',
    { subscription: { endpoint: 'https://evil.example.com/x', keys: fakeKeys } });
  check('push: 知らない宛先は400（勝手な送信先を登録できない）', r.status === 400);
  r = await call(P1, 'POST', '/api/push/subscribe',
    { subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/x', keys: { p256dh: 'AA', auth: 'AA' } } });
  check('push: 鍵の形が違う購読は400', r.status === 400);
  const subRows = await pool.query(`SELECT COUNT(*)::int AS c FROM winnie.push_subscriptions WHERE device_id = 'device-push-001'`);
  check('push: 購読がDBに1件だけ残る', subRows.rows[0].c === 1);
  /* 通知が起きても元の操作（お話しする等）が止まらないこと */
  await call(P2, 'POST', '/api/qr/scan', { payload: `WINNIE:${p1Pub}`, choice: 'ronron' });
  r = await call(P2, 'POST', '/api/talk', { type: 'pair', id: p1Pub });
  check('push: 購読相手への通知でも操作は200（送信失敗で止まらない）', r.status === 200);
  r = await call(P1, 'POST', '/api/push/unsubscribe', {});
  check('push: 通知オフで購読を消せる', r.status === 200 && r.json.ok === true);
  const subRows2 = await pool.query(`SELECT COUNT(*)::int AS c FROM winnie.push_subscriptions WHERE device_id = 'device-push-001'`);
  check('push: オフ後は購読が0件（サーバーからも送らない）', subRows2.rows[0].c === 0);
  r = await call(P1, 'POST', '/api/push/test', {});
  check('push: 未登録のテスト通知は400案内', r.status === 400);
  check('画面: オン表示でも許可が無ければ押した時に許可を求める（オフにしない）',
    appSrc.includes("Notification.permission === 'default'")
    && appSrc.includes('enableNotifyWithPermission')
    && appSrc.includes('await Notification.requestPermission()'));
  check('画面: 購読してサーバーへ登録＋テスト通知',
    appSrc.includes('pushManager.subscribe')
    && appSrc.includes("post('/api/push/subscribe'")
    && appSrc.includes("post('/api/push/test'"));
  check('画面: iPhoneはホーム画面追加が要る旨を平易に案内',
    appSrc.includes('ホーム画面に追加したWinnie.から開くと通知が来るよ'));
  check('画面: 起動時に許可済み購読を登録し直す',
    appSrc.includes('appReady.then') && appSrc.includes('ensurePushSubscription'));
  check('SW: pushを受けて通知表示＋タップで開く',
    swSrc.includes("addEventListener('push'") && swSrc.includes('showNotification')
    && swSrc.includes('notificationclick'));

  console.log('[管理画面]');
  async function adminLogin(pw) {
    const r = await fetch(base + '/admin/login', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'password=' + encodeURIComponent(pw), redirect: 'manual',
    });
    return { status: r.status, cookie: r.headers.get('set-cookie') || '' };
  }
  let login = await adminLogin('wrong');
  check('管理ログイン誤パスワード401', login.status === 401);
  for (let i = 0; i < 4; i++) login = await adminLogin('wrong');
  login = await adminLogin('test-admin-pass');
  check('5回失敗でロック（正パスワードでも429）', login.status === 429, `status=${login.status}`);
  await pool.query(`UPDATE winnie.admin_login_fails SET locked_until = 0`);
  login = await adminLogin('test-admin-pass');
  check('ロック解除後はログイン成功＋Cookie属性', login.status === 302 &&
    login.cookie.includes('HttpOnly') && login.cookie.includes('SameSite=Strict') && login.cookie.includes('Max-Age=604800'));
  const cookie = login.cookie.split(';')[0];
  r = await fetch(base + '/admin/api/reports', { headers: { cookie } }).then(async (x) => ({ status: x.status, json: await x.json() }));
  check('通報一覧に非表示投稿が出る', r.status === 200 && r.json.messages.some((m) => m.id === targetId && m.hidden && m.body === '通報対象'));
  const adminHtml = await (await fetch(base + '/admin', { headers: { cookie } })).text();
  check('管理画面HTML（外部JS/CSS参照）', adminHtml.includes('/admin-app.js') && adminHtml.includes('/admin-style.css'));
  const cspRes = await fetch(base + '/admin', { headers: { cookie } });
  check('管理CSPにunsafe-inlineなし', !(cspRes.headers.get('content-security-policy') || '').includes('unsafe-inline'));

  console.log('[掃除・スキーマ分離]');
  await pool.query(`UPDATE winnie.rooms SET expires_at = $1 WHERE id = $2`, [Date.now() - 1000, roomId]);
  await cleanup();
  r = await call(A, 'GET', '/api/rinrin/mine');
  check('期限切れルームは掃除される', r.status === 200 && !r.json.rooms.some((x) => x.roomId === roomId));
  let publicHasProfiles = true;
  try { await pool.query(`SELECT * FROM public.profiles LIMIT 1`); } catch { publicHasProfiles = false; }
  const inWinnie = await pool.query(`SELECT COUNT(*)::int AS c FROM winnie.profiles`);
  check('テーブルは winnie スキーマのみ（publicに無し）', !publicHasProfiles && inWinnie.rows[0].c > 0);

  server.close();
  console.log(`\n結果: ${pass} ○ / ${fail} ×`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
