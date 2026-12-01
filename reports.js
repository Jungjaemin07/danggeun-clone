// 접수된 신고를 터미널에 보여줘요. (신고를 확인하는 화면은 따로 없어요)
//   npm run reports        ← .env의 DATABASE_URL을 읽어요
'use strict';
const { createPgDb } = require('./db');
const { REPORT_REASONS } = require('./server');

(async () => {
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL이 필요해요. `npm run reports`로 실행하면 .env 파일을 읽어요.');
    process.exit(1);
  }
  const labels = Object.fromEntries(REPORT_REASONS);
  const db = createPgDb(process.env.DATABASE_URL);
  try {
    const { rows } = await db.query(
      `SELECT r.id, r.created_at, r.reason, rp.nickname AS reporter,
              r.item_id, i.title AS item_title, r.user_id, tu.nickname AS target_user
       FROM reports r
       JOIN users rp ON rp.id = r.reporter_id
       LEFT JOIN items i ON i.id = r.item_id
       LEFT JOIN users tu ON tu.id = r.user_id
       ORDER BY r.id DESC LIMIT 100`);
    if (!rows.length) return console.log('접수된 신고가 없어요.');
    for (const r of rows) {
      const when = new Date(Number(r.created_at)).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' });
      const target = r.item_id ? `게시글 #${r.item_id} "${r.item_title}"` : `사용자 #${r.user_id} ${r.target_user}`;
      console.log(`#${r.id}  ${when}  [${labels[r.reason] || r.reason}]  ${target}  ← 신고자: ${r.reporter}`);
    }
    console.log(`\n최근 ${rows.length}건`);
  } finally {
    await db.close();
  }
})().catch((e) => { console.error('신고 목록을 불러오지 못했어요:', e.message); process.exit(1); });
