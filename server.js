// 당근마켓 클론 서버 (Node.js + PostgreSQL, 회원가입/로그인 포함)
// 실행: DATABASE_URL=... node server.js
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { init } = require('./schema');
const { createMailer, consoleMailer } = require('./mailer');
const { demoReply } = require('./autoreply');
const { attachWebSocket } = require('./ws-lite');

const scrypt = promisify(crypto.scrypt);
const PUBLIC_DIR = path.join(__dirname, 'public');
const IS_PROD = process.env.NODE_ENV === 'production';

const CATEGORIES = ['디지털기기', '생활가전', '가구/인테리어', '생활/주방', '유아동', '의류', '잡화', '스포츠/레저', '취미/게임/음반', '도서', '기타'];
const DONGS = ['고잔동', '초지동', '선부동', '원곡동', '와동', '본오동', '사동', '성포동'];
const SESSION_MS = 30 * 24 * 3600 * 1000;
const MAX_BODY = 3 * 1024 * 1024;
const MAX_IMAGE_CHARS = 2_000_000;
const CODE_TTL_MS = 10 * 60 * 1000;      // 인증 코드 유효 시간
const RESEND_COOLDOWN_MS = 60 * 1000;    // 재전송 대기 시간
const MAX_CODE_ATTEMPTS = 5;             // 코드 입력 허용 횟수
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const IMAGE_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
const REPORT_REASONS = [['spam', '스팸·광고'], ['fraud', '사기 의심'], ['prohibited', '금지 품목'], ['abuse', '욕설·비하'], ['other', '기타']];

// ───────── 공용 유틸 ─────────
const fail = (status, message) => Object.assign(new Error(message), { status });
class Reply { constructor(status, body, headers = {}) { this.status = status; this.body = body; this.headers = headers; } }
const created = (body) => new Reply(201, body);

const sha256 = (t) => crypto.createHash('sha256').update(t).digest('hex');
const round1 = (n) => Math.round(Math.max(0, Math.min(99, Number(n))) * 10) / 10;
const isUnique = (e) => e && (e.code === '23505' || /UNIQUE constraint/i.test(e.message || ''));
function idOf(s) {
  if (!/^\d{1,15}$/.test(String(s))) throw fail(404, '존재하지 않아요');
  return Number(s);
}
function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
const sessionCookie = (token, maxAgeSec) =>
  `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${IS_PROD ? '; Secure' : ''}`;
const clientIp = (req) => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

// 로그인/가입 시도 횟수 제한 (메모리)
const hits = new Map();
function limited(key, max, windowMs) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  if (arr.length >= max) { hits.set(key, arr); return true; }
  arr.push(now); hits.set(key, arr);
  return false;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, arr] of hits) if (!arr.some((t) => now - t < 3600 * 1000)) hits.delete(k);
}, 10 * 60 * 1000).unref();

// 비밀번호: scrypt (Node 내장, 별도 패키지 불필요)
async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt, 64);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}
async function verifyPassword(pw, stored) {
  const [alg, saltHex, keyHex] = String(stored).split('$');
  if (alg !== 'scrypt' || !saltHex || !keyHex) return false;
  const expected = Buffer.from(keyHex, 'hex');
  const key = await scrypt(pw, Buffer.from(saltHex, 'hex'), expected.length || 64);
  return key.length === expected.length && crypto.timingSafeEqual(key, expected);
}
let DUMMY_HASH = null; // 없는 계정에도 같은 시간이 걸리게 하기 위한 값

// 매너온도 = 기본 온도 + 받은 평가(±0.5℃)의 합
const mannerExpr = (a) =>
  `(${a}.manner_base + COALESCE((SELECT CAST(SUM(CASE r.rating WHEN 'good' THEN 0.5 ELSE -0.5 END) AS DOUBLE PRECISION) FROM reviews r WHERE r.target_id = ${a}.id), 0))`;

const ITEM_COLS = `i.id, i.seller_id, i.title, i.category, i.price, i.dong, i.description, i.emoji,
  (i.image IS NOT NULL) AS has_image, i.status, i.views, i.created_at,
  u.nickname AS seller_nickname, u.dong AS seller_dong, ${mannerExpr('u')} AS seller_manner,
  (SELECT COUNT(*) FROM likes l WHERE l.item_id = i.id) AS like_count,
  (SELECT COUNT(*) FROM chats c WHERE c.item_id = i.id) AS chat_count,
  EXISTS (SELECT 1 FROM likes l2 WHERE l2.item_id = i.id AND l2.user_id = $1) AS liked`;

const mapItem = (r) => ({
  id: Number(r.id), sellerId: Number(r.seller_id), title: r.title, category: r.category, price: Number(r.price),
  dong: r.dong, desc: r.description, emoji: r.emoji, hasImage: Boolean(r.has_image), status: r.status,
  views: Number(r.views), createdAt: Number(r.created_at),
  seller: { id: Number(r.seller_id), nickname: r.seller_nickname, dong: r.seller_dong, manner: round1(r.seller_manner) },
  likeCount: Number(r.like_count), chatCount: Number(r.chat_count), liked: Boolean(r.liked),
});

// 게시글 입력 검증 (등록·수정 공용)
function validTitle(v) {
  const t = String(v ?? '').trim();
  if (!t || t.length > 60) throw fail(400, '제목을 1~60자로 입력해 주세요');
  return t;
}
function validPrice(v) {
  if (v === '' || v === null || v === undefined) throw fail(400, '가격을 입력해 주세요');
  const p = Number(v);
  if (!Number.isFinite(p) || p < 0 || p > 1_000_000_000) throw fail(400, '가격을 올바르게 입력해 주세요');
  return Math.floor(p);
}
function validCategory(v) {
  if (!CATEGORIES.includes(v)) throw fail(400, '카테고리를 선택해 주세요');
  return v;
}
function validDong(v) {
  if (!DONGS.includes(v)) throw fail(400, '지원하지 않는 동네예요');
  return v;
}
const validEmoji = (v) => (typeof v === 'string' && v && v.length <= 8 ? v : '📦');
function validImage(v) {
  if (typeof v !== 'string' || v.length > MAX_IMAGE_CHARS || !IMAGE_RE.test(v)) throw fail(400, '이미지 형식이 올바르지 않거나 너무 커요');
  return v;
}
// 내가($1) 차단한 판매자의 게시글은 보이지 않게 해요
// 이용 정지된 판매자의 글도 보이지 않게 해요
const NOT_BLOCKED = `NOT EXISTS (SELECT 1 FROM blocks bk WHERE bk.blocker_id = $1 AND bk.blocked_id = i.seller_id)
  AND NOT EXISTS (SELECT 1 FROM bans bn WHERE bn.user_id = i.seller_id)`;

