// 주식 하위 메뉴(주도주 · 주도섹터 · 시장종합 · 증시지도 · 수급 · 뉴스) 공개 시세 모듈.
//
//   국장: 네이버 모바일 업종 API(m.stock.naver.com/api/stocks/industry)를 한 번에 읽어
//         주도주(거래대금 상위) · 주도섹터 · 증시지도(업종별 묶음)를 같은 데이터로 만든다.
//         시가총액은 같은 호스트의 marketValue API, 수급은 stock.naver.com 투자자별 매매 API.
//         (finance.naver.com/sise/* HTML 은 2026-12 에 없어졌다)
//   미장: 야후 파이낸스 (v7 quote → 실패 시 v8 chart 메타), 섹터는 SPDR 섹터 ETF 11개.
//   지수/환율: 야후 (^KS11, ^KQ11, KRW=X, ^GSPC, ^IXIC, ^DJI). 차트는 기존 /api/history.
//
// 🔴 개인 데이터는 다루지 않는다. 모든 응답은 누구에게나 같은 공개 시세다.
// 🔴 파서는 순수 함수로 분리해 tests/market-data.test.mjs 에서 고정 JSON 으로 검사한다.
//    네이버·야후 화면 구조가 바뀌면 여기 파서만 고치면 된다.
'use strict';

// ---------------------------------------------------------------------------
// 공통 유틸
// ---------------------------------------------------------------------------
function num(v) {
  if (v == null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v).replace(/[,%+\s]/g, '').replace(/[^\d.\-]/g, '');
  if (!s || s === '-' || s === '.') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

// ---------------------------------------------------------------------------
// 장 운영 상태 (공휴일은 반영하지 않는다 — 화면에 그렇게 적는다)
// ---------------------------------------------------------------------------
function zonedParts(date, timeZone) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone, hour12: false, weekday: 'short', hour: '2-digit', minute: '2-digit',
  });
  const parts = Object.fromEntries(f.formatToParts(date).map(p => [p.type, p.value]));
  const hour = Number(parts.hour) % 24;
  return { weekday: parts.weekday, minutes: hour * 60 + Number(parts.minute) };
}

function marketStatus(now = new Date()) {
  const kr = zonedParts(now, 'Asia/Seoul');
  const us = zonedParts(now, 'America/New_York');
  const weekend = (p) => p.weekday === 'Sat' || p.weekday === 'Sun';
  const krOpen = !weekend(kr) && kr.minutes >= 9 * 60 && kr.minutes < 15 * 60 + 30;
  const usOpen = !weekend(us) && us.minutes >= 9 * 60 + 30 && us.minutes < 16 * 60;
  let usLabel = usOpen ? '장중' : '장 마감';
  if (!usOpen && !weekend(us)) {
    if (us.minutes >= 4 * 60 && us.minutes < 9 * 60 + 30) usLabel = '프리마켓';
    else if (us.minutes >= 16 * 60 && us.minutes < 20 * 60) usLabel = '애프터마켓';
  }
  return {
    kr: { open: krOpen, label: krOpen ? '장중' : '장 마감' },
    us: { open: usOpen, label: usLabel },
    note: '공휴일·임시휴장은 반영하지 않은 시간 기준 표시예요.',
  };
}

// ---------------------------------------------------------------------------
// 네이버 업종 (국장)
// ---------------------------------------------------------------------------
// m.stock.naver.com/api/stocks/industry — 업종 목록
function parseIndustryList(json) {
  return ((json && json.groups) || []).map((g) => ({
    no: g.no, name: g.name, changePct: num(g.changeRate),
    total: num(g.totalCount), up: num(g.riseCount), flat: num(g.steadyCount), down: num(g.fallCount),
  })).filter((g) => g.no && g.name);
}

