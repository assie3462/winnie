'use strict';
/*
 * Winnie. サーバー
 * - Express + Node内蔵SQLite (node:sqlite)
 * - 認証は「端末ID（ヘッダ x-device-id）＋サーバーが発行する秘密トークン（ヘッダ x-device-token）」で行います。
 *   トークンはプロフィール作成時にサーバーが作り、ハッシュ化して保存します。本人確認はトークンの一致で行います。
 *   他の利用者には公開ID(public_id)だけが見えます。
 */
const express = require('express');
const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const QRCode = require('qrcode');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'icons'), { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'winnie.db'));
db.exec(`
CREATE TABLE IF NOT EXISTS profiles (
  device_id TEXT PRIMARY KEY,
  anon_id TEXT UNIQUE NOT NULL,
  display_name TEXT,
  icon_file TEXT,
  public_id TEXT UNIQUE NOT NULL,
  runrun_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS rooms (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT UNIQUE NOT NULL,
  creator TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  closed INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS room_members (
  room_id INTEGER NOT NULL,
  device_id TEXT NOT NULL,
  PRIMARY KEY (room_id, device_id)
);
CREATE TABLE IF NOT EXISTS groups_tbl (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  creator TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS group_members (
  group_id INTEGER NOT NULL,
  device_id TEXT NOT NULL,
  PRIMARY KEY (group_id, device_id)
);
CREATE TABLE IF NOT EXISTS qr_scans (
  scanner TEXT NOT NULL,
  target_public TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (scanner, target_public)
);
CREATE TABLE IF NOT EXISTS matches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_a TEXT NOT NULL,
  device_b TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS match_queue (
  device_id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sns_accounts (
  device_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  ext_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS board_threads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  creator TEXT NOT NULL,
  creator_label TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_type TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  sender TEXT NOT NULL,
  sender_public TEXT NOT NULL,
  sender_label TEXT NOT NULL,
  body TEXT,
  created_at INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  hidden INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_msg_channel ON messages(channel_type, channel_id, id);
CREATE TABLE IF NOT EXISTS reports (
  message_id INTEGER NOT NULL,
  reporter TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, reporter)
);
CREATE TABLE IF NOT EXISTS blocks (
  device_id TEXT NOT NULL,
  blocked_public TEXT NOT NULL,
  blocked_device TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, blocked_public)
);
CREATE TABLE IF NOT EXISTS send_log (
  device_id TEXT NOT NULL,
  sent_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_send_log ON send_log(device_id, sent_at);
CREATE TABLE IF NOT EXISTS admin_login_fails (
  ip TEXT PRIMARY KEY,
  fails INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0
);
`);
/* 旧バージョンで作られたプロフィールに、トークンの保存欄を追加する */
{
  const cols = db.prepare('PRAGMA table_info(profiles)').all().map((r) => r.name);
  if (!cols.includes('token_hash')) {
    db.exec('ALTER TABLE profiles ADD COLUMN token_hash TEXT');
  }
}

const now = () => Date.now();
const DAY = 24 * 60 * 60 * 1000;

function randomAnonId() {
  for (;;) {
    const n = String(Math.floor(1000 + Math.random() * 9000));
    const id = `名無しさん_${n}`;
    const row = db.prepare('SELECT 1 FROM profiles WHERE anon_id = ?').get(id);
    if (!row) return id;
  }
}
function randomPublicId() {
  return crypto.randomBytes(9).toString('base64url'); // 12文字
}
function randomCode() {
  return crypto.randomBytes(4).toString('hex').toUpperCase(); // 8文字
}
function sha256(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}