// ───────── 서버 생성 ─────────
function createServer(db, opts = {}) {
  const mailer = opts.mailer || consoleMailer;
  const mailIpLimit = opts.mailIpLimit || 10; // IP당 시간당 인증 메일 요청 수
  // false면 이메일 인증 없이 바로 가입돼요 (학회 시연 같은 데모용. EMAIL_VERIFICATION=off)
  const verifyEmail = opts.verifyEmail !== false;
  // 비밀번호 재설정은 이메일로 코드를 받아야 해서, 인증 메일이 켜진 서버에서만 써요
  const canReset = opts.passwordReset ?? verifyEmail;
  // 관리자 기능: 토큰이 16자 이상일 때만 켜져요
  const adminToken = opts.adminToken && String(opts.adminToken).length >= 16 ? String(opts.adminToken) : null;
  let hub = { sendTo: () => 0, kick: () => {}, count: () => 0, closeAll: () => {} }; // 아래에서 WebSocket 허브로 교체
  const routes = [];
  const route = (method, pattern, handler, opts = {}) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
    routes.push({ method, re, keys, handler, pub: Boolean(opts.pub) });
  };

  // ---- 데이터 조회 헬퍼 ----
  async function fetchItems(userId, where = '', params = [], tail = '') {
    const { rows } = await db.query(
      `SELECT ${ITEM_COLS} FROM items i JOIN users u ON u.id = i.seller_id ${where} ${tail}`,
      [userId, ...params]
    );
    return rows.map(mapItem);
  }
  async function loadMe(id) {
    const { rows } = await db.query(
      `SELECT u.id, u.email, u.nickname, u.dong, ${mannerExpr('u')} AS manner FROM users u WHERE u.id = $1`, [id]);
    const r = rows[0];
    return r && { id: Number(r.id), email: r.email, nickname: r.nickname, dong: r.dong, manner: round1(r.manner) };
  }
  async function currentUser(req) {
    const token = parseCookies(req.headers.cookie).sid;
    if (!token) return null;
    const { rows } = await db.query(
      `SELECT u.id, u.email, u.nickname, u.dong FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > $2
         AND NOT EXISTS (SELECT 1 FROM bans bn WHERE bn.user_id = u.id)`, [sha256(token), Date.now()]);
    return rows[0] ? { id: Number(rows[0].id), email: rows[0].email, nickname: rows[0].nickname, dong: rows[0].dong } : null;
  }
  async function startSession(userId) {
    const token = crypto.randomBytes(32).toString('base64url');
    await db.query('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)', [sha256(token), userId, Date.now() + SESSION_MS]);
    await db.query('DELETE FROM sessions WHERE expires_at < $1', [Date.now()]);
    return sessionCookie(token, SESSION_MS / 1000);
  }

  // ---- 인증 ----
  const codeHash = (email, code) => sha256(`${email}:${code}`);
  const cooldownLeft = (row) => (row ? Math.max(0, Math.ceil((Number(row.last_sent_at) + RESEND_COOLDOWN_MS - Date.now()) / 1000)) : 0);
  const getPending = async (email) => (await db.query('SELECT * FROM pending_signups WHERE email = $1', [email])).rows[0];

  // 메일을 먼저 보내고, 성공했을 때만 저장해요 (받지 못한 코드가 저장되는 일을 막기 위해)
  async function sendAndStore(email, f) {
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    try { await mailer.sendCode(email, code); }
    catch (e) {
      console.error('[mail]', e.message);
      throw fail(502, '인증 메일을 보내지 못했어요. 이메일 주소를 확인하고 잠시 후 다시 시도해 주세요');
    }
    const now = Date.now();
    await db.query(
      `INSERT INTO pending_signups (email, nickname, pw_hash, dong, code_hash, expires_at, attempts, last_sent_at)
       VALUES ($1, $2, $3, $4, $5, $6, 0, $7)
       ON CONFLICT (email) DO UPDATE SET nickname = EXCLUDED.nickname, pw_hash = EXCLUDED.pw_hash, dong = EXCLUDED.dong,
         code_hash = EXCLUDED.code_hash, expires_at = EXCLUDED.expires_at, attempts = 0, last_sent_at = EXCLUDED.last_sent_at`,
      [email, f.nickname, f.pw_hash, f.dong, codeHash(email, code), now + CODE_TTL_MS, now]);
    db.query('DELETE FROM pending_signups WHERE expires_at < $1', [now - 3600 * 1000]).catch(() => {}); // 오래된 요청 정리
    return { needsVerification: true, email, ttlSec: CODE_TTL_MS / 1000, resendAfterSec: RESEND_COOLDOWN_MS / 1000 };
  }
  function mailLimit(email, req) {
    if (limited(`mail-ip:${clientIp(req)}`, mailIpLimit, 3600 * 1000) || limited(`mail-addr:${email}`, 5, 3600 * 1000)) {
      throw fail(429, '인증 메일 요청이 너무 많아요. 잠시 후 다시 시도해 주세요');
    }
  }
  const emailOf = (body) => String(body.email || '').trim().toLowerCase();

  route('POST', '/api/auth/signup', async ({ body, req }) => {
    const email = emailOf(body);
    const nickname = String(body.nickname || '').trim();
    const password = String(body.password || '');
    if (!EMAIL_RE.test(email) || email.length > 254) throw fail(400, '이메일 형식이 올바르지 않아요');
    if (nickname.length < 2 || nickname.length > 12) throw fail(400, '닉네임은 2~12자로 입력해 주세요');
    if (password.length < 8 || password.length > 128) throw fail(400, '비밀번호는 8자 이상 입력해 주세요');
    const dong = DONGS.includes(body.dong) ? body.dong : DONGS[0];
    if ((await db.query('SELECT 1 FROM users WHERE email = $1', [email])).rows.length) throw fail(409, '이미 가입된 이메일이에요');
    if (!verifyEmail) {
      // 인증 생략 모드: 바로 계정을 만들고 로그인 (가입 남용을 막기 위해 IP당 시간당 20회로 제한)
      if (limited(`signup-ip:${clientIp(req)}`, opts.signupIpLimit || 20, 3600 * 1000)) throw fail(429, '가입 요청이 너무 많아요. 잠시 후 다시 시도해 주세요');
      let id;
      try {
        const r = await db.query(
          'INSERT INTO users (email, nickname, pw_hash, dong, manner_base, is_demo, created_at) VALUES ($1, $2, $3, $4, 36.5, 0, $5) RETURNING id',
          [email, nickname, await hashPassword(password), dong, Date.now()]);
        id = Number(r.rows[0].id);
      } catch (e) {
        if (isUnique(e)) throw fail(409, '이미 가입된 이메일이에요');
        throw e;
      }
      return new Reply(201, await loadMe(id), { 'Set-Cookie': await startSession(id) });
    }
    const wait = cooldownLeft(await getPending(email));
    if (wait > 0) throw fail(429, `${wait}초 후에 다시 시도해 주세요`);
    mailLimit(email, req);
    const out = await sendAndStore(email, { nickname, pw_hash: await hashPassword(password), dong });
    return new Reply(202, out);
  }, { pub: true });

  route('POST', '/api/auth/resend', async ({ body, req }) => {
    const email = emailOf(body);
    const row = await getPending(email);
    if (!row) throw fail(400, '가입 요청이 없거나 만료됐어요. 처음부터 다시 가입해 주세요');
    const wait = cooldownLeft(row);
    if (wait > 0) throw fail(429, `${wait}초 후에 다시 요청해 주세요`);
    mailLimit(email, req);
    return sendAndStore(email, row);
  }, { pub: true });

  route('POST', '/api/auth/verify', async ({ body, req }) => {
    const email = emailOf(body);
    const code = String(body.code || '').trim();
    if (limited(`verify-ip:${clientIp(req)}`, 30, 15 * 60 * 1000)) throw fail(429, '시도가 너무 많아요. 잠시 후 다시 시도해 주세요');
    const row = await getPending(email);
    if (!row) throw fail(400, '가입 요청이 없거나 만료됐어요. 처음부터 다시 가입해 주세요');
    if (Number(row.expires_at) < Date.now()) throw fail(400, '인증 코드가 만료됐어요. 코드를 다시 받아 주세요');
    if (Number(row.attempts) >= MAX_CODE_ATTEMPTS) throw fail(429, '입력 횟수를 넘었어요. 코드를 다시 받아 주세요');
    if (!/^\d{6}$/.test(code)) throw fail(400, '6자리 숫자를 입력해 주세요');
    const a = Buffer.from(codeHash(email, code)), b = Buffer.from(String(row.code_hash));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      await db.query('UPDATE pending_signups SET attempts = attempts + 1 WHERE email = $1', [email]);
      throw fail(400, '인증 코드가 올바르지 않아요');
    }
    let id;
    try {
      id = await db.tx(async (t) => {
        const r = await t.query(
          'INSERT INTO users (email, nickname, pw_hash, dong, manner_base, is_demo, created_at) VALUES ($1, $2, $3, $4, 36.5, 0, $5) RETURNING id',
          [email, row.nickname, row.pw_hash, row.dong, Date.now()]);
        await t.query('DELETE FROM pending_signups WHERE email = $1', [email]);
        return Number(r.rows[0].id);
      });
    } catch (e) {
      if (isUnique(e)) throw fail(409, '이미 가입된 이메일이에요');
      throw e;
    }
    const cookie = await startSession(id);
    return new Reply(201, await loadMe(id), { 'Set-Cookie': cookie });
  }, { pub: true });

  route('POST', '/api/auth/login', async ({ body, req }) => {
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const key = `login:${clientIp(req)}:${email}`;
    if (limited(key, 10, 15 * 60 * 1000)) throw fail(429, '로그인 시도가 너무 많아요. 잠시 후 다시 시도해 주세요');
    const row = (await db.query('SELECT id, pw_hash FROM users WHERE email = $1', [email])).rows[0];
    if (!DUMMY_HASH) DUMMY_HASH = await hashPassword('dummy-password');
    const ok = await verifyPassword(password.slice(0, 128), row ? row.pw_hash : DUMMY_HASH);
    if (!row || !ok) throw fail(401, '이메일 또는 비밀번호가 올바르지 않아요');
    if ((await db.query('SELECT 1 FROM bans WHERE user_id = $1', [Number(row.id)])).rows.length) throw fail(403, '이용이 정지된 계정이에요');
    hits.delete(key);
    const cookie = await startSession(Number(row.id));
    return new Reply(200, await loadMe(Number(row.id)), { 'Set-Cookie': cookie });
  }, { pub: true });

  route('POST', '/api/auth/logout', async ({ req }) => {
    const token = parseCookies(req.headers.cookie).sid;
    if (token) await db.query('DELETE FROM sessions WHERE token_hash = $1', [sha256(token)]);
    return new Reply(200, { ok: true }, { 'Set-Cookie': sessionCookie('', 0) });
  }, { pub: true });

  // ---- 비밀번호 재설정 (이메일로 받은 6자리 코드) ----
  const resetHash = (email, code) => sha256(`reset:${email}:${code}`);
  const needReset = () => { if (!canReset) throw fail(503, '이 서버에서는 비밀번호 재설정을 쓸 수 없어요'); };

  route('POST', '/api/auth/reset/request', async ({ body, req }) => {
    needReset();
    const email = emailOf(body);
    if (!EMAIL_RE.test(email) || email.length > 254) throw fail(400, '이메일 형식이 올바르지 않아요');
    // 가입 여부와 상관없이 같은 제한·같은 응답을 줘서, 가입된 이메일인지 알아낼 수 없게 해요
    if (limited(`reset-cool:${email}`, 1, RESEND_COOLDOWN_MS)) throw fail(429, '1분 뒤에 다시 시도해 주세요');
    mailLimit(email, req);
    const user = (await db.query('SELECT id FROM users WHERE email = $1 AND is_demo = 0', [email])).rows[0];
    if (user) {
      const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
      const now = Date.now();
      await db.query(
        `INSERT INTO password_resets (email, code_hash, expires_at, attempts, last_sent_at) VALUES ($1, $2, $3, 0, $4)
         ON CONFLICT (email) DO UPDATE SET code_hash = EXCLUDED.code_hash, expires_at = EXCLUDED.expires_at, attempts = 0, last_sent_at = EXCLUDED.last_sent_at`,
        [email, resetHash(email, code), now + CODE_TTL_MS, now]);
      db.query('DELETE FROM password_resets WHERE expires_at < $1', [now - 3600 * 1000]).catch(() => {});
      // 발송 시간으로 가입 여부가 드러나지 않도록 기다리지 않고 보내요
      (async () => mailer.sendCode(email, code, 'reset'))().catch((e) => console.error('[mail]', e.message));
    }
    return { ok: true, ttlSec: CODE_TTL_MS / 1000, resendAfterSec: RESEND_COOLDOWN_MS / 1000 };
  }, { pub: true });

  route('POST', '/api/auth/reset/confirm', async ({ body, req }) => {
    needReset();
    const email = emailOf(body);
    const code = String(body.code || '').trim();
    const password = String(body.password || '');
    if (limited(`reset-ip:${clientIp(req)}`, 30, 15 * 60 * 1000)) throw fail(429, '시도가 너무 많아요. 잠시 후 다시 시도해 주세요');
    if (password.length < 8 || password.length > 128) throw fail(400, '비밀번호는 8자 이상 입력해 주세요');
    const row = (await db.query('SELECT * FROM password_resets WHERE email = $1', [email])).rows[0];
    if (!row) throw fail(400, '재설정 요청이 없거나 만료됐어요. 코드를 다시 받아 주세요');
    if (Number(row.expires_at) < Date.now()) throw fail(400, '코드가 만료됐어요. 코드를 다시 받아 주세요');
    if (Number(row.attempts) >= MAX_CODE_ATTEMPTS) throw fail(429, '입력 횟수를 넘었어요. 코드를 다시 받아 주세요');
    if (!/^\d{6}$/.test(code)) throw fail(400, '6자리 숫자를 입력해 주세요');
    const a = Buffer.from(resetHash(email, code)), b = Buffer.from(String(row.code_hash));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      await db.query('UPDATE password_resets SET attempts = attempts + 1 WHERE email = $1', [email]);
      throw fail(400, '코드가 올바르지 않아요');
    }
    const pwHash = await hashPassword(password);
    await db.tx(async (t) => {
      await t.query('UPDATE users SET pw_hash = $1 WHERE email = $2 AND is_demo = 0', [pwHash, email]);
      // 비밀번호가 바뀌면 기존 로그인은 모두 풀어요 (비밀번호를 도용당한 경우 대비)
      await t.query('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE email = $1)', [email]);
      await t.query('DELETE FROM password_resets WHERE email = $1', [email]);
    });
    return { ok: true };
  }, { pub: true });

  route('GET', '/api/meta', () => ({
    categories: CATEGORIES, dongs: DONGS, passwordReset: canReset,
    reportReasons: REPORT_REASONS.map(([id, label]) => ({ id, label })),
  }), { pub: true });

  // ---- 내 정보 ----
  route('GET', '/api/me', ({ user }) => loadMe(user.id));
  route('PATCH', '/api/me', async ({ body, user }) => {
    const dong = body.dong !== undefined ? validDong(body.dong) : undefined;
    let nick;
    if (body.nickname !== undefined) {
      nick = String(body.nickname).trim();
      if (nick.length < 2 || nick.length > 12) throw fail(400, '닉네임은 2~12자로 입력해 주세요');
    }
    // 내 동네를 바꾸면, 예전 내 동네에 올려 둔 내 글도 새 동네로 따라가요.
    // (글쓰기·수정에서 일부러 다른 동네로 정해 둔 글은 그대로 둬요)
    let movedItems = 0;
    if (dong !== undefined) {
      const old = (await db.query('SELECT dong FROM users WHERE id = $1', [user.id])).rows[0].dong;
      await db.tx(async (t) => {
        await t.query('UPDATE users SET dong = $1 WHERE id = $2', [dong, user.id]);
        if (old !== dong) {
          movedItems = Number((await t.query('SELECT COUNT(*) AS n FROM items WHERE seller_id = $1 AND dong = $2', [user.id, old])).rows[0].n);
          if (movedItems) await t.query('UPDATE items SET dong = $1 WHERE seller_id = $2 AND dong = $3', [dong, user.id, old]);
        }
      });
    }
    if (nick !== undefined) await db.query('UPDATE users SET nickname = $1 WHERE id = $2', [nick, user.id]);
    const me = await loadMe(user.id);
    return movedItems ? { ...me, movedItems } : me;
  });

  // 회원 탈퇴: 비밀번호를 한 번 더 확인해요. 내 글·관심·채팅·평가가 함께 지워져요(ON DELETE CASCADE).
  route('POST', '/api/me/delete', async ({ body, user }) => {
    if (limited(`delete:${user.id}`, 5, 15 * 60 * 1000)) throw fail(429, '시도가 너무 많아요. 잠시 후 다시 시도해 주세요');
    const row = (await db.query('SELECT pw_hash FROM users WHERE id = $1', [user.id])).rows[0];
    if (!row || !(await verifyPassword(String(body.password || '').slice(0, 128), row.pw_hash))) throw fail(403, '비밀번호가 올바르지 않아요');
    await db.tx(async (t) => {
      await t.query('DELETE FROM pending_signups WHERE email = $1', [user.email]);
      await t.query('DELETE FROM password_resets WHERE email = $1', [user.email]);
      await t.query('DELETE FROM users WHERE id = $1', [user.id]);
    });
    return new Reply(200, { ok: true }, { 'Set-Cookie': sessionCookie('', 0) });
  });

  // ---- 상품 ----
  route('GET', '/api/items', async ({ query, user }) => {
    const params = [];
    const add = (v) => { params.push(v); return `$${params.length + 1}`; }; // $1은 로그인 사용자
    const conds = [NOT_BLOCKED];
    if (query.dong) conds.push(`i.dong = ${add(String(query.dong))}`);
    if (query.category) conds.push(`i.category = ${add(String(query.category))}`);
    if (query.q) {
      const like = '%' + String(query.q).toLowerCase().replace(/[\\%_]/g, (c) => '\\' + c) + '%';
      const p = add(like);
      conds.push(`(LOWER(i.title) LIKE ${p} ESCAPE '\\' OR LOWER(i.description) LIKE ${p} ESCAPE '\\')`);
    }
    if (query.seller) conds.push(`i.seller_id = ${add(idOf(query.seller))}`);
    if (query.liked === '1') conds.push('EXISTS (SELECT 1 FROM likes lk WHERE lk.item_id = i.id AND lk.user_id = $1)');
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    // 다른 사람 글을 먼저(최신순), 내 글은 그 뒤에 (내 글이 맨 위를 차지하지 않게)
    return fetchItems(user.id, where, params, 'ORDER BY CASE WHEN i.seller_id = $1 THEN 1 ELSE 0 END, i.created_at DESC, i.id DESC LIMIT 100');
  });

  route('GET', '/api/items/:id', async ({ params, user }) => {
    const id = idOf(params.id);
    const item = (await fetchItems(user.id, `WHERE i.id = $2 AND ${NOT_BLOCKED}`, [id]))[0];
    if (!item) throw fail(404, '게시글을 찾을 수 없어요');
    if (item.sellerId !== user.id) {
      await db.query('UPDATE items SET views = views + 1 WHERE id = $1', [id]);
      item.views += 1;
    }
    return item;
  });

  route('GET', '/api/items/:id/image', async ({ params }) => {
    const r = await db.query('SELECT image FROM items WHERE id = $1', [idOf(params.id)]);
    const img = r.rows[0] && r.rows[0].image;
    const m = img && /^data:image\/(\w+);base64,([\s\S]*)$/.exec(img);
    if (!m) throw fail(404, '이미지가 없어요');
    return new Reply(200, Buffer.from(m[2], 'base64'), {
      'Content-Type': `image/${m[1] === 'jpg' ? 'jpeg' : m[1]}`,
      'Cache-Control': 'public, max-age=86400',
      'Content-Security-Policy': "default-src 'none'",
    });
  }, { pub: true });

  route('POST', '/api/items', async ({ body, user }) => {
    const title = validTitle(body.title);
    const price = validPrice(body.price);
    const category = validCategory(body.category);
    const emoji = validEmoji(body.emoji);
    const image = body.image ? validImage(body.image) : null;
    const dong = body.dong !== undefined ? validDong(body.dong) : user.dong; // 안 보내면 내 동네
    const r = await db.query(
      `INSERT INTO items (seller_id, title, category, price, dong, description, emoji, image, status, views, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'sale', 0, $9) RETURNING id`,
      [user.id, title, category, price, dong,String(body.desc || '').slice(0, 2000), emoji, image, Date.now()]);
    return created((await fetchItems(user.id, 'WHERE i.id = $2', [Number(r.rows[0].id)]))[0]);
  });

  async function ownItem(id, user) {
    const row = (await db.query('SELECT seller_id FROM items WHERE id = $1', [id])).rows[0];
    if (!row) throw fail(404, '게시글을 찾을 수 없어요');
    if (Number(row.seller_id) !== user.id) throw fail(403, '내 게시글만 수정할 수 있어요');
  }

  route('PATCH', '/api/items/:id', async ({ params, body, user }) => {
    const id = idOf(params.id);
    await ownItem(id, user);
    // 보낸 항목만 바꿔요. 모두 검증한 뒤에 한 번에 저장해서, 일부만 바뀌는 일이 없어요.
    // image: 문자열이면 교체, null이면 사진 삭제(이모지 대표 이미지로 돌아감), 생략하면 그대로
    const sets = [], vals = [];
    const set = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
    // 거래완료로 바꿀 때 구매자(이 글로 채팅한 사람)를 함께 정하면 서로 후기를 남길 수 있어요
    let tradeOp = null; // { buyerId } = 구매자 기록, 'clear' = 기록 삭제
    if (body.status !== undefined) {
      if (!['sale', 'reserved', 'sold'].includes(body.status)) throw fail(400, '잘못된 상태예요');
      set('status', body.status);
      const hasReviews = (await db.query('SELECT 1 FROM trade_reviews WHERE item_id = $1', [id])).rows.length > 0;
      if (body.status === 'sold') {
        if (body.buyerId !== undefined && body.buyerId !== null) {
          const buyerId = idOf(body.buyerId);
          const ch = await db.query('SELECT 1 FROM chats WHERE item_id = $1 AND buyer_id = $2', [id, buyerId]);
          if (!ch.rows.length) throw fail(400, '이 게시글로 채팅한 사람만 구매자로 정할 수 있어요');
          if (await blockedBetween(user.id, buyerId)) throw fail(400, '차단 관계인 사용자는 구매자로 정할 수 없어요');
          const cur = (await db.query('SELECT buyer_id FROM trades WHERE item_id = $1', [id])).rows[0];
          if (hasReviews && (!cur || Number(cur.buyer_id) !== buyerId)) throw fail(400, '후기가 남겨진 거래는 구매자를 바꿀 수 없어요');
          tradeOp = { buyerId, changed: !cur || Number(cur.buyer_id) !== buyerId };
        }
      } else {
        if (hasReviews) throw fail(400, '후기가 남겨진 거래는 상태를 되돌릴 수 없어요');
        tradeOp = 'clear';
      }
    }
    if (body.title !== undefined) set('title', validTitle(body.title));
    if (body.category !== undefined) set('category', validCategory(body.category));
    if (body.price !== undefined) set('price', validPrice(body.price));
    if (body.dong !== undefined) set('dong', validDong(body.dong));
    if (body.desc !== undefined) set('description', String(body.desc).slice(0, 2000));
    if (body.emoji !== undefined) set('emoji', validEmoji(body.emoji));
    if (body.image !== undefined) set('image', body.image === null ? null : validImage(body.image));
    if (sets.length) {
      vals.push(id);
      await db.query(`UPDATE items SET ${sets.join(', ')} WHERE id = $${vals.length}`, vals);
    }
    if (tradeOp === 'clear') await db.query('DELETE FROM trades WHERE item_id = $1', [id]);
    else if (tradeOp) {
      await db.query(
        `INSERT INTO trades (item_id, buyer_id, seller_id, created_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (item_id) DO UPDATE SET buyer_id = EXCLUDED.buyer_id, created_at = EXCLUDED.created_at`,
        [id, tradeOp.buyerId, user.id, Date.now()]);
      if (tradeOp.changed) {
        const t = (await db.query('SELECT title FROM items WHERE id = $1', [id])).rows[0];
        hub.sendTo(tradeOp.buyerId, { type: 'trade', itemId: id, itemTitle: t ? t.title : '', from: user.nickname });
      }
    }
    return (await fetchItems(user.id, 'WHERE i.id = $2', [id]))[0];
  });

  // 거래 후보(이 글로 나와 채팅한 사람들) — 거래완료 때 구매자를 고를 수 있게 보여 줘요
  route('GET', '/api/items/:id/buyers', async ({ params, user }) => {
    const id = idOf(params.id);
    await ownItem(id, user);
    const { rows } = await db.query(
      `SELECT u.id, u.nickname, u.dong FROM chats c JOIN users u ON u.id = c.buyer_id
       WHERE c.item_id = $1 AND NOT EXISTS (SELECT 1 FROM blocks bk WHERE (bk.blocker_id = $2 AND bk.blocked_id = u.id) OR (bk.blocker_id = u.id AND bk.blocked_id = $2))
       ORDER BY c.id DESC`, [id, user.id]);
    const cur = (await db.query('SELECT buyer_id FROM trades WHERE item_id = $1', [id])).rows[0];
    return { buyers: rows.map((r) => ({ id: Number(r.id), nickname: r.nickname, dong: r.dong })), currentBuyerId: cur ? Number(cur.buyer_id) : null };
  });

  // ---- 거래 후기 ----
  const mapTradeReview = (r) => ({
    id: Number(r.id), itemId: Number(r.item_id), rating: Number(r.rating), comment: r.comment, createdAt: Number(r.created_at),
    reviewer: { id: Number(r.reviewer_id), nickname: r.reviewer_nickname }, target: { id: Number(r.target_id), nickname: r.target_nickname },
    itemTitle: r.item_title,
  });
  const TR_SELECT = `SELECT tr.id, tr.item_id, tr.reviewer_id, tr.target_id, tr.rating, tr.comment, tr.created_at,
      ru.nickname AS reviewer_nickname, tu.nickname AS target_nickname, i.title AS item_title
    FROM trade_reviews tr JOIN users ru ON ru.id = tr.reviewer_id JOIN users tu ON tu.id = tr.target_id JOIN items i ON i.id = tr.item_id`;

  // 이 거래의 당사자(판매자·구매자)만 볼 수 있어요
  route('GET', '/api/items/:id/trade', async ({ params, user }) => {
    const id = idOf(params.id);
    const t = (await db.query(
      `SELECT t.buyer_id, t.seller_id, b.nickname AS buyer_nickname, s.nickname AS seller_nickname
       FROM trades t JOIN users b ON b.id = t.buyer_id JOIN users s ON s.id = t.seller_id WHERE t.item_id = $1`, [id])).rows[0];
    if (!t || (Number(t.buyer_id) !== user.id && Number(t.seller_id) !== user.id)) return { trade: null };
    const { rows } = await db.query(`${TR_SELECT} WHERE tr.item_id = $1`, [id]);
    const list = rows.map(mapTradeReview);
    const other = Number(t.buyer_id) === user.id ? { id: Number(t.seller_id), nickname: t.seller_nickname } : { id: Number(t.buyer_id), nickname: t.buyer_nickname };
    return { trade: { buyer: { id: Number(t.buyer_id), nickname: t.buyer_nickname }, seller: { id: Number(t.seller_id), nickname: t.seller_nickname }, other,
      myReview: list.find((x) => x.reviewer.id === user.id) || null, theirReview: list.find((x) => x.reviewer.id !== user.id) || null } };
  });

  route('POST', '/api/items/:id/trade-review', async ({ params, body, user }) => {
    const id = idOf(params.id);
    const t = (await db.query('SELECT buyer_id, seller_id FROM trades WHERE item_id = $1', [id])).rows[0];
    if (!t || (Number(t.buyer_id) !== user.id && Number(t.seller_id) !== user.id)) throw fail(403, '이 거래의 당사자만 후기를 남길 수 있어요');
    const target = Number(t.buyer_id) === user.id ? Number(t.seller_id) : Number(t.buyer_id);
    const rating = Number(body.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw fail(400, '별점은 1~5점으로 선택해 주세요');
    const comment = String(body.comment || '').trim();
    if (comment.length > 200) throw fail(400, '후기는 200자 이내로 써 주세요');
    if (await blockedBetween(user.id, target)) throw fail(403, '후기를 남길 수 없어요');
    if (limited(`trreview:${user.id}`, 30, 3600 * 1000)) throw fail(429, '요청이 너무 많아요. 잠시 후 다시 시도해 주세요');
    try {
      await db.query('INSERT INTO trade_reviews (item_id, reviewer_id, target_id, rating, comment, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
        [id, user.id, target, rating, comment, Date.now()]);
    } catch (e) {
      if (isUnique(e)) throw fail(409, '이미 후기를 남겼어요');
      throw e;
    }
    const it = (await db.query('SELECT title FROM items WHERE id = $1', [id])).rows[0];
    hub.sendTo(target, { type: 'review', itemId: id, itemTitle: it ? it.title : '', from: user.nickname, rating });
    return created({ ok: true });
  });

  // ---- 사용자 프로필: 매너온도 + 받은 거래 후기 + 판매 중인 글 ----
  route('GET', '/api/users/:id/profile', async ({ params, user }) => {
    const id = idOf(params.id);
    const u = (await db.query(
      `SELECT u.id, u.nickname, u.dong, u.created_at, ${mannerExpr('u')} AS manner FROM users u
       WHERE u.id = $1 AND NOT EXISTS (SELECT 1 FROM bans bn WHERE bn.user_id = u.id)
         AND NOT EXISTS (SELECT 1 FROM blocks bk WHERE bk.blocker_id = $2 AND bk.blocked_id = u.id)`, [id, user.id])).rows[0];
    if (!u) throw fail(404, '사용자를 찾을 수 없어요');
    const agg = (await db.query('SELECT COUNT(*) AS n, AVG(CAST(rating AS DOUBLE PRECISION)) AS avg FROM trade_reviews WHERE target_id = $1', [id])).rows[0];
    const { rows } = await db.query(`${TR_SELECT} WHERE tr.target_id = $1 ORDER BY tr.id DESC LIMIT 30`, [id]);
    const sold = Number((await db.query('SELECT COUNT(*) AS n FROM trades WHERE seller_id = $1', [id])).rows[0].n);
    const bought = Number((await db.query('SELECT COUNT(*) AS n FROM trades WHERE buyer_id = $1', [id])).rows[0].n);
    return {
      id: Number(u.id), nickname: u.nickname, dong: u.dong, manner: round1(u.manner), joinedAt: Number(u.created_at),
      reviewCount: Number(agg.n), reviewAvg: agg.avg === null || agg.avg === undefined ? null : Math.round(Number(agg.avg) * 10) / 10,
      soldCount: sold, boughtCount: bought, reviews: rows.map(mapTradeReview),
    };
  });

  route('DELETE', '/api/items/:id', async ({ params, user }) => {
    const id = idOf(params.id);
    await ownItem(id, user);
    await db.query('DELETE FROM items WHERE id = $1', [id]); // 관심·채팅·메시지는 ON DELETE CASCADE로 함께 삭제
    return { ok: true };
  });

  route('POST', '/api/items/:id/like', async ({ params, user }) => {
    const id = idOf(params.id);
    if (!(await db.query('SELECT 1 FROM items WHERE id = $1', [id])).rows.length) throw fail(404, '게시글을 찾을 수 없어요');
    const del = await db.query('DELETE FROM likes WHERE user_id = $1 AND item_id = $2 RETURNING item_id', [user.id, id]);
    const liked = del.rows.length === 0;
    if (liked) await db.query('INSERT INTO likes (user_id, item_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [user.id, id]);
    const c = await db.query('SELECT COUNT(*) AS n FROM likes WHERE item_id = $1', [id]);
    return { liked, likeCount: Number(c.rows[0].n) };
  });

  // ---- 매너 평가: 채팅을 주고받은 상대에게만, 상대당 1표(다시 누르면 변경) ----
  route('POST', '/api/users/:id/review', async ({ params, body, user }) => {
    const target = idOf(params.id);
    if (target === user.id) throw fail(400, '나 자신은 평가할 수 없어요');
    if (!['good', 'bad'].includes(body.rating)) throw fail(400, 'rating은 good 또는 bad여야 해요');
    const talked = await db.query(
      'SELECT 1 FROM chats WHERE (buyer_id = $1 AND seller_id = $2) OR (buyer_id = $2 AND seller_id = $1)', [user.id, target]);
    if (!talked.rows.length) throw fail(403, '채팅을 나눈 상대만 평가할 수 있어요');
    await db.query(
      `INSERT INTO reviews (reviewer_id, target_id, rating, created_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (reviewer_id, target_id) DO UPDATE SET rating = EXCLUDED.rating`,
      [user.id, target, body.rating, Date.now()]);
    const r = await db.query(`SELECT u.id, u.nickname, u.dong, ${mannerExpr('u')} AS manner FROM users u WHERE u.id = $1`, [target]);
    const u = r.rows[0];
    return { id: Number(u.id), nickname: u.nickname, dong: u.dong, manner: round1(u.manner) };
  });

  // ---- 차단 ----
  async function blockedBetween(a, b) {
    const r = await db.query('SELECT 1 FROM blocks WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1)', [a, b]);
    return r.rows.length > 0;
  }
  route('GET', '/api/blocks', async ({ user }) => {
    const { rows } = await db.query(
      `SELECT u.id, u.nickname, u.dong FROM blocks b JOIN users u ON u.id = b.blocked_id
       WHERE b.blocker_id = $1 ORDER BY b.created_at DESC`, [user.id]);
    return rows.map((r) => ({ id: Number(r.id), nickname: r.nickname, dong: r.dong }));
  });
  route('POST', '/api/users/:id/block', async ({ params, user }) => {
    const target = idOf(params.id);
    if (target === user.id) throw fail(400, '나 자신은 차단할 수 없어요');
    if (!(await db.query('SELECT 1 FROM users WHERE id = $1', [target])).rows.length) throw fail(404, '존재하지 않는 사용자예요');
    await db.query('INSERT INTO blocks (blocker_id, blocked_id, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [user.id, target, Date.now()]);
    return { ok: true };
  });
  route('DELETE', '/api/users/:id/block', async ({ params, user }) => {
    await db.query('DELETE FROM blocks WHERE blocker_id = $1 AND blocked_id = $2', [user.id, idOf(params.id)]);
    return { ok: true };
  });

  // ---- 신고: 게시글 또는 사용자, 사유 선택. 같은 대상은 한 번만 접수돼요 ----
  async function addReport(user, col, targetId, reason) {
    if (!REPORT_REASONS.some(([k]) => k === reason)) throw fail(400, '신고 사유를 선택해 주세요');
    if (limited(`report:${user.id}`, 20, 3600 * 1000)) throw fail(429, '신고 요청이 너무 많아요. 잠시 후 다시 시도해 주세요');
    const dup = await db.query(`SELECT 1 FROM reports WHERE reporter_id = $1 AND ${col} = $2`, [user.id, targetId]);
    if (dup.rows.length) return { ok: true, already: true };
    try {
      await db.query(`INSERT INTO reports (reporter_id, ${col}, reason, created_at) VALUES ($1, $2, $3, $4)`, [user.id, targetId, reason, Date.now()]);
    } catch (e) {
      if (!isUnique(e)) throw e;
      return { ok: true, already: true };
    }
    return { ok: true };
  }
  route('POST', '/api/items/:id/report', async ({ params, body, user }) => {
    const id = idOf(params.id);
    const it = (await db.query('SELECT seller_id FROM items WHERE id = $1', [id])).rows[0];
    if (!it) throw fail(404, '게시글을 찾을 수 없어요');
    if (Number(it.seller_id) === user.id) throw fail(400, '내 게시글은 신고할 수 없어요');
    return addReport(user, 'item_id', id, body.reason);
  });
  route('POST', '/api/users/:id/report', async ({ params, body, user }) => {
    const target = idOf(params.id);
    if (target === user.id) throw fail(400, '나 자신은 신고할 수 없어요');
    if (!(await db.query('SELECT 1 FROM users WHERE id = $1', [target])).rows.length) throw fail(404, '존재하지 않는 사용자예요');
    return addReport(user, 'user_id', target, body.reason);
  });

  // ---- 채팅 ----
  async function fetchChats(userId, extraWhere = '', extraParams = []) {
    const { rows } = await db.query(
      `SELECT c.id, c.created_at, c.item_id,
         i.title AS item_title, i.price AS item_price, i.emoji AS item_emoji, (i.image IS NOT NULL) AS item_has_image, i.status AS item_status,
         o.id AS other_id, o.nickname AS other_nickname, o.dong AS other_dong, ${mannerExpr('o')} AS other_manner,
         (SELECT m.body FROM messages m WHERE m.chat_id = c.id ORDER BY m.id DESC LIMIT 1) AS last_text,
         (SELECT m.created_at FROM messages m WHERE m.chat_id = c.id ORDER BY m.id DESC LIMIT 1) AS last_at,
         (SELECT COUNT(*) FROM messages m2 WHERE m2.chat_id = c.id AND m2.sender_id <> $1
            AND m2.id > COALESCE((SELECT cr.last_read_id FROM chat_reads cr WHERE cr.chat_id = c.id AND cr.user_id = $1), 0)) AS unread
       FROM chats c
       JOIN items i ON i.id = c.item_id
       JOIN users o ON o.id = CASE WHEN c.buyer_id = $1 THEN c.seller_id ELSE c.buyer_id END
       WHERE (c.buyer_id = $1 OR c.seller_id = $1)
         AND NOT EXISTS (SELECT 1 FROM blocks bk WHERE bk.blocker_id = $1 AND bk.blocked_id = o.id) ${extraWhere}`,
      [userId, ...extraParams]);
    return rows.map((r) => ({
      id: Number(r.id),
      other: { id: Number(r.other_id), nickname: r.other_nickname, dong: r.other_dong, manner: round1(r.other_manner) },
      item: { id: Number(r.item_id), title: r.item_title, price: Number(r.item_price), emoji: r.item_emoji, hasImage: Boolean(r.item_has_image), status: r.item_status },
      lastMessage: r.last_text || '',
      lastAt: Number(r.last_at || r.created_at),
      unread: Number(r.unread),
    }));
  }
  // 채팅방의 최신 메시지까지 읽음 처리 (이미 더 뒤까지 읽었다면 되돌리지 않아요)
  async function markRead(chatId, userId) {
    const m = (await db.query('SELECT MAX(id) AS m FROM messages WHERE chat_id = $1', [chatId])).rows[0];
    if (!m || m.m === null || m.m === undefined) return;
    await db.query(
      `INSERT INTO chat_reads (chat_id, user_id, last_read_id) VALUES ($1, $2, $3)
       ON CONFLICT (chat_id, user_id) DO UPDATE SET last_read_id =
         CASE WHEN EXCLUDED.last_read_id > chat_reads.last_read_id THEN EXCLUDED.last_read_id ELSE chat_reads.last_read_id END`,
      [chatId, userId, Number(m.m)]);
  }
  async function unreadTotal(userId) {
    const r = await db.query(
      `SELECT COUNT(*) AS n FROM messages m JOIN chats c ON c.id = m.chat_id
       WHERE (c.buyer_id = $1 OR c.seller_id = $1) AND m.sender_id <> $1
         AND m.id > COALESCE((SELECT cr.last_read_id FROM chat_reads cr WHERE cr.chat_id = c.id AND cr.user_id = $1), 0)
         AND NOT EXISTS (SELECT 1 FROM blocks bk WHERE bk.blocker_id = $1 AND bk.blocked_id = m.sender_id)`, [userId]);
    return Number(r.rows[0].n);
  }
  const mapMsg = (r) => ({ id: Number(r.id), chatId: Number(r.chat_id), senderId: Number(r.sender_id), text: r.body, createdAt: Number(r.created_at) });

  route('GET', '/api/chats', async ({ user }) => (await fetchChats(user.id)).sort((a, b) => b.lastAt - a.lastAt));

  route('POST', '/api/chats', async ({ body, user }) => {
    const itemId = idOf(body.itemId);
    const it = (await db.query('SELECT seller_id, status FROM items WHERE id = $1', [itemId])).rows[0];
    if (!it) throw fail(404, '게시글을 찾을 수 없어요');
    if (Number(it.seller_id) === user.id) throw fail(400, '내 게시글에는 채팅할 수 없어요');
    if (await blockedBetween(user.id, Number(it.seller_id))) throw fail(403, '이 사용자와는 채팅할 수 없어요');
    const exists = await db.query('SELECT id FROM chats WHERE item_id = $1 AND buyer_id = $2', [itemId, user.id]);
    let chatId = exists.rows[0] && Number(exists.rows[0].id);
    if (!chatId) {
      if (it.status === 'sold') throw fail(400, '거래가 완료된 상품이에요');
      await db.query('INSERT INTO chats (item_id, buyer_id, seller_id, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT (item_id, buyer_id) DO NOTHING',
        [itemId, user.id, Number(it.seller_id), Date.now()]);
      chatId = Number((await db.query('SELECT id FROM chats WHERE item_id = $1 AND buyer_id = $2', [itemId, user.id])).rows[0].id);
    }
    return (await fetchChats(user.id, 'AND c.id = $2', [chatId]))[0];
  });

  route('GET', '/api/chats/:id', async ({ params, query, user }) => {
    const id = idOf(params.id);
    const chat = (await fetchChats(user.id, 'AND c.id = $2', [id]))[0];
    if (!chat) throw fail(404, '채팅방을 찾을 수 없어요');
    const after = query.after ? idOf(query.after) : 0;
    const { rows } = await db.query('SELECT id, chat_id, sender_id, body, created_at FROM messages WHERE chat_id = $1 AND id > $2 ORDER BY id LIMIT 300', [id, after]);
    await markRead(id, user.id); // 채팅방을 열어 보면 읽음 처리
    return { ...chat, unread: 0, messages: rows.map(mapMsg) };
  });

  route('POST', '/api/chats/:id/read', async ({ params, user }) => {
    const id = idOf(params.id);
    const c = (await db.query('SELECT 1 FROM chats WHERE id = $1 AND (buyer_id = $2 OR seller_id = $2)', [id, user.id])).rows[0];
    if (!c) throw fail(404, '채팅방을 찾을 수 없어요');
    await markRead(id, user.id);
    return { ok: true, unread: await unreadTotal(user.id) };
  });

  route('GET', '/api/unread', async ({ user }) => ({ unread: await unreadTotal(user.id) }));

  // 새 메시지를 상대(와 내 다른 탭)에게 실시간으로 보내요
  async function pushMessage(chatId, msg, senderId, recipientId) {
    try {
      const info = (await db.query(
        `SELECT u.nickname, i.title FROM chats c JOIN items i ON i.id = c.item_id JOIN users u ON u.id = $2 WHERE c.id = $1`,
        [chatId, senderId])).rows[0] || {};
      const payload = { type: 'message', chatId, message: msg, from: { id: senderId, nickname: info.nickname || '' }, itemTitle: info.title || '' };
      hub.sendTo(recipientId, payload);
      hub.sendTo(senderId, payload);
    } catch { /* 실시간 전달이 실패해도 메시지는 이미 저장돼 있어요 */ }
  }

  route('POST', '/api/chats/:id/messages', async ({ params, body, user }) => {
    const id = idOf(params.id);
    const chat = (await db.query('SELECT buyer_id, seller_id FROM chats WHERE id = $1', [id])).rows[0];
    if (!chat || (Number(chat.buyer_id) !== user.id && Number(chat.seller_id) !== user.id)) throw fail(404, '채팅방을 찾을 수 없어요');
    const text = String(body.text || '').trim();
    if (!text || text.length > 500) throw fail(400, '메시지를 1~500자로 입력해 주세요');
    const otherId = Number(chat.buyer_id) === user.id ? Number(chat.seller_id) : Number(chat.buyer_id);
    // 어느 쪽이 차단했는지는 알려주지 않아요
    if (await blockedBetween(user.id, otherId)) throw fail(403, '메시지를 보낼 수 없어요');
    if (limited(`msg:${user.id}`, 60, 60 * 1000)) throw fail(429, '메시지를 너무 빨리 보내고 있어요. 잠시 후 다시 시도해 주세요');
    const r = await db.query('INSERT INTO messages (chat_id, sender_id, body, created_at) VALUES ($1, $2, $3, $4) RETURNING id, chat_id, sender_id, body, created_at',
      [id, user.id, text, Date.now()]);
    const sent = mapMsg(r.rows[0]);
    pushMessage(id, sent, user.id, otherId);
    // 데모 계정(가짜 판매자)과의 채팅이면 잠시 후, 보낸 내용과 상품에 맞춰 자동 응답
    (async () => {
      const res = await db.query('SELECT is_demo FROM users WHERE id = $1', [otherId]);
      if (Number(res.rows[0] && res.rows[0].is_demo) !== 1) return;
      const info = (await db.query(
        `SELECT i.title, i.price, i.status, i.dong,
                (SELECT COUNT(*) FROM messages m WHERE m.chat_id = c.id AND m.sender_id = $2) AS replied,
                (SELECT m.body FROM messages m WHERE m.chat_id = c.id AND m.sender_id = $2 ORDER BY m.id DESC LIMIT 1) AS last_reply
         FROM chats c JOIN items i ON i.id = c.item_id WHERE c.id = $1`, [id, otherId])).rows[0];
      if (!info) return;
      const reply = demoReply({
        text, item: { title: info.title, price: Number(info.price), status: info.status, dong: info.dong },
        first: Number(info.replied) === 0, lastReply: info.last_reply || '',
      });
      setTimeout(() => {
        db.query('INSERT INTO messages (chat_id, sender_id, body, created_at) VALUES ($1, $2, $3, $4) RETURNING id, chat_id, sender_id, body, created_at',
          [id, otherId, reply, Date.now()])
          .then((rr) => pushMessage(id, mapMsg(rr.rows[0]), otherId, user.id))
          .catch(() => {});
      }, 700 + Math.floor(Math.random() * 800)); // 사람처럼 0.7~1.5초 뒤에 답해요
    })().catch(() => {});
    return created(sent);
  });

  // ---- 관리자 (ADMIN_TOKEN 환경변수를 설정한 서버에서만 켜져요. 요청마다 X-Admin-Token 헤더로 확인) ----
  function requireAdmin(req) {
    if (!adminToken) throw fail(404, '관리자 기능이 꺼져 있어요. 서버에 ADMIN_TOKEN을 설정해 주세요');
    const failKey = `admin-fail:${clientIp(req)}`;
    const recent = (hits.get(failKey) || []).filter((t) => Date.now() - t < 15 * 60 * 1000);
    if (recent.length >= 10) throw fail(429, '시도가 너무 많아요. 잠시 후 다시 시도해 주세요');
    const a = Buffer.from(sha256(String(req.headers['x-admin-token'] || ''))), b = Buffer.from(sha256(adminToken));
    if (!crypto.timingSafeEqual(a, b)) { limited(failKey, 10, 15 * 60 * 1000); throw fail(401, '관리자 토큰이 올바르지 않아요'); }
  }
  const adminRoute = (method, pattern, handler) => route(method, pattern, (ctx) => { requireAdmin(ctx.req); return handler(ctx); }, { pub: true });
  const likeOf = (q) => '%' + String(q || '').toLowerCase().replace(/[\\%_]/g, (c) => '\\' + c) + '%';

  async function banUser(userId, reason) {
    if (!(await db.query('SELECT 1 FROM users WHERE id = $1', [userId])).rows.length) throw fail(404, '존재하지 않는 사용자예요');
    await db.query('INSERT INTO bans (user_id, reason, created_at) VALUES ($1, $2, $3) ON CONFLICT (user_id) DO NOTHING', [userId, String(reason || '').slice(0, 200), Date.now()]);
    await db.query('DELETE FROM sessions WHERE user_id = $1', [userId]); // 로그인 중이던 기기도 모두 풀려요
    hub.kick(userId);
  }

  adminRoute('GET', '/api/admin/stats', async () => {
    const n = async (sql) => Number((await db.query(sql)).rows[0].n);
    return {
      users: await n('SELECT COUNT(*) AS n FROM users WHERE is_demo = 0'), items: await n('SELECT COUNT(*) AS n FROM items'),
      chats: await n('SELECT COUNT(*) AS n FROM chats'), messages: await n('SELECT COUNT(*) AS n FROM messages'),
      trades: await n('SELECT COUNT(*) AS n FROM trades'), bans: await n('SELECT COUNT(*) AS n FROM bans'),
      openReports: await n('SELECT COUNT(*) AS n FROM reports r WHERE NOT EXISTS (SELECT 1 FROM report_resolutions x WHERE x.report_id = r.id)'),
      online: hub.count(),
    };
  });

  adminRoute('GET', '/api/admin/reports', async ({ query }) => {
    const done = query.status === 'done';
    const { rows } = await db.query(
      `SELECT r.id, r.reason, r.created_at, r.item_id, r.user_id, ru.nickname AS reporter_nickname,
         i.title AS item_title, i.seller_id AS item_seller_id, su.nickname AS item_seller_nickname, tu.nickname AS target_nickname,
         rr.action AS resolution, rr.created_at AS resolved_at
       FROM reports r JOIN users ru ON ru.id = r.reporter_id
       LEFT JOIN items i ON i.id = r.item_id LEFT JOIN users su ON su.id = i.seller_id
       LEFT JOIN users tu ON tu.id = r.user_id LEFT JOIN report_resolutions rr ON rr.report_id = r.id
       WHERE rr.report_id IS ${done ? 'NOT ' : ''}NULL ORDER BY r.id DESC LIMIT 100`);
    const label = Object.fromEntries(REPORT_REASONS);
    return rows.map((r) => ({
      id: Number(r.id), reason: r.reason, reasonLabel: label[r.reason] || r.reason, createdAt: Number(r.created_at),
      reporter: r.reporter_nickname,
      target: r.item_id
        ? { kind: 'item', id: Number(r.item_id), title: r.item_title, userId: Number(r.item_seller_id), nickname: r.item_seller_nickname }
        : { kind: 'user', id: Number(r.user_id), userId: Number(r.user_id), nickname: r.target_nickname },
      resolution: r.resolution || null, resolvedAt: r.resolved_at ? Number(r.resolved_at) : null,
    }));
  });

  adminRoute('POST', '/api/admin/reports/:id/resolve', async ({ params, body }) => {
    const id = idOf(params.id);
    if (!['dismiss', 'delete_item', 'ban_user'].includes(body.action)) throw fail(400, '처리 방법을 선택해 주세요');
    const r = (await db.query(
      `SELECT r.id, r.item_id, r.user_id, i.seller_id AS item_seller_id,
         (SELECT 1 FROM report_resolutions x WHERE x.report_id = r.id) AS done
       FROM reports r LEFT JOIN items i ON i.id = r.item_id WHERE r.id = $1`, [id])).rows[0];
    if (!r) throw fail(404, '신고를 찾을 수 없어요');
    if (r.done) throw fail(409, '이미 처리된 신고예요');
    if (body.action === 'delete_item') {
      if (!r.item_id) throw fail(400, '게시글 신고에만 쓸 수 있어요');
      await db.query('DELETE FROM items WHERE id = $1', [Number(r.item_id)]); // 이 글에 대한 신고도 함께 사라져요
      return { ok: true, removed: true };
    }
    if (body.action === 'ban_user') await banUser(Number(r.item_id ? r.item_seller_id : r.user_id), `신고 처리 #${id}`);
    await db.query('INSERT INTO report_resolutions (report_id, action, created_at) VALUES ($1, $2, $3)', [id, body.action, Date.now()]);
    return { ok: true };
  });

  adminRoute('GET', '/api/admin/users', async ({ query }) => {
    const { rows } = await db.query(
      `SELECT u.id, u.email, u.nickname, u.dong, u.is_demo, u.created_at,
         (SELECT COUNT(*) FROM items it WHERE it.seller_id = u.id) AS item_count,
         (SELECT COUNT(*) FROM reports r WHERE r.user_id = u.id OR r.item_id IN (SELECT id FROM items WHERE seller_id = u.id)) AS report_count,
         b.reason AS ban_reason, b.created_at AS banned_at
       FROM users u LEFT JOIN bans b ON b.user_id = u.id
       WHERE LOWER(u.nickname) LIKE $1 ESCAPE '\\' OR LOWER(u.email) LIKE $1 ESCAPE '\\'
       ORDER BY u.id DESC LIMIT 50`, [likeOf(query.q)]);
    return rows.map((r) => ({
      id: Number(r.id), email: r.email, nickname: r.nickname, dong: r.dong, demo: Number(r.is_demo) === 1, createdAt: Number(r.created_at),
      itemCount: Number(r.item_count), reportCount: Number(r.report_count),
      banned: r.banned_at !== null && r.banned_at !== undefined, banReason: r.ban_reason || '',
    }));
  });
  adminRoute('POST', '/api/admin/users/:id/ban', async ({ params, body }) => { await banUser(idOf(params.id), body.reason); return { ok: true }; });
  adminRoute('DELETE', '/api/admin/users/:id/ban', async ({ params }) => { await db.query('DELETE FROM bans WHERE user_id = $1', [idOf(params.id)]); return { ok: true }; });

  adminRoute('GET', '/api/admin/items', async ({ query }) => {
    const { rows } = await db.query(
      `SELECT i.id, i.title, i.price, i.status, i.dong, i.created_at, u.id AS seller_id, u.nickname AS seller_nickname
       FROM items i JOIN users u ON u.id = i.seller_id
       WHERE LOWER(i.title) LIKE $1 ESCAPE '\\' OR LOWER(u.nickname) LIKE $1 ESCAPE '\\'
       ORDER BY i.id DESC LIMIT 50`, [likeOf(query.q)]);
    return rows.map((r) => ({ id: Number(r.id), title: r.title, price: Number(r.price), status: r.status, dong: r.dong, createdAt: Number(r.created_at), seller: { id: Number(r.seller_id), nickname: r.seller_nickname } }));
  });
  adminRoute('DELETE', '/api/admin/items/:id', async ({ params }) => {
    const del = await db.query('DELETE FROM items WHERE id = $1 RETURNING id', [idOf(params.id)]);
    if (!del.rows.length) throw fail(404, '게시글을 찾을 수 없어요');
    return { ok: true };
  });

  // ---- 요청 처리 ----
  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0; const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) { reject(fail(413, '요청이 너무 커요')); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        try { const v = JSON.parse(Buffer.concat(chunks).toString('utf8')); resolve(v && typeof v === 'object' ? v : {}); }
        catch { reject(fail(400, '잘못된 JSON이에요')); }
      });
      req.on('error', reject);
    });
  }

  function send(res, status, body, headers = {}) {
    if (Buffer.isBuffer(body)) {
      res.writeHead(status, headers);
      return res.end(body);
    }
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
  }

  async function handleApi(req, res, url) {
    if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method) && !sameOrigin(req)) throw fail(403, '허용되지 않은 요청이에요');
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.re.exec(url.pathname);
      if (!m) continue;
      const params = {};
      r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));
      const user = r.pub ? null : await currentUser(req);
      if (!r.pub && !user) throw fail(401, '로그인이 필요해요');
      const body = ['POST', 'PATCH', 'PUT'].includes(req.method) ? await readBody(req) : {};
      const out = await r.handler({ params, body, query: Object.fromEntries(url.searchParams), user, req });
      return out instanceof Reply ? send(res, out.status, out.body, out.headers) : send(res, 200, out);
    }
    throw fail(404, '존재하지 않는 API예요');
  }

  const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    if (IS_PROD) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/healthz') return send(res, 200, { ok: true });
      if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);

      const rel = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname);
      const file = path.normalize(path.join(PUBLIC_DIR, rel));
      if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
      fs.readFile(file, (err, buf) => {
        if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Not found'); }
        res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
        res.end(buf);
      });
    } catch (e) {
      if (res.headersSent) return res.end();
      if (e instanceof URIError) return send(res, 400, { error: '잘못된 요청이에요' });
      if (Number.isInteger(e.status)) return send(res, e.status, { error: e.message });
      console.error('[error]', req.method, req.url, e);
      send(res, 500, { error: '서버 오류가 발생했어요. 잠시 후 다시 시도해 주세요.' });
    }
  });

  // 실시간 연결(WebSocket): 로그인 쿠키로 확인해요
  hub = attachWebSocket(server, { authenticate: (req) => currentUser(req) });
  const closeServer = server.close.bind(server);
  server.close = (cb) => { hub.closeAll(); return closeServer(cb); }; // 열려 있는 실시간 연결 때문에 종료가 늦어지지 않게
  return server;
}