// m.stock.naver.com/api/stocks/{industry/번호 | marketValue/KOSPI} — 종목 목록.
//   단위: 거래대금 백만원, 시가총액 **억원**. 삼성전자 2026-12-24 실측: 2,153,681 = 2.15조, 10,751,306 = 1,075조.
//   (종목 상세의 industryCompareInfo 는 같은 marketValue 가 백만원이다. server.js 참고)
function parseNaverStocks(json) {
  return ((json && json.stocks) || []).map((it) => {
    const code = String(it.itemCode || '');
    if (!/^\d{6}$/.test(code)) return null;
    const cap = num(it.marketValue), value = num(it.accumulatedTradingValue);
    return {
      code,
      name: String(it.stockName || code),
      market: (it.stockExchangeType && it.stockExchangeType.name) || null,
      price: num(it.closePrice),
      change: num(it.compareToPreviousClosePrice),
      changePct: num(it.fluctuationsRatio),
      volume: num(it.accumulatedTradingVolume),
      tradingValue: value == null ? null : value * 1e6,
      marketCap: cap == null ? null : cap * 1e8,
    };
  }).filter(Boolean);
}

// stock.naver.com/api/domestic/market/trend/trendForeignOrg — 외국인·기관 순매매 상위(금액은 원).
//   순매도는 음수로 오지만 화면 제목이 이미 '순매도'라 크기만 쓴다.
function parseInvestorRank(list) {
  return (list || []).map((x) => ({
    code: String(x.itemcode || ''), name: x.itemname,
    quantity: Math.abs(num(x.accTradeVolume)), amount: Math.abs(num(x.accTradeAmount)),
  })).filter((x) => /^\d{6}$/.test(x.code) && x.name);
}

// 업종 목록 + 업종별 종목 → 주도주 / 주도섹터 / 업종 사전
function buildKrUniverse(sectors, detailsByNo) {
  const byCode = new Map();
  const sectorRows = [];
  for (const s of sectors) {
    const stocks = (detailsByNo[s.no] || []).slice().sort((a, b) => (b.tradingValue || 0) - (a.tradingValue || 0));
    const value = stocks.reduce((a, x) => a + (x.tradingValue || 0), 0);
    sectorRows.push({ ...s, tradingValue: value, stocks });
    stocks.forEach((st, i) => {
      const prev = byCode.get(st.code);
      // 한 종목이 여러 업종에 걸친 경우 거래대금 비중이 큰(=대표) 업종 하나만 쓴다.
      if (!prev || (prev.sectorValue < value)) {
        byCode.set(st.code, { ...st, sector: s.name, sectorNo: s.no, sectorRank: i + 1, sectorValue: value });
      }
    });
  }
  return { sectors: sectorRows, stocks: Array.from(byCode.values()) };
}

function krLeaders(universe, limit = 20) {
  const list = universe.stocks.slice()
    .filter(s => s.tradingValue != null)
    .sort((a, b) => (b.tradingValue || 0) - (a.tradingValue || 0))
    .slice(0, limit);
  return list.map((s, i) => ({
    rank: i + 1,
    code: s.code, name: s.name, market: s.market, sector: s.sector,
    price: s.price, change: s.change, changePct: s.changePct,
    volume: s.volume, tradingValue: s.tradingValue,
    badges: badgesFor(s),
    chart: { type: 'stock_kr', ticker: s.code },
  }));
}

function badgesFor(s) {
  const b = [];
  if (s.sectorRank === 1) b.push('대장주');
  if (s.changePct != null && s.changePct >= 10) b.push('급등');
  else if (s.changePct != null && s.changePct <= -10) b.push('급락');
  return b;
}

function sortSectors(rows, sort) {
  const key = sort === 'value' ? 'tradingValue' : 'changePct';
  return rows.slice().sort((a, b) => (b[key] ?? -Infinity) - (a[key] ?? -Infinity));
}

