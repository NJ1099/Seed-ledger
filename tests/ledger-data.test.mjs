// 장부 값이 틀리거나 사라지는 경로의 회귀 시험. 외부에는 접속하지 않는다(https 를 가짜로 바꾼다).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const read = (f) => readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n');
const APP = read('app.js');
const SERVER = read('server.js');

/** 최상위 선언을 통째로 잘라낸다(줄 맨 앞의 닫는 괄호까지). */
function pick(src, head) {
  const i = src.indexOf('\n' + head) + 1;
  assert.ok(i > 0, `${head} 를 찾지 못했다`);
  const m = /\n[}\]][;)]*\n/.exec(src.slice(i));
  return src.slice(i, i + m.index + m[0].length);
}
const build = (src, heads, names, pre = '') =>
  new Function('ctx', `with (ctx) {\n${pre}\n${heads.map((h) => pick(src, h)).join('\n')}\nreturn { ${names} };\n}`);

function fakeStorage(limit = Infinity) {
  const m = new Map();
  return {
    m,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    removeItem: (k) => { m.delete(k); },
    setItem: (k, v) => {
      const used = [...m].reduce((s, [kk, vv]) => s + (kk === k ? 0 : vv.length), 0);
      if (used + v.length > limit) throw new Error('quota');
      m.set(k, v);
    },
  };
}

// ── CSV 열 매핑 · 중복 ───────────────────────────────────────
const TX_HEADS = ['const HEADER_HINTS', 'const CSV_CAT_MAP', 'function normalizeCategoryCell', 'function normalizeTxTypeCell',
  'function normHeader', 'function scoreHeader', 'function autoMapColumns', 'function parseDateString',
  'function parseAmountString', 'function buildTransactionsFromCsv', 'function shortHash'];
const csvState = {};
const tx = build(APP, TX_HEADS, 'autoMapColumns, buildTransactionsFromCsv')({
  csvState, window: {}, isLikelyTransfer: () => false, isBrokerageTransfer: () => false,
});
function importTx(rows, kind = 'card') {
  const mapping = tx.autoMapColumns(rows[0]);
  Object.assign(csvState, { rows, headers: rows[0], dataStart: 1, mapping, presetKey: 'x', preset: { kind, label: 'x', defaultCat: 'card' } });
  return tx.buildTransactionsFromCsv();
}

test("'사용일·사용처·사용금액' 카드 내역에서 날짜 열이 출금으로 잡히지 않는다", () => {
  const out = importTx([['사용일', '사용처', '사용금액'], ['20260417', '카페', '4,500']]);
  assert.deepEqual(out.map((t) => [t.date, t.amountKRW, t.type]), [['2026-04-17', 4500, 'expense']]);
});

test('마이데이터의 타입·대분류 열을 자동으로 쓴다', () => {
  const rows = [['날짜', '타입', '대분류', '내용', '금액'],
    ['2026-04-25', '수입', '급여', '월급', '3000000'],
    ['2026-04-26', '지출', '주거/통신', '관리비', '-120000']];
  const m = tx.autoMapColumns(rows[0]);
  assert.deepEqual([m.txType, m.category, m.amount], [1, 2, 4]);
  assert.deepEqual(importTx(rows, 'aggregator').map((t) => [t.type, t.category, t.amountKRW]),
    [['income', 'other', 3000000], ['expense', 'utility', 120000]]);
});

test("'수입/지출' 열은 유형이고, 'Withdrawal Amount' 는 출금이다", () => {
  const m = tx.autoMapColumns(['날짜', '수입/지출', '금액']);
  assert.deepEqual([m.txType, m.in, m.out, m.amount], [1, -1, -1, 2]);
  const e = tx.autoMapColumns(['Date', 'Withdrawal Amount', 'Deposit Amount']);
  assert.deepEqual([e.out, e.in], [1, 2]);
});

test('같은 날 같은 곳에서 같은 금액을 두 번 쓰면 두 건이고, 첫 건의 키는 예전과 같다', () => {
  const row = ['2026-04-17', '카페', '4500'];
  const out = importTx([['날짜', '내용', '금액'], row, row]);
  assert.deepEqual(out.map((t) => t.dedupeKey), ['card:x:2026-04-17:4500:카페', 'card:x:2026-04-17:4500:카페:2']);
  assert.notEqual(out[0].id, out[1].id);
});

// ── 자산 CSV ────────────────────────────────────────────────
const assetState = {};
const asset = build(APP, ['const ASSET_KIND_TO_TYPE', 'function parseDateString', 'function parseAmountString',
  'function buildAccountsFromCsv', 'function shortHash'], 'buildAccountsFromCsv')({ assetState });
function importAssets(kind, mapping, rows) {
  Object.assign(assetState, { rows, dataStart: 0, mapping, presetKey: 'p', preset: { kind, institution: '은행A', currency: 'KRW' } });
  return asset.buildAccountsFromCsv();
}