function getProfile(deviceId) {
  return db.prepare('SELECT * FROM profiles WHERE device_id = ?').get(deviceId);
}
function ensureProfile(deviceId) {
  let p = getProfile(deviceId);
  if (!p) {
    db.prepare('INSERT INTO profiles (device_id, anon_id, display_name, icon_file, public_id, runrun_id, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(deviceId, randomAnonId(), null, null, randomPublicId(), null, now());
    p = getProfile(deviceId);
  }
  return p;
}
function publicProfile(p) {
  return {
    anonId: p.anon_id,
    displayName: p.display_name,
    label: p.display_name || p.anon_id,
    publicId: p.public_id,
    hasIcon: !!p.icon_file,
    iconUrl: p.icon_file ? `/api/icon/${p.public_id}` : null,
    runrunId: p.runrun_id,
  };
}
function isBlockedBy(viewerDevice, targetDevice) {
  if (!viewerDevice || !targetDevice || viewerDevice === targetDevice) return false;
  const t = getProfile(targetDevice);
  if (!t) return false;
  return !!db.prepare('SELECT 1 FROM blocks WHERE device_id = ? AND blocked_public = ?').get(viewerDevice, t.public_id);
}
function mutuallyBlocked(a, b) {
  return isBlockedBy(a, b) || isBlockedBy(b, a);
}
function pairEstablished(deviceA, deviceB) {
  const pa = getProfile(deviceA), pb = getProfile(deviceB);
  if (!pa || !pb) return false;
  const ab = db.prepare('SELECT 1 FROM qr_scans WHERE scanner = ? AND target_public = ?').get(deviceA, pb.public_id);
  const ba = db.prepare('SELECT 1 FROM qr_scans WHERE scanner = ? AND target_public = ?').get(deviceB, pa.public_id);
  return !!(ab && ba);
}
function pairKey(pa, pb) {
  return [pa.public_id, pb.public_id].sort().join(':');
}

/* ---------- 認証トークン ---------- */
function issueToken(deviceId) {
  const token = crypto.randomBytes(32).toString('base64url');
  db.prepare('UPDATE profiles SET token_hash = ? WHERE device_id = ?').run(sha256(token), deviceId);
  return token;
}
function tokenMatches(token, storedHash) {
  if (!token || !storedHash) return false;
  const a = Buffer.from(sha256(token), 'hex');
  const b = Buffer.from(storedHash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* ---------- 送信回数の制限（1分間に10件まで／データベースに記録するので再起動しても残ります） ---------- */
function rateOk(deviceId) {
  const t = now();
  /* 消す・数える・記録する、を1つの処理（トランザクション）にして、同時に送られても数え違いが起きないようにします */
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM send_log WHERE device_id = ? AND sent_at < ?').run(deviceId, t - 60 * 1000);
    const c = db.prepare('SELECT COUNT(*) AS c FROM send_log WHERE device_id = ? AND sent_at >= ?')
      .get(deviceId, t - 60 * 1000).c;
    if (c >= 10) {
      db.exec('COMMIT');
      return false;
    }
    db.prepare('INSERT INTO send_log (device_id, sent_at) VALUES (?,?)').run(deviceId, t);
    db.exec('COMMIT');
    return true;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    throw e;
  }
}

/* ---------- 期限切れデータの掃除 ---------- */
function cleanup() {
  const t = now();
  // 送信回数の記録：1分より古いものは消す
  db.prepare('DELETE FROM send_log WHERE sent_at < ?').run(t - 60 * 1000);
  // りんりんルーム：期限切れ or 閉じられた部屋のメッセージ削除
  const deadRooms = db.prepare('SELECT id FROM rooms WHERE expires_at < ? OR closed = 1').all(t);
  for (const r of deadRooms) {
    db.prepare("DELETE FROM messages WHERE channel_type='room' AND channel_id=?").run(String(r.id));
    db.prepare('DELETE FROM room_members WHERE room_id = ?').run(r.id);
    db.prepare('DELETE FROM rooms WHERE id = ?').run(r.id);
  }
  // らんらんルーム：7日過ぎたメッセージ削除
  db.prepare("DELETE FROM messages WHERE channel_type='ranran' AND created_at < ?").run(t - 7 * DAY);
  // 掲示板：7日過ぎたスレッドと返信を削除
  const deadThreads = db.prepare('SELECT id FROM board_threads WHERE expires_at < ?').all(t);
  for (const th of deadThreads) {
    db.prepare("DELETE FROM messages WHERE channel_type='thread' AND channel_id=?").run(String(th.id));
    db.prepare('DELETE FROM board_threads WHERE id = ?').run(th.id);
  }
}
setInterval(cleanup, 60 * 60 * 1000);
cleanup();

/* ---------- アプリ ---------- */
const app = express();
/* 安全のためのヘッダー（外部の部品は使わず、自分で付けます） */
function isSecureReq(req) {
  return req.secure || req.header('x-forwarded-proto') === 'https';
}
app.use((req, res, next) => {
  const isAdmin = req.path.startsWith('/admin');
  const headers = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    /* カメラ・マイク・位置情報は使わないので、ブラウザ側でも止めておきます */
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Content-Security-Policy': isAdmin
      ? "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
      : "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  };
  /* HTTPSのときだけ、次回からもHTTPSでつなぐようブラウザに伝えます */
  if (isSecureReq(req)) headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  res.set(headers);
  next();
});
app.use(express.json({ limit: '6mb' }));
app.use(express.static(path.join(__dirname, 'public')));

function deviceOf(req) {
  const d = req.header('x-device-id');
  if (!d || typeof d !== 'string' || d.length < 8 || d.length > 200) return null;
  return d;
}
function requireDevice(req, res, next) {
  const d = deviceOf(req);
  if (!d) return res.status(400).json({ error: '端末の情報がありません。' });
  req.deviceId = d;
  const existing = getProfile(d);
  let issued = null;
  if (!existing) {
    req.profile = ensureProfile(d);
    issued = issueToken(d);
    req.profile = getProfile(d);
  } else if (!existing.token_hash) {
    /* 旧バージョンのプロフィール（合言葉が未登録）：
       端末IDを言えるだけでは本人と認めないため、合言葉の発行はしません。
       お手数ですが、新しく登録し直していただく形になります。 */
    return res.status(401).json({ error: 'この端末の情報は古い形式のため、そのままでは使えません。お手数ですが、はじめから登録し直してください。' });
  } else {
    if (!tokenMatches(req.header('x-device-token'), existing.token_hash)) {
      return res.status(401).json({ error: '端末の確認ができませんでした。ページを読み直して、もう一度お試しください。' });
    }
    req.profile = existing;
  }
  if (issued) {
    /* 発行したトークンは、この応答で1回だけ本人に返します */
    const origJson = res.json.bind(res);
    res.json = (obj) => {
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) obj = { ...obj, deviceToken: issued };
      return origJson(obj);
    };
  }
  next();
}
app.use('/api', (req, res, next) => {
  /* APIの応答（個人の情報が入ります）は、ブラウザや中継に保存されないようにします */
  res.set('Cache-Control', 'no-store');
  // QR画像とアイコン画像は <img> で読み込むため端末ヘッダを送れない。
  // どちらも推測できないランダムなIDでのみ引けるので、ここだけ認証なしにする。
  if (req.path === '/qr.svg' || req.path.startsWith('/icon/')) return next();
  return requireDevice(req, res, next);
});

/* プロフィール */
app.post('/api/profile', (req, res) => {
  res.json(publicProfile(req.profile));
});
/* 合言葉（トークン）の作り直し：今の合言葉が合っているときだけ、新しい合言葉を発行します。
   発行した時点で古い合言葉は使えなくなります。 */
app.post('/api/profile/token/reissue', (req, res) => {
  const token = issueToken(req.deviceId);
  res.json({ ok: true, deviceToken: token });
});
app.post('/api/profile/name', (req, res) => {
  const name = (req.body && req.body.name != null) ? String(req.body.name).trim() : null;
  if (name && (name.length < 1 || name.length > 24)) {
    return res.status(400).json({ error: '名前は24文字まででお願いします。' });
  }
  db.prepare('UPDATE profiles SET display_name = ? WHERE device_id = ?').run(name || null, req.deviceId);
  res.json(publicProfile(getProfile(req.deviceId)));
});
app.post('/api/profile/icon', (req, res) => {
  const dataUrl = req.body && req.body.dataUrl;
  if (!dataUrl || typeof dataUrl !== 'string') return res.status(400).json({ error: '画像がありません。' });
  const m = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/);
  if (!m) return res.status(400).json({ error: '画像の形式がちがいます。' });
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 4 * 1024 * 1024) return res.status(400).json({ error: '画像が大きすぎます。' });
  const ext = m[1] === 'jpg' ? 'jpeg' : m[1];
  const file = `${req.profile.public_id}.${ext}`;
  fs.writeFileSync(path.join(DATA_DIR, 'icons', file), buf);
  if (req.profile.icon_file && req.profile.icon_file !== file) {
    try { fs.unlinkSync(path.join(DATA_DIR, 'icons', req.profile.icon_file)); } catch {}
  }
  db.prepare('UPDATE profiles SET icon_file = ? WHERE device_id = ?').run(file, req.deviceId);
  res.json(publicProfile(getProfile(req.deviceId)));
});
app.delete('/api/profile/icon', (req, res) => {
  if (req.profile.icon_file) {
    try { fs.unlinkSync(path.join(DATA_DIR, 'icons', req.profile.icon_file)); } catch {}
  }
  db.prepare('UPDATE profiles SET icon_file = NULL WHERE device_id = ?').run(req.deviceId);
  res.json(publicProfile(getProfile(req.deviceId)));
});
app.get('/api/icon/:publicId', (req, res) => {
  const p = db.prepare('SELECT * FROM profiles WHERE public_id = ?').get(req.params.publicId);
  if (!p || !p.icon_file) return res.status(404).end();
  const fp = path.join(DATA_DIR, 'icons', p.icon_file);
  if (!fs.existsSync(fp)) return res.status(404).end();
  res.sendFile(fp);
});