function krSectorsPayload(universe, sort, limit = 20) {
  return sortSectors(universe.sectors.filter(s => (s.total || 0) > 0), sort).slice(0, limit).map((s, i) => ({
    rank: i + 1,
    name: s.name, changePct: s.changePct, total: s.total, up: s.up, down: s.down, flat: s.flat,
    tradingValue: s.tradingValue,
    stocks: s.stocks.slice(0, 5).map(x => ({
      code: x.code, name: x.name, price: x.price, changePct: x.changePct, tradingValue: x.tradingValue,
      chart: { type: 'stock_kr', ticker: x.code },
    })),
  }));
}

// 시가총액 상위 + 업종 사전 → 트리맵 그룹
function buildTreemapGroups(items, sectorOf, maxGroups = 12) {
  const groups = new Map();
  for (const it of items) {
    if (!it.marketCap || it.marketCap <= 0) continue;
    const sec = sectorOf(it) || '기타';
    if (!groups.has(sec)) groups.set(sec, []);
    groups.get(sec).push({
      code: it.code, name: it.name, value: it.marketCap, changePct: it.changePct, price: it.price,
      chart: it.chart || null,
    });
  }
  let arr = Array.from(groups.entries()).map(([name, children]) => ({
    name, value: children.reduce((a, c) => a + c.value, 0),
    children: children.sort((a, b) => b.value - a.value),
  })).sort((a, b) => b.value - a.value);
  if (arr.length > maxGroups) {
    const rest = arr.slice(maxGroups - 1);
    arr = arr.slice(0, maxGroups - 1);
    const children = rest.flatMap(g => g.children).sort((a, b) => b.value - a.value);
    arr.push({ name: '기타', value: children.reduce((a, c) => a + c.value, 0), children });
  }
  return arr;
}

// ---------------------------------------------------------------------------
// 미장 (야후)
// ---------------------------------------------------------------------------
const US_SECTORS = [
  { etf: 'XLK',  name: '기술',         stocks: ['AAPL', 'MSFT', 'NVDA', 'AVGO', 'ORCL', 'AMD', 'CRM', 'ADBE', 'CSCO', 'QCOM', 'MU', 'PLTR', 'TSM'] },
  { etf: 'XLC',  name: '커뮤니케이션', stocks: ['GOOGL', 'META', 'NFLX', 'DIS', 'TMUS'] },
  { etf: 'XLY',  name: '경기소비재',   stocks: ['AMZN', 'TSLA', 'HD', 'MCD', 'NKE', 'SBUX'] },
  { etf: 'XLF',  name: '금융',         stocks: ['BRK-B', 'JPM', 'V', 'MA', 'BAC', 'WFC', 'GS'] },
  { etf: 'XLV',  name: '헬스케어',     stocks: ['LLY', 'UNH', 'JNJ', 'ABBV', 'MRK', 'PFE'] },
  { etf: 'XLI',  name: '산업재',       stocks: ['GE', 'CAT', 'BA', 'HON', 'UBER', 'RTX'] },
  { etf: 'XLE',  name: '에너지',       stocks: ['XOM', 'CVX', 'COP'] },
  { etf: 'XLP',  name: '필수소비재',   stocks: ['WMT', 'COST', 'PG', 'KO', 'PEP'] },
  { etf: 'XLB',  name: '소재',         stocks: ['LIN', 'SHW'] },
  { etf: 'XLU',  name: '유틸리티',     stocks: ['NEE', 'SO'] },
  { etf: 'XLRE', name: '부동산',       stocks: ['PLD', 'AMT'] },
];
const US_SECTOR_OF = new Map(US_SECTORS.flatMap(s => s.stocks.map(t => [t, s.name])));
const US_UNIVERSE = US_SECTORS.flatMap(s => s.stocks);
const US_ETFS = US_SECTORS.map(s => s.etf);

