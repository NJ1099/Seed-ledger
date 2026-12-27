// 주식 하위 메뉴 파서·집계. 네트워크 없이 고정 HTML/JSON 조각으로만 검사한다.
// (네이버·야후 화면 구조가 바뀌면 이 조각을 실제 응답으로 갱신하고 파서를 고친다.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const M = require('../marketData');

const UPJONG_LIST = `
<table class="type_1"><tr><th>업종명</th></tr>
<tr>
  <td style="padding-left:10px;"><a href="/sise/sise_group_detail.naver?type=upjong&no=278">반도체와반도체장비</a></td>
  <td class="number"><span class="tah p11 red01">+3.45%</span></td>
  <td class="number">79</td><td class="number">58</td><td class="number">9</td><td class="number">12</td>
  <td class="tc"><img src="x.gif"></td>
</tr>
<tr>
  <td><a href="/sise/sise_group_detail.naver?type=upjong&amp;no=261">제약</a></td>
  <td class="number"><span class="tah p11 nv01">-1.20%</span></td>
  <td class="number">150</td><td class="number">30</td><td class="number">10</td><td class="number">110</td>
</tr>
</table>`;

const DETAIL_SEMI = `
<tr>
  <td class="name"><div class="name_area"><a href="/item/main.naver?code=005930">삼성전자</a></div></td>
  <td class="number">241,500</td>
  <td class="number"><em class="bu_p bu_pup"><span class="blind">상승</span></em><span class="tah p11 red02">8,000</span></td>
  <td class="number"><span class="tah p11 red01">+3.43%</span></td>
  <td class="number">241,500</td><td class="number">242,000</td>
  <td class="number">5,200,000</td><td class="number">1,252,400</td><td class="number">4,800,000</td>
</tr>
<tr>
  <td class="name"><div class="name_area"><a href="/item/main.naver?code=058470">리노공업</a> <span class="dot">*</span></div></td>
  <td class="number">300,000</td>
  <td class="number"><em class="bu_p bu_pdn"><span class="blind">하락</span></em><span class="tah p11 nv01">3,000</span></td>
  <td class="number"><span class="tah p11 nv01">-0.99%</span></td>
  <td class="number">300,000</td><td class="number">300,500</td>
  <td class="number">100,000</td><td class="number">30,000</td><td class="number">120,000</td>
</tr>`;

const DETAIL_PHARMA = `
<tr>
  <td class="name"><a href="/item/main.naver?code=207940">삼성바이오로직스</a></td>
  <td class="number">1,000,000</td><td class="number">0</td><td class="number">0.00%</td>
  <td class="number">1</td><td class="number">1</td><td class="number">50,000</td><td class="number">50,000</td><td class="number">1</td>
</tr>
<tr>
  <td class="name"><a href="/item/main.naver?code=000999">급등바이오</a></td>
  <td class="number">13,000</td><td class="number">3,000</td><td class="number">+30.00%</td>
  <td class="number">1</td><td class="number">1</td><td class="number">9,000,000</td><td class="number">110,000</td><td class="number">1</td>
</tr>`;

test('업종 목록: 이름·번호·등락률·상승/하락 수를 읽는다', () => {
  const rows = M.parseUpjongList(UPJONG_LIST);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { no: '278', name: '반도체와반도체장비', changePct: 3.45, total: 79, up: 58, flat: 9, down: 12 });
  assert.equal(rows[1].no, '261');
  assert.equal(rows[1].changePct, -1.2);
});

test('업종 상세: 거래대금(백만원)·코스닥 표시·하락 부호를 읽는다', () => {
  const rows = M.parseUpjongDetail(DETAIL_SEMI);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].code, '005930');
  assert.equal(rows[0].market, 'KOSPI');
  assert.equal(rows[0].price, 241500);
  assert.equal(rows[0].change, 8000);
  assert.equal(rows[0].tradingValue, 1252400 * 1e6);
  assert.equal(rows[0].volume, 5200000);
  assert.equal(rows[1].market, 'KOSDAQ');
  assert.equal(rows[1].name, '리노공업');
  assert.equal(rows[1].change, -3000);
  assert.equal(rows[1].changePct, -0.99);
});

