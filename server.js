'use strict';
/*
 * Winnie. サーバー
 * - Express + Node内蔵SQLite (node:sqlite)
 * - 認証は端末ごとに発行されるランダムな端末ID（ヘッダ x-device-id）で行います。
 *   端末IDは本人だけが知る秘密の値で、他の利用者には公開ID(public_id)だけが見えます。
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
`);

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

/* ---------- 送信回数の制限（1分間に10件まで） ---------- */
const sendLog = new Map();
function rateOk(deviceId) {
  const t = now();
  const arr = (sendLog.get(deviceId) || []).filter((x) => t - x < 60 * 1000);
  if (arr.length >= 10) { sendLog.set(deviceId, arr); return false; }
  arr.push(t); sendLog.set(deviceId, arr); return true;
}

/* ---------- 期限切れデータの掃除 ---------- */
function cleanup() {
  const t = now();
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
  req.profile = ensureProfile(d);
  next();
}
app.use('/api', (req, res, next) => {
  // QR画像とアイコン画像は <img> で読み込むため端末ヘッダを送れない。
  // どちらも推測できないランダムなIDでのみ引けるので、ここだけ認証なしにする。
  if (req.path === '/qr.svg' || req.path.startsWith('/icon/')) return next();
  return requireDevice(req, res, next);
});

/* プロフィール */
app.post('/api/profile', (req, res) => {
  res.json(publicProfile(req.profile));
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
    db.prepare('UPDATE messages SET hidden = 1, body = NULL WHERE id = ?').run(id);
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

app.listen(PORT, () => {
  console.log(`Winnie. を起動しました: http://localhost:${PORT}`);
});