function parseYahooQuotes(json) {
  const list = (json && json.quoteResponse && json.quoteResponse.result) || [];
  return list.map(q => ({
    code: String(q.symbol || ''),
    name: q.shortName || q.longName || q.symbol,
    price: num(q.regularMarketPrice),
    change: num(q.regularMarketChange),
    changePct: num(q.regularMarketChangePercent),
    volume: num(q.regularMarketVolume),
    avgVolume: num(q.averageDailyVolume3Month) ?? num(q.averageDailyVolume10Day),
    marketCap: num(q.marketCap),
    currency: q.currency || 'USD',
  })).filter(q => q.code && q.price != null);
}

function parseYahooScreener(json) {
  const r = json && json.finance && json.finance.result && json.finance.result[0];
  return parseYahooQuotes({ quoteResponse: { result: (r && r.quotes) || [] } });
}

// v8 chart 메타 (crumb 불필요 폴백). 시가총액은 없다.
function parseYahooChartMeta(symbol, json) {
  const meta = json && json.chart && json.chart.result && json.chart.result[0] && json.chart.result[0].meta;
  if (!meta) return null;
  const price = num(meta.regularMarketPrice);
  const prev = num(meta.chartPreviousClose ?? meta.previousClose);
  if (price == null) return null;
  return {
    code: symbol,
    name: meta.shortName || meta.longName || symbol,
    price,
    change: prev ? price - prev : null,
    changePct: prev ? ((price - prev) / prev) * 100 : null,
    volume: num(meta.regularMarketVolume),
    avgVolume: null,
    marketCap: null,
    currency: meta.currency || 'USD',
  };
}

function withValue(q) {
  return { ...q, tradingValue: (q.price != null && q.volume != null) ? q.price * q.volume : null };
}

function usLeaders(quotes, limit = 20) {
  return quotes.map(withValue).filter(q => q.tradingValue != null)
    .sort((a, b) => b.tradingValue - a.tradingValue).slice(0, limit)
    .map((q, i) => ({
      rank: i + 1, code: q.code, name: q.name, market: 'US', sector: US_SECTOR_OF.get(q.code) || null,
      price: q.price, change: q.change, changePct: q.changePct, volume: q.volume, tradingValue: q.tradingValue,
      currency: q.currency,
      badges: [
        ...(i < 3 ? ['대장주'] : []),
        ...(q.changePct != null && q.changePct >= 10 ? ['급등'] : []),
        ...(q.changePct != null && q.changePct <= -10 ? ['급락'] : []),
      ],
      chart: { type: 'stock_us', ticker: q.code },
    }));
}

function usSectorsPayload(quotesBySymbol, sort) {
  const rows = US_SECTORS.map(s => {
    const etf = quotesBySymbol[s.etf];
    const stocks = s.stocks.map(t => quotesBySymbol[t]).filter(Boolean).map(withValue)
      .sort((a, b) => (b.tradingValue || 0) - (a.tradingValue || 0));
    const value = stocks.reduce((a, x) => a + (x.tradingValue || 0), 0);
    return {
      name: s.name, etf: s.etf,
      changePct: etf ? etf.changePct : (stocks.length ? stocks.reduce((a, x) => a + (x.changePct || 0), 0) / stocks.length : null),
      total: stocks.length,
      up: stocks.filter(x => (x.changePct || 0) > 0).length,
      down: stocks.filter(x => (x.changePct || 0) < 0).length,
      tradingValue: value,
      stocks: stocks.slice(0, 5).map(x => ({
        code: x.code, name: x.name, price: x.price, changePct: x.changePct, tradingValue: x.tradingValue,
        currency: x.currency, chart: { type: 'stock_us', ticker: x.code },
      })),
    };
  }).filter(r => r.changePct != null || r.stocks.length);
  return sortSectors(rows, sort).map((r, i) => ({ rank: i + 1, ...r }));
}