// ───────── 실행 ─────────
async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL 환경변수가 필요해요. .env.example을 참고해 주세요.');
    process.exit(1);
  }
  const { createPgDb } = require('./db');
  const db = createPgDb(url);
  try {
    await init(db);
  } catch (e) {
    console.error('DB 초기화에 실패했어요:', e.message);
    process.exit(1);
  }
  const verifyEmail = String(process.env.EMAIL_VERIFICATION || '').toLowerCase() !== 'off';
  let mailer = verifyEmail ? createMailer() : consoleMailer;
  if (!verifyEmail) {
    console.warn('[주의] 이메일 인증이 꺼져 있어요(EMAIL_VERIFICATION=off). 누구나 아무 이메일로 가입할 수 있으니 시연용으로만 쓰세요.');
  } else if (!mailer) {
    if (IS_PROD) {
      console.error('인증 메일 설정이 필요해요. MAIL_PROVIDER와 관련 환경변수(.env.example 참고)를 설정해 주세요. (시연용이면 EMAIL_VERIFICATION=off)');
      process.exit(1);
    }
    console.warn('[개발 모드] 메일 설정이 없어서 인증 코드를 이 터미널에 출력해요.');
    mailer = consoleMailer;
  } else {
    console.log(`메일 발송 방식: ${mailer.provider}`);
  }
  const port = process.env.PORT || 3000;
  if (process.env.ADMIN_TOKEN && process.env.ADMIN_TOKEN.length < 16) console.warn('[주의] ADMIN_TOKEN이 16자보다 짧아서 관리자 기능을 켜지 않았어요.');
  else if (process.env.ADMIN_TOKEN) console.log('관리자 기능이 켜져 있어요: /#/admin');
  const server = createServer(db, { mailer, verifyEmail, adminToken: process.env.ADMIN_TOKEN });
  server.listen(port, '0.0.0.0', () => console.log(`당근마켓 클론 서버 실행 중: http://localhost:${port}`));
  const shutdown = () => { server.close(() => db.close().finally(() => process.exit(0))); setTimeout(() => process.exit(0), 5000).unref(); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (require.main === module) main();
module.exports = { createServer, REPORT_REASONS };
