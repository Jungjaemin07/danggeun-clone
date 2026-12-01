// 아주 작은 WebSocket 서버 (RFC 6455, 텍스트 메시지만). 외부 패키지 없이 Node 내장 모듈만 써요.
// 접속할 때 로그인 쿠키로 사용자를 확인하고, 사용자별로 연결을 모아 두었다가 서버가 메시지를 밀어 줘요.
'use strict';
const crypto = require('node:crypto');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD = 64 * 1024;
const MAX_PER_USER = 5;

function encodeFrame(opcode, payload = Buffer.alloc(0)) {
  const len = payload.length;
  let head;
  if (len < 126) head = Buffer.from([0x80 | opcode, len]);
  else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | opcode; head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([head, payload]);
}

/**
 * @param {import('node:http').Server} server
 * @param {{ authenticate: (req) => Promise<{id:number}|null>, path?: string, onMessage?: (user, data) => void }} o
 */
function attachWebSocket(server, o) {
  const path = o.path || '/ws';
  const byUser = new Map(); // userId -> Set<conn>
  const all = new Set();

  function drop(conn) {
    all.delete(conn);
    const set = byUser.get(conn.userId);
    if (set) { set.delete(conn); if (!set.size) byUser.delete(conn.userId); }
    clearTimeout(conn.timer);
    conn.socket.destroy();
  }
  const write = (conn, buf) => { if (!conn.socket.destroyed) conn.socket.write(buf); };

  function onData(conn, chunk) {
    conn.buf = conn.buf.length ? Buffer.concat([conn.buf, chunk]) : chunk;
    for (;;) {
      const b = conn.buf;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0, opcode = b[0] & 0x0f, masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (b.length < 10) return; const big = b.readBigUInt64BE(2); if (big > BigInt(MAX_PAYLOAD)) return close(conn, 1009); len = Number(big); off = 10; }
      if (!masked) return close(conn, 1002);           // 클라이언트 프레임은 반드시 마스킹돼 있어야 해요
      if (len > MAX_PAYLOAD) return close(conn, 1009);
      if (b.length < off + 4 + len) return;
      const mask = b.subarray(off, off + 4);
      const data = Buffer.from(b.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      conn.buf = b.subarray(off + 4 + len);

      if (opcode === 0x8) return close(conn, 1000);
      if (opcode === 0x9) { write(conn, encodeFrame(0xA, data)); continue; }   // ping → pong
      if (opcode === 0xA) { conn.alive = true; continue; }
      if (opcode === 0x1 || opcode === 0x0) {
        if (opcode === 0x1) conn.frag = [];
        if (!conn.frag) return close(conn, 1002);
        conn.frag.push(data);
        if (conn.frag.reduce((n, x) => n + x.length, 0) > MAX_PAYLOAD) return close(conn, 1009);
        if (fin) {
          const text = Buffer.concat(conn.frag).toString('utf8'); conn.frag = null;
          conn.alive = true;
          if (text === 'ping') write(conn, encodeFrame(0x1, Buffer.from('pong')));
          else if (o.onMessage) { try { o.onMessage({ id: conn.userId }, text); } catch {} }
        }
        continue;
      }
      return close(conn, 1003); // 바이너리 등은 지원하지 않아요
    }
  }
  function close(conn, code = 1000) {
    if (!conn.socket.destroyed) {
      const p = Buffer.alloc(2); p.writeUInt16BE(code);
      try { conn.socket.write(encodeFrame(0x8, p)); } catch {}
    }
    drop(conn);
  }

  server.on('upgrade', async (req, socket) => {
    const reject = (status, text) => { socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); socket.destroy(); };
    socket.on('error', () => {});
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname !== path) return reject(404, 'Not Found');
      if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket') return reject(400, 'Bad Request');
      const key = req.headers['sec-websocket-key'];
      if (!key || req.headers['sec-websocket-version'] !== '13') return reject(400, 'Bad Request');
      // 다른 사이트에서 몰래 연결하는 것(CSWSH)을 막기 위해 Origin이 우리 주소일 때만 받아요
      const origin = req.headers.origin;
      if (origin) { let ok = false; try { ok = new URL(origin).host === req.headers.host; } catch {} if (!ok) return reject(403, 'Forbidden'); }
      const user = await o.authenticate(req);
      if (!user) return reject(401, 'Unauthorized');
      if (socket.destroyed) return;
      const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      socket.setNoDelay(true);
      const conn = { socket, userId: user.id, buf: Buffer.alloc(0), alive: true, frag: null, timer: null };
      let set = byUser.get(user.id);
      if (!set) byUser.set(user.id, (set = new Set()));
      if (set.size >= MAX_PER_USER) close(set.values().next().value, 1008); // 가장 오래된 연결을 닫아요
      set.add(conn); all.add(conn);
      conn.timer = setInterval(() => {            // 30초마다 확인하고, 응답이 없으면 끊어요
        if (!conn.alive) return close(conn, 1001);
        conn.alive = false; write(conn, encodeFrame(0x9));
      }, 30000);
      conn.timer.unref();
      socket.on('data', (c) => onData(conn, c));
      socket.on('close', () => drop(conn));
      socket.on('error', () => drop(conn));
    } catch { reject(500, 'Error'); }
  });

  return {
    sendTo(userId, obj) {
      const set = byUser.get(userId); if (!set) return 0;
      const frame = encodeFrame(0x1, Buffer.from(JSON.stringify(obj)));
      for (const c of set) write(c, frame);
      return set.size;
    },
    kick(userId) { for (const c of [...(byUser.get(userId) || [])]) { write(c, encodeFrame(0x1, Buffer.from('{"type":"kicked"}'))); close(c, 1008); } },
    online: (userId) => (byUser.get(userId) || { size: 0 }).size,
    count: () => byUser.size,
    closeAll() { for (const c of [...all]) close(c, 1001); },
  };
}

module.exports = { attachWebSocket, encodeFrame };