function usVolumeSurge(quotes, limit = 15) {
  return quotes.filter(q => q.volume && q.avgVolume)
    .map(q => ({ ...withValue(q), ratio: q.volume / q.avgVolume }))
    .sort((a, b) => b.ratio - a.ratio).slice(0, limit)
    .map((q, i) => ({
      rank: i + 1, code: q.code, name: q.name, price: q.price, changePct: q.changePct,
      volume: q.volume, avgVolume: q.avgVolume, ratio: q.ratio, currency: q.currency,
      chart: { type: 'stock_us', ticker: q.code },
    }));
}

// ---------------------------------------------------------------------------
// 지수 · 환율
// ---------------------------------------------------------------------------
const OVERVIEW = {
  kr: [
    { key: 'KOSPI',  label: '코스피',       symbol: '^KS11' },
    { key: 'KOSDAQ', label: '코스닥',       symbol: '^KQ11' },
    { key: 'USDKRW', label: '원/달러 환율', symbol: 'KRW=X' },
  ],
  us: [
    { key: 'SP500',  label: 'S&P 500',      symbol: '^GSPC' },
    { key: 'NASDAQ', label: '나스닥',       symbol: '^IXIC' },
    { key: 'DOW',    label: '다우존스',     symbol: '^DJI' },
  ],
};

const NEWS_QUERY = {
  kr: '코스피 OR 코스닥 증시',
  us: '뉴욕증시 OR 미국증시 OR 나스닥',
};

// ---------------------------------------------------------------------------
// 서비스 (server.js 의 http 헬퍼를 주입받는다)
// ---------------------------------------------------------------------------
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      try { out[idx] = await fn(items[idx], idx); } catch (e) { out[idx] = null; }
    }
  });
  await Promise.all(workers);
  return out;
}

