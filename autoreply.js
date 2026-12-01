// 데모 판매자(가상 계정)의 자동 답장.
// 받은 메시지에서 가격·장소·시간·상태 같은 내용을 읽고, 상품 정보(제목·가격·동네·예약/판매 상태)에 맞춰 답장을 골라요.
'use strict';

const won = (n) => `${Math.round(n).toLocaleString('ko-KR')}원`;
const round1000 = (n) => Math.max(1000, Math.round(n / 1000) * 1000);

// "4만원", "4만5천원", "5천원", "35,000원" → 숫자. 금액이 없으면 null
function parseOffer(text) {
  let m = text.match(/(\d+(?:\.\d+)?)\s*만\s*(?:(\d+)\s*천)?/);
  if (m) return Math.round(parseFloat(m[1]) * 10000 + (m[2] ? Number(m[2]) * 1000 : 0));
  m = text.match(/(\d[\d,]*)\s*천\s*원?/);
  if (m) return Number(m[1].replace(/,/g, '')) * 1000;
  m = text.match(/(\d[\d,]*)\s*원/);
  if (m) return Number(m[1].replace(/,/g, ''));
  return null;
}

// 위에 있을수록 먼저 읽어요. 한 메시지에서 최대 2가지에 답해요.
const INTENTS = [
  ['reserve', /살게요|살게|사겠|구매\s*(할게|하겠|원|희망)|예약|제가\s*(살|가져|사)|가져갈|사고\s*싶/],
  ['decline', /다음에|패스|됐어요|취소|안\s*살|못\s*살|다른\s*곳/],
  ['price', /가격|얼마|네고|깎|할인|싸게|저렴|흥정|조정|에\s*(주세요|파세요|가능|해주|안\s*될까)|\d\s*(만|천)\s*원?|\d\s*원/],
  ['place', /직거래|어디서|어디에서|장소|만날|만나|위치|근처|역\b|편의점|주차/],
  ['time', /언제|몇\s*시|시간|오늘|내일|모레|주말|평일|저녁|오전|오후|아침|\d+\s*시/],
  ['condition', /상태|사용감|하자|흠집|기스|스크래치|고장|작동|새\s*(거|것|상품)|얼마나\s*(썼|사용)|쓴\s*지|영수증|보증|정품|풀박|박스|구성품|배터리|사진/],
  ['delivery', /택배|배송|우체국|착불|선불|보내\s*(주|줄|실)/],
  ['payment', /계좌|입금|송금|현금|페이|토스|이체|선입금|안전결제/],
  ['available', /판매\s*중|팔렸|아직\s*(있|안\s*팔|남|판매)|남아\s*있|구매\s*가능|거래\s*가능/],
  ['thanks', /감사|고마워|고맙|수고|좋은\s*(하루|주말)|안녕히/],
  ['greet', /안녕|하이|반갑|처음|문의|궁금|질문/],
];