/* QRコード画像（サーバーで生成） */
app.get('/api/qr.svg', async (req, res) => {
  const data = String(req.query.data || '');
  if (!data || data.length > 300) return res.status(400).end();
  try {
    const svg = await QRCode.toString(data, { type: 'svg', margin: 1, width: 260 });
    res.type('image/svg+xml').send(svg);
  } catch {
    res.status(500).end();
  }
});

/* ---------- チャンネルの入室チェック ---------- */
function channelAccess(deviceId, type, id) {
  // 戻り値: { ok:true, label } 送信時に表示する名前 / { ok:false, error }
  const p = getProfile(deviceId);
  const normalLabel = p.display_name || p.anon_id;
  if (type === 'room') {
    const room = db.prepare('SELECT * FROM rooms WHERE id = ?').get(Number(id));
    if (!room || room.closed || room.expires_at < now()) return { ok: false, error: 'このルームは使えません。' };
    const mem = db.prepare('SELECT 1 FROM room_members WHERE room_id = ? AND device_id = ?').get(room.id, deviceId);
    if (!mem) return { ok: false, error: 'このルームには入れません。' };
    return { ok: true, label: normalLabel };
  }
  if (type === 'group') {
    const mem = db.prepare('SELECT 1 FROM group_members WHERE group_id = ? AND device_id = ?').get(Number(id), deviceId);
    if (!mem) return { ok: false, error: 'このグループには入れません。' };
    return { ok: true, label: normalLabel };
  }
  if (type === 'match') {
    const m = db.prepare('SELECT * FROM matches WHERE id = ? AND active = 1').get(Number(id));
    if (!m || (m.device_a !== deviceId && m.device_b !== deviceId)) return { ok: false, error: 'お相手が見つかりません。' };
    const other = m.device_a === deviceId ? m.device_b : m.device_a;
    if (mutuallyBlocked(deviceId, other)) return { ok: false, error: 'お相手とお話しできません。' };
    return { ok: true, label: p.runrun_id || p.anon_id }; // るんるんルームだけ固定ID
  }
  if (type === 'ranran') {
    const acc = db.prepare('SELECT * FROM sns_accounts WHERE device_id = ?').get(deviceId);
    if (!acc) return { ok: false, error: 'SNSでログイン認証を完了された方のみご利用いただけます。' };
    return { ok: true, label: p.anon_id };
  }
  if (type === 'pair') {
    const other = db.prepare('SELECT * FROM profiles WHERE public_id = ?').get(id);
    if (!other) return { ok: false, error: 'お相手が見つかりません。' };
    if (!pairEstablished(deviceId, other.device_id)) return { ok: false, error: 'QRコードの交換が成立した方とだけお話しできます。' };
    if (mutuallyBlocked(deviceId, other.device_id)) return { ok: false, error: 'お相手とお話しできません。' };
    return { ok: true, label: normalLabel, channelId: pairKey(p, other) };
  }
  if (type === 'thread') {
    const th = db.prepare('SELECT * FROM board_threads WHERE id = ?').get(Number(id));
    if (!th || th.expires_at < now()) return { ok: false, error: 'この書き込みは使えません。' };
    return { ok: true, label: normalLabel };
  }
  return { ok: false, error: '種類がちがいます。' };
}

