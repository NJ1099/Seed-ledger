// CDN 캐시 헤더 계약 테스트 — 외부로는 한 번도 나가지 않는다(https.request 를 가짜로 바꾼다).
//   성공 + 데이터 있음 → s-maxage + stale-while-revalidate 의 합이 서버 메모리 TTL 이하
//   오류 · 빈 결과 · 낡은 값 폴백 · 429 → no-store
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);

// server.js 가 로드될 때 읽는 값들. 서버리스 모드의 데이터 폴더(os.tmpdir()/seed-data)를 이 시험 전용으로 돌린다.
const TMP = mkdtempSync(path.join(os.tmpdir(), 'seed-cdn-'));
process.env.TMPDIR = process.env.TEMP = process.env.TMP = TMP;
process.env.VERCEL = '1';
process.env.NODE_ENV = 'test';
process.env.TELEGRAM_BOT_TOKEN = '000000:test-fake-token';
process.env.DATA_GO_KR_SERVICE_KEY = 'x'.repeat(40);

const splitAt = (b) => Math.max(0, b.findIndex((x) => x > 0x7f)) + 1;   // 첫 한글 글자의 둘째 바이트 앞
let answer = () => null;   // (host, path) → 응답 본문, null 이면 500
require('node:https').request = (opts, onRes) => {
  const req = new EventEmitter();
  req.write = () => {};
  req.destroy = () => {};
  req.end = () => setImmediate(() => {
    const body = answer(opts.hostname, opts.path);
    const res = new EventEmitter();
    res.statusCode = body == null ? 500 : 200;
    res.headers = {};
    onRes(res);
    // 두 조각으로 나눠 보낸다 — 한글 한가운데가 잘려도 깨지지 않아야 한다.
    if (body != null) { const b = Buffer.from(body); const at = splitAt(b); res.emit('data', b.subarray(0, at)); res.emit('data', b.subarray(at)); }
    res.emit('end');
  });
  return req;
};

const { requestHandler } = require('../server.js');
// server.js 가 .env 를 읽으므로 로드한 뒤에 지운다. 키가 있으면 뉴스가 다른 경로로 간다.
delete process.env.NAVER_CLIENT_ID;
delete process.env.NAVER_CLIENT_SECRET;
const CACHE_FILE = path.join(TMP, 'seed-data', 'quote-cache.json');
const NPS_KEY = '__nps:uddi:365e3f72-e17e-4b10-a6ef-db2587ac3ee0:1:100';
const ROW = [{ code: '005930' }];
// 경로 · 메모리 캐시 키 · 내용 · 메모리 TTL(초)
const ROUTES = [
  ['/api/indices', '__indices', { indices: ROW }, 60],
  ['/api/stock-movers?market=kr', '__movers_kr', { gainers: ROW, losers: [] }, 60],
  ['/api/stock-news?limit=10', '__news', { news: ROW }, 300],
  ['/api/night-futures', '__hl_night', { symbols: { SAMSUNG: {} } }, 30],
  ['/api/crypto-indicators', '__crypto_ind', { fearGreed: { value: 1 } }, 180],
  ['/api/nps-portfolio?perPage=100', NPS_KEY, { data: ROW }, 6 * 3600],
  ['/api/pension-flows?days=30', '__pension:30:auto', { rows: ROW }, 24 * 3600],
  ['/api/krx-pension-trading?days=30&market=ALL', '__krx-pension:30:ALL', { rows: ROW }, 3600],
  ['/api/krx-investor-flows?investor=pension&days=30&market=ALL&limit=10', '__krx-flows:pension:30:ALL', { buy: ROW, sell: [] }, 600],
];
const seedCache = (ts) => writeFileSync(CACHE_FILE, JSON.stringify({
  updatedAt: '', quotes: Object.fromEntries(ROUTES.map(([, key, payload]) => [key, { _ts: ts, payload }])),
}));

let srv, BASE;
const cc = async (p, opts) => {
  const r = await fetch(BASE + p, opts);
  return { status: r.status, cc: r.headers.get('cache-control'), body: await r.json() };
};
function assertCdn(value, ttl, label) {
  const m = /^public, max-age=0, s-maxage=(\d+), stale-while-revalidate=(\d+)$/.exec(value || '');
  assert.ok(m, `${label}: ${value}`);
  assert.ok(+m[1] > 0 && +m[1] + +m[2] <= ttl, `${label}: ${value} 가 메모리 TTL ${ttl}초를 넘는다`);
}

before(async () => {
  mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
  srv = http.createServer(requestHandler);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  BASE = `http://127.0.0.1:${srv.address().port}`;
});
beforeEach(() => { answer = () => null; });
after(async () => {
  await new Promise((r) => srv.close(r));
  rmSync(TMP, { recursive: true, force: true });
});

test('데이터가 있는 성공 응답은 메모리 TTL 안에서만 CDN 에 남는다', async () => {
  seedCache(Date.now());
  for (const [p, , , ttl] of ROUTES) assertCdn((await cc(p)).cc, ttl, p);
});

