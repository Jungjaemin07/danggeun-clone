// 서버 API 통합 테스트: node --no-warnings test/run.js  (Node 22.5+, 외부 패키지 불필요)
'use strict';
const assert = require('node:assert/strict');
const { createServer } = require('../server');
const { demoReply, parseOffer } = require('../autoreply');
const { init } = require('../schema');
const { createSqliteDb } = require('./sqlite-shim');

// 1x1 투명 PNG
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 실제 메일 대신 발송 내역을 모아 두는 가짜 메일러
const outbox = [];
const mailer = { fail: false, async sendCode(to, code, purpose = 'signup') { if (mailer.fail) throw new Error('smtp down'); outbox.push({ to, code, purpose }); } };
const lastCode = (to) => [...outbox].reverse().find((m) => m.to === to && m.purpose === 'signup')?.code;
const lastReset = (to) => [...outbox].reverse().find((m) => m.to === to && m.purpose === 'reset')?.code;

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✓', name); }
  catch (e) { console.error('  ✗', name, '\n   ', e.message); process.exitCode = 1; }
}

(async () => {
  const db = createSqliteDb();
  await init(db);
  const server = createServer(db, { mailer, mailIpLimit: 1000 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  // 쿠키를 들고 다니는 간단한 클라이언트
  function client() {
    let cookie = '';
    const call = async (method, path, body, headers = {}) => {
      const res = await fetch(base + path, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      });
      const set = res.headers.getSetCookie?.() || [];
      for (const c of set) { const kv = c.split(';')[0]; cookie = kv.endsWith('=') ? '' : kv; }
      const ct = res.headers.get('content-type') || '';
      const data = ct.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
      return { status: res.status, data, headers: res.headers, setCookie: set };
    };
    return { call, get: (p) => call('GET', p), post: (p, b) => call('POST', p, b || {}), patch: (p, b) => call('PATCH', p, b), del: (p) => call('DELETE', p) };
  }

  // 가입 → 메일의 코드로 인증까지 한 번에
  async function register(c, f) {
    const email = f.email.toLowerCase();
    const r1 = await c.post('/api/auth/signup', f);
    assert.equal(r1.status, 202, JSON.stringify(r1.data));
    return c.post('/api/auth/verify', { email, code: lastCode(email) });
  }

  const guest = client();
  const A = client();
  const B = client();

  console.log('인증');
  await test('로그인 없이 보호된 API는 401', async () => {
    assert.equal((await guest.get('/api/me')).status, 401);
    assert.equal((await guest.get('/api/items')).status, 401);
    assert.equal((await guest.get('/api/chats')).status, 401);
  });
  await test('meta와 healthz는 공개', async () => {
    assert.equal((await guest.get('/api/meta')).status, 200);
    assert.equal((await guest.get('/healthz')).status, 200);
  });
  await test('회원가입 입력 검증', async () => {
    assert.equal((await guest.post('/api/auth/signup', { email: 'bad', nickname: '에이', password: 'password1' })).status, 400);
    assert.equal((await guest.post('/api/auth/signup', { email: 'a@test.com', nickname: '에', password: 'password1' })).status, 400);
    assert.equal((await guest.post('/api/auth/signup', { email: 'a@test.com', nickname: '에이', password: 'short' })).status, 400);
  });
  await test('회원가입 성공 + HttpOnly 쿠키, 비밀번호는 응답에 없음', async () => {
    const r = await register(A, { email: 'A@Test.com', nickname: '에이유저', password: 'password1', dong: '초지동' });
    assert.equal(r.status, 201);
    assert.equal(r.data.email, 'a@test.com');
    assert.equal(r.data.dong, '초지동');
    assert.equal(r.data.manner, 36.5);
    assert.ok(!('pw_hash' in r.data) && !JSON.stringify(r.data).includes('scrypt'));
    assert.ok(/HttpOnly/i.test(r.setCookie[0]) && /SameSite=Lax/i.test(r.setCookie[0]));
  });
  await test('이메일 중복 가입은 409', async () => {
    assert.equal((await guest.post('/api/auth/signup', { email: 'a@test.com', nickname: '다른사람', password: 'password1' })).status, 409);
  });
  await test('로그인 상태에서 /api/me 조회', async () => {
    const r = await A.get('/api/me');
    assert.equal(r.status, 200);
    assert.equal(r.data.nickname, '에이유저');
  });
  await test('틀린 비밀번호 401, 맞는 비밀번호 200', async () => {
    const c = client();
    assert.equal((await c.post('/api/auth/login', { email: 'a@test.com', password: 'wrongpass1' })).status, 401);
    assert.equal((await c.post('/api/auth/login', { email: 'a@test.com', password: 'password1' })).status, 200);
    assert.equal((await c.get('/api/me')).status, 200);
  });
  await test('데모 계정으로는 로그인 불가', async () => {
    assert.equal((await client().post('/api/auth/login', { email: 'demo1@demo.invalid', password: 'disabled' })).status, 401);
  });
  await test('로그아웃하면 세션이 무효화', async () => {
    const c = client();
    await c.post('/api/auth/login', { email: 'a@test.com', password: 'password1' });
    const cookieBefore = (await c.get('/api/me')).status;
    assert.equal(cookieBefore, 200);
    assert.equal((await c.post('/api/auth/logout')).status, 200);
    assert.equal((await c.get('/api/me')).status, 401);
  });
  await test('다른 출처(Origin)의 쓰기 요청은 403', async () => {
    const r = await A.call('POST', '/api/items/1/like', {}, { Origin: 'https://evil.example' });
    assert.equal(r.status, 403);
  });

  console.log('이메일 인증');
  const V = 'v1@test.com';
  await test('가입 요청만으로는 계정이 안 만들어지고, 6자리 코드가 메일로 감', async () => {
    const r = await guest.post('/api/auth/signup', { email: V, nickname: '인증유저', password: 'password1' });
    assert.equal(r.status, 202);
    assert.equal(r.data.needsVerification, true);
    assert.ok(!r.setCookie.length, '인증 전에는 세션이 없어야 함');
    assert.match(lastCode(V), /^\d{6}$/);
    assert.equal((await client().post('/api/auth/login', { email: V, password: 'password1' })).status, 401, '인증 전 로그인 불가');
  });
  await test('인증 메일 재요청은 60초 대기', async () => {
    const r = await guest.post('/api/auth/signup', { email: V, nickname: '인증유저', password: 'password1' });
    assert.equal(r.status, 429);
    assert.equal((await guest.post('/api/auth/resend', { email: V })).status, 429);
  });
  await test('틀린 코드는 400, 5번 틀리면 잠기고 코드를 다시 받으면 풀림', async () => {
    const right = lastCode(V);
    const wrong = right === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) assert.equal((await guest.post('/api/auth/verify', { email: V, code: wrong })).status, 400);
    assert.equal((await guest.post('/api/auth/verify', { email: V, code: right })).status, 429, '잠금 후에는 맞는 코드도 거부');
    await db.query('UPDATE pending_signups SET last_sent_at = 0 WHERE email = $1', [V]);
    assert.equal((await guest.post('/api/auth/resend', { email: V })).status, 200);
    assert.equal((await guest.post('/api/auth/verify', { email: V, code: right })).status, 400, '이전 코드는 무효');
  });
  await test('형식이 틀린 코드는 400', async () => {
    assert.equal((await guest.post('/api/auth/verify', { email: V, code: 'abc' })).status, 400);
  });
  await test('만료된 코드는 거부하고, 재전송하면 새 코드로 인증됨', async () => {
    await db.query('UPDATE pending_signups SET expires_at = 1 WHERE email = $1', [V]);
    assert.equal((await guest.post('/api/auth/verify', { email: V, code: lastCode(V) })).status, 400);
    await db.query('UPDATE pending_signups SET last_sent_at = 0 WHERE email = $1', [V]);
    assert.equal((await guest.post('/api/auth/resend', { email: V })).status, 200);
  });
  await test('올바른 코드로 인증하면 계정 생성 + 로그인, 같은 코드 재사용은 불가', async () => {
    const c = client();
    const code = lastCode(V);
    const r = await c.post('/api/auth/verify', { email: V, code });
    assert.equal(r.status, 201);
    assert.equal(r.data.nickname, '인증유저');
    assert.ok(/HttpOnly/i.test(r.setCookie[0]));
    assert.equal((await c.get('/api/me')).status, 200);
    assert.equal((await guest.post('/api/auth/verify', { email: V, code })).status, 400);
    assert.equal((await client().post('/api/auth/login', { email: V, password: 'password1' })).status, 200);
    assert.equal((await guest.post('/api/auth/signup', { email: V, nickname: '다른사람', password: 'password1' })).status, 409);
  });
  await test('다시 가입 요청하면 새 정보와 새 코드로 덮어씀(이전 코드 무효)', async () => {
    const E = 'v2@test.com';
    await guest.post('/api/auth/signup', { email: E, nickname: '처음이름', password: 'password1' });
    const first = lastCode(E);
    await db.query('UPDATE pending_signups SET last_sent_at = 0 WHERE email = $1', [E]);
    await guest.post('/api/auth/signup', { email: E, nickname: '바뀐이름', password: 'password1' });
    const second = lastCode(E);
    if (first !== second) assert.equal((await guest.post('/api/auth/verify', { email: E, code: first })).status, 400);
    const r = await guest.post('/api/auth/verify', { email: E, code: second });
    assert.equal(r.status, 201);
    assert.equal(r.data.nickname, '바뀐이름');
  });
  await test('메일 발송이 실패하면 502, 가입 대기 정보도 남지 않음', async () => {
    mailer.fail = true;
    const E = 'v3@test.com';
    const r = await guest.post('/api/auth/signup', { email: E, nickname: '실패유저', password: 'password1' });
    mailer.fail = false;
    assert.equal(r.status, 502);
    assert.equal((await db.query('SELECT 1 FROM pending_signups WHERE email = $1', [E])).rows.length, 0);
  });
  await test('가입 요청이 없는 이메일의 인증/재전송은 400', async () => {
    assert.equal((await guest.post('/api/auth/verify', { email: 'nobody@test.com', code: '123456' })).status, 400);
    assert.equal((await guest.post('/api/auth/resend', { email: 'nobody@test.com' })).status, 400);
  });

  console.log('상품');
  let myItem;
  await test('데모 상품 목록과 동네/카테고리/검색 필터', async () => {
    const all = (await A.get('/api/items')).data;
    assert.equal(all.length, 10);
    assert.ok(all[0].createdAt >= all[all.length - 1].createdAt, '최신순');
    assert.ok(!('image' in all[0]) && 'hasImage' in all[0]);
    assert.equal((await A.get('/api/items?dong=' + encodeURIComponent('고잔동'))).data.length, 4);
    assert.equal((await A.get('/api/items?category=' + encodeURIComponent('도서'))).data.length, 1);
    assert.equal((await A.get('/api/items?q=' + encodeURIComponent('아이패드'))).data.length, 1);
    assert.equal((await A.get('/api/items?q=%25')).data.length, 0, '% 문자는 와일드카드가 아님');
  });
  await test('상품 등록 검증', async () => {
    const ok = { title: '내 상품', category: '기타', price: 1000, desc: '설명', emoji: '📦' };
    assert.equal((await A.post('/api/items', { ...ok, title: '' })).status, 400);
    assert.equal((await A.post('/api/items', { ...ok, price: '' })).status, 400);
    assert.equal((await A.post('/api/items', { ...ok, price: -1 })).status, 400);
    assert.equal((await A.post('/api/items', { ...ok, category: '없는카테고리' })).status, 400);
    assert.equal((await A.post('/api/items', { ...ok, image: 'data:text/html;base64,PHNjcmlwdD4=' })).status, 400);
  });
  await test('이미지 포함 상품 등록 + 이미지 엔드포인트', async () => {
    const r = await A.post('/api/items', { title: '내 상품', category: '기타', price: 1000, desc: '설명', emoji: '📦', image: PNG });
    assert.equal(r.status, 201);
    myItem = r.data;
    assert.equal(myItem.hasImage, true);
    assert.equal(myItem.dong, '초지동');
    assert.equal(myItem.seller.nickname, '에이유저');
    const img = await guest.get(`/api/items/${myItem.id}/image`);
    assert.equal(img.status, 200);
    assert.equal(img.headers.get('content-type'), 'image/png');
    assert.ok(img.data.length > 20);
    assert.equal((await guest.get('/api/items/1/image')).status, 404, '이미지 없는 상품');
  });
  await test('조회수: 남의 글은 +1, 내 글은 그대로', async () => {
    const other = (await A.get('/api/items/1')).data;
    const again = (await A.get('/api/items/1')).data;
    assert.equal(again.views, other.views + 1);
    const mine1 = (await A.get(`/api/items/${myItem.id}`)).data;
    const mine2 = (await A.get(`/api/items/${myItem.id}`)).data;
    assert.equal(mine2.views, mine1.views);
  });
  await test('남의 상품은 수정/삭제 불가(403), 존재하지 않는 id는 404', async () => {
    assert.equal((await A.patch('/api/items/1', { status: 'sold' })).status, 403);
    assert.equal((await A.del('/api/items/1')).status, 403);
    assert.equal((await A.get('/api/items/99999')).status, 404);
    assert.equal((await A.get('/api/items/abc')).status, 404);
  });
  await test('내 상품 상태 변경', async () => {
    const r = await A.patch(`/api/items/${myItem.id}`, { status: 'reserved' });
    assert.equal(r.data.status, 'reserved');
    assert.equal((await A.patch(`/api/items/${myItem.id}`, { status: 'weird' })).status, 400);
  });
  await test('관심 토글과 관심 목록(사용자별로 분리)', async () => {
    await register(B, { email: 'b@test.com', nickname: '비유저', password: 'password1' });
    let r = await B.post(`/api/items/${myItem.id}/like`);
    assert.deepEqual([r.data.liked, r.data.likeCount], [true, 1]);
    assert.equal((await B.get('/api/items?liked=1')).data.length, 1);
    assert.equal((await A.get('/api/items?liked=1')).data.length, 0, 'A의 관심목록에는 없어야 함');
    assert.equal((await B.get(`/api/items/${myItem.id}`)).data.liked, true);
    r = await B.post(`/api/items/${myItem.id}/like`);
    assert.deepEqual([r.data.liked, r.data.likeCount], [false, 0]);
  });

  console.log('채팅 / 매너');
  let chatId;
  await test('내 상품에는 채팅 불가, 남의 상품에는 가능(중복 생성 안 됨)', async () => {
    assert.equal((await A.post('/api/chats', { itemId: myItem.id })).status, 400);
    const c1 = await B.post('/api/chats', { itemId: myItem.id });
    const c2 = await B.post('/api/chats', { itemId: myItem.id });
    assert.equal(c1.status, 200);
    assert.equal(c1.data.id, c2.data.id);
    assert.equal(c1.data.other.nickname, '에이유저');
    chatId = c1.data.id;
  });
  await test('구매자 메시지 → 판매자(실제 사용자)도 채팅 목록에서 확인하고 답장', async () => {
    assert.equal((await B.post(`/api/chats/${chatId}/messages`, { text: '' })).status, 400);
    const m = await B.post(`/api/chats/${chatId}/messages`, { text: '안녕하세요' });
    assert.equal(m.status, 201);
    const list = (await A.get('/api/chats')).data;
    assert.equal(list.length, 1);
    assert.equal(list[0].other.nickname, '비유저');
    assert.equal(list[0].lastMessage, '안녕하세요');
    await A.post(`/api/chats/${chatId}/messages`, { text: '네, 판매 중이에요' });
    const room = (await B.get(`/api/chats/${chatId}`)).data;
    assert.deepEqual(room.messages.map((x) => x.text), ['안녕하세요', '네, 판매 중이에요']);
  });
  await test('?after= 로 새 메시지만 가져오기', async () => {
    const room = (await B.get(`/api/chats/${chatId}`)).data;
    const after = (await B.get(`/api/chats/${chatId}?after=${room.messages[0].id}`)).data;
    assert.equal(after.messages.length, 1);
  });
  await test('제3자는 채팅방에 접근 불가', async () => {
    const C = client();
    await register(C, { email: 'c@test.com', nickname: '씨유저', password: 'password1' });
    assert.equal((await C.get(`/api/chats/${chatId}`)).status, 404);
    assert.equal((await C.post(`/api/chats/${chatId}/messages`, { text: '엿보기' })).status, 404);
    assert.equal((await C.get('/api/chats')).data.length, 0);
  });
  await test('데모 판매자와 채팅하면 자동 응답이 옴', async () => {
    const chat = (await B.post('/api/chats', { itemId: 1 })).data;
    await B.post(`/api/chats/${chat.id}/messages`, { text: '문의드려요' });
    await sleep(1800);
    const room = (await B.get(`/api/chats/${chat.id}`)).data;
    assert.equal(room.messages.length, 2);
    assert.notEqual(room.messages[1].senderId, room.messages[0].senderId);
  });
  await test('매너 평가: 채팅한 상대만, 상대당 1표(재평가 시 변경)', async () => {
    const C = client();
    await C.post('/api/auth/login', { email: 'c@test.com', password: 'password1' });
    const a = (await A.get('/api/me')).data;
    assert.equal((await C.post(`/api/users/${a.id}/review`, { rating: 'good' })).status, 403, '채팅 안 한 사이');
    assert.equal((await B.post(`/api/users/${a.id}/review`, { rating: 'meh' })).status, 400);
    assert.equal((await A.post(`/api/users/${a.id}/review`, { rating: 'good' })).status, 400, '자기 자신');
    assert.equal((await B.post(`/api/users/${a.id}/review`, { rating: 'good' })).data.manner, 37);
    assert.equal((await B.post(`/api/users/${a.id}/review`, { rating: 'good' })).data.manner, 37, '중복 투표는 그대로');
    assert.equal((await B.post(`/api/users/${a.id}/review`, { rating: 'bad' })).data.manner, 36);
    assert.equal((await A.get('/api/me')).data.manner, 36);
  });
  await test('상품 삭제 시 채팅·이미지도 함께 정리', async () => {
    assert.equal((await A.del(`/api/items/${myItem.id}`)).status, 200);
    assert.equal((await B.get(`/api/chats/${chatId}`)).status, 404);
    assert.equal((await guest.get(`/api/items/${myItem.id}/image`)).status, 404);
  });

  console.log('내 정보');
  await test('동네/닉네임 변경과 검증', async () => {
    assert.equal((await A.patch('/api/me', { dong: '없는동' })).status, 400);
    assert.equal((await A.patch('/api/me', { nickname: 'x' })).status, 400);
    const r = await A.patch('/api/me', { dong: '와동', nickname: '새닉네임' });
    assert.deepEqual([r.data.dong, r.data.nickname], ['와동', '새닉네임']);
  });
  await test('로그인 시도 제한 (429)', async () => {
    const c = client();
    let last;
    for (let i = 0; i < 12; i++) last = await c.post('/api/auth/login', { email: 'limit@test.com', password: 'wrongpass1' });
    assert.equal(last.status, 429);
  });
  await test('정적 파일과 경로 이탈 차단', async () => {
    const html = await guest.get('/');
    assert.equal(html.status, 200);
    const raw = await fetch(base + '/..%2fserver.js');
    assert.ok([403, 404].includes(raw.status));
  });

  console.log('비밀번호 재설정');
  const resetReq = (email) => guest.post('/api/auth/reset/request', { email });
  const resetConfirm = (email, code, password) => guest.post('/api/auth/reset/confirm', { email, code, password });
  const otherCode = (c) => (c === '000000' ? '111111' : '000000');
  await test('메타에 재설정 가능 여부와 신고 사유 목록이 있음', async () => {
    const m = (await guest.get('/api/meta')).data;
    assert.equal(m.passwordReset, true);
    assert.ok(m.reportReasons.length >= 3 && m.reportReasons[0].id && m.reportReasons[0].label);
  });
  await test('가입 안 된 이메일·데모 계정도 같은 응답이지만 메일은 가지 않음', async () => {
    const before = outbox.length;
    for (const email of ['ghost@test.com', 'demo1@demo.invalid']) {
      const r = await resetReq(email);
      assert.equal(r.status, 200);
      assert.equal(r.data.ok, true);
    }
    assert.equal(outbox.length, before);
    assert.equal((await db.query('SELECT 1 FROM password_resets')).rows.length, 0);
    assert.equal((await resetReq('bad')).status, 400);
  });
  const R1 = client();
  await test('재설정 요청 → 코드 메일, 1분 안 재요청은 429(없는 이메일도 동일), 짧은 비밀번호·틀린 코드 거부', async () => {
    await register(R1, { email: 'r1@test.com', nickname: '재설정1', password: 'oldpassword1' });
    assert.equal((await resetReq('r1@test.com')).status, 200);
    const code = lastReset('r1@test.com');
    assert.match(code, /^\d{6}$/);
    assert.equal((await resetReq('r1@test.com')).status, 429);
    assert.equal((await resetReq('ghost@test.com')).status, 429, '가입 여부와 상관없이 같은 제한');
    assert.equal((await resetConfirm('r1@test.com', code, 'short')).status, 400);
    assert.equal((await resetConfirm('r1@test.com', otherCode(code), 'newpassword9')).status, 400);
    assert.equal((await client().post('/api/auth/login', { email: 'r1@test.com', password: 'oldpassword1' })).status, 200, '아직 비밀번호는 그대로');
  });
  await test('올바른 코드로 변경: 새 비밀번호로만 로그인, 기존 로그인 해제, 코드 재사용 불가', async () => {
    const code = lastReset('r1@test.com');
    assert.equal((await R1.get('/api/me')).status, 200);
    assert.equal((await resetConfirm('r1@test.com', code, 'newpassword9')).status, 200);
    assert.equal((await R1.get('/api/me')).status, 401, '이전에 로그인한 기기는 로그아웃');
    assert.equal((await client().post('/api/auth/login', { email: 'r1@test.com', password: 'oldpassword1' })).status, 401);
    assert.equal((await client().post('/api/auth/login', { email: 'r1@test.com', password: 'newpassword9' })).status, 200);
    assert.equal((await resetConfirm('r1@test.com', code, 'another-pass1')).status, 400);
  });
  await test('만료된 코드는 거부', async () => {
    await register(client(), { email: 'r2@test.com', nickname: '재설정2', password: 'oldpassword1' });
    await resetReq('r2@test.com');
    await db.query('UPDATE password_resets SET expires_at = 1 WHERE email = $1', ['r2@test.com']);
    assert.equal((await resetConfirm('r2@test.com', lastReset('r2@test.com'), 'newpassword9')).status, 400);
  });
  await test('5번 틀리면 잠기고 맞는 코드도 거부, 비밀번호는 그대로', async () => {
    await register(client(), { email: 'r3@test.com', nickname: '재설정3', password: 'oldpassword1' });
    await resetReq('r3@test.com');
    const right = lastReset('r3@test.com');
    for (let i = 0; i < 5; i++) assert.equal((await resetConfirm('r3@test.com', otherCode(right), 'newpassword9')).status, 400);
    assert.equal((await resetConfirm('r3@test.com', right, 'newpassword9')).status, 429);
    assert.equal((await client().post('/api/auth/login', { email: 'r3@test.com', password: 'oldpassword1' })).status, 200);
  });

  console.log('게시글 수정');
  let ed;
  await test('제목·카테고리·가격·설명·이모지 수정 (동네·상태·작성 시각은 그대로)', async () => {
    ed = (await A.post('/api/items', { title: '수정 전', category: '기타', price: 1000, desc: '전', emoji: '📦' })).data;
    const r = await A.patch(`/api/items/${ed.id}`, { title: '수정 후', category: '도서', price: 2500.9, desc: '후', emoji: '📚' });
    assert.equal(r.status, 200);
    assert.deepEqual([r.data.title, r.data.category, r.data.price, r.data.desc, r.data.emoji], ['수정 후', '도서', 2500, '후', '📚']);
    assert.deepEqual([r.data.dong, r.data.status, r.data.createdAt], [ed.dong, 'sale', ed.createdAt]);
  });
  await test('보내지 않은 항목은 그대로, 잘못된 값이 하나라도 있으면 아무것도 저장하지 않음', async () => {
    const r1 = await A.patch(`/api/items/${ed.id}`, { price: 3000 });
    assert.deepEqual([r1.data.title, r1.data.price], ['수정 후', 3000]);
    const bads = [{ title: '  ' }, { title: 'x'.repeat(61) }, { price: -1 }, { price: '' }, { category: '없는카테고리' }, { image: 'data:text/html;base64,PHNjcmlwdD4=' }, { status: 'weird' }];
    for (const bad of bads) {
      assert.equal((await A.patch(`/api/items/${ed.id}`, { desc: '저장되면 안 됨', ...bad })).status, 400, JSON.stringify(bad));
    }
    const now = (await A.get(`/api/items/${ed.id}`)).data;
    assert.deepEqual([now.title, now.price, now.desc], ['수정 후', 3000, '후']);
  });
  await test('사진 교체·유지·삭제(null)', async () => {
    let r = await A.patch(`/api/items/${ed.id}`, { image: PNG });
    assert.equal(r.data.hasImage, true);
    assert.equal((await guest.get(`/api/items/${ed.id}/image`)).status, 200);
    r = await A.patch(`/api/items/${ed.id}`, { title: '사진 유지 확인' });
    assert.equal(r.data.hasImage, true, 'image를 안 보내면 사진 유지');
    r = await A.patch(`/api/items/${ed.id}`, { image: null });
    assert.equal(r.data.hasImage, false);
    assert.equal((await guest.get(`/api/items/${ed.id}/image`)).status, 404);
  });
  await test('남의 게시글은 수정 불가(403)', async () => {
    assert.equal((await B.patch(`/api/items/${ed.id}`, { title: '탈취' })).status, 403);
    assert.equal((await A.get(`/api/items/${ed.id}`)).data.title, '사진 유지 확인');
  });

  console.log('회원 탈퇴');
  const X = client();
  let xItem, xid;
  await test('비밀번호가 없거나 틀리면 탈퇴 불가(403)', async () => {
    await register(X, { email: 'x@test.com', nickname: '탈퇴유저', password: 'password1' });
    xid = (await X.get('/api/me')).data.id;
    xItem = (await X.post('/api/items', { title: '탈퇴 전 글', category: '기타', price: 500 })).data;
    const chat = (await B.post('/api/chats', { itemId: xItem.id })).data;
    await B.post(`/api/chats/${chat.id}/messages`, { text: '문의드려요' });
    await X.post('/api/items/2/like');
    await B.post(`/api/users/${xid}/review`, { rating: 'good' });
    assert.equal((await X.post('/api/me/delete', {})).status, 403);
    assert.equal((await X.post('/api/me/delete', { password: 'wrong-pass1' })).status, 403);
    assert.equal((await X.get('/api/me')).status, 200);
  });
  await test('탈퇴하면 계정·내 글·채팅·관심·평가가 삭제되고 로그인이 풀림', async () => {
    const before = (await B.get('/api/chats')).data.length;
    const r = await X.post('/api/me/delete', { password: 'password1' });
    assert.equal(r.status, 200);
    assert.ok(/Max-Age=0/i.test(r.setCookie[0]));
    assert.equal((await X.get('/api/me')).status, 401);
    assert.equal((await client().post('/api/auth/login', { email: 'x@test.com', password: 'password1' })).status, 401);
    assert.equal((await B.get(`/api/items/${xItem.id}`)).status, 404);
    assert.equal((await B.get('/api/chats')).data.length, before - 1);
    for (const [sql, p] of [['SELECT 1 FROM users WHERE id = $1', xid], ['SELECT 1 FROM likes WHERE user_id = $1', xid], ['SELECT 1 FROM reviews WHERE target_id = $1', xid], ['SELECT 1 FROM sessions WHERE user_id = $1', xid]]) {
      assert.equal((await db.query(sql, [p])).rows.length, 0, sql);
    }
  });
  await test('같은 이메일로 다시 가입할 수 있고 매너온도는 새로 시작', async () => {
    const r = await register(client(), { email: 'x@test.com', nickname: '다시가입', password: 'password1' });
    assert.equal(r.status, 201);
    assert.equal(r.data.manner, 36.5);
  });

  console.log('차단');
  const P = client(), Q = client();
  let pid, qid, pItem, qItem, pqChat;
  await test('준비: 두 사용자가 서로 글을 올리고 채팅', async () => {
    await register(P, { email: 'p@test.com', nickname: '피유저', password: 'password1', dong: '고잔동' });
    await register(Q, { email: 'q@test.com', nickname: '큐유저', password: 'password1', dong: '고잔동' });
    pid = (await P.get('/api/me')).data.id; qid = (await Q.get('/api/me')).data.id;
    pItem = (await P.post('/api/items', { title: '피의 물건', category: '기타', price: 100 })).data;
    qItem = (await Q.post('/api/items', { title: '큐의 물건', category: '기타', price: 200 })).data;
    pqChat = (await P.post('/api/chats', { itemId: qItem.id })).data;
    await P.post(`/api/chats/${pqChat.id}/messages`, { text: '안녕하세요' });
    assert.equal((await P.get(`/api/items?seller=${qid}`)).data.length, 1);
  });
  await test('차단 입력 검증: 로그인 필요, 나 자신 400, 없는 사용자 404', async () => {
    assert.equal((await client().post(`/api/users/${qid}/block`)).status, 401);
    assert.equal((await P.post(`/api/users/${pid}/block`)).status, 400);
    assert.equal((await P.post('/api/users/99999/block')).status, 404);
  });
  await test('차단하면 상대의 게시글·채팅이 내게서 사라짐 (중복 차단도 문제 없음)', async () => {
    assert.equal((await P.post(`/api/users/${qid}/block`)).status, 200);
    assert.equal((await P.post(`/api/users/${qid}/block`)).status, 200);
    assert.equal((await P.get(`/api/items?seller=${qid}`)).data.length, 0);
    assert.ok(!(await P.get('/api/items')).data.some((i) => i.sellerId === qid));
    assert.equal((await P.get(`/api/items/${qItem.id}`)).status, 404);
    assert.equal((await P.get('/api/chats')).data.some((c) => c.id === pqChat.id), false);
    assert.equal((await P.get(`/api/chats/${pqChat.id}`)).status, 404);
    assert.deepEqual((await P.get('/api/blocks')).data.map((u) => u.id), [qid]);
  });
  await test('차단 중에는 서로 메시지·채팅 시작이 안 되고, 차단당한 쪽에는 내 글이 그대로 보임', async () => {
    assert.equal((await Q.post(`/api/chats/${pqChat.id}/messages`, { text: '답장' })).status, 403);
    assert.equal((await P.post(`/api/chats/${pqChat.id}/messages`, { text: '나도' })).status, 403);
    assert.equal((await Q.post('/api/chats', { itemId: pItem.id })).status, 403);
    assert.equal((await P.post('/api/chats', { itemId: qItem.id })).status, 403);
    assert.ok((await Q.get('/api/items')).data.some((i) => i.id === pItem.id), '차단당한 사람에게도 글은 그대로');
    assert.equal((await Q.get('/api/chats')).data.length, 1);
    assert.equal((await Q.get('/api/blocks')).data.length, 0, '누가 차단했는지는 드러나지 않음');
  });
  await test('차단을 해제하면 다시 정상', async () => {
    assert.equal((await P.del(`/api/users/${qid}/block`)).status, 200);
    assert.equal((await P.get(`/api/items/${qItem.id}`)).status, 200);
    assert.equal((await P.get('/api/chats')).data.some((c) => c.id === pqChat.id), true);
    assert.equal((await Q.post(`/api/chats/${pqChat.id}/messages`, { text: '답장' })).status, 201);
    assert.equal((await P.get('/api/blocks')).data.length, 0);
  });

  console.log('신고');
  await test('게시글 신고: 사유 검증, 남의 글만, 같은 글은 한 번만 접수', async () => {
    const url = `/api/items/${qItem.id}/report`;
    assert.equal((await client().post(url, { reason: 'spam' })).status, 401);
    for (const reason of ['nope', '__proto__', undefined]) assert.equal((await P.post(url, { reason })).status, 400, String(reason));
    assert.equal((await P.post(`/api/items/${pItem.id}/report`, { reason: 'spam' })).status, 400, '내 글');
    assert.equal((await P.post('/api/items/99999/report', { reason: 'spam' })).status, 404);
    const r1 = await P.post(url, { reason: 'fraud' });
    assert.equal(r1.status, 200);
    assert.ok(!r1.data.already);
    assert.equal((await P.post(url, { reason: 'spam' })).data.already, true);
    assert.equal((await db.query('SELECT 1 FROM reports WHERE item_id = $1', [qItem.id])).rows.length, 1);
  });
  await test('사용자 신고: 나 자신 400, 없는 사용자 404, 같은 사용자는 한 번만', async () => {
    assert.equal((await P.post(`/api/users/${pid}/report`, { reason: 'abuse' })).status, 400);
    assert.equal((await P.post('/api/users/99999/report', { reason: 'abuse' })).status, 404);
    assert.equal((await P.post(`/api/users/${qid}/report`, { reason: 'abuse' })).status, 200);
    assert.equal((await P.post(`/api/users/${qid}/report`, { reason: 'abuse' })).data.already, true);
    assert.equal((await db.query('SELECT 1 FROM reports WHERE user_id = $1', [qid])).rows.length, 1);
  });
  await test('게시글이 삭제되면 그 신고도 함께 정리', async () => {
    assert.equal((await Q.del(`/api/items/${qItem.id}`)).status, 200);
    assert.equal((await db.query('SELECT 1 FROM reports WHERE item_id = $1', [qItem.id])).rows.length, 0);
  });

  console.log('판매 동네');
  let wonItem, basicItem;
  await test('글쓰기·수정에서 동네를 고를 수 있고, 안 보내면 내 동네', async () => {
    wonItem = (await P.post('/api/items', { title: '와동 물건', category: '기타', price: 100, dong: '와동' })).data;
    assert.equal(wonItem.dong, '와동');
    basicItem = (await P.post('/api/items', { title: '기본 동네', category: '기타', price: 100 })).data;
    assert.equal(basicItem.dong, '고잔동', '안 보내면 내 동네');
    assert.equal((await P.post('/api/items', { title: 'x', category: '기타', price: 1, dong: '없는동' })).status, 400);
    assert.equal((await P.patch(`/api/items/${basicItem.id}`, { dong: '선부동' })).data.dong, '선부동');
    assert.equal((await P.patch(`/api/items/${basicItem.id}`, { dong: '없는동' })).status, 400);
    assert.equal((await Q.patch(`/api/items/${basicItem.id}`, { dong: '와동' })).status, 403);
  });
  await test('내 동네를 바꾸면 예전 내 동네의 내 글이 따라가고, 따로 정한 동네의 글은 그대로', async () => {
    const r = await P.patch('/api/me', { dong: '초지동' });
    assert.equal(r.status, 200);
    assert.deepEqual([r.data.dong, r.data.movedItems], ['초지동', 1]);
    assert.equal((await P.get(`/api/items/${pItem.id}`)).data.dong, '초지동');
    assert.equal((await P.get(`/api/items/${wonItem.id}`)).data.dong, '와동');
    assert.equal((await P.get(`/api/items/${basicItem.id}`)).data.dong, '선부동');
    assert.equal((await P.patch('/api/me', { dong: '초지동' })).data.movedItems, undefined, '같은 동네면 옮길 것 없음');
    assert.equal((await P.patch('/api/me', { dong: '없는동' })).status, 400);
    const me = (await P.get('/api/me')).data;
    assert.deepEqual([me.dong, me.movedItems], ['초지동', undefined]);
  });

  await test('목록에서 내 글은 다른 사람 글 뒤에 나옴 (각각 최신순)', async () => {
    const mine = (await P.post('/api/items', { title: '방금 올린 내 글', category: '기타', price: 1, dong: '초지동' })).data;
    const list = (await P.get('/api/items?dong=초지동')).data;
    const flags = list.map((i) => i.sellerId === pid);
    assert.ok(flags.includes(true) && flags.includes(false), '내 글과 남의 글이 섞여 있어야 의미 있는 검사');
    assert.deepEqual(flags, [...flags].sort((a, b) => a - b), '남의 글(false)이 모두 먼저, 내 글(true)은 뒤');
    const mineOnly = list.filter((i) => i.sellerId === pid);
    assert.equal(mineOnly[0].id, mine.id, '내 글끼리는 최신순');
    const others = (await Q.get('/api/items?dong=초지동')).data;
    assert.equal(others.find((i) => i.sellerId === pid) !== undefined, true);
    assert.equal((await P.get(`/api/items?seller=${pid}`)).data[0].id, mine.id, '내 판매 상품 목록은 그대로 최신순');
  });

  console.log('데모 판매자 자동 답장');
  const ipad = { title: '아이패드 에어', price: 50000, status: 'sale', dong: '고잔동' };
  const reply = (text, o = {}) => demoReply({ text, item: { ...ipad, ...(o.item || {}) }, first: o.first, lastReply: o.lastReply, rng: () => 0 });
  await test('금액 읽기: 4만원 / 4만5천원 / 5천원 / 35,000원, 금액이 없으면 null', () => {
    assert.deepEqual(['4만원', '4만5천원', '5천원', '35,000원', '안녕하세요', '3시에 만나요'].map(parseOffer), [40000, 45000, 5000, 35000, null, null]);
  });
  await test('흥정: 제안 금액에 따라 수락·역제안·거절', () => {
    assert.match(reply('49,000원에 가능할까요?'), /49,000원에 드릴게요/);
    assert.match(reply('4만원에 주세요'), /45,000원/);
    assert.match(reply('2만원이요'), /너무 낮아서 어려워요/);
    assert.match(reply('가격이 얼마예요?'), /50,000원/);
    assert.doesNotMatch(reply('4만원에 가능할까요?'), /판매 중|안 팔렸/, '흥정에 재고 답을 덧붙이지 않음');
    assert.doesNotMatch(reply('박스랑 구성품 다 있나요?'), /판매 중|안 팔렸/);
    assert.match(reply('아직 있나요?'), /있어요|판매 중|안 팔렸|거래 가능/);
  });
  await test('장소·시간·상태·택배·결제 질문에 맞는 답', () => {
    assert.match(reply('직거래 어디서 하나요?'), /고잔동/);
    assert.match(reply('내일 몇 시에 가능하세요?'), /저녁|주말|시/);
    assert.match(reply('흠집 있나요?'), /사용감|흠집|정품|깨끗|기능/);
    assert.match(reply('택배도 되나요?'), /택배/);
    assert.match(reply('계좌로 입금할게요'), /직거래|선입금|결제/);
    assert.match(reply('직거래 가능하세요? 내일 저녁에 갈게요'), /고잔동.*저녁/, '한 메시지의 두 질문에 모두 답');
  });
  await test('예약 중·판매 완료 상품은 상태에 맞게 답하고, 구매 의사에는 반가워함', () => {
    assert.match(reply('살게요!', { item: { status: 'reserved' } }), /예약 중/);
    assert.match(reply('아직 있나요?', { item: { status: 'reserved' } }), /예약 중/);
    assert.match(reply('안녕하세요', { item: { status: 'sold' } }), /끝났어요|판매 완료/);
    assert.match(reply('살게요!'), /언제|시간|예약/);
    assert.match(reply('다음에 사겠습니다'), /다음에|알겠|좋은 하루|연락/);
  });
  await test('특별한 내용이 없으면 첫 답장은 인사, 이후는 확인 답변. 같은 말은 연달아 반복하지 않음', () => {
    assert.match(reply('ㅎㅎ', { first: true }), /아이패드 에어|안녕|반갑/);
    const r1 = reply('안녕하세요');
    assert.notEqual(reply('안녕하세요', { lastReply: r1 }), r1);
    const msgs = ['안녕하세요', '아직 있나요?', '얼마예요?', '어디서 만나요?', '언제 가능해요?', '상태 어때요?', '택배 되나요?', '감사합니다'];
    assert.ok(new Set(msgs.map((m) => reply(m))).size >= 7, '메시지마다 다른 답');
  });

  console.log('이메일 인증 끄기 (EMAIL_VERIFICATION=off)');
  {
    const open = createServer(db, { mailer, verifyEmail: false, signupIpLimit: 3 });
    await new Promise((r) => open.listen(0, '127.0.0.1', r));
    const obase = `http://127.0.0.1:${open.address().port}`;
    const post = (path, body) => fetch(obase + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    await test('인증 없이 바로 가입되고 로그인 쿠키가 발급됨, 메일은 안 감', async () => {
      const before = outbox.length;
      const r = await post('/api/auth/signup', { email: 'open1@test.com', nickname: '바로가입', password: 'password1', dong: '와동' });
      assert.equal(r.status, 201);
      const user = await r.json();
      assert.equal(user.nickname, '바로가입');
      assert.equal(user.dong, '와동');
      assert.match(r.headers.get('set-cookie') || '', /sid=.+HttpOnly/i);
      assert.equal(outbox.length, before, '메일이 발송되면 안 됨');
      const cookie = r.headers.get('set-cookie').split(';')[0];
      assert.equal((await fetch(obase + '/api/me', { headers: { Cookie: cookie } })).status, 200);
      assert.equal((await post('/api/auth/login', { email: 'open1@test.com', password: 'password1' })).status, 200);
    });
    await test('입력 검증과 이메일 중복(409)은 그대로 적용', async () => {
      assert.equal((await post('/api/auth/signup', { email: 'bad', nickname: '바로가입', password: 'password1' })).status, 400);
      assert.equal((await post('/api/auth/signup', { email: 'open1@test.com', nickname: '또가입', password: 'password1' })).status, 409);
    });
    await test('가입 남용 제한 (IP당 횟수 초과 시 429)', async () => {
      let last;
      for (let i = 0; i < 4; i++) last = await post('/api/auth/signup', { email: `spam${i}@test.com`, nickname: '스팸계정', password: 'password1' });
      assert.equal(last.status, 429);
    });
    await test('메일이 없는 서버에서는 비밀번호 재설정을 쓸 수 없음(503)이고 meta에도 표시', async () => {
      assert.equal((await (await fetch(obase + '/api/meta')).json()).passwordReset, false);
      assert.equal((await post('/api/auth/reset/request', { email: 'open1@test.com' })).status, 503);
      assert.equal((await post('/api/auth/reset/confirm', { email: 'open1@test.com', code: '123456', password: 'password1' })).status, 503);
    });
    open.close();
  }

  server.close();
  console.log(`\n${passed}개 통과${process.exitCode ? ' (실패 있음)' : ''}`);
  process.exit(process.exitCode || 0);
})();
