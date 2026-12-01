// 실시간 채팅(WebSocket)·알림, 거래 후기, 관리자 기능 테스트: node --no-warnings test/features.js
'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const { createServer } = require('../server');
const { init } = require('../schema');
const { createSqliteDb } = require('./sqlite-shim');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TOKEN = 'admin-token-1234567890';
let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✓', name); }
  catch (e) { console.error('  ✗', name, '\n   ', e.stack.split('\n').slice(0, 3).join('\n    ')); process.exitCode = 1; }
}

(async () => {
  const db = createSqliteDb();
  await init(db);
  const server = createServer(db, { verifyEmail: false, adminToken: TOKEN });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const wsBase = `ws://127.0.0.1:${port}`;

  function client() {
    let cookie = '';
    const call = async (method, path, body, headers = {}) => {
      const res = await fetch(base + path, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      });
      for (const c of res.headers.getSetCookie?.() || []) { const kv = c.split(';')[0]; cookie = kv.endsWith('=') ? '' : kv; }
      const ct = res.headers.get('content-type') || '';
      return { status: res.status, data: ct.includes('json') ? await res.json() : null };
    };
    return { call, get: (p) => call('GET', p), post: (p, b) => call('POST', p, b || {}), patch: (p, b) => call('PATCH', p, b), del: (p) => call('DELETE', p), cookie: () => cookie };
  }
  const admin = (method, path, body, token = TOKEN) => fetch(base + path, {
    method, headers: { 'X-Admin-Token': token, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
  }).then(async (r) => ({ status: r.status, data: await r.json().catch(() => ({})) }));

  // 테스트용 WebSocket 클라이언트: 받은 이벤트를 모아 두고, 조건에 맞는 이벤트를 기다려요
  function openWs(cookie) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsBase + '/ws', { headers: { Cookie: cookie } });
      const events = []; let closed = false;
      ws.onmessage = (e) => { try { events.push(JSON.parse(e.data)); } catch {} };
      ws.onclose = () => { closed = true; };
      ws.onerror = () => reject(new Error('연결 거부됨'));
      ws.onopen = () => resolve({
        events, ws, close: () => ws.close(), isClosed: () => closed,
        async waitFor(pred, ms = 3000) {
          const t0 = Date.now();
          while (Date.now() - t0 < ms) { const e = events.find(pred); if (e) return e; await sleep(20); }
          throw new Error('이벤트가 오지 않았어요: ' + JSON.stringify(events));
        },
      });
    });
  }
  // WebSocket 업그레이드 요청을 직접 보내 응답 코드를 확인 (Origin 같은 헤더를 마음대로 붙이기 위해)
  const rawUpgrade = (headers) => new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/ws', headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers } });
    req.on('response', (res) => { resolve(res.statusCode); res.resume(); });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
    req.on('error', () => resolve(0));
    req.end();
  });

  const A = client(), B = client(), C = client(), D = client();
  const signup = async (c, email, nickname) => {
    const r = await c.post('/api/auth/signup', { email, nickname, password: 'password1', dong: '고잔동' });
    assert.equal(r.status, 201, JSON.stringify(r.data)); return r.data;
  };
  const a = await signup(A, 'a@test.com', '판매자에이');
  const b = await signup(B, 'b@test.com', '구매자비');
  const c = await signup(C, 'c@test.com', '지나가던씨');
  const d = await signup(D, 'd@test.com', '신고자디');
  const mkItem = async (cl, title = '테스트 물건') => (await cl.post('/api/items', { title, category: '기타', price: 10000 })).data;
  const openChat = async (cl, itemId) => (await cl.post('/api/chats', { itemId })).data;

  console.log('실시간 채팅 (WebSocket)');
  const item1 = await mkItem(A, '실시간 테스트 물건');
  const chatBA = await openChat(B, item1.id);
  await test('로그인 없이, 또는 다른 사이트(Origin)에서의 연결은 거부', async () => {
    assert.equal(await rawUpgrade({}), 401);
    assert.equal(await rawUpgrade({ Cookie: B.cookie(), Origin: 'https://evil.example' }), 403);
    assert.equal(await rawUpgrade({ Cookie: B.cookie(), Origin: `http://127.0.0.1:${port}` }), 101);
    await assert.rejects(() => new Promise((res, rej) => { const w = new WebSocket(wsBase + '/ws'); w.onopen = res; w.onerror = () => rej(new Error('거부')); }));
  });
  const wsA = await openWs(A.cookie()), wsA2 = await openWs(A.cookie()), wsB = await openWs(B.cookie());
  await test('메시지를 보내면 상대와 내 다른 탭에 바로 전달되고, 읽기 전까지 안 읽음 수가 늘어남', async () => {
    assert.equal((await A.get('/api/unread')).data.unread, 0);
    const sent = await B.post(`/api/chats/${chatBA.id}/messages`, { text: '안녕하세요 구매하고 싶어요' });
    assert.equal(sent.status, 201);
    const ev = await wsA.waitFor((e) => e.type === 'message');
    assert.equal(ev.message.text, '안녕하세요 구매하고 싶어요');
    assert.equal(ev.chatId, chatBA.id);
    assert.equal(ev.from.nickname, '구매자비');
    assert.equal(ev.itemTitle, '실시간 테스트 물건');
    await wsA2.waitFor((e) => e.type === 'message');
    await wsB.waitFor((e) => e.type === 'message' && e.message.id === sent.data.id);
    assert.equal((await A.get('/api/unread')).data.unread, 1);
    assert.equal((await B.get('/api/unread')).data.unread, 0, '내가 보낸 메시지는 안 읽음이 아님');
    const list = (await A.get('/api/chats')).data;
    assert.equal(list.find((x) => x.id === chatBA.id).unread, 1);
  });
  await test('채팅방을 열거나 읽음 처리하면 안 읽음이 0이 됨 (되돌아가지 않음)', async () => {
    const room = (await A.get(`/api/chats/${chatBA.id}`)).data;
    assert.equal(room.unread, 0);
    assert.equal((await A.get('/api/unread')).data.unread, 0);
    await B.post(`/api/chats/${chatBA.id}/messages`, { text: '두 번째' });
    await B.post(`/api/chats/${chatBA.id}/messages`, { text: '세 번째' });
    assert.equal((await A.get('/api/unread')).data.unread, 2);
    const r = await A.post(`/api/chats/${chatBA.id}/read`);
    assert.equal(r.status, 200); assert.equal(r.data.unread, 0);
    assert.equal((await C.post(`/api/chats/${chatBA.id}/read`)).status, 404, '남의 채팅방은 읽음 처리 불가');
  });
  await test('차단된 사이드에서 보낸 메시지는 거부되고 실시간 전달도 없음', async () => {
    await A.post(`/api/users/${b.id}/block`);
    const before = wsA.events.length;
    assert.equal((await B.post(`/api/chats/${chatBA.id}/messages`, { text: '차단 중' })).status, 403);
    await sleep(150);
    assert.equal(wsA.events.length, before);
    await A.del(`/api/users/${b.id}/block`);
  });
  await test('메시지 전송 속도 제한 (분당 60개)', async () => {
    const chat = await openChat(C, item1.id);
    let last;
    for (let i = 0; i < 62; i++) last = await C.post(`/api/chats/${chat.id}/messages`, { text: `m${i}` });
    assert.equal(last.status, 429);
  });
  await test('데모 판매자의 자동 답장도 실시간으로 전달', async () => {
    const demoItem = (await D.get('/api/items?dong=고잔동')).data.find((x) => x.seller.nickname === '당근이');
    assert.ok(demoItem);
    const chat = await openChat(D, demoItem.id);
    const wsD = await openWs(D.cookie());
    await D.post(`/api/chats/${chat.id}/messages`, { text: '안녕하세요' });
    const reply = await wsD.waitFor((e) => e.type === 'message' && e.from.nickname === '당근이', 4000);
    assert.ok(reply.message.text.length > 0);
    assert.equal(reply.itemTitle, demoItem.title);
    wsD.close();
  });
  await test('깨진 프레임·큰 데이터를 보내도 서버가 죽지 않음', async () => {
    const sock = await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/ws', headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', Cookie: B.cookie() } });
      req.on('upgrade', (res, s) => resolve(s)); req.end();
    });
    sock.resume(); const closed = new Promise((res) => sock.on('close', () => res(true)));
    sock.write(Buffer.from([0x81, 0x05, 1, 2, 3, 4, 5])); // 마스크 없는 프레임 → 프로토콜 오류로 끊김
    assert.equal(await Promise.race([closed, sleep(1500).then(() => false)]), true, '연결이 끊겨야 함');
    assert.equal((await B.get('/api/me')).status, 200);
    // 허용 크기(64KB)를 넘는 프레임 선언도 끊김
    const sock2 = await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/ws', headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', Cookie: B.cookie() } });
      req.on('upgrade', (res, s) => resolve(s)); req.end();
    });
    sock2.resume(); const closed2 = new Promise((res) => sock2.on('close', () => res(true)));
    const big = Buffer.alloc(14); big[0] = 0x81; big[1] = 0xff; big.writeBigUInt64BE(BigInt(10_000_000), 2);
    sock2.write(big);
    assert.equal(await Promise.race([closed2, sleep(1500).then(() => false)]), true, '큰 프레임은 끊김');
  });

  console.log('거래 후기');
  const item2 = await mkItem(A, '거래 후기 테스트');
  const chatB2 = await openChat(B, item2.id);
  await B.post(`/api/chats/${chatB2.id}/messages`, { text: '살게요' });
  await test('거래완료 때 구매자는 이 글로 채팅한 사람만 지정할 수 있음', async () => {
    assert.equal((await B.patch(`/api/items/${item2.id}`, { status: 'sold', buyerId: b.id })).status, 403, '남의 글은 변경 불가');
    assert.equal((await A.patch(`/api/items/${item2.id}`, { status: 'sold', buyerId: c.id })).status, 400, '채팅 안 한 사람');
    assert.equal((await A.patch(`/api/items/${item2.id}`, { status: 'sold', buyerId: a.id })).status, 400, '나 자신');
    assert.equal((await A.patch(`/api/items/${item2.id}`, { status: 'sold', buyerId: 'x' })).status, 404);
  });
  await test('구매자 후보 목록 조회는 판매자만', async () => {
    const r = await A.get(`/api/items/${item2.id}/buyers`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.buyers.map((x) => x.id), [b.id]);
    assert.equal((await B.get(`/api/items/${item2.id}/buyers`)).status, 403);
  });
  await test('구매자를 지정해 거래완료하면 구매자에게 알림이 가고, 당사자만 거래 정보를 봄', async () => {
    const r = await A.patch(`/api/items/${item2.id}`, { status: 'sold', buyerId: b.id });
    assert.equal(r.status, 200); assert.equal(r.data.status, 'sold');
    const ev = await wsB.waitFor((e) => e.type === 'trade');
    assert.equal(ev.itemId, item2.id); assert.equal(ev.from, '판매자에이');
    const tb = (await B.get(`/api/items/${item2.id}/trade`)).data.trade;
    assert.equal(tb.other.id, a.id); assert.equal(tb.myReview, null);
    const ta = (await A.get(`/api/items/${item2.id}/trade`)).data.trade;
    assert.equal(ta.other.id, b.id);
    assert.equal((await C.get(`/api/items/${item2.id}/trade`)).data.trade, null);
  });
  await test('후기 작성: 별점·길이 검증, 당사자만, 한 번만', async () => {
    const url = `/api/items/${item2.id}/trade-review`;
    assert.equal((await B.post(url, { rating: 0 })).status, 400);
    assert.equal((await B.post(url, { rating: 6 })).status, 400);
    assert.equal((await B.post(url, { rating: 4.5 })).status, 400);
    assert.equal((await B.post(url, { rating: 5, comment: 'x'.repeat(201) })).status, 400);
    assert.equal((await C.post(url, { rating: 5 })).status, 403);
    assert.equal((await B.post(url, { rating: 5, comment: '친절하고 시간 약속을 잘 지키세요' })).status, 201);
    assert.equal((await B.post(url, { rating: 1 })).status, 409);
    const ev = await wsA.waitFor((e) => e.type === 'review');
    assert.equal(ev.rating, 5); assert.equal(ev.from, '구매자비');
    assert.equal((await A.post(url, { rating: 4, comment: '' })).status, 201, '판매자도 구매자에게 후기를 남길 수 있음');
  });
  await test('프로필에 받은 후기와 평균 별점이 보임', async () => {
    const p = (await C.get(`/api/users/${a.id}/profile`)).data;
    assert.equal(p.reviewCount, 1); assert.equal(p.reviewAvg, 5);
    assert.equal(p.reviews[0].comment, '친절하고 시간 약속을 잘 지키세요');
    assert.equal(p.reviews[0].reviewer.nickname, '구매자비');
    assert.equal(p.soldCount, 1);
    const pb = (await C.get(`/api/users/${b.id}/profile`)).data;
    assert.equal(pb.reviewAvg, 4); assert.equal(pb.boughtCount, 1);
    const pc = (await A.get(`/api/users/${c.id}/profile`)).data;
    assert.equal(pc.reviewCount, 0); assert.equal(pc.reviewAvg, null);
    assert.equal((await A.get('/api/users/999999/profile')).status, 404);
  });
  await test('후기가 있으면 거래 상태·구매자를 바꿀 수 없음', async () => {
    assert.equal((await A.patch(`/api/items/${item2.id}`, { status: 'sale' })).status, 400);
    const chatC = await openChat(C, item2.id).catch(() => null);
    assert.equal((await A.patch(`/api/items/${item2.id}`, { status: 'sold', buyerId: c.id })).status, 400);
    assert.equal((await A.patch(`/api/items/${item2.id}`, { status: 'sold', buyerId: b.id })).status, 200, '같은 구매자로 다시 저장은 가능');
    void chatC;
  });
  await test('후기가 없는 거래는 판매중으로 되돌리면 거래 기록이 지워짐', async () => {
    const it = await mkItem(A, '되돌리기');
    const ch = await openChat(B, it.id);
    await A.patch(`/api/items/${it.id}`, { status: 'sold', buyerId: b.id });
    assert.ok((await B.get(`/api/items/${it.id}/trade`)).data.trade);
    await A.patch(`/api/items/${it.id}`, { status: 'sale' });
    assert.equal((await B.get(`/api/items/${it.id}/trade`)).data.trade, null);
    assert.equal((await B.post(`/api/items/${it.id}/trade-review`, { rating: 5 })).status, 403);
    void ch;
  });
  await test('차단한 사용자의 프로필은 볼 수 없음', async () => {
    await C.post(`/api/users/${a.id}/block`);
    assert.equal((await C.get(`/api/users/${a.id}/profile`)).status, 404);
    await C.del(`/api/users/${a.id}/block`);
  });

  console.log('관리자');
  await test('토큰이 없거나 틀리면 401, 관리자 기능이 꺼진 서버는 404', async () => {
    assert.equal((await fetch(base + '/api/admin/stats')).status, 401);
    assert.equal((await admin('GET', '/api/admin/stats', null, 'wrong-token-wrong-token')).status, 401);
    const off = createServer(db, { verifyEmail: false });
    const short = createServer(db, { verifyEmail: false, adminToken: 'short' });
    for (const s of [off, short]) {
      await new Promise((r) => s.listen(0, '127.0.0.1', r));
      const res = await fetch(`http://127.0.0.1:${s.address().port}/api/admin/stats`, { headers: { 'X-Admin-Token': 'short' } });
      assert.equal(res.status, 404); s.close();
    }
  });
  await test('일반 로그인 쿠키만으로는 관리자 API를 쓸 수 없음', async () => {
    assert.equal((await A.get('/api/admin/stats')).status, 401);
  });
  await test('통계', async () => {
    const r = await admin('GET', '/api/admin/stats');
    assert.equal(r.status, 200);
    assert.equal(r.data.users, 4); assert.ok(r.data.items >= 10); assert.equal(r.data.trades, 1); assert.ok(r.data.online >= 1);
  });
  const itemSpam = await mkItem(A, '수상한 게시글');
  await C.post(`/api/items/${itemSpam.id}/report`, { reason: 'spam' });
  await D.post(`/api/items/${itemSpam.id}/report`, { reason: 'fraud' });
  await test('신고 목록(처리 전/후)과 기각 처리', async () => {
    const open = (await admin('GET', '/api/admin/reports')).data;
    assert.equal(open.length, 2);
    const r0 = open.find((x) => x.reasonLabel === '스팸·광고');
    assert.equal(r0.target.kind, 'item'); assert.equal(r0.target.title, '수상한 게시글'); assert.equal(r0.reporter, '지나가던씨');
    assert.equal((await admin('POST', `/api/admin/reports/${r0.id}/resolve`, { action: 'nope' })).status, 400);
    assert.equal((await admin('POST', `/api/admin/reports/${r0.id}/resolve`, { action: 'dismiss' })).status, 200);
    assert.equal((await admin('POST', `/api/admin/reports/${r0.id}/resolve`, { action: 'dismiss' })).status, 409);
    assert.equal((await admin('GET', '/api/admin/reports')).data.length, 1);
    const done = (await admin('GET', '/api/admin/reports?status=done')).data;
    assert.equal(done.length, 1); assert.equal(done[0].resolution, 'dismiss');
    assert.equal((await admin('GET', '/api/admin/stats')).data.openReports, 1);
  });
  await test('사용자 목록·검색', async () => {
    const all = (await admin('GET', '/api/admin/users')).data;
    assert.ok(all.length >= 8);
    const q = (await admin('GET', '/api/admin/users?q=' + encodeURIComponent('판매자'))).data;
    assert.equal(q.length, 1); assert.equal(q[0].email, 'a@test.com'); assert.ok(q[0].reportCount >= 2);
    assert.equal((await admin('GET', '/api/admin/users?q=%25')).data.length, 0, '% 문자는 그대로 검색');
  });
  await test('신고 처리: 판매자 정지 → 로그인 불가, 글 숨김, 실시간 연결 종료, 해제하면 복구', async () => {
    const rep = (await admin('GET', '/api/admin/reports')).data[0];
    assert.equal((await admin('POST', `/api/admin/reports/${rep.id}/resolve`, { action: 'ban_user' })).status, 200);
    await wsA.waitFor((e) => e.type === 'kicked'); await sleep(100);
    assert.equal(wsA.isClosed(), true);
    assert.equal((await A.get('/api/me')).status, 401, '기존 로그인 무효');
    const login = await A.post('/api/auth/login', { email: 'a@test.com', password: 'password1' });
    assert.equal(login.status, 403); assert.match(login.data.error, /정지/);
    assert.equal((await C.get(`/api/items/${itemSpam.id}`)).status, 404, '정지된 판매자의 글은 숨겨짐');
    assert.ok(!(await C.get('/api/items?dong=고잔동')).data.some((x) => x.sellerId === a.id));
    assert.equal((await C.get(`/api/users/${a.id}/profile`)).status, 404);
    assert.equal((await admin('GET', '/api/admin/users?q=a@test')).data[0].banned, true);
    assert.equal((await admin('GET', '/api/admin/stats')).data.bans, 1);
    assert.equal((await admin('DELETE', `/api/admin/users/${a.id}/ban`)).status, 200);
    assert.equal((await A.post('/api/auth/login', { email: 'a@test.com', password: 'password1' })).status, 200);
    assert.equal((await C.get(`/api/items/${itemSpam.id}`)).status, 200);
  });
  await test('수동 정지(사유) 후 관리자가 게시글 삭제', async () => {
    assert.equal((await admin('POST', `/api/admin/users/${d.id}/ban`, { reason: '테스트 정지' })).status, 200);
    assert.equal((await admin('POST', '/api/admin/users/999999/ban', {})).status, 404);
    await admin('DELETE', `/api/admin/users/${d.id}/ban`);
    const found = (await admin('GET', '/api/admin/items?q=' + encodeURIComponent('수상한'))).data;
    assert.equal(found.length, 1);
    assert.equal((await admin('DELETE', `/api/admin/items/${found[0].id}`)).status, 200);
    assert.equal((await admin('DELETE', `/api/admin/items/${found[0].id}`)).status, 404);
  });
  await test('신고 처리: 게시글 삭제', async () => {
    const it = await mkItem(B, '삭제될 글');
    await C.post(`/api/items/${it.id}/report`, { reason: 'prohibited' });
    const rep = (await admin('GET', '/api/admin/reports')).data.find((x) => x.target.title === '삭제될 글');
    assert.equal((await admin('POST', `/api/admin/reports/${rep.id}/resolve`, { action: 'delete_item' })).status, 200);
    assert.equal((await C.get(`/api/items/${it.id}`)).status, 404);
    await C.post(`/api/users/${b.id}/report`, { reason: 'abuse' });
    const urep = (await admin('GET', '/api/admin/reports')).data.find((x) => x.target.kind === 'user');
    assert.equal((await admin('POST', `/api/admin/reports/${urep.id}/resolve`, { action: 'delete_item' })).status, 400, '사용자 신고에는 글 삭제 불가');
  });
  await test('관리자 토큰 무차별 대입 방지 (실패 10회 후 429)', async () => {
    let last;
    for (let i = 0; i < 12; i++) last = await admin('GET', '/api/admin/stats', null, 'wrong-token-wrong-token');
    assert.equal(last.status, 429);
    assert.equal((await admin('GET', '/api/admin/stats')).status, 429, '맞는 토큰도 잠시 막힘');
  });

  console.log('회원 탈퇴 시 정리');
  await test('탈퇴하면 후기·거래·읽음 기록도 함께 삭제', async () => {
    const r = await B.post('/api/me/delete', { password: 'password1' });
    assert.equal(r.status, 200);
    for (const t of ['trades', 'trade_reviews', 'chat_reads']) {
      const n = Number((await db.query(`SELECT COUNT(*) AS n FROM ${t} WHERE ${t === 'trades' ? 'buyer_id' : t === 'trade_reviews' ? 'reviewer_id' : 'user_id'} = $1`, [b.id])).rows[0].n);
      assert.equal(n, 0, t);
    }
  });

  wsA2.close(); wsB.close();
  server.close();
  console.log(`\n${passed}개 통과${process.exitCode ? ' (실패 있음)' : ''}`);
  process.exit(process.exitCode || 0);
})();