test('원본이 죽어 낡은 값으로 버틴 응답은 no-store', async () => {
  for (const [p] of ROUTES) {
    seedCache(1);   // 라우트마다 다시 심는다(실패 경로가 캐시 파일을 건드려도 영향이 없게)
    const r = await cc(p);
    assert.equal(r.body.stale, true, p);
    assert.equal(r.cc, 'no-store', p);
  }
});

test('빈 결과·오류는 no-store', async () => {
  writeFileSync(CACHE_FILE, JSON.stringify({ updatedAt: '', quotes: {} }));
  for (const [p] of ROUTES) assert.equal((await cc(p)).cc, 'no-store', p);
  for (const p of ['/api/history?type=index&ticker=KOSPI', '/api/history?type=index', '/api/stock-movers?market=zz']) {
    assert.equal((await cc(p)).cc, 'no-store', p);
  }
  const post = await cc('/api/indices', { method: 'POST' });
  assert.deepEqual([post.status, post.cc], [405, 'no-store']);
});

const emptyCache = () => writeFileSync(CACHE_FILE, JSON.stringify({ updatedAt: '', quotes: {} }));
const readCache = () => JSON.parse(readFileSync(CACHE_FILE, 'utf8')).quotes;

test('history: 업비트 캔들은 고른 기간만큼만, 야후에는 BRK.B 를 BRK-B 로 묻는다', async () => {
  const DAY = 86400_000;
  const step = { 'minutes/10': DAY / 144, 'minutes/60': DAY / 24, days: DAY, weeks: 7 * DAY, months: 30 * DAY };
  const seen = [];
  answer = (host, p) => {
    seen.push(p);
    const m = /candles\/([a-z]+(?:\/\d+)?)\?.*count=(\d+)/.exec(p);
    if (!m) return null;
    return JSON.stringify(Array.from({ length: Math.min(+m[2], 200) }, (_, i) => ({
      candle_date_time_utc: new Date(Date.now() - i * (step[m[1]] || DAY / 288)).toISOString().slice(0, 19), trade_price: 1,
    })));
  };
  for (const [range, days] of [['1d', 1], ['1w', 7], ['1mo', 30], ['6mo', 180], ['1y', 365], ['5y', 1825]]) {
    const { points } = (await cc(`/api/history?type=crypto&ticker=KRW-BTC&range=${range}`)).body;
    const span = (points.at(-1).t - points[0].t) / DAY;
    assert.ok(span <= days && span > days * 0.9, `${range}: ${span}일치`);
  }
  await cc('/api/history?type=stock_us&ticker=BRK.B&range=1mo');
  assert.match(seen.at(-1), /chart\/BRK-B\?/);
});

