'use strict';
/*
 * Winnie. サーバー（Render + Neon Postgres 版）
 * - Express + PostgreSQL（DATABASE_URL）。テーブルは専用スキーマ（既定 winnie）に作ります。
 *   ASSIE AI HUB の bridge / assie_ai テーブルとは混ざりません。
 * - 認証は「端末ID（ヘッダ x-device-id）＋サーバーが発行する秘密トークン（ヘッダ x-device-token）」。
 *   トークンは SHA-256 ハッシュで保存し、timingSafeEqual で照合します。
 * - アイコン画像はファイルではなくデータベースに保存します（Render無料枠のディスクは揮発性のため）。
 */
const express = require('express');
const INLINE_ASSETS = require('./assets.js');
const crypto = require('node:crypto');
const path = require('node:path');
const QRCode = require('qrcode');
const webpush = require('web-push');

const PORT = process.env.PORT || 3000;
const SCHEMA = /^[a-z_][a-z0-9_]*$/.test(process.env.WINNIE_SCHEMA || '')
  ? process.env.WINNIE_SCHEMA : 'winnie';
const DAY = 24 * 60 * 60 * 1000;
const now = () => Date.now();

const SCHEMA_SQL = `
CREATE SCHEMA IF NOT EXISTS ${SCHEMA};
CREATE TABLE IF NOT EXISTS ${SCHEMA}.profiles (
  device_id TEXT PRIMARY KEY,
  anon_id TEXT UNIQUE NOT NULL,
  display_name TEXT,
  icon_data BYTEA,
  icon_mime TEXT,
  public_id TEXT UNIQUE NOT NULL,
  runrun_id TEXT,
  token_hash TEXT,
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS ${SCHEMA}.rooms (
  id SERIAL PRIMARY KEY,
  code TEXT UNIQUE NOT NULL,
  creator TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  closed INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS ${SCHEMA}.room_members (
  room_id INTEGER NOT NULL,
  device_id TEXT NOT NULL,
  PRIMARY KEY (room_id, device_id)
);
CREATE TABLE IF NOT EXISTS ${SCHEMA}.groups_tbl (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  creator TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  join_code TEXT
);
ALTER TABLE ${SCHEMA}.groups_tbl ADD COLUMN IF NOT EXISTS join_code TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_groups_join_code ON ${SCHEMA}.groups_tbl (join_code) WHERE join_code IS NOT NULL;
CREATE TABLE IF NOT EXISTS ${SCHEMA}.group_members (
  group_id INTEGER NOT NULL,
  device_id TEXT NOT NULL,
  PRIMARY KEY (group_id, device_id)
);
CREATE TABLE IF NOT EXISTS ${SCHEMA}.qr_scans (
  scanner TEXT NOT NULL,
  target_public TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (scanner, target_public)
);
CREATE TABLE IF NOT EXISTS ${SCHEMA}.matches (
  id SERIAL PRIMARY KEY,
  device_a TEXT NOT NULL,
  device_b TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS ${SCHEMA}.match_queue (
  device_id TEXT PRIMARY KEY,
  created_at BIGINT NOT NULL,
  prefer_device TEXT,
  exclude_device TEXT
);
ALTER TABLE ${SCHEMA}.match_queue ADD COLUMN IF NOT EXISTS prefer_device TEXT;
ALTER TABLE ${SCHEMA}.match_queue ADD COLUMN IF NOT EXISTS exclude_device TEXT;
CREATE TABLE IF NOT EXISTS ${SCHEMA}.match_history (
  device_low TEXT NOT NULL,
  device_high TEXT NOT NULL,
  last_at BIGINT NOT NULL,
  times INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (device_low, device_high)
);
CREATE TABLE IF NOT EXISTS ${SCHEMA}.sns_accounts (
  device_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  ext_hash TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS ${SCHEMA}.board_threads (
  id SERIAL PRIMARY KEY,
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  creator TEXT NOT NULL,
  creator_label TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS ${SCHEMA}.messages (
  id SERIAL PRIMARY KEY,
  channel_type TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  sender TEXT NOT NULL,
  sender_public TEXT NOT NULL,
  sender_label TEXT NOT NULL,
  body TEXT,
  created_at BIGINT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  hidden INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_msg_channel ON ${SCHEMA}.messages(channel_type, channel_id, id);
ALTER TABLE ${SCHEMA}.messages ADD COLUMN IF NOT EXISTS audio_data BYTEA;
ALTER TABLE ${SCHEMA}.messages ADD COLUMN IF NOT EXISTS audio_mime TEXT;
ALTER TABLE ${SCHEMA}.messages ADD COLUMN IF NOT EXISTS audio_seconds INTEGER;
CREATE TABLE IF NOT EXISTS ${SCHEMA}.reports (
  message_id INTEGER NOT NULL,
  reporter TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (message_id, reporter)
);
CREATE TABLE IF NOT EXISTS ${SCHEMA}.blocks (
  device_id TEXT NOT NULL,
  blocked_public TEXT NOT NULL,
  blocked_device TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (device_id, blocked_public)
);
CREATE TABLE IF NOT EXISTS ${SCHEMA}.send_log (
  device_id TEXT NOT NULL,
  sent_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_send_log ON ${SCHEMA}.send_log(device_id, sent_at);
CREATE TABLE IF NOT EXISTS ${SCHEMA}.scan_log (
  device_id TEXT NOT NULL,
  sent_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS ${SCHEMA}.voice_log (
  device_id TEXT NOT NULL,
  sent_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_voice_log ON ${SCHEMA}.voice_log(device_id, sent_at);
CREATE INDEX IF NOT EXISTS idx_scan_log ON ${SCHEMA}.scan_log(device_id, sent_at);
CREATE TABLE IF NOT EXISTS ${SCHEMA}.events (
  id SERIAL PRIMARY KEY,
  recipient TEXT NOT NULL,
  type TEXT NOT NULL,
  actor_device TEXT NOT NULL,
  actor_public TEXT NOT NULL,
  ref_id TEXT,
  ref_name TEXT,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_recipient ON ${SCHEMA}.events(recipient, id);
CREATE TABLE IF NOT EXISTS ${SCHEMA}.push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_push_device ON ${SCHEMA}.push_subscriptions(device_id);
CREATE TABLE IF NOT EXISTS ${SCHEMA}.app_secrets (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ${SCHEMA}.ip_rate_log (
  ip TEXT NOT NULL,
  bucket TEXT NOT NULL,
  sent_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ip_rate_log ON ${SCHEMA}.ip_rate_log(ip, bucket, sent_at);
CREATE TABLE IF NOT EXISTS ${SCHEMA}.admin_sessions (
  token_hash TEXT PRIMARY KEY,
  expires_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS ${SCHEMA}.admin_login_fails (
  ip TEXT PRIMARY KEY,
  fails INTEGER NOT NULL DEFAULT 0,
  locked_until BIGINT NOT NULL DEFAULT 0
);
`;

function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
/* 表示名・タイトル等から制御文字を取り除く（改行で表示が崩れる・見えない文字の悪用防止） */
function cleanText(s, keepNewline) {
  const t = String(s == null ? '' : s);
  return (keepNewline ? t.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    : t.replace(/[\u0000-\u001F\u007F]/g, ' ')).trim();
}
function randomPublicId() { return crypto.randomBytes(9).toString('base64url'); }
function randomCode() { return crypto.randomBytes(4).toString('hex').toUpperCase(); }