test('이름이 같은 은행 계좌를 버리지 않고, 대출은 빚으로 넣는다', () => {
  const m = { label: 0, balance: 1, rate: -1, maturity: -1, product: -1 };
  const out = importAssets('bank', m, [['입출금통장', '1000000'], ['입출금통장', '3000000'], ['예금담보대출', '50000000']]);
  assert.deepEqual(out.map((a) => [a.amountKRW, a.type, a.product]),
    [[1000000, 'savings', '수시입출'], [3000000, 'savings', '수시입출'], [-50000000, 'savings', '대출']]);
  assert.equal(out[0].dedupeKey, 'asset:bank:은행A:입출금통장');
  assert.equal(new Set(out.map((a) => a.id)).size, 3);
});

test('같은 종목이 두 줄이면 수량을 합치고 평단을 가중평균한다', () => {
  const m = { ticker: 0, name: -1, quantity: 1, avgCost: 2 };
  const out = importAssets('stocks_kr', m, [['005930', '10', '100'], ['005930', '30', '200'], ['000660', '1', '5'], ['000660', '1', '']]);
  assert.deepEqual(out.map((a) => [a.ticker, a.quantity, a.avgCost]), [['005930', 40, 175], ['000660', 2, 0]]);
});

// ── 계좌 수정 · 증권사 재동기화 ─────────────────────────────
const acc = (ctx) => build(APP, ['function clearedAccountFields', 'function brokerAccountUpdate', 'function safeMergeObj', 'function localAccountsOp'],
  'clearedAccountFields, brokerAccountUpdate, localAccountsOp')(ctx);

test('수정 폼에서 비운 칸은 지워지고, 폼에 값이 남은 칸은 유지된다', () => {
  let data = { accounts: [{ id: 'a', type: 'brokerage', cashKRW: 5000000, avgCost: 10, interestRate: 2 }] };
  const { clearedAccountFields, localAccountsOp } = acc({ lsGetAccounts: () => data, lsSetAccounts: (d) => { data = d; } });
  const form = { cashKRW: '', avgCost: '', interestRate: '2' };
  const account = { id: 'a', type: 'brokerage' };
  Object.assign(account, clearedAccountFields(data.accounts[0], account, (k) => form[k]));
  localAccountsOp({ op: 'update', account });
  assert.deepEqual(data.accounts[0], { id: 'a', type: 'brokerage', interestRate: 2 });
});

test('조회에 실패한 구분은 기존 보유종목과 예수금을 지우지 않는다', () => {
  const { brokerAccountUpdate } = acc({});
  const existing = { id: 'a', cashKRW: 700, holdings: [{ assetType: 'stock_kr', ticker: '005930' }, { assetType: 'stock_us', ticker: 'OLD' }] };
  const us = [{ assetType: 'stock_us', ticker: 'AAPL' }];
  const kept = brokerAccountUpdate(existing, { holdings: us, failed: ['stock_kr', 'cash'] });
  assert.deepEqual([kept.holdings.map((h) => h.ticker), kept.cashKRW, 'failed' in kept], [['AAPL', '005930'], 700, false]);
  const full = brokerAccountUpdate(existing, { holdings: us });
  assert.deepEqual([full.holdings.map((h) => h.ticker), full.cashKRW], [['AAPL'], null]);
});

// 증권사 응답을 흉내 낸다. route(path) 가 null 이면 연결 실패.
async function withFakeBroker(route, fn) {
  const https = require('node:https');
  const orig = https.request;
  https.request = (opts, cb) => {
    const req = new EventEmitter();
    Object.assign(req, { setTimeout() {}, write() {}, destroy() {}, end() {
      queueMicrotask(() => {
        const body = route(opts.path);
        if (body == null) return req.emit('error', new Error('연결 실패'));
        const res = Object.assign(new EventEmitter(), { statusCode: 200, headers: {} });
        cb(res);
        res.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
        res.emit('end');
      });
    } });
    return req;
  };
  try { return await fn(require('../brokerSync.js').syncBroker); } finally { https.request = orig; }
}
let keySeq = 0;
const kis = (route) => withFakeBroker((p) => (p.includes('tokenP') ? { access_token: 't' } : route(p)),
  (sync) => sync({ broker: 'kis', appKey: `k${++keySeq}`, appSecret: 's', accountNo: '1234567801' }));
const OVS = { rt_cd: '0', output1: [{ ovrs_cblc_qty: '1', ovrs_pdno: 'AAPL' }] };

test('한국투자: 실패한 구분을 알려 주고, 전부 실패하면 성공이라 하지 않는다', async () => {
  const domFail = await kis((p) => (p.includes('domestic') ? null : OVS));
  assert.deepEqual([domFail.ok, domFail.accounts[0].failed], [true, ['stock_kr', 'cash']]);
  const notJson = await kis((p) => (p.includes('domestic') ? '<html>점검</html>' : OVS));
  assert.deepEqual(notJson.accounts[0].failed, ['stock_kr', 'cash']);
  const ovsFail = await kis((p) => (p.includes('domestic') ? { rt_cd: '0', output1: [], output2: [] } : { rt_cd: '1', msg1: 'x' }));
  assert.deepEqual(ovsFail.accounts[0].failed, ['stock_us']);
  assert.equal((await kis(() => null)).ok, false);
});

