// CDN 캐시 헤더 계약 테스트 — 외부로는 한 번도 나가지 않는다(https.request 를 가짜로 바꾼다).
//   성공 + 데이터 있음 → s-maxage + stale-while-revalidate 의 합이 서버 메모리 TTL 이하
//   오류 · 빈 결과 · 낡은 값 폴백 · 429 → no-store
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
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
    if (body != null) res.emit('data', Buffer.from(body));
    res.emit('end');
  });
  return req;
};

const { requestHandler } = require('../server.js');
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

test('사용자·운영 라우트에는 CDN 캐시가 붙지 않는다', async () => {
  for (const p of ['/api/sync/status', '/api/notices', '/api/config-status', '/api/krx-auth-check', '/api/cron/daily']) {
    const r = await fetch(BASE + p);
    assert.doesNotMatch(r.headers.get('cache-control') || '', /s-maxage/, p);
  }
});