/* ---------- メッセージ ---------- */
app.get('/api/messages', (req, res) => {
  const type = String(req.query.type || '');
  const id = String(req.query.id || '');
  const acc = channelAccess(req.deviceId, type, id);
  if (!acc.ok) return res.status(403).json({ error: acc.error });
  const channelId = acc.channelId || id;
  const rows = db.prepare(
    'SELECT * FROM messages WHERE channel_type = ? AND channel_id = ? ORDER BY id ASC LIMIT 500'
  ).all(type, channelId);
  const out = [];
  for (const r of rows) {
    if (r.sender !== req.deviceId && isBlockedBy(req.deviceId, r.sender)) continue;
    out.push({
      id: r.id,
      mine: r.sender === req.deviceId,
      label: r.sender_label,
      senderPublic: r.sender_public,
      body: r.deleted ? null : (r.hidden ? null : r.body),
      deleted: !!r.deleted,
      hidden: !!r.hidden,
      createdAt: r.created_at,
    });
  }
  res.json({ messages: out });
});
app.post('/api/messages', (req, res) => {
  const type = String((req.body || {}).type || '');
  const id = String((req.body || {}).id || '');
  const body = String((req.body || {}).body || '').trim();
  if (!body || body.length > 1000) return res.status(400).json({ error: '文章は1文字から1000文字まででお願いします。' });
  const acc = channelAccess(req.deviceId, type, id);
  if (!acc.ok) return res.status(403).json({ error: acc.error });
  if (!rateOk(req.deviceId)) return res.status(429).json({ error: '送りすぎだよ。少し待ってから送ってください。' });
  const channelId = acc.channelId || id;
  const info = db.prepare(
    'INSERT INTO messages (channel_type, channel_id, sender, sender_public, sender_label, body, created_at) VALUES (?,?,?,?,?,?,?)'
  ).run(type, channelId, req.deviceId, req.profile.public_id, acc.label, body, now());
  res.json({ id: Number(info.lastInsertRowid) });
});
app.post('/api/messages/delete', (req, res) => {
  const id = Number((req.body || {}).messageId);
  const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
  if (!row || row.sender !== req.deviceId) return res.status(403).json({ error: '自分の投稿だけ消せます。' });
  db.prepare('UPDATE messages SET deleted = 1, body = NULL WHERE id = ?').run(id);
  res.json({ ok: true });
});

/* 通報：同じ人は1回まで。3人集まると一時的に隠す */
app.post('/api/report', (req, res) => {
  const id = Number((req.body || {}).messageId);
  const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
  if (!row) return res.status(404).json({ error: '投稿が見つかりません。' });
  if (row.sender === req.deviceId) return res.status(400).json({ error: '自分の投稿は通報できません。' });
  try {
    db.prepare('INSERT INTO reports (message_id, reporter, created_at) VALUES (?,?,?)').run(id, req.deviceId, now());
  } catch { /* 二重通報は数えない */ }
  const cnt = db.prepare('SELECT COUNT(*) AS c FROM reports WHERE message_id = ?').get(id).c;
  if (cnt >= 3 && !row.hidden) {
    /* 本文は消さずに隠すだけにします（管理者があとで確認して、戻したり消したりできるように） */
    db.prepare('UPDATE messages SET hidden = 1 WHERE id = ?').run(id);
  }
  res.json({ ok: true, count: cnt });
});

/* ブロック */
app.post('/api/block', (req, res) => {
  const publicId = String((req.body || {}).publicId || '');
  const target = db.prepare('SELECT * FROM profiles WHERE public_id = ?').get(publicId);
  if (!target || target.device_id === req.deviceId) return res.status(400).json({ error: 'お相手が見つかりません。' });
  db.prepare('INSERT OR IGNORE INTO blocks (device_id, blocked_public, blocked_device, created_at) VALUES (?,?,?,?)')
    .run(req.deviceId, target.public_id, target.device_id, now());
  res.json({ ok: true });
});
app.get('/api/blocks', (req, res) => {
  const rows = db.prepare('SELECT blocked_public FROM blocks WHERE device_id = ?').all(req.deviceId);
  const out = rows.map((r) => {
    const p = db.prepare('SELECT * FROM profiles WHERE public_id = ?').get(r.blocked_public);
    return { publicId: r.blocked_public, label: p ? (p.display_name || p.anon_id) : '名無しさん' };
  });
  res.json({ blocks: out });
});
app.post('/api/unblock', (req, res) => {
  const publicId = String((req.body || {}).publicId || '');
  db.prepare('DELETE FROM blocks WHERE device_id = ? AND blocked_public = ?').run(req.deviceId, publicId);
  res.json({ ok: true });
});