function createApp(pool) {
  const q = async (text, params) => (await pool.query(text, params)).rows;
  const one = async (text, params) => (await q(text, params))[0] || null;
  const T = (name) => `${SCHEMA}.${name}`;

  async function initSchema() { await pool.query(SCHEMA_SQL); }

  /* プロフィールの短時間キャッシュ（スマホ高速化）。
   * 認証・ポーリングのたびにNeonへ往復すると1回約0.3秒かかるため、
   * 10秒だけ覚えます。名前・アイコン・合言葉の変更時はすぐ忘れます。 */
  const profileCache = new Map();
  function forgetProfile(deviceId) { profileCache.delete(deviceId); }
  async function getProfile(deviceId) {
    const hit = profileCache.get(deviceId);
    if (hit && Date.now() - hit.at < 10000) return hit.profile;
    const profile = await one(`SELECT * FROM ${T('profiles')} WHERE device_id = $1`, [deviceId]);
    if (profile) {
      if (profileCache.size > 500) profileCache.clear();
      profileCache.set(deviceId, { profile, at: Date.now() });
    }
    return profile;
  }
  async function randomAnonId() {
    for (;;) {
      const id = `名無しさん_${String(Math.floor(1000 + Math.random() * 9000))}`;
      if (!(await one(`SELECT 1 AS x FROM ${T('profiles')} WHERE anon_id = $1`, [id]))) return id;
    }
  }
  async function ensureProfile(deviceId) {
    let p = await getProfile(deviceId);
    if (p) return p;
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        await q(
          `INSERT INTO ${T('profiles')} (device_id, anon_id, display_name, public_id, runrun_id, created_at)
           VALUES ($1,$2,NULL,$3,NULL,$4) ON CONFLICT (device_id) DO NOTHING`,
          [deviceId, await randomAnonId(), randomPublicId(), now()]);
        p = await getProfile(deviceId);
        if (p) return p;
      } catch (e) {
        if (e.code !== '23505') throw e; // anon_id / public_id の衝突は引き直す
      }
    }
    throw new Error('profile creation failed');
  }
  function publicProfile(p) {
    return {
      anonId: p.anon_id,
      displayName: p.display_name,
      label: p.display_name || p.anon_id,
      publicId: p.public_id,
      hasIcon: !!p.icon_data,
      iconUrl: p.icon_data
        ? `/api/icon/${p.public_id}?v=${crypto.createHash('sha256').update(Buffer.from(p.icon_data)).digest('hex').slice(0, 12)}`
        : null,
      runrunId: p.runrun_id,
    };
  }
  async function isBlockedBy(viewerDevice, targetDevice) {
    if (!viewerDevice || !targetDevice || viewerDevice === targetDevice) return false;
    const t = await getProfile(targetDevice);
    if (!t) return false;
    return !!(await one(`SELECT 1 AS x FROM ${T('blocks')} WHERE device_id = $1 AND blocked_public = $2`,
      [viewerDevice, t.public_id]));
  }
  async function mutuallyBlocked(a, b) {
    return (await isBlockedBy(a, b)) || (await isBlockedBy(b, a));
  }
  async function pairEstablished(deviceA, deviceB) {
    const pa = await getProfile(deviceA), pb = await getProfile(deviceB);
    if (!pa || !pb) return false;
    const ab = await one(`SELECT 1 AS x FROM ${T('qr_scans')} WHERE scanner = $1 AND target_public = $2`, [deviceA, pb.public_id]);
    const ba = await one(`SELECT 1 AS x FROM ${T('qr_scans')} WHERE scanner = $1 AND target_public = $2`, [deviceB, pa.public_id]);
    return !!(ab && ba);
  }
  const pairKey = (pa, pb) => [pa.public_id, pb.public_id].sort().join(':');

  /* ---------- 受け取り側へのお知らせ ----------
   * コードを見せていた側・招待された側・入室された側の画面が変わるよう、
   * 出来事を events に残し、画面側が数秒ごとに取りに来ます（常時接続なし）。
   * ブロックしている相手からのお知らせは出しません。 */
  /* ---------- スマホへの通知（Web Push・無料） ----------
   * 画面を閉じていても届くよう、ブラウザのプッシュ購読へ送ります。
   * iPhoneはホーム画面に追加したWinnie.から許可した場合だけ購読できます
   * （Safariの通常タブでは仕組み自体がありません）。
   * 鍵（VAPID）は環境変数が無ければ初回に自動で作ってDBに保存します。
   * 公開リポジトリに秘密鍵は置きません。 */
  let vapidCache = null;
  async function vapidKeys() {
    if (vapidCache) return vapidCache;
    if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
      vapidCache = { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
      return vapidCache;
    }
    const gen = webpush.generateVAPIDKeys();
    await q(`INSERT INTO ${T('app_secrets')} (key, value) VALUES ('vapid_keys', $1)
             ON CONFLICT (key) DO NOTHING`, [JSON.stringify(gen)]);
    const row = await one(`SELECT value FROM ${T('app_secrets')} WHERE key = 'vapid_keys'`);
    vapidCache = JSON.parse(row.value);
    return vapidCache;
  }
  function pushText(type, actorLabel, refId, refName) {
    const who = `${actorLabel} さん`;
    switch (type) {
      case 'exchange': return `${who}とつながったよ。`;
      case 'group_invite': return `${who}に「${refName || 'グループ'}」へ招待されたよ。`;
      case 'group_join': return `${who}が「${refName || 'グループ'}」に入ったよ。`;
      case 'rinrin_join': return `${who}がりんりんルームに入ったよ。`;
      case 'message': return `${who}から新しいメッセージが届いたよ。`;
      case 'talk': return refName && String(refId || '').startsWith('group:')
        ? `${who}が「${refName}」でお話ししたいみたい。タップするとチャットが開くよ。`
        : `${who}がお話ししたいみたい。タップするとチャットが開くよ。`;
      default: return '新しいお知らせがあるよ。';
    }
  }
  async function sendPushToDevice(recipient, payload, urgent) {
    const subs = await q(`SELECT endpoint, p256dh, auth FROM ${T('push_subscriptions')} WHERE device_id = $1`, [recipient]);
    if (!subs.length) return 0;
    const keys = await vapidKeys();
    webpush.setVapidDetails(
      process.env.VAPID_SUBJECT || 'https://winnie-r8ug.onrender.com/',
      keys.publicKey, keys.privateKey);
    let sent = 0;
    await Promise.all(subs.map(async (sub) => {
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          JSON.stringify(payload),
          { TTL: 24 * 60 * 60, urgency: urgent ? 'high' : 'normal',
            topic: sha256(payload.tag || 'winnie').slice(0, 32) });
        sent++;
      } catch (e) {
        /* 購読が切れた端末（404/410）は掃除して、次から送らない */
        if (e && (e.statusCode === 404 || e.statusCode === 410)) {
          await q(`DELETE FROM ${T('push_subscriptions')} WHERE endpoint = $1`, [sub.endpoint]).catch(() => {});
        }
      }
    }));
    return sent;
  }
  async function notify(recipient, type, actorProfile, refId, refName) {
    if (!recipient || !actorProfile || recipient === actorProfile.device_id) return;
    if (await mutuallyBlocked(recipient, actorProfile.device_id)) return;
    await q(`INSERT INTO ${T('events')} (recipient, type, actor_device, actor_public, ref_id, ref_name, created_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [recipient, type, actorProfile.device_id, actorProfile.public_id,
       refId == null ? null : String(refId), refName || null, now()]);
    /* 画面を閉じているスマホへも届ける。送信の成否で元の操作を止めない。 */
    const actorLabel = actorProfile.display_name || actorProfile.anon_id;
    const ev = { type, refId: refId == null ? null : String(refId), refName: refName || null,
      actorPublic: actorProfile.public_id, actorLabel };
    sendPushToDevice(recipient, {
      title: 'Winnie.',
      body: pushText(type, actorLabel, ev.refId, ev.refName),
      tag: `winnie-${type}-${ev.refId || ev.actorPublic}`,
      ev, url: './#notice=' + encodeURIComponent(JSON.stringify(ev)),
    }, type === 'talk' || type === 'exchange').catch(() => {});
  }
  /* 新着メッセージのお知らせは、同じ相手・同じ場所なら1分に1回まで（うるさくしない） */
  async function notifyMessage(recipient, actorProfile, channelKey, channelName) {
    if (!recipient || recipient === actorProfile.device_id) return;
    const recent = await one(
      `SELECT 1 AS x FROM ${T('events')} WHERE recipient = $1 AND type = 'message'
         AND actor_device = $2 AND ref_id = $3 AND created_at > $4`,
      [recipient, actorProfile.device_id, channelKey, now() - 60000]);
    if (recent) return;
    await notify(recipient, 'message', actorProfile, channelKey, channelName);
  }
  async function latestEventId(deviceId) {
    const r = await one(`SELECT MAX(id) AS m FROM ${T('events')} WHERE recipient = $1`, [deviceId]);
    return (r && r.m) || 0;
  }

  /* ---------- 認証トークン ---------- */
  async function issueToken(deviceId) {
    const token = crypto.randomBytes(32).toString('base64url');
    await q(`UPDATE ${T('profiles')} SET token_hash = $1 WHERE device_id = $2`, [sha256(token), deviceId]);
    forgetProfile(deviceId);
    return token;
  }
  function tokenMatches(token, storedHash) {
    if (!token || !storedHash) return false;
    const a = Buffer.from(sha256(token), 'hex');
    const b = Buffer.from(storedHash, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  /* ---------- 送信回数の制限（1分間に10件まで。トランザクションで数えます） ---------- */
  async function rateOk(deviceId, table = 'send_log', limit = 10) {
    const t = now();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      /* 同じ端末の同時送信を直列化する */
      await client.query(`SELECT device_id FROM ${T('profiles')} WHERE device_id = $1 FOR UPDATE`, [deviceId]);
      await client.query(`DELETE FROM ${T(table)} WHERE device_id = $1 AND sent_at < $2`, [deviceId, t - 60000]);
      const r = await client.query(
        `SELECT COUNT(*)::int AS c FROM ${T(table)} WHERE device_id = $1 AND sent_at >= $2`, [deviceId, t - 60000]);
      if (r.rows[0].c >= limit) { await client.query('COMMIT'); return false; }
      await client.query(`INSERT INTO ${T(table)} (device_id, sent_at) VALUES ($1,$2)`, [deviceId, t]);
      await client.query('COMMIT');
      return true;
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch {}
      throw e;
    } finally { client.release(); }
  }

  /* IP単位の制限（端末IDを変えても制限がリセットされないようにする。v1.1.2） */
  async function rateOkIp(req, bucket, limit, windowMs = 60000) {
    const ip = String(req.ip || req.socket?.remoteAddress || 'unknown').slice(0, 100);
    const t = now();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      let lockKey = 0;
      for (const ch of `${ip}:${bucket}`) lockKey = ((lockKey * 31) + ch.charCodeAt(0)) | 0;
      try { await client.query('SELECT pg_advisory_xact_lock($1::int)', [lockKey]); }
      catch (e) { if (!/pg_advisory_xact_lock/.test(e.message || '')) throw e; }
      await client.query(`DELETE FROM ${T('ip_rate_log')} WHERE ip = $1 AND bucket = $2 AND sent_at < $3`, [ip, bucket, t - windowMs]);
      const r = await client.query(
        `SELECT COUNT(*)::int AS c FROM ${T('ip_rate_log')} WHERE ip = $1 AND bucket = $2 AND sent_at >= $3`,
        [ip, bucket, t - windowMs]);
      if (r.rows[0].c >= limit) { await client.query('COMMIT'); return false; }
      await client.query(`INSERT INTO ${T('ip_rate_log')} (ip, bucket, sent_at) VALUES ($1,$2,$3)`, [ip, bucket, t]);
      await client.query('COMMIT');
      return true;
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch {}
      throw e;
    } finally { client.release(); }
  }

  /* ---------- 期限切れデータの掃除 ---------- */
  async function cleanup() {
    const t = now();
    await q(`DELETE FROM ${T('send_log')} WHERE sent_at < $1`, [t - 60000]);
    await q(`DELETE FROM ${T('scan_log')} WHERE sent_at < $1`, [t - 60000]);
    await q(`DELETE FROM ${T('voice_log')} WHERE sent_at < $1`, [t - 60000]);
    await q(`DELETE FROM ${T('ip_rate_log')} WHERE sent_at < $1`, [t - 60 * 60 * 1000]);
    await q(`DELETE FROM ${T('admin_sessions')} WHERE expires_at < $1`, [t]);
    await q(`DELETE FROM ${T('events')} WHERE created_at < $1`, [t - 30 * DAY]);
    await q(`DELETE FROM ${T('push_subscriptions')} WHERE updated_at < $1`, [t - 180 * DAY]);
    /* 探すのをやめた人の待ち行列は消す（閉じた画面の相手とつながってしまう防止） */
    await q(`DELETE FROM ${T('match_queue')} WHERE created_at < $1`, [t - 90000]);
    await q(`DELETE FROM ${T('matches')} WHERE active = 0 AND created_at < $1`, [t - 30 * DAY]);
    const deadRooms = await q(`SELECT id FROM ${T('rooms')} WHERE expires_at < $1 OR closed = 1`, [t]);
    for (const r of deadRooms) {
      await q(`DELETE FROM ${T('messages')} WHERE channel_type='room' AND channel_id=$1`, [String(r.id)]);
      await q(`DELETE FROM ${T('room_members')} WHERE room_id = $1`, [r.id]);
      await q(`DELETE FROM ${T('rooms')} WHERE id = $1`, [r.id]);
    }
    await q(`DELETE FROM ${T('messages')} WHERE channel_type='ranran' AND created_at < $1`, [t - 7 * DAY]);
    const deadThreads = await q(`SELECT id FROM ${T('board_threads')} WHERE expires_at < $1`, [t]);
    for (const th of deadThreads) {
      await q(`DELETE FROM ${T('messages')} WHERE channel_type='thread' AND channel_id=$1`, [String(th.id)]);
      await q(`DELETE FROM ${T('board_threads')} WHERE id = $1`, [th.id]);
    }
  }

  /* ---------- アプリ ---------- */
  const app = express();
  app.disable('x-powered-by');
  if (process.env.TRUST_PROXY === '1') app.set('trust proxy', 1);
  function isSecureReq(req) {
    return req.secure || (process.env.TRUST_PROXY === '1' && req.header('x-forwarded-proto') === 'https');
  }
  app.use((req, res, next) => {
    const isAdmin = req.path.startsWith('/admin');
    const headers = {
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Permissions-Policy': 'camera=(self), microphone=(self), geolocation=()',
      'Content-Security-Policy': isAdmin
        ? "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
        : "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
    };
    if (isSecureReq(req)) headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
    res.set(headers);
    next();
  });
  app.use(express.json({ limit: '6mb' }));

  const h = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  app.get('/healthz', h(async (req, res) => {
    try { await pool.query('SELECT 1'); res.json({ ok: true, version: 'tab80' }); }
    catch { res.status(503).json({ ok: false }); }
  }));
  /* 軽量化した画像（assets.js に埋め込み）を配信。版付きURLは長期キャッシュ。 */
  app.get(Object.keys(INLINE_ASSETS), (req, res) => {
    const asset = INLINE_ASSETS[req.path];
    res.set('Cache-Control', req.query.v
      ? 'public, max-age=31536000, immutable'
      : 'public, max-age=604800, stale-while-revalidate=86400');
    res.type(asset.type).send(asset.data);
  });
  app.use(express.static(path.join(__dirname, 'public'), {
    setHeaders(res, filePath) {
      if (/\.html$/.test(filePath) || filePath.endsWith('sw.js')) {
        res.set('Cache-Control', 'no-cache');
      } else if (/\.(?:css|js)$/.test(filePath) && res.req.query && res.req.query.v) {
        res.set('Cache-Control', 'public, max-age=31536000, immutable');
      } else if (/\.(?:jpg|jpeg|png|webp|svg|ico)$/.test(filePath)) {
        res.set('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
      } else {
        res.set('Cache-Control', 'public, max-age=3600');
      }
    },
  }));

  function deviceOf(req) {
    const d = req.header('x-device-id');
    if (!d || typeof d !== 'string' || d.length < 8 || d.length > 200) return null;
    return d;
  }
  const requireDevice = h(async (req, res, next) => {
    const d = deviceOf(req);
    if (!d) return res.status(400).json({ error: '端末の情報がないよ。' });
    req.deviceId = d;
    const existing = await getProfile(d);
    let issued = null;
    if (!existing) {
      if (!(await rateOkIp(req, 'register', 200, 60 * 60 * 1000))) {
        return res.status(429).json({ error: '登録が多すぎるよ。少し待ってからもう一度試してね。' });
      }
      await ensureProfile(d);
      issued = await issueToken(d);
      req.profile = await getProfile(d);
    } else if (!existing.token_hash) {
      return res.status(401).json({ error: 'この端末の情報は古い形だから、そのままでは使えないよ。ごめんね、はじめから登録し直してね。' });
    } else {
      if (!tokenMatches(req.header('x-device-token'), existing.token_hash)) {
        return res.status(401).json({ error: '端末の確認ができなかったよ。ページを読み直して、もう一度試してね。', code: 'device_auth' });
      }
      req.profile = existing;
    }
    if (issued) {
      const origJson = res.json.bind(res);
      res.json = (obj) => {
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) obj = { ...obj, deviceToken: issued };
        return origJson(obj);
      };
    }
    next();
  });
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.path === '/qr.svg' || req.path.startsWith('/icon/')) return next();
    return requireDevice(req, res, next);
  });

  /* プロフィール */
  app.post('/api/profile', (req, res) => res.json(publicProfile(req.profile)));
  async function blocksOf(deviceId) {
    const rows = await q(
      `SELECT b.blocked_public, p.display_name, p.anon_id
         FROM ${T('blocks')} b LEFT JOIN ${T('profiles')} p ON p.public_id = b.blocked_public
        WHERE b.device_id = $1`, [deviceId]);
    return rows.map((r) => ({
      publicId: r.blocked_public,
      label: r.anon_id ? (r.display_name || r.anon_id) : '名無しさん',
    }));
  }
  /* 起動時まとめ取得：プロフィール＋ブロック一覧を1回の通信で返す（スマホの読み込み短縮） */
  app.post('/api/bootstrap', h(async (req, res) => {
    const [blocks, latest] = await Promise.all([blocksOf(req.deviceId), latestEventId(req.deviceId)]);
    res.json({ profile: publicProfile(req.profile), blocks, latestEventId: latest });
  }));
  /* お知らせ取得：since より新しい出来事だけ返す。since=-1 は基準位置の確認だけ。 */
  app.get('/api/events', h(async (req, res) => {
    const since = Number(req.query.since);
    if (req.query.recent === '1') {
      /* 起動直後用：最近の出来事20件（古い順）。直前に届いた分を取りこぼさないため */
      const [latest, rowsDesc] = await Promise.all([
        latestEventId(req.deviceId),
        q(`SELECT e.*, p.display_name, p.anon_id FROM ${T('events')} e
             LEFT JOIN ${T('profiles')} p ON p.device_id = e.actor_device
             LEFT JOIN ${T('blocks')} b ON b.device_id = $1 AND b.blocked_public = e.actor_public
            WHERE e.recipient = $1 AND b.device_id IS NULL
            ORDER BY e.id DESC LIMIT 20`, [req.deviceId]),
      ]);
      const rows = rowsDesc.reverse();
      return res.json({
        latestEventId: latest,
        events: rows.map((e) => ({
          id: e.id, type: e.type,
          actorPublic: e.actor_public,
          actorLabel: e.anon_id ? (e.display_name || e.anon_id) : '名無しさん',
          refId: e.ref_id, refName: e.ref_name, createdAt: Number(e.created_at),
        })),
      });
    }
    if (!Number.isFinite(since) || since < 0) {
      return res.json({ events: [], latestEventId: await latestEventId(req.deviceId) });
    }
    const [latest, rows] = await Promise.all([
      latestEventId(req.deviceId),
      q(`SELECT e.*, p.display_name, p.anon_id FROM ${T('events')} e
           LEFT JOIN ${T('profiles')} p ON p.device_id = e.actor_device
           LEFT JOIN ${T('blocks')} b ON b.device_id = $1 AND b.blocked_public = e.actor_public
          WHERE e.recipient = $1 AND e.id > $2 AND b.device_id IS NULL
          ORDER BY e.id ASC LIMIT 20`, [req.deviceId, Math.floor(since)]),
    ]);
    /* 20件で切れた時は、続きを次回取れるよう最新位置を最後に返した分までにする */
    const truncated = rows.length >= 20;
    res.json({
      latestEventId: truncated ? rows[rows.length - 1].id : latest,
      events: rows.map((e) => ({
        id: e.id, type: e.type,
        actorPublic: e.actor_public,
        actorLabel: e.anon_id ? (e.display_name || e.anon_id) : '名無しさん',
        refId: e.ref_id, refName: e.ref_name, createdAt: Number(e.created_at),
      })),
    });
  }));
  /* スマホ通知（Web Push）の購読。通知オフにしたら購読を消すので、
     サーバー側でも「送らない」が守られます。 */
  const PUSH_HOSTS = ['fcm.googleapis.com', 'web.push.apple.com', 'updates.push.services.mozilla.com'];
  function validPushSubscription(sub) {
    if (!sub || typeof sub.endpoint !== 'string' || sub.endpoint.length > 2000) return false;
    let u;
    try { u = new URL(sub.endpoint); } catch { return false; }
    if (u.protocol !== 'https:') return false;
    const hostOk = PUSH_HOSTS.includes(u.hostname)
      || u.hostname.endsWith('.push.apple.com')
      || u.hostname.endsWith('.push.services.mozilla.com')
      || u.hostname.endsWith('.notify.windows.com');
    if (!hostOk) return false;
    const k = sub.keys || {};
    const b64 = /^[A-Za-z0-9_-]+$/;
    if (!b64.test(k.p256dh || '') || !b64.test(k.auth || '')) return false;
    try {
      return Buffer.from(k.p256dh, 'base64url').length === 65
        && Buffer.from(k.auth, 'base64url').length === 16;
    } catch { return false; }
  }
  app.get('/api/push/key', h(async (req, res) => {
    res.json({ publicKey: (await vapidKeys()).publicKey });
  }));
  app.post('/api/push/subscribe', h(async (req, res) => {
    const sub = (req.body || {}).subscription;
    if (!validPushSubscription(sub)) {
      return res.status(400).json({ error: '通知の登録ができなかったよ。もう一度試してね。' });
    }
    const t = now();
    await q(`INSERT INTO ${T('push_subscriptions')} (endpoint, device_id, p256dh, auth, created_at, updated_at)
             VALUES ($1,$2,$3,$4,$5,$5)
             ON CONFLICT (endpoint) DO UPDATE SET device_id = EXCLUDED.device_id,
               p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, updated_at = EXCLUDED.updated_at`,
      [sub.endpoint, req.deviceId, sub.keys.p256dh, sub.keys.auth, t]);
    res.json({ ok: true });
  }));
  app.post('/api/push/unsubscribe', h(async (req, res) => {
    const endpoint = String((req.body || {}).endpoint || '');
    if (endpoint) {
      await q(`DELETE FROM ${T('push_subscriptions')} WHERE endpoint = $1 AND device_id = $2`,
        [endpoint, req.deviceId]);
    } else {
      /* 通知オフ：この端末への購読を全部消す */
      await q(`DELETE FROM ${T('push_subscriptions')} WHERE device_id = $1`, [req.deviceId]);
    }
    res.json({ ok: true });
  }));
  const lastPushTestAt = new Map();
  app.post('/api/push/test', h(async (req, res) => {
    if (Date.now() - (lastPushTestAt.get(req.deviceId) || 0) < 30000) {
      return res.status(429).json({ error: '少し待ってから、もう一度試してね。' });
    }
    lastPushTestAt.set(req.deviceId, Date.now());
    const sent = await sendPushToDevice(req.deviceId, {
      title: 'Winnie.', body: '通知のテストだよ。届いてたら大丈夫だよ。',
      tag: 'winnie-test', ev: null, url: './',
    }, true);
    if (!sent) return res.status(400).json({ error: '通知の登録がまだできてないよ。' });
    res.json({ ok: true, sent });
  }));
  app.post('/api/profile/token/reissue', h(async (req, res) => {
    res.json({ ok: true, deviceToken: await issueToken(req.deviceId) });
  }));
  app.post('/api/profile/name', h(async (req, res) => {
    const name = (req.body && req.body.name != null) ? cleanText(req.body.name) : null;
    if (name && name.length > 24) return res.status(400).json({ error: '名前は24文字までにしてね。' });
    await q(`UPDATE ${T('profiles')} SET display_name = $1 WHERE device_id = $2`, [name || null, req.deviceId]);
    forgetProfile(req.deviceId);
    res.json(publicProfile(await getProfile(req.deviceId)));
  }));
  app.post('/api/profile/icon', h(async (req, res) => {
    const dataUrl = req.body && req.body.dataUrl;
    if (!dataUrl || typeof dataUrl !== 'string') return res.status(400).json({ error: '画像がないよ。' });
    const m = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/);
    if (!m) return res.status(400).json({ error: '画像の形がちがうよ。' });
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 4 * 1024 * 1024) return res.status(400).json({ error: '画像が大きすぎるよ。' });
    /* 申告された形式と中身が合っているか確認する（画像でないものの保存防止） */
    const kind = m[1] === 'jpg' ? 'jpeg' : m[1];
    const magicOk =
      (kind === 'png' && buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) ||
      (kind === 'jpeg' && buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) ||
      (kind === 'webp' && buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP');
    if (!magicOk) return res.status(400).json({ error: '画像の形がちがうよ。別の画像で試してね。' });
    const mime = 'image/' + kind;
    await q(`UPDATE ${T('profiles')} SET icon_data = $1, icon_mime = $2 WHERE device_id = $3`, [buf, mime, req.deviceId]);
    forgetProfile(req.deviceId);
    res.json(publicProfile(await getProfile(req.deviceId)));
  }));
  app.delete('/api/profile/icon', h(async (req, res) => {
    await q(`UPDATE ${T('profiles')} SET icon_data = NULL, icon_mime = NULL WHERE device_id = $1`, [req.deviceId]);
    forgetProfile(req.deviceId);
    res.json(publicProfile(await getProfile(req.deviceId)));
  }));
  app.get('/api/icon/:publicId', h(async (req, res) => {
    const p = await one(`SELECT icon_data, icon_mime FROM ${T('profiles')} WHERE public_id = $1`, [req.params.publicId]);
    if (!p || !p.icon_data) return res.status(404).end();
    res.set('Cache-Control', req.query.v
      ? 'public, max-age=31536000, immutable'
      : 'public, max-age=3600, stale-while-revalidate=86400');
    res.type(p.icon_mime || 'image/png').send(Buffer.from(p.icon_data));
  }));

  app.get('/api/qr.svg', h(async (req, res) => {
    const data = String(req.query.data || '');
    /* Winnie. のコード用だけに限る（知らないサイトのQR生成に使われないように） */
    if (!/^WINNIE(-ROOM)?:[A-Za-z0-9_-]{1,64}$/.test(data)) return res.status(400).end();
    try {
      res.set('Cache-Control', 'public, max-age=604800, immutable');
      res.type('image/svg+xml').send(await QRCode.toString(data, { type: 'svg', margin: 2, width: 480 }));
    } catch { res.status(500).end(); }
  }));

  /* ---------- チャンネルの入室チェック ---------- */
  async function channelAccess(deviceId, type, id) {
    const p = await getProfile(deviceId);
    const normalLabel = p.display_name || p.anon_id;
    if (type === 'room') {
      const room = await one(`SELECT * FROM ${T('rooms')} WHERE id = $1`, [Number(id) || 0]);
      if (!room || room.closed || Number(room.expires_at) < now()) return { ok: false, error: 'このルームは使えないよ。' };
      const mem = await one(`SELECT 1 AS x FROM ${T('room_members')} WHERE room_id = $1 AND device_id = $2`, [room.id, deviceId]);
      if (!mem) return { ok: false, error: 'このルームには入れないよ。' };
      return { ok: true, label: normalLabel };
    }
    if (type === 'group') {
      const mem = await one(`SELECT 1 AS x FROM ${T('group_members')} WHERE group_id = $1 AND device_id = $2`, [Number(id) || 0, deviceId]);
      if (!mem) return { ok: false, error: 'このグループには入れないよ。' };
      return { ok: true, label: normalLabel };
    }
    if (type === 'match') {
      const m = await one(`SELECT * FROM ${T('matches')} WHERE id = $1 AND active = 1`, [Number(id) || 0]);
      if (!m || (m.device_a !== deviceId && m.device_b !== deviceId)) return { ok: false, error: '相手が見つからないよ。' };
      const other = m.device_a === deviceId ? m.device_b : m.device_a;
      if (await mutuallyBlocked(deviceId, other)) return { ok: false, error: '相手とお話しできないよ。' };
      return { ok: true, label: p.runrun_id || p.anon_id };
    }
    if (type === 'ranran') {
      const acc = await one(`SELECT * FROM ${T('sns_accounts')} WHERE device_id = $1`, [deviceId]);
      if (!acc) return { ok: false, error: 'SNSでログインした人だけ使えるよ。' };
      return { ok: true, label: p.anon_id };
    }
    if (type === 'pair') {
      const other = await one(`SELECT * FROM ${T('profiles')} WHERE public_id = $1`, [id]);
      if (!other) return { ok: false, error: '相手が見つからないよ。' };
      if (!(await pairEstablished(deviceId, other.device_id))) return { ok: false, error: 'コードが合った人とだけお話しできるよ。' };
      if (await mutuallyBlocked(deviceId, other.device_id)) return { ok: false, error: '相手とお話しできないよ。' };
      return { ok: true, label: normalLabel, channelId: pairKey(p, other) };
    }
    if (type === 'thread') {
      const th = await one(`SELECT * FROM ${T('board_threads')} WHERE id = $1`, [Number(id) || 0]);
      if (!th || Number(th.expires_at) < now()) return { ok: false, error: 'この書き込みは使えないよ。' };
      return { ok: true, label: normalLabel };
    }
    return { ok: false, error: '種類がちがうよ。' };
  }

  /* ---------- メッセージ ---------- */
  app.get('/api/messages', h(async (req, res) => {
    const type = String(req.query.type || ''), id = String(req.query.id || '');
    const acc = await channelAccess(req.deviceId, type, id);
    if (!acc.ok) return res.status(403).json({ error: acc.error });
    /* 最新の500件を古い順で返す（古い順に500件だけだと、501件目以降が見えなくなる） */
    const rows = (await q(
      `SELECT * FROM (SELECT * FROM ${T('messages')}
        WHERE channel_type = $1 AND channel_id = $2 AND deleted = 0 AND hidden = 0
        ORDER BY id DESC LIMIT 500) latest ORDER BY id ASC`,
      [type, acc.channelId || id]));
    const blockedDevices = new Set((await q(
      `SELECT blocked_device FROM ${T('blocks')} WHERE device_id = $1`, [req.deviceId]))
      .map((b) => b.blocked_device));
    const out = [];
    for (const r of rows) {
      if (r.sender !== req.deviceId && blockedDevices.has(r.sender)) continue;
      out.push({
        id: r.id, mine: r.sender === req.deviceId, label: r.sender_label,
        senderPublic: r.sender_public,
        body: r.deleted ? null : (r.hidden ? null : r.body),
        audioSeconds: (!r.deleted && !r.hidden && r.audio_data) ? (Number(r.audio_seconds) || null) : null,
        deleted: !!r.deleted, hidden: !!r.hidden, createdAt: Number(r.created_at),
      });
    }
    res.json({ messages: out });
  }));
  /* 音声の形式確認（最大60秒・1.5MBまで）。
     iPhone Safariは録音の申告形式が空や application/octet-stream になることがあり、
     以前はそれで「送れなかった」になっていました。申告ではなく中身（先頭の印）で判定します。 */
  function parseAudio(input) {
    if (!input || typeof input !== 'string') return null;
    let b64 = input.trim();
    const dm = b64.match(/^data:[^,]*;base64,(.*)$/s) || b64.match(/^data:,(.*)$/s);
    if (dm) b64 = dm[1];
    b64 = b64.replace(/\s+/g, '');
    if (!b64) return { error: '音声が空だったよ。もう一度話してみてね。' };
    if (b64.length > 2200000) return { error: '音声が大きすぎるよ。短く区切って話してね。' };
    let buf;
    try { buf = Buffer.from(b64, 'base64'); } catch { buf = Buffer.alloc(0); }
    if (!buf.length) return { error: '音声が空だったよ。もう一度話してみてね。' };
    if (buf.length > 1536 * 1024) return { error: '音声が大きすぎるよ。短く区切って話してね。' };
    const head = (n) => buf.toString('ascii', 0, n);
    let mime = null;
    if (buf.length > 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) mime = 'audio/webm';
    else if (buf.length > 4 && head(4) === 'OggS') mime = 'audio/ogg';
    else if (buf.length > 8 && buf.toString('ascii', 4, 8) === 'ftyp') mime = 'audio/mp4';
    else if (buf.length > 12 && head(4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') mime = 'audio/wav';
    else if (buf.length > 3 && head(3) === 'ID3') mime = 'audio/mpeg';
    else if (buf.length > 2 && buf[0] === 0xff && (buf[1] & 0xf6) === 0xf0) mime = 'audio/aac';
    else if (buf.length > 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) mime = 'audio/mpeg';
    if (!mime) return { error: 'この音声の形は送れなかったよ。もう一度話してみてね。' };
    return { buf, mime };
  }
  async function notifyNewMessage(type, id, profile) {
    try {
      if (type === 'room') {
        const room = await one(`SELECT * FROM ${T('rooms')} WHERE id = $1`, [Number(id) || 0]);
        const mems = await q(`SELECT device_id FROM ${T('room_members')} WHERE room_id = $1`, [Number(id) || 0]);
        for (const m of mems) await notifyMessage(m.device_id, profile, `room:${id}`, room ? room.code : null);
      } else if (type === 'group') {
        const g = await one(`SELECT * FROM ${T('groups_tbl')} WHERE id = $1`, [Number(id) || 0]);
        const mems = await q(`SELECT device_id FROM ${T('group_members')} WHERE group_id = $1`, [Number(id) || 0]);
        for (const m of mems) await notifyMessage(m.device_id, profile, `group:${id}`, g ? g.name : null);
      } else if (type === 'pair') {
        const other = await one(`SELECT * FROM ${T('profiles')} WHERE public_id = $1`, [id]);
        if (other) await notifyMessage(other.device_id, profile, `pair:${profile.public_id}`, null);
      } else if (type === 'match') {
        const m = await one(`SELECT * FROM ${T('matches')} WHERE id = $1`, [Number(id) || 0]);
        if (m) await notifyMessage(m.device_a === profile.device_id ? m.device_b : m.device_a, profile, `match:${id}`, null);
      }
    } catch {}
  }
  app.post('/api/messages', h(async (req, res) => {
    const type = String((req.body || {}).type || ''), id = String((req.body || {}).id || '');
    const body = cleanText((req.body || {}).body, true);
    const audioRaw = (req.body || {}).audioDataUrl || (req.body || {}).audioBase64;
    let audio = null, audioSeconds = null;
    if (audioRaw) {
      /* 音声は掲示板以外の全部のルーム（名無しさん掲示板だけ文字のみ） */
      if (!['room', 'group', 'match', 'pair', 'ranran'].includes(type)) {
        return res.status(400).json({ error: '掲示板では音声は送れないよ。' });
      }
      audio = parseAudio(audioRaw);
      if (audio.error) return res.status(400).json({ error: audio.error });
      audioSeconds = Math.min(60, Math.max(1, Math.round(Number((req.body || {}).audioSeconds) || 1)));
    }
    if (!audio && (!body || body.length > 1000)) return res.status(400).json({ error: '文章は1文字から1000文字までにしてね。' });
    if (body && body.length > 1000) return res.status(400).json({ error: '文章は1文字から1000文字までにしてね。' });
    const acc = await channelAccess(req.deviceId, type, id);
    if (!acc.ok) return res.status(403).json({ error: acc.error });
    /* 通話っぽい音声は短い区切りで何度も届くので、文字とは別に数えます（1分90区切りまで） */
    const rate = audio ? await rateOk(req.deviceId, 'voice_log', 90) : await rateOk(req.deviceId);
    if (!rate) return res.status(429).json({ error: '送りすぎだよ。少し待ってから送ってね。' });
    const row = await one(
      `INSERT INTO ${T('messages')} (channel_type, channel_id, sender, sender_public, sender_label, body, audio_data, audio_mime, audio_seconds, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [type, acc.channelId || id, req.deviceId, req.profile.public_id, acc.label,
       body || null, audio ? audio.buf : null, audio ? audio.mime : null, audioSeconds, now()]);
    /* 開いていない場所への新着を、相手側へお知らせする（らんらん・掲示板は対象外） */
    await notifyNewMessage(type, id, req.profile);
    res.json({ id: row.id });
  }));
  /* 音声の再生用：入れる場所の人だけ、消えていない・隠れていない音声だけ聞けます */
  app.get('/api/messages/:id/audio', h(async (req, res) => {
    const row = await one(`SELECT * FROM ${T('messages')} WHERE id = $1`, [Number(req.params.id) || 0]);
    if (!row || !row.audio_data || row.deleted || row.hidden) return res.status(404).json({ error: '音声が見つからないよ。' });
    let canSee = row.sender === req.deviceId;
    if (!canSee && row.channel_type === 'pair') {
      canSee = String(row.channel_id).split(':').includes(req.profile.public_id);
    } else if (!canSee) {
      canSee = (await channelAccess(req.deviceId, row.channel_type, row.channel_id)).ok;
    }
    if (!canSee) return res.status(403).json({ error: 'この音声は聞けないよ。' });
    if (row.sender !== req.deviceId && await isBlockedBy(req.deviceId, row.sender)) {
      return res.status(403).json({ error: 'この音声は聞けないよ。' });
    }
    res.set('Cache-Control', 'private, no-store');
    res.type(row.audio_mime || 'audio/webm').send(Buffer.from(row.audio_data));
  }));
  /* ---------- 「お話しする」通知 ----------
   * 相手一覧・グループ・ルーム・チャット画面の「お話しする」を押すと、
   * 相手（グループ・ルームは他のメンバー全員）に通知が届きます。
   * 相手が通知をタップすると、そのチャットルームがすぐ開きます（画面側）。
   * 掲示板（thread）とらんらん（相手が特定できない）は対象外。
   * ブロック関係の相手には送れず、同じ場所への連打は30秒に1回まで。 */
  app.post('/api/talk', h(async (req, res) => {
    const type = String((req.body || {}).type || ''), id = String((req.body || {}).id || '');
    if (!['pair', 'group', 'room', 'match'].includes(type)) {
      return res.status(400).json({ error: type === 'thread'
        ? '掲示板では「お話しする」は使えないよ。' : '種類がちがうよ。' });
    }
    const acc = await channelAccess(req.deviceId, type, id);
    if (!acc.ok) return res.status(403).json({ error: acc.error });
    let recipients = [], refId = null, refName = null;
    if (type === 'pair') {
      const other = await one(`SELECT * FROM ${T('profiles')} WHERE public_id = $1`, [id]);
      if (!other) return res.status(404).json({ error: '相手が見つからないよ。' });
      recipients = [other.device_id];
      refId = `pair:${req.profile.public_id}`;
    } else if (type === 'group') {
      const g = await one(`SELECT * FROM ${T('groups_tbl')} WHERE id = $1`, [Number(id) || 0]);
      const mems = await q(`SELECT device_id FROM ${T('group_members')} WHERE group_id = $1`, [Number(id) || 0]);
      recipients = mems.map((m) => m.device_id);
      refId = `group:${id}`; refName = g ? g.name : null;
    } else if (type === 'room') {
      const room = await one(`SELECT * FROM ${T('rooms')} WHERE id = $1`, [Number(id) || 0]);
      const mems = await q(`SELECT device_id FROM ${T('room_members')} WHERE room_id = $1`, [Number(id) || 0]);
      recipients = mems.map((m) => m.device_id);
      refId = `room:${id}`; refName = room ? room.code : null;
    } else if (type === 'match') {
      const m = await one(`SELECT * FROM ${T('matches')} WHERE id = $1 AND active = 1`, [Number(id) || 0]);
      if (!m) return res.status(403).json({ error: '相手が見つからないよ。' });
      recipients = [m.device_a === req.deviceId ? m.device_b : m.device_a];
      refId = `match:${id}`;
    }
    recipients = [...new Set(recipients)].filter((d) => d && d !== req.deviceId);
    if (!recipients.length) {
      return res.status(400).json({ error: '相手がまだいないよ。入ってきたら知らせられるよ。' });
    }
    /* ブロック関係の相手には知らせない（全員ブロック関係なら送れないと伝える） */
    const reachable = [];
    for (const d of recipients) {
      if (!(await mutuallyBlocked(req.deviceId, d))) reachable.push(d);
    }
    if (!reachable.length) return res.status(403).json({ error: '相手とお話しできないよ。' });
    /* 連打防止：同じ場所へは30秒に1回まで */
    const recent = await one(
      `SELECT 1 AS x FROM ${T('events')} WHERE type = 'talk' AND actor_device = $1
         AND ref_id = $2 AND created_at > $3`,
      [req.deviceId, refId, now() - 30000]);
    if (recent) {
      return res.status(429).json({ error: '少し前に知らせたよ。少し待ってから、もう一度押してね。' });
    }
    for (const d of reachable) await notify(d, 'talk', req.profile, refId, refName);
    res.json({ ok: true, notified: reachable.length });
  }));
  app.post('/api/messages/delete', h(async (req, res) => {
    const id = Number((req.body || {}).messageId);
    const row = await one(`SELECT * FROM ${T('messages')} WHERE id = $1`, [id || 0]);
    if (!row || row.sender !== req.deviceId) return res.status(403).json({ error: '自分の投稿だけ消せるよ。' });
    await q(`UPDATE ${T('messages')} SET deleted = 1, body = NULL, audio_data = NULL WHERE id = $1`, [id]);
    res.json({ ok: true });
  }));

  app.post('/api/report', h(async (req, res) => {
    const id = Number((req.body || {}).messageId);
    const row = await one(`SELECT * FROM ${T('messages')} WHERE id = $1`, [id || 0]);
    if (!row) return res.status(404).json({ error: '投稿が見つからないよ。' });
    if (row.sender === req.deviceId) return res.status(400).json({ error: '自分の投稿は通報できないよ。' });
    /* 入れない場所の投稿は通報できない（部外者が番号を当てて消してしまう防止） */
    let canSee = false;
    if (row.channel_type === 'pair') {
      canSee = String(row.channel_id).split(':').includes(req.profile.public_id);
    } else {
      canSee = (await channelAccess(req.deviceId, row.channel_type, row.channel_id)).ok;
    }
    if (!canSee) return res.status(403).json({ error: 'この投稿は通報できないよ。' });
    await q(`INSERT INTO ${T('reports')} (message_id, reporter, created_at) VALUES ($1,$2,$3)
             ON CONFLICT (message_id, reporter) DO NOTHING`, [id, req.deviceId, now()]);
    const cnt = (await one(`SELECT COUNT(*)::int AS c FROM ${T('reports')} WHERE message_id = $1`, [id])).c;
    if (cnt >= 3 && !row.hidden) await q(`UPDATE ${T('messages')} SET hidden = 1 WHERE id = $1`, [id]);
    res.json({ ok: true, count: cnt });
  }));

  app.post('/api/block', h(async (req, res) => {
    const target = await one(`SELECT * FROM ${T('profiles')} WHERE public_id = $1`, [String((req.body || {}).publicId || '')]);
    if (!target || target.device_id === req.deviceId) return res.status(400).json({ error: '相手が見つからないよ。' });
    await q(`INSERT INTO ${T('blocks')} (device_id, blocked_public, blocked_device, created_at) VALUES ($1,$2,$3,$4)
             ON CONFLICT (device_id, blocked_public) DO NOTHING`,
      [req.deviceId, target.public_id, target.device_id, now()]);
    res.json({ ok: true });
  }));
  app.get('/api/blocks', h(async (req, res) => {
    res.json({ blocks: await blocksOf(req.deviceId) });
  }));
  app.post('/api/unblock', h(async (req, res) => {
    await q(`DELETE FROM ${T('blocks')} WHERE device_id = $1 AND blocked_public = $2`,
      [req.deviceId, String((req.body || {}).publicId || '')]);
    res.json({ ok: true });
  }));

  /* ---------- りんりんルーム ---------- */
  app.post('/api/rinrin/create', h(async (req, res) => {
    if (!(await rateOk(req.deviceId, 'scan_log', 10)) || !(await rateOkIp(req, 'scan', 120))) {
      return res.status(429).json({ error: '作りすぎだよ。少し待ってからもう一度試してね。' });
    }
    const code = randomCode(), t = now();
    const row = await one(`INSERT INTO ${T('rooms')} (code, creator, created_at, expires_at) VALUES ($1,$2,$3,$4) RETURNING id`,
      [code, req.deviceId, t, t + DAY]);
    await q(`INSERT INTO ${T('room_members')} (room_id, device_id) VALUES ($1,$2)`, [row.id, req.deviceId]);
    res.json({ roomId: row.id, code });
  }));
  app.post('/api/rinrin/join', h(async (req, res) => {
    /* コードの総当たり対策：入室の試行は1分間に10回まで */
    if (!(await rateOk(req.deviceId, 'scan_log', 10)) || !(await rateOkIp(req, 'scan', 120))) {
      return res.status(429).json({ error: '試しすぎだよ。少し待ってからもう一度試してね。' });
    }
    const code = String((req.body || {}).code || '').trim().toUpperCase().slice(0, 64);
    /* 同時に2人が入って3人部屋にならないよう、ルーム行を固定してから数える */
    const client = await pool.connect();
    let room = null, joined = false, full = false;
    try {
      await client.query('BEGIN');
      const found = await client.query(`SELECT * FROM ${T('rooms')} WHERE code = $1 FOR UPDATE`, [code]);
      room = found.rows[0] || null;
      if (room && !room.closed && Number(room.expires_at) >= now()) {
        const members = (await client.query(
          `SELECT COUNT(*)::int AS c FROM ${T('room_members')} WHERE room_id = $1`, [room.id])).rows[0].c;
        const already = (await client.query(
          `SELECT 1 AS x FROM ${T('room_members')} WHERE room_id = $1 AND device_id = $2`,
          [room.id, req.deviceId])).rows.length > 0;
        if (!already && members >= 2) full = true;
        else if (!already) {
          await client.query(`INSERT INTO ${T('room_members')} (room_id, device_id) VALUES ($1,$2)`,
            [room.id, req.deviceId]);
          joined = true;
        }
      }
      await client.query('COMMIT');
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch {}
      throw e;
    } finally { client.release(); }
    if (!room || room.closed || Number(room.expires_at) < now()) return res.status(404).json({ error: 'ルームが見つからないよ。' });
    if (full) return res.status(403).json({ error: 'このルームは1対1専用だよ。もう満員だよ。' });
    if (joined) {
      const mems = await q(`SELECT device_id FROM ${T('room_members')} WHERE room_id = $1`, [room.id]);
      for (const m of mems) await notify(m.device_id, 'rinrin_join', req.profile, room.id, room.code);
    }
    res.json({ roomId: room.id, code: room.code });
  }));
  app.post('/api/rinrin/leave', h(async (req, res) => {
    const roomId = Number((req.body || {}).roomId);
    const room = await one(`SELECT * FROM ${T('rooms')} WHERE id = $1`, [roomId || 0]);
    if (!room) return res.status(404).json({ error: 'ルームが見つからないよ。' });
    if (room.creator === req.deviceId) {
      return res.status(400).json({ error: '作った人は「ルームを閉じる」を使ってね。' });
    }
    await q(`DELETE FROM ${T('room_members')} WHERE room_id = $1 AND device_id = $2`, [roomId, req.deviceId]);
    res.json({ ok: true });
  }));
  app.post('/api/rinrin/close', h(async (req, res) => {
    const roomId = Number((req.body || {}).roomId);
    const room = await one(`SELECT * FROM ${T('rooms')} WHERE id = $1`, [roomId || 0]);
    if (!room || room.creator !== req.deviceId) return res.status(403).json({ error: '作った人だけが閉じられるよ。' });
    await q(`DELETE FROM ${T('messages')} WHERE channel_type='room' AND channel_id=$1`, [String(roomId)]);
    await q(`DELETE FROM ${T('room_members')} WHERE room_id = $1`, [roomId]);
    await q(`DELETE FROM ${T('rooms')} WHERE id = $1`, [roomId]);
    res.json({ ok: true });
  }));
  app.get('/api/rinrin/mine', h(async (req, res) => {
    const rows = await q(
      `SELECT r.* FROM ${T('rooms')} r JOIN ${T('room_members')} m ON m.room_id = r.id
       WHERE m.device_id = $1 AND r.closed = 0 AND r.expires_at > $2 ORDER BY r.id DESC`, [req.deviceId, now()]);
    res.json({ rooms: rows.map((r) => ({ roomId: r.id, code: r.code, creator: r.creator === req.deviceId })) });
  }));

  /* ---------- QR交換 ---------- */
  app.get('/api/qr/mine', (req, res) => {
    res.json({ publicId: req.profile.public_id, payload: `WINNIE:${req.profile.public_id}` });
  });
  /* コード入力の補正：4桁数字だけ／名無しさん_XXXX／全角数字／前後の空白・記号でも
     匿名IDの数字部分が一致する相手を探します（2026-12-13「エラー補正」）。
     表示名に（コード：○○○○）と出すようになったため、その4桁でつながれるようにします。 */
  function extractFourDigitCode(raw) {
    const t = String(raw || '').normalize('NFKC').trim();
    /* 交換コード・招待コード等の英数字コードは対象外（数字4桁だけの形のみ補正） */
    const named = t.match(/(?:名無しさん[_\- ]?|コード\s*[:：]?\s*)(\d{4})(?!\d)/);
    if (named) return named[1];
    const m = t.match(/^[^0-9A-Za-z]*(\d{4})[^0-9A-Za-z]*$/);
    return m ? m[1] : null;
  }
  async function findByFourDigitCode(digits) {
    const anon = `名無しさん_${digits}`;
    /* anon_id は一意。るんるん固定ID（runrun_id）が同じ数字の別人がいる場合は候補に入れ、
       最近活動した人を優先します（活動＝直近の書き込み、無ければ登録の新しい順）。 */
    const rows = await q(
      `SELECT * FROM ${T('profiles')} WHERE anon_id = $1 OR runrun_id = $1`, [anon]);
    if (!rows.length) return null;
    for (const r of rows) {
      const m = await one(`SELECT MAX(created_at) AS last_active FROM ${T('messages')} WHERE sender = $1`, [r.device_id]);
      r.last_active = (m && m.last_active) || 0;
    }
    rows.sort((a, b) =>
      (Number(b.last_active) - Number(a.last_active)) ||
      ((b.anon_id === anon) - (a.anon_id === anon)) ||
      (Number(b.created_at) - Number(a.created_at)));
    return rows[0];
  }
  app.post('/api/qr/scan', h(async (req, res) => {
    /* 4桁コードの総当たり対策：読み取り試行は1分間に10回まで（送信制限とは別枠） */
    if (!(await rateOk(req.deviceId, 'scan_log', 10)) || !(await rateOkIp(req, 'scan', 120))) {
      return res.status(429).json({ error: '試しすぎだよ。少し待ってからもう一度試してね。' });
    }
    let payload = String((req.body || {}).payload || '').trim().slice(0, 300);
    if (payload.startsWith('WINNIE:')) payload = payload.slice('WINNIE:'.length).trim();
    let target = payload
      ? await one(`SELECT * FROM ${T('profiles')} WHERE public_id = $1`, [payload])
      : null;
    if (!target) {
      const digits = extractFourDigitCode(payload);
      if (digits) target = await findByFourDigitCode(digits);
    }
    if (!target) return res.status(404).json({ error: '相手が見つからなかったよ。コードを確かめてね。' });
    if (target.device_id === req.deviceId) {
      return res.status(400).json({ error: '自分のコードだよ。相手のコードを入れてね。' });
    }
    if (await mutuallyBlocked(req.deviceId, target.device_id)) return res.status(403).json({ error: '相手と交換できないよ。' });
    const partner = { publicId: target.public_id, label: target.display_name || target.anon_id };
    /* preview のときは相手の確認だけ（交換はまだ成立させない）。選択画面を出す前の検証用。 */
    if ((req.body || {}).preview) {
      return res.json({ ok: true, preview: true, established: await pairEstablished(req.deviceId, target.device_id), partner });
    }
    /* コードが一致したらチャット可能（2026-12-13 ユーザー指示。双方向スキャン待ちより優先） */
    const wasEstablished = await pairEstablished(req.deviceId, target.device_id);
    await q(`INSERT INTO ${T('qr_scans')} (scanner, target_public, created_at) VALUES ($1,$2,$3)
             ON CONFLICT (scanner, target_public) DO NOTHING`, [req.deviceId, target.public_id, now()]);
    await q(`INSERT INTO ${T('qr_scans')} (scanner, target_public, created_at) VALUES ($1,$2,$3)
             ON CONFLICT (scanner, target_public) DO NOTHING`, [target.device_id, req.profile.public_id, now()]);
    /* 受け取った側の画面をすぐチャットに切り替えるため、選んだルームも知らせる
       （2026-12-13 ユーザー指示「受け取った側の画面が直ぐにチャットにならない」）。
       ろんろん選択＝そのまま1対1チャット開始。れんれん選択＝招待した時に
       group_invite で知らせるので、ここでは知らせない（間違ってろんろんを開かない）。
       選択が無い旧来の読み取りは、成立した時だけ従来どおり知らせる。 */
    const choice = String((req.body || {}).choice || '');
    if (choice === 'ronron' || choice === 'renren') {
      /* れんれん選択でも、受け取った側の画面をすぐれんれんへ切り替えるため知らせる。
         グループ招待が届いたら group_invite でグループのチャットへ切り替わる。 */
      await notify(target.device_id, 'exchange', req.profile, req.profile.public_id, choice);
    } else if (!wasEstablished) {
      await notify(target.device_id, 'exchange', req.profile, req.profile.public_id, null);
    }
    res.json({
      ok: true,
      established: await pairEstablished(req.deviceId, target.device_id),
      partner,
    });
  }));
  app.get('/api/pairs', h(async (req, res) => {
    const rows = await q(`SELECT target_public FROM ${T('qr_scans')} WHERE scanner = $1 ORDER BY created_at DESC`, [req.deviceId]);
    const out = [];
    for (const r of rows) {
      const p = await one(`SELECT * FROM ${T('profiles')} WHERE public_id = $1`, [r.target_public]);
      if (p && (await pairEstablished(req.deviceId, p.device_id)) && !(await mutuallyBlocked(req.deviceId, p.device_id))) {
        out.push({ publicId: p.public_id, label: p.display_name || p.anon_id, hasIcon: !!p.icon_data });
      }
    }
    res.json({ pairs: out });
  }));

  /* ---------- れんれんルーム ---------- */
  /* コードが一致したら入室してチャットできます（2026-12-13 ユーザー指示） */
  async function ensureGroupCode(g) {
    if (g.join_code) return g.join_code;
    for (let i = 0; i < 20; i++) {
      const code = randomCode();
      try {
        const rows = await q(
          `UPDATE ${T('groups_tbl')} SET join_code = $1 WHERE id = $2 AND join_code IS NULL RETURNING join_code`,
          [code, g.id]);
        if (rows.length) return rows[0].join_code;
        const cur = await one(`SELECT join_code FROM ${T('groups_tbl')} WHERE id = $1`, [g.id]);
        if (cur && cur.join_code) return cur.join_code;
      } catch (e) { if (e.code !== '23505') throw e; }
    }
    return null;
  }
  app.post('/api/groups/create', h(async (req, res) => {
    if (!(await rateOk(req.deviceId, 'scan_log', 10)) || !(await rateOkIp(req, 'scan', 120))) {
      return res.status(429).json({ error: '作りすぎだよ。少し待ってからもう一度試してね。' });
    }
    const name = cleanText((req.body || {}).name);
    if (!name || name.length > 40) return res.status(400).json({ error: 'グループ名は40文字までにしてね。' });
    let row = null, code = null;
    for (let i = 0; i < 20 && !row; i++) {
      code = randomCode();
      try {
        row = await one(`INSERT INTO ${T('groups_tbl')} (name, creator, created_at, join_code) VALUES ($1,$2,$3,$4) RETURNING id`,
          [name, req.deviceId, now(), code]);
      } catch (e) { if (e.code !== '23505') throw e; }
    }
    if (!row) return res.status(500).json({ error: 'グループを作れなかったよ。もう一度試してね。' });
    await q(`INSERT INTO ${T('group_members')} (group_id, device_id) VALUES ($1,$2)`, [row.id, req.deviceId]);
    res.json({ groupId: row.id, name, code });
  }));
  app.post('/api/groups/join', h(async (req, res) => {
    /* コードの総当たり対策：入室の試行は1分間に10回まで */
    if (!(await rateOk(req.deviceId, 'scan_log', 10)) || !(await rateOkIp(req, 'scan', 120))) {
      return res.status(429).json({ error: '試しすぎだよ。少し待ってからもう一度試してね。' });
    }
    const code = String((req.body || {}).code || '').trim().toUpperCase().slice(0, 64);
    if (!code) return res.status(400).json({ error: 'コードを入れてね。' });
    const g = await one(`SELECT * FROM ${T('groups_tbl')} WHERE join_code = $1`, [code]);
    if (!g) return res.status(404).json({ error: 'コードが合うグループがないよ。コードを確かめてね。' });
    /* ブロック関係にあるメンバーがいるグループにはコードでも入れない */
    const blockedWithMember = await one(
      `SELECT 1 AS x FROM ${T('group_members')} gm
       JOIN ${T('profiles')} p ON p.device_id = gm.device_id
       LEFT JOIN ${T('blocks')} b1 ON b1.device_id = $2 AND b1.blocked_public = p.public_id
       LEFT JOIN ${T('blocks')} b2 ON b2.device_id = gm.device_id AND b2.blocked_device = $2
       WHERE gm.group_id = $1 AND gm.device_id <> $2 AND (b1.device_id IS NOT NULL OR b2.device_id IS NOT NULL)
       LIMIT 1`, [g.id, req.deviceId]);
    if (blockedWithMember) return res.status(403).json({ error: 'このグループには入れないよ。' });
    const alreadyMember = await one(`SELECT 1 AS x FROM ${T('group_members')} WHERE group_id = $1 AND device_id = $2`, [g.id, req.deviceId]);
    await q(`INSERT INTO ${T('group_members')} (group_id, device_id) VALUES ($1,$2)
             ON CONFLICT (group_id, device_id) DO NOTHING`, [g.id, req.deviceId]);
    if (!alreadyMember) {
      const mems = await q(`SELECT device_id FROM ${T('group_members')} WHERE group_id = $1`, [g.id]);
      for (const m of mems) await notify(m.device_id, 'group_join', req.profile, g.id, g.name);
    }
    res.json({ ok: true, groupId: g.id, name: g.name, code: g.join_code });
  }));
  app.post('/api/groups/leave', h(async (req, res) => {
    const gid = Number((req.body || {}).groupId);
    await q(`DELETE FROM ${T('group_members')} WHERE group_id = $1 AND device_id = $2`, [gid || 0, req.deviceId]);
    res.json({ ok: true });
  }));
  app.post('/api/groups/invite', h(async (req, res) => {
    const gid = Number((req.body || {}).groupId);
    const mem = await one(`SELECT 1 AS x FROM ${T('group_members')} WHERE group_id = $1 AND device_id = $2`, [gid || 0, req.deviceId]);
    if (!mem) return res.status(403).json({ error: 'グループのメンバーだけが招待できるよ。' });
    const target = await one(`SELECT * FROM ${T('profiles')} WHERE public_id = $1`, [String((req.body || {}).publicId || '')]);
    if (!target) return res.status(404).json({ error: '相手が見つからないよ。' });
    if (!(await pairEstablished(req.deviceId, target.device_id))) {
      return res.status(403).json({ error: 'コードが合った人だけを招待できるよ。' });
    }
    if (await mutuallyBlocked(req.deviceId, target.device_id)) return res.status(403).json({ error: '相手を招待できないよ。' });
    await q(`INSERT INTO ${T('group_members')} (group_id, device_id) VALUES ($1,$2)
             ON CONFLICT (group_id, device_id) DO NOTHING`, [gid, target.device_id]);
    /* 招待は意図した操作なので、既にメンバーでも知らせる。
       受け取った側はそのままグループのチャット画面へ切り替わる。 */
    const g = await one(`SELECT * FROM ${T('groups_tbl')} WHERE id = $1`, [gid]);
    await notify(target.device_id, 'group_invite', req.profile, gid, g ? g.name : null);
    res.json({ ok: true });
  }));
  app.get('/api/groups/mine', h(async (req, res) => {
    const rows = await q(
      `SELECT g.* FROM ${T('groups_tbl')} g JOIN ${T('group_members')} m ON m.group_id = g.id
       WHERE m.device_id = $1 ORDER BY g.id DESC`, [req.deviceId]);
    const groups = [];
    for (const g of rows) {
      groups.push({
        groupId: g.id, name: g.name, code: await ensureGroupCode(g),
        memberCount: (await one(`SELECT COUNT(*)::int AS c FROM ${T('group_members')} WHERE group_id = $1`, [g.id])).c,
      });
    }
    res.json({ groups });
  }));

  /* ---------- るんるんルーム ---------- */
  async function runrunFixedId(deviceId) {
    const p = await getProfile(deviceId);
    if (!p.runrun_id) {
      for (let i = 0; i < 20; i++) {
        try {
          await q(`UPDATE ${T('profiles')} SET runrun_id = $1 WHERE device_id = $2`, [await randomAnonId(), deviceId]);
          forgetProfile(deviceId);
          break;
        } catch (e) { if (e.code !== '23505') throw e; }
      }
    }
    return (await getProfile(deviceId)).runrun_id;
  }
  /* 全ルームの利用履歴から「話したことのある相手」を集める。
     るんるん(matches/match_history)・りんりん(room_members)・れんれん(group_members)
     ・ろんろん(qr_scans)・らんらん/名無しさん(同じ場所への書き込み) が対象。
     1対1の履歴を重く、掲示板等での同席を軽く扱い、最近の相手を優先する。 */
  async function historyPartners(deviceId) {
    const map = new Map();
    const add = (other, lastAt, weight) => {
      if (!other || other === deviceId) return;
      const cur = map.get(other) || { lastAt: 0, weight: 0 };
      cur.lastAt = Math.max(cur.lastAt, Number(lastAt) || 0);
      cur.weight = Math.max(cur.weight, weight);
      map.set(other, cur);
    };
    for (const r of await q(
      `SELECT device_a, device_b, created_at FROM ${T('matches')} WHERE device_a = $1 OR device_b = $1`, [deviceId]))
      add(r.device_a === deviceId ? r.device_b : r.device_a, r.created_at, 4);
    for (const r of await q(
      `SELECT device_low, device_high, last_at FROM ${T('match_history')} WHERE device_low = $1 OR device_high = $1`, [deviceId]))
      add(r.device_low === deviceId ? r.device_high : r.device_low, r.last_at, 4);
    for (const r of await q(
      `SELECT rm2.device_id AS other, MAX(rm.created_at) AS last_at FROM ${T('room_members')} rm1
       JOIN ${T('room_members')} rm2 ON rm2.room_id = rm1.room_id AND rm2.device_id <> rm1.device_id
       JOIN ${T('rooms')} rm ON rm.id = rm1.room_id
       WHERE rm1.device_id = $1 GROUP BY rm2.device_id`, [deviceId]))
      add(r.other, r.last_at, 4);
    for (const r of await q(
      `SELECT gm2.device_id AS other, MAX(g.created_at) AS last_at FROM ${T('group_members')} gm1
       JOIN ${T('group_members')} gm2 ON gm2.group_id = gm1.group_id AND gm2.device_id <> gm1.device_id
       JOIN ${T('groups_tbl')} g ON g.id = gm1.group_id
       WHERE gm1.device_id = $1 GROUP BY gm2.device_id`, [deviceId]))
      add(r.other, r.last_at, 3);
    for (const r of await q(
      `SELECT p.device_id AS other, MAX(qs.created_at) AS last_at FROM ${T('qr_scans')} qs
       JOIN ${T('profiles')} p ON p.public_id = qs.target_public
       WHERE qs.scanner = $1 GROUP BY p.device_id`, [deviceId]))
      add(r.other, r.last_at, 4);
    for (const r of await q(
      `SELECT qs.scanner AS other, MAX(qs.created_at) AS last_at FROM ${T('qr_scans')} qs
       JOIN ${T('profiles')} p ON p.public_id = qs.target_public
       WHERE p.device_id = $1 GROUP BY qs.scanner`, [deviceId]))
      add(r.other, r.last_at, 4);
    for (const r of await q(
      `SELECT m2.sender AS other, MAX(m2.created_at) AS last_at FROM ${T('messages')} m1
       JOIN ${T('messages')} m2 ON m2.channel_type = m1.channel_type AND m2.channel_id = m1.channel_id
         AND m2.sender <> m1.sender AND m2.deleted = 0
       WHERE m1.sender = $1 AND m1.deleted = 0
         AND m1.channel_type IN ('ranran','thread','group','room','pair')
       GROUP BY m2.sender`, [deviceId]))
      add(r.other, r.last_at, 2);
    return map;
  }
  async function recordMatchHistory(a, b) {
    const [low, high] = a < b ? [a, b] : [b, a];
    await q(`INSERT INTO ${T('match_history')} (device_low, device_high, last_at, times) VALUES ($1,$2,$3,1)
             ON CONFLICT (device_low, device_high)
             DO UPDATE SET last_at = EXCLUDED.last_at, times = ${T('match_history')}.times + 1`,
      [low, high, now()]);
  }
  async function partnerFixedId(deviceId) {
    const p = await getProfile(deviceId);
    return p ? (p.runrun_id || p.anon_id) : null;
  }
  app.get('/api/runrun/history', h(async (req, res) => {
    const hist = await historyPartners(req.deviceId);
    const waiting = new Set((await q(`SELECT device_id FROM ${T('match_queue')}`)).map((r) => r.device_id));
    const out = [];
    for (const [other, info] of [...hist.entries()].sort((x, y) => y[1].weight - x[1].weight || y[1].lastAt - x[1].lastAt)) {
      if (await mutuallyBlocked(req.deviceId, other)) continue;
      out.push({ fixedId: await partnerFixedId(other), lastAt: info.lastAt, waiting: waiting.has(other) });
      if (out.length >= 20) break;
    }
    res.json({ history: out });
  }));
  app.post('/api/runrun/history/clear', h(async (req, res) => {
    await q(`DELETE FROM ${T('match_history')} WHERE device_low = $1 OR device_high = $1`, [req.deviceId]);
    res.json({ ok: true });
  }));
  app.post('/api/runrun/start', h(async (req, res) => {
    const fixed = await runrunFixedId(req.deviceId);
    const body = req.body || {};
    const resolveFixed = async (fid) => {
      if (!fid) return null;
      const p = await one(`SELECT device_id FROM ${T('profiles')} WHERE runrun_id = $1 OR anon_id = $1`, [String(fid)]);
      return p ? p.device_id : null;
    };
    const preferDevice = await resolveFixed(body.preferId);
    const excludeDevice = await resolveFixed(body.excludeId);
    const active = await one(
      `SELECT * FROM ${T('matches')} WHERE active = 1 AND (device_a = $1 OR device_b = $1) ORDER BY id DESC`, [req.deviceId]);
    if (active) {
      const other = active.device_a === req.deviceId ? active.device_b : active.device_a;
      return res.json({ status: 'matched', matchId: active.id, fixedId: fixed, partnerId: await partnerFixedId(other) });
    }
    const hist = await historyPartners(req.deviceId);
    /* 画面を閉じた人の待ち行列（90秒以上更新なし）は相手にしない */
    await q(`DELETE FROM ${T('match_queue')} WHERE created_at < $1`, [now() - 90000]);
    const waiting = await q(`SELECT * FROM ${T('match_queue')} WHERE device_id <> $1 ORDER BY created_at ASC`, [req.deviceId]);
    const rank = (w) => {
      if (preferDevice && w.device_id === preferDevice) return 0;
      if (w.prefer_device === req.deviceId) return 1;
      const info = hist.get(w.device_id);
      if (info) return 2 + (4 - info.weight);
      return 10;
    };
    waiting.sort((x, y) =>
      rank(x) - rank(y) ||
      ((hist.get(y.device_id)?.lastAt || 0) - (hist.get(x.device_id)?.lastAt || 0)) ||
      Number(x.created_at) - Number(y.created_at));
    for (const w of waiting) {
      if (excludeDevice && w.device_id === excludeDevice) continue;
      if (w.exclude_device === req.deviceId) continue;
      if (await mutuallyBlocked(req.deviceId, w.device_id)) continue;
      const taken = await q(`DELETE FROM ${T('match_queue')} WHERE device_id = $1 RETURNING device_id`, [w.device_id]);
      if (!taken.length) continue;
      await q(`DELETE FROM ${T('match_queue')} WHERE device_id = $1`, [req.deviceId]);
      const row = await one(`INSERT INTO ${T('matches')} (device_a, device_b, active, created_at) VALUES ($1,$2,1,$3) RETURNING id`,
        [w.device_id, req.deviceId, now()]);
      await recordMatchHistory(w.device_id, req.deviceId);
      return res.json({
        status: 'matched', matchId: row.id, fixedId: fixed,
        partnerId: await partnerFixedId(w.device_id), fromHistory: hist.has(w.device_id),
      });
    }
    await q(`INSERT INTO ${T('match_queue')} (device_id, created_at, prefer_device, exclude_device) VALUES ($1,$2,$3,$4)
             ON CONFLICT (device_id) DO UPDATE SET
               created_at = EXCLUDED.created_at,
               prefer_device = COALESCE(EXCLUDED.prefer_device, ${T('match_queue')}.prefer_device),
               exclude_device = COALESCE(EXCLUDED.exclude_device, ${T('match_queue')}.exclude_device)`,
      [req.deviceId, now(), preferDevice, excludeDevice]);
    res.json({ status: 'waiting', fixedId: fixed });
  }));
  async function endMatch(deviceId) {
    const m = await one(
      `SELECT * FROM ${T('matches')} WHERE active = 1 AND (device_a = $1 OR device_b = $1) ORDER BY id DESC`, [deviceId]);
    if (m) {
      await q(`UPDATE ${T('matches')} SET active = 0 WHERE id = $1`, [m.id]);
      await q(`DELETE FROM ${T('messages')} WHERE channel_type='match' AND channel_id=$1`, [String(m.id)]);
    }
    await q(`DELETE FROM ${T('match_queue')} WHERE device_id = $1`, [deviceId]);
  }
  app.post('/api/runrun/end', h(async (req, res) => { await endMatch(req.deviceId); res.json({ ok: true }); }));
  app.post('/api/runrun/next', h(async (req, res) => { await endMatch(req.deviceId); res.json({ ok: true }); }));

  /* ---------- らんらんルーム（SNSログイン。現状は試作のまま：公式OAuth未接続） ---------- */
  const PROVIDERS = ['Google', 'X', 'Apple', 'LINE', 'Instagram', 'Threads'];
  app.post('/api/ranran/login', h(async (req, res) => {
    const provider = String((req.body || {}).provider || '');
    const externalId = String((req.body || {}).externalId || '').trim();
    if (!PROVIDERS.includes(provider)) return res.status(400).json({ error: 'ログイン方法を選んでね。' });
    if (!externalId || externalId.length > 200) return res.status(400).json({ error: 'IDを入れてね。' });
    await q(`INSERT INTO ${T('sns_accounts')} (device_id, provider, ext_hash, created_at) VALUES ($1,$2,$3,$4)
             ON CONFLICT (device_id) DO UPDATE SET provider = EXCLUDED.provider, ext_hash = EXCLUDED.ext_hash`,
      [req.deviceId, provider, sha256(`${provider}:${externalId}`), now()]);
    res.json({ ok: true, provider });
  }));
  app.get('/api/ranran/status', h(async (req, res) => {
    const acc = await one(`SELECT * FROM ${T('sns_accounts')} WHERE device_id = $1`, [req.deviceId]);
    res.json({ loggedIn: !!acc, provider: acc ? acc.provider : null });
  }));
  app.post('/api/ranran/logout', h(async (req, res) => {
    await q(`DELETE FROM ${T('sns_accounts')} WHERE device_id = $1`, [req.deviceId]);
    res.json({ ok: true });
  }));

  /* ---------- 名無しさんルーム ---------- */
  const CATEGORIES = ['雑談', '質問', '趣味', '地域', 'その他'];
  app.get('/api/board/categories', (req, res) => res.json({ categories: CATEGORIES }));
  app.get('/api/board/threads', h(async (req, res) => {
    const cat = String(req.query.category || ''), query = String(req.query.q || '').trim();
    let rows = await q(`SELECT * FROM ${T('board_threads')} WHERE expires_at > $1 ORDER BY id DESC LIMIT 200`, [now()]);
    if (cat) rows = rows.filter((r) => r.category === cat);
    if (query) rows = rows.filter((r) => r.title.includes(query));
    const threads = [];
    for (const r of rows) {
      threads.push({
        id: r.id, category: r.category, title: r.title, label: r.creator_label, createdAt: Number(r.created_at),
        replyCount: (await one(
          `SELECT COUNT(*)::int AS c FROM ${T('messages')} WHERE channel_type='thread' AND channel_id=$1 AND deleted = 0 AND hidden = 0`,
          [String(r.id)])).c,
      });
    }
    res.json({ threads });
  }));
  app.post('/api/board/threads', h(async (req, res) => {
    const category = String((req.body || {}).category || '');
    const title = cleanText((req.body || {}).title);
    if (!CATEGORIES.includes(category)) return res.status(400).json({ error: '種類を選んでね。' });
    if (!title || title.length > 100) return res.status(400).json({ error: 'タイトルは100文字までにしてね。' });
    if (!(await rateOk(req.deviceId))) return res.status(429).json({ error: '送りすぎだよ。少し待ってから送ってね。' });
    const t = now();
    const row = await one(
      `INSERT INTO ${T('board_threads')} (category, title, creator, creator_label, created_at, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [category, title, req.deviceId, req.profile.display_name || req.profile.anon_id, t, t + 7 * DAY]);
    res.json({ threadId: row.id });
  }));

  /* ---------- 管理者用（ADMIN_PASSWORD 設定時のみ） ---------- */
  const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
  const adminEnabled = () => ADMIN_PASSWORD.length > 0;
  function adminToken(req) {
    const m = (req.header('cookie') || '').match(/(?:^|;\s*)winnie_admin=([0-9a-f]{64})/);
    return m ? m[1] : null;
  }
  async function isAdmin(req) {
    if (!adminEnabled()) return false;
    const token = adminToken(req);
    if (!token) return false;
    const row = await one(`SELECT token_hash, expires_at FROM ${T('admin_sessions')} WHERE token_hash = $1`, [sha256(token)]);
    return !!(row && Number(row.expires_at) > now());
  }
  function adminOriginOk(req) {
    const origin = req.header('origin');
    if (origin) {
      try { return new URL(origin).host === req.header('host'); } catch { return false; }
    }
    const site = req.header('sec-fetch-site');
    return !site || site === 'same-origin' || site === 'none';
  }
  const ADMIN_CSS = 'body{font-family:sans-serif;background:#111;color:#eee;padding:16px;max-width:760px;margin:0 auto}' +
    'input,button{font-size:16px;padding:8px 12px;margin:4px 0}' +
    '.item{border:1px solid #555;border-radius:8px;padding:10px;margin:10px 0}' +
    '.meta{font-size:13px;color:#bbb}.body{white-space:pre-wrap;word-break:break-word;margin:6px 0}' +
    '.tag{display:inline-block;border:1px solid #888;border-radius:999px;font-size:12px;padding:1px 8px;margin-right:6px}';
  function adminLoginHtml(error) {
    return '<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8">' +
      '<meta name="viewport" content="width=device-width, initial-scale=1">' +
      '<title>Winnie. 管理者ログイン</title><link rel="stylesheet" href="/admin-style.css"></head><body>' +
      '<h1>Winnie. 管理者ログイン</h1>' + (error ? '<p>' + error + '</p>' : '') +
      '<form method="POST" action="/admin/login"><p>パスワードを入れてね。</p>' +
      '<input type="password" name="password" autocomplete="current-password">' +
      '<button type="submit">ログイン</button></form></body></html>';
  }
  const ADMIN_PAGE_HTML = '<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>Winnie. 通報の確認</title><link rel="stylesheet" href="/admin-style.css"></head><body>' +
    '<h1>通報された投稿の確認</h1>' +
    '<p>通報が集まった投稿と、自動で表示を止めた投稿の一覧だよ。「戻す」を押すと表示に戻るよ（通報の記録も消えるよ）。「消す」を押すと投稿を消すよ。</p>' +
    '<form method="POST" action="/admin/logout"><button type="submit">ログアウト</button></form>' +
    '<div id="list">読み込んでるよ…</div><script src="/admin-app.js"></' + 'script></body></html>';
  const ADMIN_JS =
    'function el(tag, cls, text){ var e=document.createElement(tag); if(cls) e.className=cls; if(text!=null) e.textContent=text; return e; }' +
    'async function call(path, id){ var r=await fetch(path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({messageId:id})}); if(!r.ok){ alert("うまくいかなかったよ。"); return; } load(); }' +
    'async function load(){ var r=await fetch("/admin/api/reports");' +
    ' if(!r.ok){ document.getElementById("list").textContent="読み込めなかったよ。"; return; }' +
    ' var data=await r.json(); var box=document.getElementById("list"); box.innerHTML="";' +
    ' if(!data.messages.length){ box.textContent="通報された投稿はないよ。"; return; }' +
    ' data.messages.forEach(function(m){ var d=el("div","item"); var meta=el("div","meta");' +
    '  meta.appendChild(el("span","tag","通報 " + m.reportCount + " 人"));' +
    '  if(m.hidden) meta.appendChild(el("span","tag","表示を止めてるよ"));' +
    '  if(m.deleted) meta.appendChild(el("span","tag","削除済み"));' +
    '  meta.appendChild(document.createTextNode(m.senderLabel + " ・ " + m.channelType + " ・ " + new Date(m.createdAt).toLocaleString("ja-JP")));' +
    '  d.appendChild(meta); d.appendChild(el("div","body", m.body == null ? "（本文は残ってないよ）" : m.body));' +
    '  var restore=document.createElement("button"); restore.textContent="戻す";' +
    '  restore.addEventListener("click", function(){ if(confirm("この投稿を表示に戻す？")) call("/admin/api/restore", m.id); });' +
    '  var del=document.createElement("button"); del.textContent="消す";' +
    '  del.addEventListener("click", function(){ if(confirm("この投稿を消す？")) call("/admin/api/delete", m.id); });' +
    '  d.appendChild(restore); d.appendChild(del); box.appendChild(d); }); } load();';
  app.get('/admin-style.css', (req, res) => {
    if (!adminEnabled()) return res.status(404).end();
    res.type('css').send(ADMIN_CSS);
  });
  app.get('/admin-app.js', (req, res) => {
    if (!adminEnabled()) return res.status(404).end();
    res.type('js').send(ADMIN_JS);
  });
  app.get('/admin', h(async (req, res) => {
    if (!adminEnabled()) return res.status(404).end();
    if (!(await isAdmin(req))) return res.type('html').send(adminLoginHtml(''));
    return res.type('html').send(ADMIN_PAGE_HTML);
  }));
  const ADMIN_MAX_FAILS = 5, ADMIN_LOCK_MS = 15 * 60 * 1000;
  async function adminLoginLocked(ip) {
    const row = await one(`SELECT * FROM ${T('admin_login_fails')} WHERE ip = $1`, [ip]);
    return !!(row && Number(row.locked_until) > now());
  }
  async function adminLoginFailed(ip) {
    const row = await one(`SELECT * FROM ${T('admin_login_fails')} WHERE ip = $1`, [ip]);
    const fails = (row ? row.fails : 0) + 1;
    const lockedUntil = fails >= ADMIN_MAX_FAILS ? now() + ADMIN_LOCK_MS : 0;
    await q(`INSERT INTO ${T('admin_login_fails')} (ip, fails, locked_until) VALUES ($1,$2,$3)
             ON CONFLICT (ip) DO UPDATE SET fails = EXCLUDED.fails, locked_until = EXCLUDED.locked_until`,
      [ip, fails >= ADMIN_MAX_FAILS ? 0 : fails, lockedUntil]);
  }
  function adminCookieAttrs(req, maxAge) {
    let s = `; HttpOnly; Path=/admin; SameSite=Strict; Max-Age=${maxAge}`;
    if (isSecureReq(req)) s += '; Secure';
    return s;
  }
  app.post('/admin/login', express.urlencoded({ extended: false }), h(async (req, res) => {
    if (!adminEnabled()) return res.status(404).end();
    if (!adminOriginOk(req)) return res.status(403).type('html').send(adminLoginHtml('この操作はできないよ。'));
    const ip = req.ip || '';
    if (await adminLoginLocked(ip)) {
      return res.status(429).type('html').send(adminLoginHtml('ログインの失敗が続いたから、しばらくログインできないよ。15分くらい待ってから試してね。'));
    }
    const pw = req.body && typeof req.body.password === 'string' ? req.body.password : '';
    const a = Buffer.from(sha256(pw), 'hex'), b = Buffer.from(sha256(ADMIN_PASSWORD), 'hex');
    if (!crypto.timingSafeEqual(a, b)) {
      await adminLoginFailed(ip);
      return res.status(401).type('html').send(adminLoginHtml('パスワードがちがうよ。'));
    }
    await q(`DELETE FROM ${T('admin_login_fails')} WHERE ip = $1`, [ip]);
    const sessionToken = crypto.randomBytes(32).toString('hex');
    await q(`INSERT INTO ${T('admin_sessions')} (token_hash, expires_at) VALUES ($1,$2)`,
      [sha256(sessionToken), now() + 7 * 24 * 60 * 60 * 1000]);
    res.set('Set-Cookie', `winnie_admin=${sessionToken}${adminCookieAttrs(req, 7 * 24 * 60 * 60)}`);
    res.redirect('/admin');
  }));
  app.post('/admin/logout', h(async (req, res) => {
    if (!adminEnabled()) return res.status(404).end();
    if (!adminOriginOk(req)) return res.status(403).end();
    const token = adminToken(req);
    if (token) await q(`DELETE FROM ${T('admin_sessions')} WHERE token_hash = $1`, [sha256(token)]);
    res.set('Set-Cookie', `winnie_admin=${adminCookieAttrs(req, 0)}`);
    res.redirect('/admin');
  }));
  app.get('/admin/api/reports', h(async (req, res) => {
    if (!adminEnabled()) return res.status(404).json({ error: 'この機能は使えないよ。' });
    if (!(await isAdmin(req))) return res.status(401).json({ error: 'ログインが必要だよ。' });
    const counts = await q(
      `SELECT message_id, COUNT(*)::int AS c FROM ${T('reports')} GROUP BY message_id`);
    const countById = new Map(counts.map((r) => [r.message_id, r.c]));
    const ids = [...countById.keys()];
    let rows = [];
    if (ids.length) {
      rows = await q(
        `SELECT id, channel_type, channel_id, sender_label, sender_public,
                body, created_at, hidden, deleted
         FROM ${T('messages')} WHERE id IN (${ids.map((_, i) => `$${i + 1}`).join(',')})`, ids);
      rows = rows.map((m) => ({ ...m, report_count: countById.get(m.id) || 0 }))
        .sort((a, b) => b.report_count - a.report_count || b.id - a.id)
        .slice(0, 200);
    }
    res.json({
      messages: rows.map((m) => ({
        id: m.id, channelType: m.channel_type, channelId: m.channel_id,
        senderLabel: m.sender_label, senderPublic: m.sender_public,
        body: m.deleted ? null : m.body, createdAt: Number(m.created_at),
        hidden: !!m.hidden, deleted: !!m.deleted, reportCount: m.report_count,
      })),
    });
  }));
  app.post('/admin/api/restore', h(async (req, res) => {
    if (!adminOriginOk(req)) return res.status(403).json({ error: 'この操作はできないよ。' });
    if (!adminEnabled()) return res.status(404).json({ error: 'この機能は使えないよ。' });
    if (!(await isAdmin(req))) return res.status(401).json({ error: 'ログインが必要だよ。' });
    const id = Number((req.body || {}).messageId);
    if (!(await one(`SELECT * FROM ${T('messages')} WHERE id = $1`, [id || 0]))) {
      return res.status(404).json({ error: '投稿が見つからないよ。' });
    }
    await q(`UPDATE ${T('messages')} SET hidden = 0 WHERE id = $1`, [id]);
    await q(`DELETE FROM ${T('reports')} WHERE message_id = $1`, [id]);
    res.json({ ok: true });
  }));
  app.post('/admin/api/delete', h(async (req, res) => {
    if (!adminOriginOk(req)) return res.status(403).json({ error: 'この操作はできないよ。' });
    if (!adminEnabled()) return res.status(404).json({ error: 'この機能は使えないよ。' });
    if (!(await isAdmin(req))) return res.status(401).json({ error: 'ログインが必要だよ。' });
    const id = Number((req.body || {}).messageId);
    if (!(await one(`SELECT * FROM ${T('messages')} WHERE id = $1`, [id || 0]))) {
      return res.status(404).json({ error: '投稿が見つからないよ。' });
    }
    await q(`UPDATE ${T('messages')} SET deleted = 1, body = NULL WHERE id = $1`, [id]);
    await q(`DELETE FROM ${T('reports')} WHERE message_id = $1`, [id]);
    res.json({ ok: true });
  }));

  /* 知らないAPIはHTMLではなくJSONで返す（画面側が正しく案内できるように） */
  app.use('/api', (req, res) => res.status(404).json({ error: '見つからなかったよ。' }));

  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: '送られた内容を読み取れなかったよ。' });
    }
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({ error: '内容が大きすぎるよ。小さくして試してね。' });
    }
    console.error(err);
    res.status(500).json({ error: 'うまくいかなかったよ。少し待ってから試してね。' });
  });

  return { app, initSchema, cleanup };
}

async function main() {
  const { Pool, types } = require('pg');
  types.setTypeParser(20, (v) => parseInt(v, 10)); // BIGINT を数値で受け取る
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL が設定されていません。Neon の接続文字列を設定してください。');
    process.exit(1);
  }
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.PGSSL === 'disable' ? false : { rejectUnauthorized: process.env.PGSSL !== 'insecure' },
    max: 10,
    keepAlive: true,
    idleTimeoutMillis: 60000,
  });
  const { app, initSchema, cleanup } = createApp(pool);
  await initSchema();
  await cleanup().catch((e) => console.error('cleanup:', e.message));
  setInterval(() => cleanup().catch((e) => console.error('cleanup:', e.message)), 60 * 60 * 1000);
  app.listen(PORT, () => console.log(`Winnie. を起動しました: http://localhost:${PORT}`));
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
module.exports = { createApp, SCHEMA };