test('뉴스: 먼저 온 요청의 건수가 다른 요청에 넘어가지 않는다', async () => {
  emptyCache();
  answer = (host) => (host === 'news.google.com'
    ? `<rss><channel>${Array.from({ length: 12 }, (_, i) => `<item><title>기사 ${i}</title><link>https://example.com/${i}</link></item>`).join('')}</channel></rss>` : null);
  assert.equal((await cc('/api/stock-news?limit=1')).body.news.length, 1);
  const r = (await cc('/api/stock-news?limit=10')).body;
  assert.deepEqual([r.cached, r.news.length], [true, 10]);
  assert.match(r.news[0].title, /^기사 \d+$/, '조각 경계의 한글이 깨졌다');
});

test('급락 목록에 등락률 없는 종목이 끼지 않는다', async () => {
  emptyCache();
  answer = (host, p) => (/KOSPI/.test(p) ? JSON.stringify({ stocks: [
    { itemCode: '000001', stockName: '모름', closePrice: '10' },
    { itemCode: '000002', stockName: '하락', closePrice: '10', fluctuationsRatio: '-3' },
  ] }) : null);
  const r = (await cc('/api/stock-movers?market=kr')).body;
  assert.deepEqual(r.losers.map((x) => x.code), ['000002']);
});

test('시세: 야후를 기다리는 동안 저장된 다른 캐시를 지우지 않는다', async () => {
  emptyCache();
  const chart = JSON.stringify({ chart: { result: [{ meta: { regularMarketPrice: 7, chartPreviousClose: 7 } }] } });
  answer = () => { writeFileSync(CACHE_FILE, JSON.stringify({ updatedAt: '', quotes: { __movers_kr: { _ts: Date.now(), payload: {} } } })); return chart; };
  await cc('/api/quotes', { method: 'POST', body: JSON.stringify({ tickers: [{ type: 'stock_us', ticker: 'AAPL' }] }) });
  assert.deepEqual(Object.keys(readCache()).sort(), ['AAPL', 'USDKRW', '__movers_kr']);
});

test('연기금: 목록을 끝 페이지까지 읽고, 일부 실패한 결과는 CDN 에 안 남긴다', async (t) => {
  emptyCache();
  process.env.DART_API_KEY = 'k'.repeat(40);
  t.after(() => { delete process.env.DART_API_KEY; });
  let major = 0, inFlight = 0, maxInFlight = 0, broken = true;
  const pages = [];
  answer = (host, p) => {
    const page = /page_no=(\d+)/.exec(p);
    if (page) {
      pages.push(+page[1]);
      const list = [{ flr_nm: '국민연금공단', corp_code: `c${page[1]}`, corp_name: `회사${page[1]}`, rcept_no: `r${page[1]}`, rcept_dt: '20270101', stock_code: '000001' }];
      return JSON.stringify({ status: '000', total_page: 8, list });
    }
    const corp = /corp_code=c(\d+)/.exec(p);
    if (!corp) return null;
    major++; maxInFlight = Math.max(maxInFlight, ++inFlight); setImmediate(() => { inFlight--; });
    if (broken && corp[1] === '3') return null;
    return JSON.stringify({ status: '000', list: [{ rcept_no: `r${corp[1]}`, stkqy: '10', stkqy_irds: '1', stkrt: '5' }] });
  };
  const url = '/api/pension-flows?days=30&source=dart';
  const r = await cc(url);
  assert.deepEqual(pages.sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual([r.body.rows.length, major, r.body.dartMeta.partial, r.cc], [8, 8, true, 'no-store']);
  assert.ok(maxInFlight > 1 && maxInFlight <= 5, `동시 ${maxInFlight}`);
  // 10분 안에는 그대로 쓰고, 지나면 다시 읽어 완전한 결과가 하루 남는다.
  assert.equal((await cc(url)).cc, 'no-store');
  assert.equal(major, 8);
  broken = false;
  const later = Date.now() + 11 * 60_000;
  t.mock.method(Date, 'now', () => later);
  assertCdn((await cc(url)).cc, 24 * 3600, 'pension');
});

test('동기화 상태는 텔레그램을 부르지 않는다', async () => {
  const hosts = [];
  answer = (host) => { hosts.push(host); return null; };
  assert.equal((await cc('/api/sync/status')).body.enabled, true);
  assert.deepEqual(hosts, []);
});

test('history: 점이 있으면 60초 이하, 비었거나 429 면 no-store', async () => {
  const chart = (timestamp, close) => JSON.stringify({ chart: { result: [{ timestamp, meta: {}, indicators: { quote: [{ close }] } }] } });
  const url = '/api/history?type=stock_us&ticker=AAPL&range=1mo';
  answer = () => chart([1], [100]);
  assertCdn((await cc(url)).cc, 60, 'history');
  answer = () => chart([], []);
  assert.equal((await cc(url)).cc, 'no-store');
  let r;
  for (let i = 0; i < 61; i++) r = await cc(url);
  assert.deepEqual([r.status, r.cc], [429, 'no-store']);
});

test('sidecar: 뉴스를 못 읽은 추정값은 no-store, 읽었으면 30초 이하', async (t) => {
  // 첫 응답(추정값)은 메모리에 30초 남는다 — 캐시에서 나와도 no-store 여야 한다.
  assert.equal((await cc('/api/sidecar')).cc, 'no-store');
  const again = await cc('/api/sidecar');
  assert.deepEqual([again.body.cached, again.cc], [true, 'no-store']);

  const later = Date.now() + 31_000;
  t.mock.method(Date, 'now', () => later);
  answer = (host) => (host === 'news.google.com'
    ? '<rss><channel><item><title>사이드카 뉴스</title><link>https://example.com/a</link></item></channel></rss>' : null);
  assertCdn((await cc('/api/sidecar')).cc, 30, 'sidecar');
  assertCdn((await cc('/api/sidecar')).cc, 30, 'sidecar 메모리');
});

test('sidecar: 한 시장이 끝난 뒤 다른 시장에서 발동하면 다시 잡는다', async (t) => {
  // 2099-01-05(월) KST. 09:05 코스닥 → 10:30 코스피.
  const kst = (hhmm) => Date.parse(`2099-01-05T${hhmm}:00+09:00`);
  t.mock.timers.enable({ apis: ['Date'], now: kst('09:00') });
  const at = (hhmm) => t.mock.timers.setTime(kst(hhmm));
  const item = (title, hhmm) => `<item><title>${title}</title><link>https://example.com/${hhmm}</link><pubDate>${new Date(kst(hhmm)).toUTCString()}</pubDate></item>`;
  const items = [item('[속보] 코스닥 매도 사이드카 발동', '09:05')];
  answer = (host) => (host === 'news.google.com' ? `<rss><channel>${items.join('')}</channel></rss>` : null);
  const get = async () => { const { status, time, today } = (await cc('/api/sidecar')).body; return [status, time, today && today.market]; };
  at('09:06');
  assert.deepEqual(await get(), ['sell', '09:05', 'kosdaq']);
  at('09:20');
  assert.deepEqual(await get(), ['normal', null, 'kosdaq']);
  items.push(item('[속보] 코스피 매도 사이드카 발동', '10:30'));
  at('10:31');
  assert.deepEqual(await get(), ['sell', '10:30', 'kospi']);
});

test('사용자·운영 라우트에는 CDN 캐시가 붙지 않는다', async () => {
  for (const p of ['/api/sync/status', '/api/notices', '/api/config-status', '/api/krx-auth-check', '/api/cron/daily']) {
    const r = await fetch(BASE + p);
    assert.doesNotMatch(r.headers.get('cache-control') || '', /s-maxage/, p);
  }
});