/* ---------- りんりんルーム（使い捨て1対1） ---------- */
app.post('/api/rinrin/create', (req, res) => {
  const code = randomCode();
  const t = now();
  const info = db.prepare('INSERT INTO rooms (code, creator, created_at, expires_at) VALUES (?,?,?,?)')
    .run(code, req.deviceId, t, t + DAY);
  const roomId = Number(info.lastInsertRowid);
  db.prepare('INSERT INTO room_members (room_id, device_id) VALUES (?,?)').run(roomId, req.deviceId);
  res.json({ roomId, code });
});
app.post('/api/rinrin/join', (req, res) => {
  const code = String((req.body || {}).code || '').trim().toUpperCase();
  const room = db.prepare('SELECT * FROM rooms WHERE code = ?').get(code);
  if (!room || room.closed || room.expires_at < now()) return res.status(404).json({ error: 'ルームが見つかりません。' });
  const members = db.prepare('SELECT COUNT(*) AS c FROM room_members WHERE room_id = ?').get(room.id).c;
  const already = db.prepare('SELECT 1 FROM room_members WHERE room_id = ? AND device_id = ?').get(room.id, req.deviceId);
  if (!already && members >= 2) return res.status(403).json({ error: 'このルームは1対1専用です。もう満員です。' });
  if (!already) db.prepare('INSERT INTO room_members (room_id, device_id) VALUES (?,?)').run(room.id, req.deviceId);
  res.json({ roomId: room.id, code: room.code });
});
app.post('/api/rinrin/close', (req, res) => {
  const roomId = Number((req.body || {}).roomId);
  const room = db.prepare('SELECT * FROM rooms WHERE id = ?').get(roomId);
  if (!room || room.creator !== req.deviceId) return res.status(403).json({ error: '作った方だけが閉じられます。' });
  db.prepare("DELETE FROM messages WHERE channel_type='room' AND channel_id=?").run(String(roomId));
  db.prepare('DELETE FROM room_members WHERE room_id = ?').run(roomId);
  db.prepare('DELETE FROM rooms WHERE id = ?').run(roomId);
  res.json({ ok: true });
});
app.get('/api/rinrin/mine', (req, res) => {
  const rows = db.prepare(
    `SELECT r.* FROM rooms r JOIN room_members m ON m.room_id = r.id
     WHERE m.device_id = ? AND r.closed = 0 AND r.expires_at > ? ORDER BY r.id DESC`
  ).all(req.deviceId, now());
  res.json({ rooms: rows.map((r) => ({ roomId: r.id, code: r.code, creator: r.creator === req.deviceId })) });
});

/* ---------- QR交換（ろんろんルーム／れんれんルームの土台） ---------- */
app.get('/api/qr/mine', (req, res) => {
  res.json({ publicId: req.profile.public_id, payload: `WINNIE:${req.profile.public_id}` });
});
app.post('/api/qr/scan', (req, res) => {
  let payload = String((req.body || {}).payload || '').trim();
  if (payload.startsWith('WINNIE:')) payload = payload.slice('WINNIE:'.length);
  const target = db.prepare('SELECT * FROM profiles WHERE public_id = ?').get(payload);
  if (!target) return res.status(404).json({ error: '相手が見つかりません。' });
  if (target.device_id === req.deviceId) return res.status(400).json({ error: '自分のコードです。' });
  if (mutuallyBlocked(req.deviceId, target.device_id)) return res.status(403).json({ error: 'お相手と交換できません。' });
  db.prepare('INSERT OR IGNORE INTO qr_scans (scanner, target_public, created_at) VALUES (?,?,?)')
    .run(req.deviceId, target.public_id, now());
  const established = pairEstablished(req.deviceId, target.device_id);
  res.json({ ok: true, established, partner: { publicId: target.public_id, label: target.display_name || target.anon_id } });
});
app.get('/api/pairs', (req, res) => {
  const rows = db.prepare('SELECT target_public FROM qr_scans WHERE scanner = ?').all(req.deviceId);
  const out = [];
  for (const r of rows) {
    const p = db.prepare('SELECT * FROM profiles WHERE public_id = ?').get(r.target_public);
    if (p && pairEstablished(req.deviceId, p.device_id) && !mutuallyBlocked(req.deviceId, p.device_id)) {
      out.push({ publicId: p.public_id, label: p.display_name || p.anon_id, hasIcon: !!p.icon_file });
    }
  }
  res.json({ pairs: out });
});

/* ---------- れんれんルーム（QR交換した相手だけのグループ） ---------- */
app.post('/api/groups/create', (req, res) => {
  const name = String((req.body || {}).name || '').trim();
  if (!name || name.length > 40) return res.status(400).json({ error: 'グループ名は40文字まででお願いします。' });
  const info = db.prepare('INSERT INTO groups_tbl (name, creator, created_at) VALUES (?,?,?)').run(name, req.deviceId, now());
  const gid = Number(info.lastInsertRowid);
  db.prepare('INSERT INTO group_members (group_id, device_id) VALUES (?,?)').run(gid, req.deviceId);
  res.json({ groupId: gid, name });
});
app.post('/api/groups/invite', (req, res) => {
  const gid = Number((req.body || {}).groupId);
  const publicId = String((req.body || {}).publicId || '');
  const mem = db.prepare('SELECT 1 FROM group_members WHERE group_id = ? AND device_id = ?').get(gid, req.deviceId);
  if (!mem) return res.status(403).json({ error: 'グループのメンバーだけが招待できます。' });
  const target = db.prepare('SELECT * FROM profiles WHERE public_id = ?').get(publicId);
  if (!target) return res.status(404).json({ error: 'お相手が見つかりません。' });
  if (!pairEstablished(req.deviceId, target.device_id)) {
    return res.status(403).json({ error: 'QRコードの交換が成立した方だけを招待できます。' });
  }
  if (mutuallyBlocked(req.deviceId, target.device_id)) return res.status(403).json({ error: 'お相手を招待できません。' });
  db.prepare('INSERT OR IGNORE INTO group_members (group_id, device_id) VALUES (?,?)').run(gid, target.device_id);
  res.json({ ok: true });
});
app.get('/api/groups/mine', (req, res) => {
  const rows = db.prepare(
    `SELECT g.* FROM groups_tbl g JOIN group_members m ON m.group_id = g.id
     WHERE m.device_id = ? ORDER BY g.id DESC`
  ).all(req.deviceId);
  res.json({
    groups: rows.map((g) => ({
      groupId: g.id, name: g.name,
      memberCount: db.prepare('SELECT COUNT(*) AS c FROM group_members WHERE group_id = ?').get(g.id).c,
    })),
  });
});