function createMarketService(deps) {
  const { httpsGet, fetchYahoo, getYahooSession, fetchNews, logLine = () => {}, browserUA, awaitRefresh = false } = deps;
  const cache = new Map();   // key → { at, data }
  const inflight = new Map();
  // 네이버 JSON 을 읽는다. 실패하면 null.
  async function naverJson(url) {
    const r = await httpsGet(url, { headers: { Referer: 'https://m.stock.naver.com/', 'User-Agent': browserUA || 'Mozilla/5.0' }, timeoutMs: 8000 });
    if (!r.ok) { logLine('warn', 'market.naver.http', { url, status: r.status }); return null; }
    try { return JSON.parse(r.body); } catch (e) { return null; }
  }

  // 신선하면 그대로, 낡았으면 낡은 값을 주고 뒤에서 갱신(사용자는 기다리지 않는다).
  // 서버리스(awaitRefresh)는 응답 뒤 작업이 멈출 수 있어 갱신을 기다린다.
  async function cached(key, ttl, loader, { force = false } = {}) {
    const hit = cache.get(key);
    const fresh = hit && Date.now() - hit.at < (hit.data.partial ? 30_000 : ttl);
    if (hit && fresh && !force) return { ...hit.data, cached: true };
    const run = () => {
      if (inflight.has(key)) return inflight.get(key);
      const p = (async () => {
        try {
          const data = await loader();
          if (data && data.ok) cache.set(key, { at: Date.now(), data });
          return data;
        } finally { inflight.delete(key); }
      })();
      inflight.set(key, p);
      return p;
    };
    if (hit && !force && !awaitRefresh) {
      run().catch(() => {});
      return { ...hit.data, cached: true, stale: true };
    }
    const data = await run();
    if ((!data || !data.ok) && hit) return { ...hit.data, cached: true, stale: true };
    return data;
  }

  // ---- 국장: 업종 전체 → 종목 ----
  const lastDetails = new Map();   // 업종 번호 → 마지막으로 읽은 종목. 한 업종만 실패했을 때 메운다
  async function loadKrUniverse() {
    const INDUSTRY = 'https://m.stock.naver.com/api/stocks/industry';
    const PAGE = 100;   // 네이버 상한 — 200 은 400 으로 거절한다
    const sectors = parseIndustryList(await naverJson(`${INDUSTRY}?page=1&pageSize=${PAGE}`));
    if (!sectors.length) return { ok: false, error: 'naver industry empty' };
    const details = {};
    const failed = [];
    await mapLimit(sectors, 6, async (s) => {
      let stocks = [];
      for (let page = 1; stocks && page <= Math.max(1, Math.ceil((s.total || 0) / PAGE)); page++) {
        const url = `${INDUSTRY}/${s.no}?page=${page}&pageSize=${PAGE}`;
        const j = (await naverJson(url)) || (await naverJson(url));
        stocks = j && stocks.concat(parseNaverStocks(j));   // 한 쪽이라도 못 읽으면 업종 전체를 실패로 본다
      }
      if (stocks) lastDetails.set(s.no, stocks);
      else if (!lastDetails.has(s.no)) failed.push(s.no);
      details[s.no] = lastDetails.get(s.no) || [];
    });
    if (failed.length) logLine('warn', 'market.kr.partial', { failed: failed.length });
    const universe = buildKrUniverse(sectors, details);
    if (!universe.stocks.length) return { ok: false, error: 'naver industry detail empty' };
    logLine('info', 'market.kr.universe', { sectors: sectors.length, stocks: universe.stocks.length });
    return { ok: true, universe, source: 'naver-industry', partial: failed.length > 0 };
  }
  const krUniverse = (force) => cached('kr-universe', 3 * 60 * 1000, loadKrUniverse, { force });

  // ---- 미장: 유니버스 시세 ----
  async function loadUsQuotes() {
    const symbols = US_UNIVERSE.concat(US_ETFS);
    let quotes = [];
    const sess = getYahooSession ? await getYahooSession() : null;
    if (sess) {
      const url = `https://query1.finance.yahoo.com/v7/finance/quote?symbols=${encodeURIComponent(symbols.join(','))}&crumb=${encodeURIComponent(sess.crumb)}`;
      const r = await httpsGet(url, { timeoutMs: 8000, headers: { Cookie: sess.cookie, 'User-Agent': browserUA } });
      if (r.ok) { try { quotes = parseYahooQuotes(JSON.parse(r.body)); } catch (e) { quotes = []; } }
      else logLine('warn', 'market.us.quote', { status: r.status });
    }
    let source = 'yahoo-quote';
    if (quotes.length < symbols.length / 2) {
      // crumb 실패 → 종목별 v8 chart 메타 (시가총액 없음)
      source = 'yahoo-chart';
      const rows = await mapLimit(symbols, 8, async (sym) => {
        const r = await httpsGet(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1d&range=1d`, { timeoutMs: 8000 });
        if (!r.ok) return null;
        try { return parseYahooChartMeta(sym, JSON.parse(r.body)); } catch (e) { return null; }
      });
      quotes = rows.filter(Boolean);
    }
    if (!quotes.length) return { ok: false, error: 'yahoo quotes empty' };
    const bySymbol = Object.fromEntries(quotes.map(q => [q.code, q]));
    return { ok: true, bySymbol, source };
  }
  const usQuotes = (force) => cached('us-quotes', 3 * 60 * 1000, loadUsQuotes, { force });

  async function loadUsActives() {
    const sess = getYahooSession ? await getYahooSession() : null;
    const crumb = sess ? `&crumb=${encodeURIComponent(sess.crumb)}` : '';
    const r = await httpsGet(`https://query1.finance.yahoo.com/v1/finance/screener/predefined/saved?scrIds=most_actives&count=40${crumb}`, {
      timeoutMs: 8000, headers: sess ? { Cookie: sess.cookie, 'User-Agent': browserUA } : {},
    });
    if (!r.ok) return { ok: false, error: `yahoo screener http ${r.status}` };
    let quotes = [];
    try { quotes = parseYahooScreener(JSON.parse(r.body)); } catch (e) { quotes = []; }
    return quotes.length ? { ok: true, quotes } : { ok: false, error: 'yahoo screener empty' };
  }

  // ---- 핸들러 ----
  async function leaders(mkt, force) {
    if (mkt === 'us') {
      const act = await cached('us-actives', 3 * 60 * 1000, loadUsActives, { force });
      if (act && act.ok) return { ok: true, items: usLeaders(act.quotes), source: 'yahoo-most-actives', stale: act.stale };
      const q = await usQuotes(force);
      if (!q.ok) return q;
      return { ok: true, items: usLeaders(Object.values(q.bySymbol).filter(x => !US_ETFS.includes(x.code))), source: q.source + ' (대형주 목록)', stale: q.stale };
    }
    const u = await krUniverse(force);
    if (u && u.ok) return { ok: true, items: krLeaders(u.universe), source: u.source, stale: u.stale };
    // 업종 페이지를 못 읽으면 시가총액 상위 목록의 거래대금으로라도 순위를 낸다(업종·대장주 표시는 빠진다).
    const caps = await krMarketCaps();
    if (!caps.ok) return u || caps;
    const items = caps.items.filter(x => x.tradingValue != null).map(x => ({ ...x, sectorRank: null }));
    return { ok: true, items: krLeaders({ stocks: items }), source: 'naver-marketValue (업종 정보 없음)', stale: caps.stale };
  }

  async function sectors(mkt, sort, force) {
    if (mkt === 'us') {
      const q = await usQuotes(force);
      if (!q.ok) return q;
      return { ok: true, items: usSectorsPayload(q.bySymbol, sort), source: q.source + ' · SPDR 섹터 ETF', stale: q.stale };
    }
    const u = await krUniverse(force);
    if (!u.ok) return u;
    return { ok: true, items: krSectorsPayload(u.universe, sort), source: u.source, stale: u.stale };
  }

  async function overview(mkt) {
    const defs = OVERVIEW[mkt === 'us' ? 'us' : 'kr'];
    const data = await cached(`overview-${mkt}`, 60 * 1000, async () => {
      const q = await fetchYahoo(defs.map(d => d.symbol));
      const items = defs.map(d => {
        const x = q[d.symbol];
        if (!x) return { ...d, price: null };
        const prev = x.previousClose;
        return {
          ...d, price: x.price, currency: x.currency,
          change: prev ? x.price - prev : null,
          changePct: prev ? ((x.price - prev) / prev) * 100 : null,
        };
      });
      return items.some(i => i.price != null) ? { ok: true, items, source: 'yahoo' } : { ok: false, error: 'yahoo index empty' };
    });
    return data;
  }

  async function krMarketCaps() {
    return cached('kr-mcap', 5 * 60 * 1000, async () => {
      const [kospi, kosdaq] = await Promise.all(['KOSPI', 'KOSDAQ'].map(async (ex) => {
        const j = await naverJson(`https://m.stock.naver.com/api/stocks/marketValue/${ex}?page=1&pageSize=${ex === 'KOSPI' ? 60 : 25}`);
        return parseNaverStocks(j).map(x => ({ ...x, market: ex }));
      }));
      const items = kospi.concat(kosdaq);
      return items.length ? { ok: true, items } : { ok: false, error: 'naver marketValue empty' };
    });
  }

  async function map(mkt, force) {
    if (mkt === 'us') {
      const q = await usQuotes(force);
      if (!q.ok) return q;
      const stocks = US_UNIVERSE.map(t => q.bySymbol[t]).filter(Boolean)
        .map(x => ({ ...x, chart: { type: 'stock_us', ticker: x.code } }));
      const hasCap = stocks.some(s => s.marketCap);
      const items = hasCap ? stocks : stocks.map(s => ({ ...withValue(s), marketCap: withValue(s).tradingValue }));
      return {
        ok: true, groups: buildTreemapGroups(items, (it) => US_SECTOR_OF.get(it.code)), sizeBy: hasCap ? 'marketCap' : 'tradingValue',
        source: q.source, stale: q.stale,
      };
    }
    const [caps, u] = await Promise.all([krMarketCaps(), krUniverse(force).catch(() => null)]);
    if (!caps.ok) return caps;
    const sectorOf = new Map(((u && u.ok && u.universe.stocks) || []).map(s => [s.code, s.sector]));
    const items = caps.items.map(x => ({ ...x, chart: { type: 'stock_kr', ticker: x.code } }));
    return {
      ok: true, groups: buildTreemapGroups(items, (it) => sectorOf.get(it.code)), sizeBy: 'marketCap',
      source: 'naver-marketValue' + (sectorOf.size ? ' + industry' : ''), stale: caps.stale,
    };
  }

  async function flows(mkt, force) {
    if (mkt === 'us') {
      const q = await usQuotes(force);
      if (!q.ok) return q;
      const list = usVolumeSurge(Object.values(q.bySymbol).filter(x => !US_ETFS.includes(x.code)));
      return {
        ok: true, kind: 'volume-surge', groups: [{ key: 'surge', label: '거래량 급증 (3개월 평균 대비)', items: list }],
        note: '미국장은 투자자별 순매수가 공개되지 않아 거래량 급증 종목으로 대신 보여줘요.',
        source: q.source, stale: q.stale,
      };
    }
    return cached('kr-flows', 5 * 60 * 1000, async () => {
      const defs = [
        { key: 'foreign', label: '외국인', type: 'FOREIGNER' },
        { key: 'inst',    label: '기관',   type: 'ORGANIZATION' },
      ];
      let failed = 0;
      const groups = (await Promise.all(defs.map(async (d) => {
        const parts = await Promise.all(['KOSPI', 'KOSDAQ'].map(async (market) => {
          const j = await naverJson(`https://stock.naver.com/api/domestic/market/trend/trendForeignOrg?investorType=${d.type}&tradeType=KRX&marketType=${market}&startIdx=0&pageSize=10&periodType=DAY`);
          if (!j || !j.sections) { failed++; return { buy: [], sell: [] }; }
          const read = (list) => parseInvestorRank(list).map((x) => ({ ...x, market }));
          return { buy: read(j.sections.buyRankList), sell: read(j.sections.sellRankList) };
        }));
        return [['buy', '순매수'], ['sell', '순매도']].map(([side, label]) => ({
          key: `${d.key}-${side}`, label: `${d.label} ${label}`,
          items: parts.flatMap((p) => p[side]).sort((a, b) => b.amount - a.amount).slice(0, 10)
            .map((x, i) => ({ rank: i + 1, ...x, chart: { type: 'stock_kr', ticker: x.code } })),
        }));
      }))).flat();
      return groups.some((g) => g.items.length)
        ? { ok: true, kind: 'investor', groups, source: 'naver-investor-trend', partial: failed > 0 }
        : { ok: false, error: 'naver investor trend empty' };
    }, { force });
  }

  async function news(mkt) {
    const q = NEWS_QUERY[mkt === 'us' ? 'us' : 'kr'];
    return cached(`news-${mkt}`, 5 * 60 * 1000, async () => {
      const items = await fetchNews(q, 20);
      return items && items.length ? { ok: true, items, query: q } : { ok: false, error: 'news empty' };
    });
  }

  return { leaders, sectors, overview, map, flows, news, status: () => marketStatus(), _cache: cache };
}

module.exports = {
  num, marketStatus,
  parseIndustryList, parseNaverStocks, parseInvestorRank,
  buildKrUniverse, krLeaders, krSectorsPayload, buildTreemapGroups, sortSectors,
  parseYahooQuotes, parseYahooScreener, parseYahooChartMeta, usLeaders, usSectorsPayload, usVolumeSurge,
  US_SECTORS, OVERVIEW, NEWS_QUERY,
  createMarketService, mapLimit,
};
