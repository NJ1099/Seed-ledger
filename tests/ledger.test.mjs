// 가계부 계산 (ledger.js 의 순수 계산부). 브라우저 없이 검사한다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const L = require('../ledger.js');

const tx = (date, amountKRW, extra = {}) => ({ id: date + amountKRW + (extra.label || ''), date, type: 'expense', category: 'card', amountKRW, label: '', recurring: null, ...extra });

test('가맹점명·대분류로 8개 소비 카테고리를 고른다', () => {
  assert.equal(L.classifySpend('여행/숙박', ''), 'travel');
  assert.equal(L.classifySpend('', '대한항공'), 'travel');
  assert.equal(L.classifySpend('', '스타벅스 강남점'), 'food');
  assert.equal(L.classifySpend('', '쿠팡'), 'shopping');
  assert.equal(L.classifySpend('', 'KTX 승차권'), 'transport');
  assert.equal(L.classifySpend('', 'GS칼텍스 주유소'), 'transport');
  assert.equal(L.classifySpend('', 'KT 통신요금'), 'utility');
  assert.equal(L.classifySpend('', '넷플릭스'), 'culture');
  assert.equal(L.classifySpend('', '서울치과의원'), 'medical');
  assert.equal(L.classifySpend('', '삼성화재 보험료'), 'etc');
  assert.equal(L.classifySpend('', '알 수 없는 가맹점'), 'etc');
});

test('직접 고른 카테고리(spendCat)가 자동 분류보다 우선한다', () => {
  assert.equal(L.effectiveSpendCat({ label: '스타벅스', spendCat: 'culture' }), 'culture');
  assert.equal(L.effectiveSpendCat({ label: '스타벅스', spendCat: '없는키' }), 'food');
  assert.equal(L.effectiveSpendCat({ label: '무명', category: 'utility' }), 'utility');
});

test('월간 수지: 수입·고정·변동·모으기·잉여·자산축적·저축률', () => {
  const settings = {
    salaryMan: 470, collectMan: 53, bonusMan: { '2026-09': 30 },
    fixed: [{ id: 'r', label: '월세', amount: 1000000 }, { id: 'k', label: 'KT', amount: 90000 }],
  };
  const txs = [
    tx('2026-09-03', 300000, { label: '쿠팡' }),
    tx('2026-09-10', 200000, { label: '스타벅스' }),
    tx('2026-09-25', 90000, { label: 'KT', recurring: { interval: 'monthly' } }),       // 고정비 항목과 이름이 같아 중복 제외
    tx('2026-09-26', 50000, { label: '헬스장', recurring: { interval: 'monthly' } }),  // 고정비로 더함
    tx('2026-09-27', 1000000, { category: 'savings', label: '적금' }),                  // 저축은 지출 아님
    { id: 'i', date: '2026-09-25', type: 'income', category: 'other', amountKRW: 4700000, label: '급여' },
    tx('2026-08-03', 999999, { label: '지난달' }),
  ];
  const s = L.monthSummary(txs, settings, '2026-09');
  assert.equal(s.income, 5000000);
  assert.equal(s.incomeSource, 'salary');
  assert.equal(s.fixed, 1000000 + 90000 + 50000);
  assert.equal(s.variable, 500000);
  assert.equal(s.collect, 530000);
  assert.equal(s.totalSpend, 1140000 + 500000 + 530000);
  assert.equal(s.surplus, 5000000 - 2170000);
  assert.equal(s.accum, s.surplus + 530000);
  assert.equal(Math.round(s.saveRate * 1000), Math.round((3360000 / 5000000) * 1000));
});

test('월급을 안 넣으면 그 달 수입 거래로 계산한다', () => {
  const txs = [{ id: 'i', date: '2026-09-25', type: 'income', amountKRW: 3000000, label: '급여' }];
  const s = L.monthSummary(txs, {}, '2026-09');
  assert.equal(s.income, 3000000);
  assert.equal(s.incomeSource, 'transactions');
});

test('연간 추이: 반복 지출을 빼고 월별 합 · 기록 있는 달만 평균', () => {
  const t = L.yearTrend([tx('2026-01-02', 100), tx('2026-01-20', 200), tx('2026-03-01', 500), tx('2026-03-02', 9, { recurring: { interval: 'monthly' } })], '2026');
  assert.equal(t.months.length, 12);
  assert.equal(t.months[0].amount, 300);
  assert.equal(t.months[2].amount, 500);
  assert.equal(t.avg, 400);
});

test('카테고리 비중과 소비 진단', () => {
  const txs = [
    tx('2026-01-05', 3000000, { label: '대한항공' }),
    tx('2026-01-06', 500000, { label: '스타벅스' }),
    tx('2026-02-06', 500000, { label: '스타벅스' }),
    tx('2026-03-06', 1200000, { label: '스타벅스' }),  // 평소(50만)보다 크게 늘었음
    tx('2026-01-07', 100000, { label: 'KT 통신' }),
    tx('2026-03-07', 100000, { label: 'KT 통신' }),
  ];
  const share = L.categoryShare(txs, '2026');
  const travel = share.rows.find(r => r.key === 'travel');
  assert.equal(share.count, 6);
  assert.equal(Math.round(travel.share * 1000), Math.round((3000000 / 5400000) * 1000));
  const d = L.diagnose(txs, '2026-03');
  assert.equal(d.reduce[0].key, 'travel');
  assert.equal(d.check[0].key, 'food');
  assert.ok(d.keep.some(k => k.key === 'utility'));
});

test('만원 표기', () => {
  assert.equal(L.fmtMan(4340000), '434만');
  assert.equal(L.fmtMan(-1800000), '-180만');
  assert.equal(L.fmtMan(12500000), '1,250만');
  assert.equal(L.fmtMan(15000), '1.5만');
  assert.equal(L.fmtMan(8500), '8,500원');
});