/* ---------- るんるんルーム（ランダム1対1） ---------- */
function runrunFixedId(deviceId) {
  const p = getProfile(deviceId);
  if (!p.runrun_id) {
    db.prepare('UPDATE profiles SET runrun_id = ? WHERE device_id = ?').run(randomAnonId(), deviceId);
  }
  return getProfile(deviceId).runrun_id;
}
app.post('/api/runrun/start', (req, res) => {
  const fixed = runrunFixedId(req.deviceId);
  const active = db.prepare('SELECT * FROM matches WHERE active = 1 AND (device_a = ? OR device_b = ?) ORDER BY id DESC')
    .get(req.deviceId, req.deviceId);
  if (active) return res.json({ status: 'matched', matchId: active.id, fixedId: fixed });
  db.prepare('DELETE FROM match_queue WHERE device_id = ?').run(req.deviceId);
  // 待っている人を探す（ブロック関係は除く）
  const waiting = db.prepare('SELECT * FROM match_queue ORDER BY created_at ASC').all();
  for (const w of waiting) {
    if (w.device_id === req.deviceId) continue;
    if (mutuallyBlocked(req.deviceId, w.device_id)) continue;
    db.prepare('DELETE FROM match_queue WHERE device_id = ?').run(w.device_id);
    const info = db.prepare('INSERT INTO matches (device_a, device_b, active, created_at) VALUES (?,?,1,?)')
      .run(w.device_id, req.deviceId, now());
    return res.json({ status: 'matched', matchId: Number(info.lastInsertRowid), fixedId: fixed });
  }
  db.prepare('INSERT INTO match_queue (device_id, created_at) VALUES (?,?)').run(req.deviceId, now());
  res.json({ status: 'waiting', fixedId: fixed });
});
function endMatch(deviceId, wipe) {
  const m = db.prepare('SELECT * FROM matches WHERE active = 1 AND (device_a = ? OR device_b = ?) ORDER BY id DESC')
    .get(deviceId, deviceId);
  if (m) {
    db.prepare('UPDATE matches SET active = 0 WHERE id = ?').run(m.id);
    if (wipe) db.prepare("DELETE FROM messages WHERE channel_type='match' AND channel_id=?").run(String(m.id));
  }
  db.prepare('DELETE FROM match_queue WHERE device_id = ?').run(deviceId);
}
app.post('/api/runrun/end', (req, res) => {
  endMatch(req.deviceId, true); // 終わると履歴は消える
  res.json({ ok: true });
});
app.post('/api/runrun/next', (req, res) => {
  endMatch(req.deviceId, true);
  res.json({ ok: true });
});

/* ---------- らんらんルーム（SNSログインした方だけ） ---------- */
const PROVIDERS = ['Google', 'X', 'Apple', 'LINE', 'Instagram', 'Threads'];
app.post('/api/ranran/login', (req, res) => {
  const provider = String((req.body || {}).provider || '');
  const externalId = String((req.body || {}).externalId || '').trim();
  if (!PROVIDERS.includes(provider)) return res.status(400).json({ error: 'ログイン方法を選んでください。' });
  if (!externalId || externalId.length > 200) return res.status(400).json({ error: 'IDを入れてください。' });
  // 外部のIDそのものは保存せず、判別できない形（ハッシュ）にして保存します
  db.prepare('INSERT INTO sns_accounts (device_id, provider, ext_hash, created_at) VALUES (?,?,?,?) ON CONFLICT(device_id) DO UPDATE SET provider = excluded.provider, ext_hash = excluded.ext_hash')
    .run(req.deviceId, provider, sha256(`${provider}:${externalId}`), now());
  res.json({ ok: true, provider });
});
app.get('/api/ranran/status', (req, res) => {
  const acc = db.prepare('SELECT * FROM sns_accounts WHERE device_id = ?').get(req.deviceId);
  res.json({ loggedIn: !!acc, provider: acc ? acc.provider : null });
});
app.post('/api/ranran/logout', (req, res) => {
  db.prepare('DELETE FROM sns_accounts WHERE device_id = ?').run(req.deviceId);
  res.json({ ok: true });
});

/* ---------- 名無しさんルーム（匿名の掲示板） ---------- */
const CATEGORIES = ['雑談', '質問', '趣味', '地域', 'その他'];
app.get('/api/board/categories', (req, res) => res.json({ categories: CATEGORIES }));
app.get('/api/board/threads', (req, res) => {
  const cat = String(req.query.category || '');
  const q = String(req.query.q || '').trim();
  let rows = db.prepare('SELECT * FROM board_threads WHERE expires_at > ? ORDER BY id DESC LIMIT 200').all(now());
  if (cat) rows = rows.filter((r) => r.category === cat);
  if (q) rows = rows.filter((r) => r.title.includes(q));
  res.json({
    threads: rows.map((r) => ({
      id: r.id, category: r.category, title: r.title, label: r.creator_label, createdAt: r.created_at,
      replyCount: db.prepare("SELECT COUNT(*) AS c FROM messages WHERE channel_type='thread' AND channel_id=? AND deleted = 0").get(String(r.id)).c,
    })),
  });
});
app.post('/api/board/threads', (req, res) => {
  const category = String((req.body || {}).category || '');
  const title = String((req.body || {}).title || '').trim();
  if (!CATEGORIES.includes(category)) return res.status(400).json({ error: '種類を選んでください。' });
  if (!title || title.length > 100) return res.status(400).json({ error: 'タイトルは100文字まででお願いします。' });
  if (!rateOk(req.deviceId)) return res.status(429).json({ error: '送りすぎだよ。少し待ってから送ってください。' });
  const t = now();
  const info = db.prepare('INSERT INTO board_threads (category, title, creator, creator_label, created_at, expires_at) VALUES (?,?,?,?,?,?)')
    .run(category, title, req.deviceId, req.profile.display_name || req.profile.anon_id, t, t + 7 * DAY);
  res.json({ threadId: Number(info.lastInsertRowid) });
});