test('주도주: 업종 묶음에서 거래대금 순위 · 대장주/급등 표시', () => {
  const sectors = M.parseUpjongList(UPJONG_LIST);
  const universe = M.buildKrUniverse(sectors, { 278: M.parseUpjongDetail(DETAIL_SEMI), 261: M.parseUpjongDetail(DETAIL_PHARMA) });
  const leaders = M.krLeaders(universe);
  assert.deepEqual(leaders.map(x => x.code), ['005930', '000999', '207940', '058470']);
  assert.deepEqual(leaders[0].badges, ['대장주']);
  assert.equal(leaders[0].sector, '반도체와반도체장비');
  assert.deepEqual(leaders[1].badges, ['대장주', '급등']);
  assert.deepEqual(leaders[3].badges, []);
  assert.deepEqual(leaders[0].chart, { type: 'stock_kr', ticker: '005930' });
});

test('주도섹터: 등락률순과 거래대금순 정렬, 주도 종목 포함', () => {
  const sectors = M.parseUpjongList(UPJONG_LIST);
  const universe = M.buildKrUniverse(sectors, { 278: M.parseUpjongDetail(DETAIL_SEMI), 261: M.parseUpjongDetail(DETAIL_PHARMA) });
  const byChange = M.krSectorsPayload(universe, 'change');
  assert.equal(byChange[0].name, '반도체와반도체장비');
  assert.equal(byChange[0].stocks[0].code, '005930');
  assert.equal(byChange[0].tradingValue, (1252400 + 30000) * 1e6);
  const byValue = M.krSectorsPayload(universe, 'value');
  assert.equal(byValue[0].name, '반도체와반도체장비');
  assert.equal(byValue[1].rank, 2);
});

test('외국인·기관 순매수 상위 표를 읽는다', () => {
  const html = `<tr><td class="no">1</td><td><p class="tltle"><a href="/item/main.naver?code=000660" class="tltle">SK하이닉스</a></p></td>
    <td class="number">120,000</td><td class="number">35,200</td><td class="number">3,000,000</td></tr>`;
  const rows = M.parseDealRank(html);
  assert.deepEqual(rows, [{ code: '000660', name: 'SK하이닉스', quantity: 120000, amount: 35200 * 1e6 }]);
});

test('네이버 시가총액 API: 백만원 단위와 하락 부호', () => {
  const rows = M.parseNaverMarketValue({ stocks: [
    { itemCode: '005930', stockName: '삼성전자', closePrice: '241,500', fluctuationsRatio: '1.2', marketValue: '1,440,000,000', compareToPreviousPrice: { name: 'FALLING' } },
    { itemCode: 'X', stockName: '이상한값' },
  ] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].marketCap, 1440000000 * 1e6);
  assert.equal(rows[0].changePct, -1.2);
});

test('야후 quote · screener · chart 메타 파싱', () => {
  const q = M.parseYahooQuotes({ quoteResponse: { result: [
    { symbol: 'NVDA', shortName: 'NVIDIA', regularMarketPrice: 180, regularMarketChangePercent: 2.5, regularMarketVolume: 2e8, averageDailyVolume3Month: 1e8, marketCap: 4.4e12 },
    { symbol: 'AAPL', shortName: 'Apple', regularMarketPrice: 230, regularMarketChangePercent: -1, regularMarketVolume: 5e7, averageDailyVolume3Month: 5e7, marketCap: 3.4e12 },
  ] } });
  assert.equal(q.length, 2);
  const leaders = M.usLeaders(q);
  assert.equal(leaders[0].code, 'NVDA');
  assert.equal(leaders[0].tradingValue, 180 * 2e8);
  assert.ok(leaders[0].badges.includes('대장주'));
  const surge = M.usVolumeSurge(q);
  assert.equal(surge[0].code, 'NVDA');
  assert.equal(surge[0].ratio, 2);

  const s = M.parseYahooScreener({ finance: { result: [{ quotes: [{ symbol: 'TSLA', regularMarketPrice: 400, regularMarketVolume: 1e8 }] }] } });
  assert.equal(s[0].code, 'TSLA');

  const meta = M.parseYahooChartMeta('MSFT', { chart: { result: [{ meta: { regularMarketPrice: 110, chartPreviousClose: 100, regularMarketVolume: 1000 } }] } });
  assert.equal(meta.changePct, 10);
  assert.equal(meta.marketCap, null);
});

test('미국 섹터: ETF 등락률을 쓰고 대표 종목을 붙인다', () => {
  const by = {
    XLK: { code: 'XLK', changePct: 1.5 },
    XLE: { code: 'XLE', changePct: -2 },
    NVDA: { code: 'NVDA', name: 'NVIDIA', price: 180, volume: 2e8, changePct: 2.5 },
    XOM: { code: 'XOM', name: 'Exxon', price: 110, volume: 1e7, changePct: -2.2 },
  };
  const rows = M.usSectorsPayload(by, 'change');
  assert.equal(rows[0].name, '기술');
  assert.equal(rows[0].stocks[0].code, 'NVDA');
  assert.equal(rows[rows.length - 1].name, '에너지');
});