function pools(c) {
  const { title, price, dong } = c;
  return {
    greet: [
      `안녕하세요! ${title} 아직 판매 중이에요 😊`,
      '안녕하세요~ 관심 가져 주셔서 감사해요! 궁금한 거 편하게 물어보세요',
      `네 안녕하세요! ${title} 보고 연락 주셨죠? 아직 있어요`,
      '반갑습니다 😊 무엇이 궁금하세요?',
    ],
    available: [
      '네, 아직 판매 중이에요!',
      '네 있어요~ 언제 보시겠어요?',
      '아직 안 팔렸어요 😊 관심 있으시면 편하게 말씀해 주세요',
      '네, 거래 가능해요. 직거래 원하시나요?',
    ],
    price: price === 0
      ? ['나눔이라 가격은 없어요 😊 필요하시면 가져가세요', '무료 나눔이에요! 먼저 오시는 분께 드려요']
      : [
        `가격은 ${won(price)}이에요.`,
        `${won(price)}에 올렸어요. 네고는 조금 가능해요`,
        '이미 많이 낮춘 가격이라 네고는 어려워요 ㅠㅠ',
        `${won(price)}인데 직거래면 ${won(round1000(price * 0.95))}까지 해 드릴게요`,
      ],
    place: [
      `${dong} 쪽이면 어디든 괜찮아요. 편의점 앞 어떠세요?`,
      `${dong} 주민센터 앞에서 만나면 어떨까요?`,
      `직거래는 ${dong} 근처 편의점 앞이 편해요`,
      '집 앞 아파트 정문에서 봬도 괜찮아요',
    ],
    time: [
      '평일에는 저녁 7시 이후가 좋아요',
      '이번 주말 오후에 괜찮으세요?',
      '오늘은 어렵고 내일 저녁에 가능해요',
      '퇴근하고 7시쯤 어떠세요?',
      '시간은 맞춰 볼게요. 언제가 편하세요?',
    ],
    condition: [
      '사용감 거의 없고 상태 좋아요 😊',
      '작은 흠집이 하나 있는데 사용에는 문제없어요. 사진 더 보내 드릴까요?',
      '정품이고 구성품 다 있어요',
      '깨끗하게 썼어요. 직접 보시고 결정하셔도 돼요',
      '기능은 전부 잘 작동해요',
    ],
    delivery: [
      '택배도 가능한데 택배비는 따로 받고 있어요',
      '직거래를 선호하지만 택배도 괜찮아요. 편의점 택배로 보내 드릴게요',
      '택배는 입금 확인 후에 보내 드려요',
    ],
    payment: [
      '직거래 때 현금이나 계좌이체로 받고 있어요',
      '선입금은 부담돼서 만나서 확인하고 결제해 주세요 🙏',
      '만나서 물건 보시고 결제해 주세요',
    ],
    reserve: [
      '네 좋아요! 언제 어디서 만날까요?',
      '감사합니다 😊 시간이랑 장소 정해 볼까요?',
      `네, 그럼 ${title}은(는) 예약해 둘게요. 편한 시간 알려 주세요`,
    ],
    decline: [
      '아쉽지만 알겠습니다. 다음에 또 들러 주세요 🙏',
      '네 괜찮아요! 필요하시면 다시 연락 주세요',
      '네 알겠어요~ 좋은 하루 되세요',
    ],
    thanks: [
      '네 감사합니다! 좋은 하루 되세요 😊',
      '저도 감사해요~ 거래할 때 연락 주세요',
      '넵 편하게 연락 주세요!',
    ],
    reserved: [
      '죄송해요, 지금 다른 분과 예약 중이에요. 취소되면 먼저 연락드릴게요',
      '현재 예약 중인 상품이에요 ㅠㅠ 거래가 안 되면 알려 드릴게요',
    ],
    sold: ['아쉽지만 이미 거래가 끝났어요 ㅠㅠ', '죄송해요, 다른 분께 판매 완료됐어요'],
    fallback: [
      `네, 확인했어요! ${title} 관련해서 더 궁금한 거 있으세요?`,
      '네 알겠습니다 😊',
      '확인했어요. 조금만 기다려 주세요',
      '네~ 말씀하세요',
      '조금 더 자세히 말씀해 주시겠어요?',
      '넵!',
    ],
  };
}

// 흥정: 제안 금액을 상품 가격과 비교해 수락·역제안·거절
function bargain(offer, price, rng, pick) {
  const ratio = offer / price;
  if (ratio >= 1) return pick([`네, ${won(price)} 그대로 괜찮아요! 언제 보실래요?`]);
  if (ratio >= 0.95) return pick([`네, ${won(offer)}에 드릴게요! 언제 보실래요?`, `${won(offer)} 괜찮아요 😊 시간 정해 볼까요?`]);
  if (ratio >= 0.8) return pick([`조금 더 어렵고 ${won(round1000((offer + price) / 2))}이면 어떠세요?`, `${won(round1000((offer + price) / 2))}까지는 해 드릴 수 있어요`]);
  if (ratio >= 0.6) return pick([`그 가격은 조금 어려워요 😅 ${won(round1000(price * 0.9))} 정도면 가능해요`, `${won(round1000(price * 0.9))}에 가져가시는 건 어떠세요?`]);
  return pick(['그 가격은 너무 낮아서 어려워요 죄송해요 ㅠㅠ', `${won(offer)}은(는) 힘들 것 같아요. 다른 분께 알아볼게요`]);
}

/**
 * @param {object} a
 * @param {string} a.text      구매자가 보낸 메시지
 * @param {{title:string, price:number, status:string, dong:string}} a.item
 * @param {boolean} a.first    이 판매자의 첫 답장인지
 * @param {string} [a.lastReply] 직전에 보낸 답장 (같은 말 반복을 피해요)
 * @param {() => number} [a.rng]
 */
function demoReply({ text, item, first = false, lastReply = '', rng = Math.random }) {
  const t = String(text || '');
  const price = Number(item.price) || 0;
  const p = pools({ title: item.title, price, dong: item.dong });
  // 직전 답장과 겹치는 문장은 피하고, 후보가 모두 겹치면 전체에서 골라요
  const pick = (arr) => {
    const fresh = arr.filter((s) => !lastReply || !lastReply.includes(s));
    const from = fresh.length ? fresh : arr;
    return from[Math.floor(rng() * from.length)];
  };

  const found = INTENTS.filter(([, re]) => re.test(t)).map(([name]) => name);
  if (item.status === 'sold') return pick(p.sold);
  if (item.status === 'reserved' && (found.includes('reserve') || found.includes('available'))) return pick(p.reserved);

  const picked = found.slice(0, 2);
  const parts = picked.map((name) => {
    if (name === 'price') {
      const offer = parseOffer(t);
      if (offer && price > 0 && offer >= price * 0.3 && offer <= price * 1.5) return bargain(offer, price, rng, pick);
    }
    return pick(p[name]);
  });
  if (parts.length) return parts.join(' ');
  return pick(first ? p.greet : p.fallback);
}

module.exports = { demoReply, parseOffer };