test('토스: 보유종목·예수금 조회 실패를 빈 값과 구분한다', async () => {
  const run = (holdings, cash) => withFakeBroker((p) => {
    if (p.includes('token')) return { access_token: 't' };
    if (p.includes('accounts')) return { result: [{ accountSeq: 1, accountNo: '111' }] };
    return p.includes('holdings') ? holdings : cash;
  }, (sync) => sync({ broker: 'toss', appKey: `t${++keySeq}`, appSecret: 's' }));
  assert.deepEqual((await run(null, null)).accounts[0].failed, ['stock_kr', 'stock_us', 'cash']);
  assert.equal((await run({ result: { items: [] } }, { result: { cash: 0 } })).accounts[0].failed, undefined);
});

// ── 스냅샷 · 복원 ───────────────────────────────────────────
test('시세나 환율이 빠진 종목이 있으면 스냅샷을 미루되, 하루가 지나면 기다리지 않는다', () => {
  const ls = fakeStorage();
  const state = { accounts: [], quotes: {}, exchangeRate: null };
  const { hasUnpricedHolding } = build(APP, ['function lsReadJSON', 'function lsWriteJSON', 'function evalHoldingSpec', 'function hasUnpricedHolding'],
    'hasUnpricedHolding', "const UNPRICED_KEY = 'u'; const UNPRICED_GIVEUP_MS = 86400000;")({ state, localStorage: ls, console, cryptoQuoteKey: () => '', cryptoCurrency: () => 'KRW' });
  assert.equal(hasUnpricedHolding(0), false);
  state.accounts = [{ type: 'cash', amountKRW: 1 }, { type: 'brokerage', holdings: [{ assetType: 'stock_us', ticker: 'AAPL', quantity: 1 }] }];
  state.quotes = { AAPL: { price: 10 } };
  assert.equal(hasUnpricedHolding(1000), true, '환율이 없으면 0원이다');
  assert.equal(hasUnpricedHolding(1000 + 86400000), false, '하루 뒤에는 멈추지 않는다');
  state.exchangeRate = { rate: 1300 };
  assert.equal(hasUnpricedHolding(2000), false);
  assert.equal(ls.getItem('u'), '{}', '시세를 받으면 기록을 지운다');
});

test('복원 도중 저장이 실패하면 기존 장부가 그대로 남는다', () => {
  const ls = fakeStorage(60);
  ls.setItem('seed:accounts', '"old-a"');
  ls.setItem('seed:transactions', '"old-t"');
  const { restoreFromSyncPayload } = build(APP, ['function restoreFromSyncPayload'], 'restoreFromSyncPayload')({
    localStorage: ls, LS_KEYS: { a: 'seed:accounts', t: 'seed:transactions' },
  });
  assert.throws(() => restoreFromSyncPayload({ 'seed:accounts': 'new', 'seed:transactions': 'x'.repeat(100), evil: 1 }), /복원하지 못했습니다/);
  assert.deepEqual([...ls.m], [['seed:accounts', '"old-a"'], ['seed:transactions', '"old-t"']]);
  assert.equal(restoreFromSyncPayload({ 'seed:accounts': 'new', evil: 1 }), 1);
  assert.equal(ls.getItem('evil'), null);
});

// ── 서버 ────────────────────────────────────────────────────
test('국내 종목 기록은 기간에 맞는 간격으로 요청한다', async () => {
  const calls = [];
  const { fetchNaverHistory } = build(SERVER, ['async function fetchNaverHistory'], 'fetchNaverHistory')({
    fetchYahooHistory: async (...a) => { calls.push(a); return { ok: true, points: [] }; },
  });
  await fetchNaverHistory('005930', { yahooRange: '1d', yahooInterval: '5m', days: 1 });
  assert.deepEqual(calls, [['005930.KS', '5m', '1d'], ['005930.KQ', '5m', '1d']]);
});

test('저장소 없이 도는 서버에서도 페어링 대기를 지울 수 있다', async () => {
  const pendingPairs = new Map([['123456', {}]]);
  const { pairDel } = build(SERVER, ['async function pairDel'], 'pairDel')({ pendingPairs, pairsInKv: () => false });
  await pairDel('123456');
  assert.equal(pendingPairs.size, 0);
});

test('레버리지·인버스 ETF 를 원본 지수 ETF 로 바꾸지 않는다', () => {
  const { resolveUsTicker } = require('../pdfImport.js')._test;
  assert.equal(resolveUsTicker('인베스코 QQQ 트러스트', 'US1'), 'QQQ');
  assert.equal(resolveUsTicker('인베스코 나스닥 100 ETF', 'US1'), 'QQQ');
  assert.equal(resolveUsTicker('프로셰어즈 울트라 S&P500 ETF', 'US1'), 'SSO');
  for (const n of ['프로셰어즈 울트라프로 QQQ ETF', '프로셰어즈 울트라프로 숏 QQQ', 'TQQQ', 'SQQQ', '프로셰어즈 울트라프로 S&P500', '프로셰어즈 울트라숏 S&P500']) {
    assert.equal(resolveUsTicker(n, 'US1'), 'US1', n);
  }
});