test('트리맵 그룹: 시가총액 합으로 정렬하고 업종 없는 종목은 기타', () => {
  const items = [
    { code: 'A', name: 'A', marketCap: 100, changePct: 1 },
    { code: 'B', name: 'B', marketCap: 300, changePct: -1 },
    { code: 'C', name: 'C', marketCap: 50, changePct: 0 },
    { code: 'D', name: 'D', marketCap: 0, changePct: 0 },
  ];
  const groups = M.buildTreemapGroups(items, (it) => ({ A: '반도체', B: '반도체' }[it.code]));
  assert.equal(groups[0].name, '반도체');
  assert.equal(groups[0].value, 400);
  assert.equal(groups[0].children[0].code, 'B');
  assert.equal(groups[1].name, '기타');
  assert.equal(groups.flatMap(g => g.children).length, 3);
});

test('장 상태: 서울·뉴욕 시간 기준', () => {
  // 2026-12-14(월) 10:00 KST = 2026-12-14 01:00 UTC → 국장 장중, 뉴욕은 일요일 밤 20:00 → 마감
  let s = M.marketStatus(new Date('2026-12-14T01:00:00Z'));
  assert.equal(s.kr.open, true);
  assert.equal(s.us.open, false);
  // 2026-12-14(월) 15:00 UTC = 뉴욕 10:00 (EST) → 미장 장중, 서울 자정 → 마감
  s = M.marketStatus(new Date('2026-12-14T15:00:00Z'));
  assert.equal(s.kr.open, false);
  assert.equal(s.us.open, true);
  // 토요일
  s = M.marketStatus(new Date('2026-12-12T02:00:00Z'));
  assert.equal(s.kr.open, false);
});

test('서비스: 원본이 실패하면 ok:false 를 돌려주고 예외를 던지지 않는다', async () => {
  const fail = async () => ({ ok: false, status: 0, body: '' });
  const svc = M.createMarketService({
    httpsGet: fail, httpsGetBuffer: fail, fetchYahoo: async () => ({}), getYahooSession: async () => null,
    fetchNews: async () => [],
  });
  for (const r of [await svc.leaders('kr'), await svc.leaders('us'), await svc.sectors('kr', 'change'),
    await svc.map('kr'), await svc.flows('kr'), await svc.overview('us'), await svc.news('us')]) {
    assert.equal(r.ok, false);
  }
});

test('서비스: 업종 페이지를 받으면 주도주·섹터·지도를 같은 데이터로 만든다', async () => {
  const pages = {
    'sise_group.naver?type=upjong': UPJONG_LIST,
    'no=278': DETAIL_SEMI,
    'no=261': DETAIL_PHARMA,
  };
  let bufferCalls = 0;
  const httpsGetBuffer = async (url) => {
    bufferCalls++;
    for (const [k, v] of Object.entries(pages)) if (url.includes(k)) return { ok: true, status: 200, body: v };
    return { ok: false, status: 404, body: '' };
  };
  const httpsGet = async (url) => {
    if (url.includes('marketValue/KOSPI')) {
      return { ok: true, status: 200, body: JSON.stringify({ stocks: [{ itemCode: '005930', stockName: '삼성전자', closePrice: '241,500', fluctuationsRatio: '3.43', marketValue: '1,440,000,000' }] }) };
    }
    return { ok: false, status: 404, body: '' };
  };
  const svc = M.createMarketService({ httpsGet, httpsGetBuffer, fetchYahoo: async () => ({}), getYahooSession: async () => null, fetchNews: async () => [] });
  const l = await svc.leaders('kr');
  assert.equal(l.ok, true);
  assert.equal(l.items[0].code, '005930');
  const s = await svc.sectors('kr', 'value');
  assert.equal(s.items[0].name, '반도체와반도체장비');
  const m = await svc.map('kr');
  assert.equal(m.ok, true);
  assert.equal(m.groups[0].name, '반도체와반도체장비');
  // 두 번째 호출은 캐시 — 네이버를 다시 부르지 않는다
  const before = bufferCalls;
  const l2 = await svc.leaders('kr');
  assert.equal(l2.items[0].code, '005930');
  assert.equal(bufferCalls, before);
});