/* ---------- 管理者用：通報された投稿の確認（環境変数 ADMIN_PASSWORD を設定したときだけ使えます） ---------- */
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
function adminEnabled() { return ADMIN_PASSWORD.length > 0; }
function adminCookieValue() {
  return crypto.createHmac('sha256', ADMIN_PASSWORD).update('winnie-admin-v1').digest('hex');
}
function isAdmin(req) {
  if (!adminEnabled()) return false;
  const m = (req.header('cookie') || '').match(/(?:^|;\s*)winnie_admin=([0-9a-f]{64})/);
  if (!m) return false;
  const a = Buffer.from(m[1], 'hex');
  const b = Buffer.from(adminCookieValue(), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
/* 管理画面の見た目と動きは、画面の中に直接書かず、別のファイルとして読み込みます
   （画面の安全設定＝CSPを厳しくするためです）。中身は /admin-style.css と /admin-app.js で渡します。 */
const ADMIN_CSS = 'body{font-family:sans-serif;background:#111;color:#eee;padding:16px;max-width:760px;margin:0 auto}' +
  'input,button{font-size:16px;padding:8px 12px;margin:4px 0}' +
  '.item{border:1px solid #555;border-radius:8px;padding:10px;margin:10px 0}' +
  '.meta{font-size:13px;color:#bbb}.body{white-space:pre-wrap;word-break:break-word;margin:6px 0}' +
  '.tag{display:inline-block;border:1px solid #888;border-radius:999px;font-size:12px;padding:1px 8px;margin-right:6px}';
function adminLoginHtml(error) {
  return '<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>Winnie. 管理者ログイン</title><link rel="stylesheet" href="/admin-style.css"></head><body>' +
    '<h1>Winnie. 管理者ログイン</h1>' +
    (error ? '<p>' + error + '</p>' : '') +
    '<form method="POST" action="/admin/login">' +
    '<p>パスワードを入れてください。</p>' +
    '<input type="password" name="password" autocomplete="current-password">' +
    '<button type="submit">ログインする</button></form></body></html>';
}
const ADMIN_PAGE_HTML = '<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<title>Winnie. 通報の確認</title><link rel="stylesheet" href="/admin-style.css"></head><body>' +
  '<h1>通報された投稿の確認</h1>' +
  '<p>通報が集まった投稿と、自動で表示を止めた投稿の一覧です。「戻す」を押すと表示に戻ります（通報の記録も消えます）。「消す」を押すと投稿を削除します。</p>' +
  '<form method="POST" action="/admin/logout"><button type="submit">ログアウトする</button></form>' +
  '<div id="list">読み込んでいます…</div>' +
  '<script src="/admin-app.js"></' + 'script></body></html>';
const ADMIN_JS =
  'function el(tag, cls, text){ var e=document.createElement(tag); if(cls) e.className=cls; if(text!=null) e.textContent=text; return e; }' +
  'async function call(path, id){ var r=await fetch(path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({messageId:id})}); if(!r.ok){ alert("うまくいきませんでした。"); return; } load(); }' +
  'async function load(){' +
  '  var r=await fetch("/admin/api/reports");' +
  '  if(!r.ok){ document.getElementById("list").textContent="読み込めませんでした。"; return; }' +
  '  var data=await r.json(); var box=document.getElementById("list"); box.innerHTML="";' +
  '  if(!data.messages.length){ box.textContent="通報された投稿はありません。"; return; }' +
  '  data.messages.forEach(function(m){' +
  '    var d=el("div","item");' +
  '    var meta=el("div","meta");' +
  '    meta.appendChild(el("span","tag","通報 " + m.reportCount + " 人"));' +
  '    if(m.hidden) meta.appendChild(el("span","tag","表示を止めています"));' +
  '    if(m.deleted) meta.appendChild(el("span","tag","削除済み"));' +
  '    meta.appendChild(document.createTextNode(m.senderLabel + " ・ " + m.channelType + " ・ " + new Date(m.createdAt).toLocaleString("ja-JP")));' +
  '    d.appendChild(meta);' +
  '    d.appendChild(el("div","body", m.body == null ? "（本文は残っていません）" : m.body));' +
  '    var restore=document.createElement("button"); restore.textContent="戻す";' +
  '    restore.addEventListener("click", function(){ if(confirm("この投稿を表示に戻しますか？")) call("/admin/api/restore", m.id); });' +
  '    var del=document.createElement("button"); del.textContent="消す";' +
  '    del.addEventListener("click", function(){ if(confirm("この投稿を消しますか？")) call("/admin/api/delete", m.id); });' +
  '    d.appendChild(restore); d.appendChild(del);' +
  '    box.appendChild(d);' +
  '  });' +
  '}' +
  'load();';
app.get('/admin-style.css', (req, res) => {
  if (!adminEnabled()) return res.status(404).end();
  res.type('css').send(ADMIN_CSS);
});
app.get('/admin-app.js', (req, res) => {
  if (!adminEnabled()) return res.status(404).end();
  res.type('js').send(ADMIN_JS);
});
app.get('/admin', (req, res) => {
  if (!adminEnabled()) return res.status(404).end();
  if (!isAdmin(req)) return res.type('html').send(adminLoginHtml(''));
  return res.type('html').send(ADMIN_PAGE_HTML);
});
/* 管理者ログインの試行制限：同じ接続元から5回まちがえると、15分間ログインできなくします。
   記録はデータベースに残すので、サーバーを再起動しても制限はそのまま効きます。 */
const ADMIN_MAX_FAILS = 5;
const ADMIN_LOCK_MS = 15 * 60 * 1000;
function adminLoginLocked(ip) {
  const row = db.prepare('SELECT * FROM admin_login_fails WHERE ip = ?').get(ip);
  return !!(row && row.locked_until > now());
}
function adminLoginFailed(ip) {
  const row = db.prepare('SELECT * FROM admin_login_fails WHERE ip = ?').get(ip);
  const fails = (row ? row.fails : 0) + 1;
  const lockedUntil = fails >= ADMIN_MAX_FAILS ? now() + ADMIN_LOCK_MS : 0;
  db.prepare('INSERT INTO admin_login_fails (ip, fails, locked_until) VALUES (?,?,?) ON CONFLICT(ip) DO UPDATE SET fails = excluded.fails, locked_until = excluded.locked_until')
    .run(ip, fails >= ADMIN_MAX_FAILS ? 0 : fails, lockedUntil);
}
function adminLoginSucceeded(ip) {
  db.prepare('DELETE FROM admin_login_fails WHERE ip = ?').run(ip);
}
function adminCookieAttrs(req, maxAge) {
  let s = `; HttpOnly; Path=/admin; SameSite=Strict; Max-Age=${maxAge}`;
  if (isSecureReq(req)) s += '; Secure';
  return s;
}
app.post('/admin/login', express.urlencoded({ extended: false }), (req, res) => {
  if (!adminEnabled()) return res.status(404).end();
  const ip = req.ip || '';
  if (adminLoginLocked(ip)) {
    return res.status(429).type('html').send(adminLoginHtml('ログインの失敗が続いたため、しばらくログインできません。15分ほど待ってからお試しください。'));
  }
  const pw = req.body && typeof req.body.password === 'string' ? req.body.password : '';
  const a = Buffer.from(sha256(pw), 'hex');
  const b = Buffer.from(sha256(ADMIN_PASSWORD), 'hex');
  if (!crypto.timingSafeEqual(a, b)) {
    adminLoginFailed(ip);
    return res.status(401).type('html').send(adminLoginHtml('パスワードがちがいます。'));
  }
  adminLoginSucceeded(ip);
  res.set('Set-Cookie', `winnie_admin=${adminCookieValue()}${adminCookieAttrs(req, 7 * 24 * 60 * 60)}`);
  res.redirect('/admin');
});
app.post('/admin/logout', (req, res) => {
  if (!adminEnabled()) return res.status(404).end();
  res.set('Set-Cookie', `winnie_admin=${adminCookieAttrs(req, 0)}`);
  res.redirect('/admin');
});
app.get('/admin/api/reports', (req, res) => {
  if (!adminEnabled()) return res.status(404).json({ error: 'この機能は使えません。' });
  if (!isAdmin(req)) return res.status(401).json({ error: 'ログインが必要です。' });
  const rows = db.prepare(`
    SELECT m.*, COUNT(r.reporter) AS report_count
    FROM messages m JOIN reports r ON r.message_id = m.id
    GROUP BY m.id ORDER BY report_count DESC, m.id DESC LIMIT 200
  `).all();
  res.json({
    messages: rows.map((m) => ({
      id: m.id,
      channelType: m.channel_type,
      channelId: m.channel_id,
      senderLabel: m.sender_label,
      senderPublic: m.sender_public,
      body: m.deleted ? null : m.body,
      createdAt: m.created_at,
      hidden: !!m.hidden,
      deleted: !!m.deleted,
      reportCount: m.report_count,
    })),
  });
});
app.post('/admin/api/restore', (req, res) => {
  if (!adminEnabled()) return res.status(404).json({ error: 'この機能は使えません。' });
  if (!isAdmin(req)) return res.status(401).json({ error: 'ログインが必要です。' });
  const id = Number((req.body || {}).messageId);
  const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
  if (!row) return res.status(404).json({ error: '投稿が見つかりません。' });
  db.prepare('UPDATE messages SET hidden = 0 WHERE id = ?').run(id);
  db.prepare('DELETE FROM reports WHERE message_id = ?').run(id);
  res.json({ ok: true });
});
app.post('/admin/api/delete', (req, res) => {
  if (!adminEnabled()) return res.status(404).json({ error: 'この機能は使えません。' });
  if (!isAdmin(req)) return res.status(401).json({ error: 'ログインが必要です。' });
  const id = Number((req.body || {}).messageId);
  const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
  if (!row) return res.status(404).json({ error: '投稿が見つかりません。' });
  db.prepare('UPDATE messages SET deleted = 1, body = NULL WHERE id = ?').run(id);
  db.prepare('DELETE FROM reports WHERE message_id = ?').run(id);
  res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log(`Winnie. を起動しました: http://localhost:${PORT}`);
});