test('서비스: 한 업종만 실패하면 다시 묻고, 그래도 안 되면 짧게만 담는다', async (t) => {
  let now = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => now);
  let semiFails = 1;
  const httpsGetBuffer = async (url) => {
    if (url.includes('no=278') && semiFails-- > 0) return { ok: false, status: 429, body: '' };
    const body = url.includes('no=278') ? DETAIL_SEMI : url.includes('no=261') ? DETAIL_PHARMA : url.includes('sise_group.naver') ? UPJONG_LIST : null;
    return { ok: !!body, status: body ? 200 : 404, body: body || '' };
  };
  const make = () => M.createMarketService({ httpsGet: async () => ({ ok: false, body: '' }), httpsGetBuffer, fetchYahoo: async () => ({}), fetchNews: async () => [], awaitRefresh: true });
  const hasSamsung = async (svc) => (await svc.leaders('kr')).items.some((x) => x.code === '005930');
  assert.equal(await hasSamsung(make()), true, '한 번 실패는 재시도로 메운다');

  const svc = make();
  semiFails = 2;
  assert.equal(await hasSamsung(svc), false);
  now += 31_000;   // 정상 결과라면 3분 남지만 빠진 결과는 30초
  assert.equal(await hasSamsung(svc), true);
  now += 10 * 60_000;
  semiFails = 2;
  assert.equal(await hasSamsung(svc), true, '이전에 읽은 업종으로 메운다');
});

test('서비스: 미국 시세 폴백은 전일 종가 기준(range=1d)이다', async () => {
  const urls = [];
  const svc = M.createMarketService({
    httpsGet: async (u) => { urls.push(u); return { ok: false, body: '' }; }, httpsGetBuffer: async () => ({ ok: false }),
    fetchYahoo: async () => ({}), getYahooSession: async () => null, fetchNews: async () => [],
  });
  await svc.sectors('us', 'change');
  const charts = urls.filter((u) => u.includes('/v8/finance/chart/'));
  assert.ok(charts.length > 0 && charts.every((u) => u.includes('range=1d')), charts[0]);
});

// market.js(화면)의 받아 오기 함수만 잘라 가짜 fetch 로 돌린다.
const MARKET_SRC = readFileSync(new URL('../market.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const cutMarket = (from, to) => { const a = MARKET_SRC.indexOf(from); const b = MARKET_SRC.indexOf(to, a); assert.ok(a >= 0 && b > a, from); return MARKET_SRC.slice(a, b); };
const tick = () => new Promise((r) => setImmediate(r));

test('화면: 정렬을 바꾸면 늦게 온 옛 정렬 응답은 버리고, 갱신이 실패하면 이전 목록을 남긴다', async () => {
  const ui = { data: {}, loading: new Set(), sort: { kr: 'change' }, status: null };
  const wait = [];
  const fetch = (url) => new Promise((ok) => { wait.push({ url, send: (j) => ok({ json: async () => j }) }); });
  const load = new Function('ui', 'fetch', `${cutMarket('  async function load(', '  async function refresh(')}\nreturn load;`)(ui, fetch);
  const a = load('sectors', 'kr');
  ui.sort.kr = 'value';
  const b = load('sectors', 'kr');
  assert.equal(wait.length, 2);
  wait[1].send({ ok: true, items: ['거래대금순'] }); await b;
  wait[0].send({ ok: true, items: ['등락률순'] }); await a;
  assert.deepEqual(ui.data['sectors:kr'].items, ['거래대금순']);
  const c = load('sectors', 'kr');
  wait[2].send({ ok: false, error: 'http 429' }); await c;
  assert.deepEqual([ui.data['sectors:kr'].items[0], ui.data['sectors:kr'].stale], ['거래대금순', true]);
});

test('화면: 같은 차트는 55초 동안 한 번만 부르고, 실패는 담지 않는다', async (t) => {
  let now = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => now);
  let calls = 0, ok = true;
  const fetch = async () => { calls++; return { json: async () => (ok ? { ok: true, points: [{ t: 1, c: 1 }] } : { ok: false }) }; };
  const fetchHistory = new Function('fetch', `${cutMarket('  const histCache =', '  function drawArea(')}\nreturn fetchHistory;`)(fetch);
  const draw = () => Promise.all(['A', 'B', 'C', 'D', 'E', 'F'].map((x) => fetchHistory('index', x, '1d')));
  await draw(); await draw();
  assert.equal(calls, 6);
  await fetchHistory('index', 'A', '1w');
  assert.equal(calls, 7, '기간 하나를 바꾸면 한 건만');
  now += 56_000;
  ok = false;
  await draw(); await tick(); await draw();
  assert.equal(calls, 19);
});
