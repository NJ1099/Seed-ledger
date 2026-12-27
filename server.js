// Seed (Liquid Ledger) — 공개 배포판 서버
//
// 이 서버는 누구에게나 공개되는 인스턴스에서 돌아간다.
// 사용자별 자산/거래/스냅샷은 모두 브라우저 localStorage 에 저장되고,
// 이 서버는 "공유 가능한 공개 데이터" 만 프록시·캐시한다:
//   - 주식·코인·지수·환율 시세 (Upbit / Naver / Yahoo)
//   - 주요 이벤트 캘린더 (경제지표·실적) — 읽기 전용 공유 목록
//   - 과거 가격 시계열 (sparkline/chart 용)
//   - PDF 증권계좌 파싱 (업로드된 PDF 는 메모리에서만 처리, 저장 안 함)
//
// 사용법:
//   node server.js [port]
//   Render 환경에서는 process.env.PORT 가 자동 주입됨.
//
// 보안 주의:
//   - 쓰기 가능한 사용자 데이터 엔드포인트(/api/accounts, /api/transactions, /api/snapshot)는 없음.
//   - /api/events 도 POST/PUT/DELETE 차단 (읽기 전용). 관리자가 직접 파일을 갱신하면 반영됨.

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');   // DART corpCode.xml / document.xml 이 ZIP 으로 온다

// brokerSync 는 Node 내장 https 만 쓰므로 네이티브 의존이 없다(항상 로드 성공 기대).
// 증권사 Open API(토스·한국투자) 를 무상태로 프록시해 잔고를 조회한다. 키·잔고는 저장하지 않는다.
let syncBroker = null;
try {
  ({ syncBroker } = require('./brokerSync'));
} catch (e) {
  console.warn('[brokerSync] 비활성화:', e.message);
}

const {
  indexStock,
  searchStocks,
  mergeSearchResults,
  normalizeSearchKey,
  normalizeTicker,
  inferStockType,
} = require('./stockSearch');

const root = __dirname;

// ---------- 실행 환경 ----------
// Vercel 에서는 server.js 가 api/index.js 를 통해 **함수로** 불린다. 그때는
//   - 프로세스가 요청 사이에 얼려지므로 setInterval 백그라운드 작업이 돌지 않는다(→ Vercel Cron)
//   - 배포 폴더는 읽기 전용이고 /tmp 만 쓸 수 있다(→ DATA_DIR 를 /tmp 로)
//   - 인스턴스가 여러 개 뜰 수 있어 메모리 상태가 공유되지 않는다(→ Upstash Redis)
// `node server.js` 로 직접 띄우면(Render·로컬) 예전과 똑같이 동작한다.
const IS_MAIN = require.main === module;
const IS_SERVERLESS = !!process.env.VERCEL;

// .env 파일 직접 파싱 — zero-deps 정책상 dotenv 패키지 안 씀.
// 기존 process.env 값을 덮어쓰지 않으므로 Render 환경변수가 항상 우선.
function loadDotEnv() {
  const envFile = path.join(root, '.env');
  if (!fs.existsSync(envFile)) return;
  try {
    const raw = fs.readFileSync(envFile, 'utf8').replace(/^﻿/, '');
    let count = 0;
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const m = line.match(/^([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$/);
      if (!m) continue;
      const [, k, vRaw] = m;
      if (process.env[k] != null && process.env[k] !== '') continue; // 기존 env 우선
      let v = vRaw.trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      process.env[k] = v;
      count++;
    }
    if (count) console.log(`[dotenv] .env 에서 ${count}개 환경변수 로드`);
  } catch (e) {
    console.warn('[dotenv] .env 파싱 실패:', e.message);
  }
}
loadDotEnv();

const portArg = process.argv.find(a => /^\d+$/.test(a));
const port = parseInt(process.env.PORT || portArg || '4274', 10);

// 저장소에 함께 배포되는 읽기 전용 데이터(번들)와, 서버가 쓰는 데이터(캐시·로그)를 나눈다.
// 서버리스에서는 쓰기 폴더를 /tmp 로 옮긴다 — /tmp 는 인스턴스마다 따로이고 언제든 사라지므로
// **캐시로만** 쓴다. 꼭 남아야 하는 값(이벤트·종목 마스터·뉴스 발송 기록·페어링)은 Upstash 에 둔다.
const BUNDLED_DATA_DIR = path.join(root, 'data');
const DATA_DIR = IS_SERVERLESS ? path.join(require('os').tmpdir(), 'seed-data') : BUNDLED_DATA_DIR;
const EVENTS_FILE = path.join(DATA_DIR, 'events.json');
const QUOTE_CACHE_FILE = path.join(DATA_DIR, 'quote-cache.json');
const POPULAR_TICKERS_FILE = path.join(DATA_DIR, 'popular-tickers.json');
const STOCK_MASTER_FILE = path.join(DATA_DIR, 'stock-master.json');
const STOCK_SYMBOLS_FILE = path.join(BUNDLED_DATA_DIR, 'stock-symbols.json');
const MARKET_CALENDAR_FILE = path.join(BUNDLED_DATA_DIR, 'market-calendar.json');
const DART_CORPCODE_FILE = path.join(DATA_DIR, 'dart-corpcodes.json');
const LOG_DIR = path.join(DATA_DIR, 'logs');
const SERVER_LOG = path.join(LOG_DIR, 'server.log');

for (const d of [DATA_DIR, LOG_DIR]) {
  try { fs.mkdirSync(d, { recursive: true }); } catch {}
}
// 서버리스: 번들에 들어 있는 초기 파일을 쓰기 폴더로 복사해 둔다(인스턴스가 처음 뜰 때 한 번).
if (IS_SERVERLESS) {
  for (const f of ['events.json', 'popular-tickers.json']) {
    const dst = path.join(DATA_DIR, f);
    if (fs.existsSync(dst)) continue;
    try { fs.copyFileSync(path.join(BUNDLED_DATA_DIR, f), dst); } catch {}
  }
}
if (!fs.existsSync(EVENTS_FILE)) fs.writeFileSync(EVENTS_FILE, JSON.stringify({ version: 2, updatedAt: '', events: [] }, null, 2));
if (!fs.existsSync(QUOTE_CACHE_FILE)) fs.writeFileSync(QUOTE_CACHE_FILE, JSON.stringify({ updatedAt: '', quotes: {} }, null, 2));
if (!fs.existsSync(POPULAR_TICKERS_FILE)) {
  // 최초 기동 시 기본 인기 티커 목록 — 공유 캐시를 예열해둬서 첫 방문자가 빠르게 표시받도록.
  const defaults = {
    comment: '자동 폴러가 이 목록의 시세를 주기적으로 캐시한다. 관리자가 항목을 자유롭게 수정 가능.',
    tickers: [
      // 한국 지수
      { type: 'index', ticker: 'KOSPI' },
      { type: 'index', ticker: 'KOSDAQ' },
      // 해외 지수
      { type: 'index', ticker: 'SP500' },
      { type: 'index', ticker: 'NASDAQ' },
      { type: 'index', ticker: 'NIKKEI' },
      // 원자재
      { type: 'index', ticker: 'GOLD' },
      { type: 'index', ticker: 'WTI' },
      // 환율
      { type: 'index', ticker: 'USDKRW' },
      // 미국 대형주
      { type: 'stock_us', ticker: 'AAPL' },
      { type: 'stock_us', ticker: 'MSFT' },
      { type: 'stock_us', ticker: 'NVDA' },
      { type: 'stock_us', ticker: 'TSLA' },
      // 한국 대표주
      { type: 'stock_kr', ticker: '005930' }, // 삼성전자
      // 주요 코인 (KRW / USD 양쪽)
      { type: 'crypto', ticker: 'KRW-BTC' },
      { type: 'crypto', ticker: 'BTC-USD' },
      { type: 'crypto', ticker: 'KRW-ETH' },
      { type: 'crypto', ticker: 'ETH-USD' },
      { type: 'crypto', ticker: 'KRW-SOL' },
      { type: 'crypto', ticker: 'SOL-USD' },
      { type: 'crypto', ticker: 'KRW-DOGE' },
      { type: 'crypto', ticker: 'DOGE-USD' },
      { type: 'crypto', ticker: 'KRW-USDT' },
      { type: 'crypto', ticker: 'KRW-USDC' },
    ],
  };
  fs.writeFileSync(POPULAR_TICKERS_FILE, JSON.stringify(defaults, null, 2));
}

const LOG_MAX_BYTES = 5 * 1024 * 1024;
function logLine(level, event, detail) {
  const line = JSON.stringify({ ts: nowKST(), level, event, ...detail }) + '\n';
  try {
    if (fs.existsSync(SERVER_LOG) && fs.statSync(SERVER_LOG).size > LOG_MAX_BYTES) {
      const rotated = SERVER_LOG + '.1';
      try { if (fs.existsSync(rotated)) fs.unlinkSync(rotated); } catch {}
      try { fs.renameSync(SERVER_LOG, rotated); } catch {}
    }
    fs.appendFileSync(SERVER_LOG, line);
  } catch {}
  if (level === 'error') console.error(`[${event}]`, detail);
  else console.log(`[${event}]`, detail);
}

function nowKST() {
  const d = new Date();
  const s = d.toLocaleString('sv', { timeZone: 'Asia/Seoul' }).replace(' ', 'T');
  return s + '+09:00';
}

// ---------- 보안 가드 ----------
const SAFE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// 정적 서빙 화이트리스트와 보안 헤더는 publicFiles.js 에 있다. Vercel 빌드(scripts/build-public.js)와
// vercel.json 이 같은 목록·같은 CSP 를 써야 해서 한 곳으로 모았다.
const { PUBLIC_FILES, CONTENT_SECURITY_POLICY, SECURITY_HEADERS } = require('./publicFiles');
const SAFE_TICKER_RE = /^[A-Za-z0-9.^_=-]{1,20}$/;

function applySecurityHeaders(res) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    res.setHeader(name, value);
  }
}

// ---------- 이벤트 스키마 (읽기 전용이지만 응답 정규화용) ----------
function inferCategory(e) {
  if (typeof e.tag === 'string' && /실적|earnings/i.test(e.tag)) return 'earnings';
  if (typeof e.title === 'string' && /실적|earnings|분기|Q[1-4]/i.test(e.title)) return 'earnings';
  return 'economic';
}

// 같은 손상 파일에 대해 백업본이 무한 누적되지 않도록 (mtime, size) 서명을 기억한다.
const __corruptBackedUp = new Map();

function readJSON(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    __corruptBackedUp.delete(file);   // 정상 복구되면 백업 이력을 지운다
    return parsed;
  } catch (e) {
    try {
      const st = fs.statSync(file);
      const sig = `${st.mtimeMs}:${st.size}`;
      if (__corruptBackedUp.get(file) !== sig) {
        fs.copyFileSync(file, `${file}.corrupt-${Date.now()}.bak`);
        __corruptBackedUp.set(file, sig);
      }
    } catch {}
    logLine('error', 'readJSON.fail', { file, err: String(e) });
    return fallback;
  }
}
function writeJSON(file, obj, opts = {}) {
  // tmp 이름이 고정이면 동시 쓰기 때 두 writer 가 같은 임시파일을 밟아 결과가 깨진다.
  // (data/*.corrupt-*.bak 이 쌓인 원인) — 프로세스·랜덤 접미사로 충돌을 없앤다.
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const json = opts.compact ? JSON.stringify(obj) : JSON.stringify(obj, null, 2);
  try {
    fs.writeFileSync(tmp, json, 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

// ---------- quote-cache 정리 ----------
// 예전에는 만료 엔트리를 지우는 코드가 없어서 __search:<사용자입력> · __news:<사용자입력> 처럼
// 요청마다 새로 생기는 키가 파일에 영구 누적됐다(디스크 고갈 + 매 요청 전체 재직렬화).
const QUOTE_ENTRY_MAX_AGE = 7 * 24 * 60 * 60 * 1000;   // 시세 엔트리 보관 한도
// __ 주식탭 캐시는 종류마다 TTL 이 다르다(연기금 __pension: 은 24h, __nps: 는 6h).
// 실제 TTL 보다 짧게 지우면 DART·KRX 를 쓸데없이 다시 호출하게 되므로 가장 긴 TTL + 여유로 잡는다.
const STOCK_TAB_MAX_AGE   = 48 * 60 * 60 * 1000;
// 다만 __search:<입력> · __news:<입력> 은 사용자 입력마다 새 키가 생겨 무한히 늘어난다.
// 애초에 이 정리 로직을 넣은 이유가 이 두 종류이므로 짧게 유지한다(실제 TTL 은 60초·300초).
const USER_QUERY_MAX_AGE  = 6 * 60 * 60 * 1000;
const QUOTE_CACHE_MAX_KEYS = 800;

// 키 종류별 보관 한도
function quoteEntryMaxAge(key) {
  if (!key.startsWith('__')) return QUOTE_ENTRY_MAX_AGE;
  if (/^__(search|news):/.test(key)) return USER_QUERY_MAX_AGE;
  return STOCK_TAB_MAX_AGE;
}

function quoteEntryTs(key, v) {
  if (!v || typeof v !== 'object') return 0;
  if (key.startsWith('__')) return Number(v._ts) || 0;
  return v.ts ? new Date(v.ts).getTime() : 0;
}

// cache.quotes 에서 만료 엔트리를 제거한다. 지운 개수를 반환.
function pruneQuoteCache(cache) {
  const quotes = cache && cache.quotes;
  if (!quotes || typeof quotes !== 'object') return 0;
  const now = Date.now();
  let removed = 0;
  for (const [k, v] of Object.entries(quotes)) {
    const ts = quoteEntryTs(k, v);
    if (!Number.isFinite(ts) || ts <= 0 || (now - ts) > quoteEntryMaxAge(k)) { delete quotes[k]; removed++; }
  }
  // 그래도 많으면 오래된 순으로 잘라낸다. 잘려도 다음 조회 때 다시 채워지므로 무해.
  const keys = Object.keys(quotes);
  if (keys.length > QUOTE_CACHE_MAX_KEYS) {
    keys.sort((a, b) => quoteEntryTs(a, quotes[a]) - quoteEntryTs(b, quotes[b]));
    for (const k of keys.slice(0, keys.length - QUOTE_CACHE_MAX_KEYS)) { delete quotes[k]; removed++; }
  }
  return removed;
}

async function readBody(req, maxBytes = 2 * 1024 * 1024) {
  return await new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let aborted = false;
    req.on('data', (c) => {
      if (aborted) return;
      chunks.push(c);
      size += c.length;
      if (size > maxBytes) {
        aborted = true;
        try { req.destroy(); } catch {}
        reject(new Error('body too large'));
      }
    });
    req.on('end', () => { if (!aborted) resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', (e) => { if (!aborted) reject(e); });
  });
}

async function readBodyBytes(req, maxBytes = 20 * 1024 * 1024) {
  return await new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let aborted = false;
    req.on('data', (c) => {
      if (aborted) return;
      chunks.push(c);
      size += c.length;
      if (size > maxBytes) {
        aborted = true;
        try { req.destroy(); } catch {}
        reject(new Error('body too large'));
      }
    });
    req.on('end', () => { if (!aborted) resolve(Buffer.concat(chunks)); });
    req.on('error', (e) => { if (!aborted) reject(e); });
  });
}
// cdnTtlMs: 모두에게 같은 공개 데이터의 성공 응답에만 준다. CDN 이 신선(절반)+갱신 중 재사용(절반)을
// 합쳐 이 시간까지만 들고 있고, 브라우저는 저장하지 않는다(max-age=0).
function reply(res, code, obj, cdnTtlMs = 0) {
  const half = Math.floor(cdnTtlMs / 2000);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    ...(half > 0 && { 'Cache-Control': `public, max-age=0, s-maxage=${half}, stale-while-revalidate=${half}` }),
    // 동일 도메인 인스턴스이므로 CORS 는 기본 off. 필요 시 주석 해제.
    // 'Access-Control-Allow-Origin': '*',
  });
  res.end(JSON.stringify(obj));
}

function httpsGet(url, { timeoutMs = 6000, headers = {} } = {}) {
  return new Promise((resolve) => {
    try {
      const u = new URL(url);
      const opts = {
        method: 'GET',
        hostname: u.hostname,
        path: u.pathname + u.search,
        headers: {
          'User-Agent': 'Mozilla/5.0 (seed-ledger/1.0)',
          'Accept': 'application/json, text/plain, */*',
          ...headers,
        },
        timeout: timeoutMs,
      };
      const req = https.request(opts, (r) => {
        const chunks = [];   // 다 모아서 디코딩한다 — 청크 경계에 걸린 한글이 깨지지 않게
        r.on('data', (c) => chunks.push(c));
        // headers 도 함께 넘긴다 — Yahoo crumb 세션이 set-cookie 를 필요로 한다.
        r.on('end', () => resolve({ ok: r.statusCode >= 200 && r.statusCode < 300, status: r.statusCode, body: Buffer.concat(chunks).toString('utf8'), headers: r.headers || {} }));
      });
      req.on('error', (e) => resolve({ ok: false, status: 0, body: '', headers: {}, error: String(e) }));
      req.on('timeout', () => { try { req.destroy(new Error('timeout')); } catch {} });
      req.end();
    } catch (e) {
      resolve({ ok: false, status: 0, body: '', headers: {}, error: String(e) });
    }
  });
}

// POST + JSON body — hyperliquid /info 같은 RPC 스타일 엔드포인트용.
// application/x-www-form-urlencoded POST. KRX 정보데이터시스템 endpoint 가 form-urlencoded 만 받음.
function httpsPostForm(url, formObj, { timeoutMs = 10_000, headers = {} } = {}) {
  return new Promise((resolve) => {
    try {
      const u = new URL(url);
      const payload = Buffer.from(
        Object.entries(formObj).map(([k, v]) =>
          encodeURIComponent(k) + '=' + encodeURIComponent(v == null ? '' : String(v))
        ).join('&'),
        'utf8'
      );
      const opts = {
        method: 'POST',
        hostname: u.hostname,
        path: u.pathname + u.search,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'Content-Length': payload.length,
          'User-Agent': 'Mozilla/5.0 (seed-ledger/1.0)',
          'Accept': 'application/json, text/plain, */*',
          ...headers,
        },
        timeout: timeoutMs,
      };
      const req = https.request(opts, (r) => {
        const chunks = [];   // 다 모아서 디코딩한다 — 청크 경계에 걸린 한글이 깨지지 않게
        r.on('data', (c) => chunks.push(c));
        r.on('end', () => resolve({ ok: r.statusCode >= 200 && r.statusCode < 300, status: r.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', (e) => resolve({ ok: false, status: 0, body: '', error: String(e) }));
      req.on('timeout', () => { try { req.destroy(new Error('timeout')); } catch {} });
      req.write(payload);
      req.end();
    } catch (e) {
      resolve({ ok: false, status: 0, body: '', error: String(e) });
    }
  });
}

function httpsPostJson(url, body, { timeoutMs = 8000, headers = {} } = {}) {
  return new Promise((resolve) => {
    try {
      const u = new URL(url);
      const payload = Buffer.from(JSON.stringify(body), 'utf8');
      const opts = {
        method: 'POST',
        hostname: u.hostname,
        path: u.pathname + u.search,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': payload.length,
          'User-Agent': 'Mozilla/5.0 (seed-ledger/1.0)',
          'Accept': 'application/json',
          ...headers,
        },
        timeout: timeoutMs,
      };
      const req = https.request(opts, (r) => {
        const chunks = [];   // 다 모아서 디코딩한다 — 청크 경계에 걸린 한글이 깨지지 않게
        r.on('data', (c) => chunks.push(c));
        r.on('end', () => resolve({ ok: r.statusCode >= 200 && r.statusCode < 300, status: r.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', (e) => resolve({ ok: false, status: 0, body: '', error: String(e) }));
      req.on('timeout', () => { try { req.destroy(new Error('timeout')); } catch {} });
      req.write(payload);
      req.end();
    } catch (e) {
      resolve({ ok: false, status: 0, body: '', error: String(e) });
    }
  });
}

// 원본 바이트로 받아 charset 자동 디코딩 (네이버 finance.naver.com 같은 EUC-KR 페이지용).
// Node 18+ 의 TextDecoder 가 'euc-kr' 라벨을 지원 (ICU full data 빌드).
// 응답을 디코딩 없이 Buffer 그대로 돌려준다. ZIP 같은 바이너리용 —
// httpsGetBuffer 는 이름과 달리 문자열로 디코딩하므로 바이너리에는 쓸 수 없다.
function httpsGetRaw(url, { timeoutMs = 10_000, headers = {} } = {}) {
  return new Promise((resolve) => {
    try {
      const u = new URL(url);
      const req = https.request({
        method: 'GET',
        hostname: u.hostname,
        path: u.pathname + u.search,
        headers: { 'User-Agent': 'Mozilla/5.0 (seed-ledger/1.0)', 'Accept': '*/*', ...headers },
        timeout: timeoutMs,
      }, (r) => {
        const chunks = [];
        r.on('data', (c) => chunks.push(c));
        r.on('end', () => resolve({
          ok: r.statusCode >= 200 && r.statusCode < 300,
          status: r.statusCode,
          body: Buffer.concat(chunks),
        }));
      });
      req.on('error', (e) => resolve({ ok: false, status: 0, body: null, error: String(e) }));
      req.on('timeout', () => { try { req.destroy(new Error('timeout')); } catch {} });
      req.end();
    } catch (e) {
      resolve({ ok: false, status: 0, body: null, error: String(e) });
    }
  });
}

// 디코딩 실패 시 utf-8 폴백.
function httpsGetBuffer(url, { timeoutMs = 6000, headers = {} } = {}) {
  return new Promise((resolve) => {
    try {
      const u = new URL(url);
      const opts = {
        method: 'GET',
        hostname: u.hostname,
        path: u.pathname + u.search,
        headers: {
          'User-Agent': 'Mozilla/5.0 (seed-ledger/1.0)',
          'Accept': 'text/html,application/xhtml+xml,*/*',
          ...headers,
        },
        timeout: timeoutMs,
      };
      const req = https.request(opts, (r) => {
        const chunks = [];
        r.on('data', (c) => chunks.push(c));
        r.on('end', () => {
          const buf = Buffer.concat(chunks);
          const ct = String(r.headers['content-type'] || '');
          let charset = (ct.match(/charset=([^;]+)/i) || [, ''])[1].trim().toLowerCase();
          if (!charset && buf.length) {
            // HTML <meta charset> 추정 (처음 1KB)
            const head = buf.subarray(0, 1024).toString('latin1');
            const m = head.match(/charset=([\w-]+)/i);
            if (m) charset = m[1].toLowerCase();
          }
          let body = '';
          try {
            const td = new TextDecoder(charset || 'utf-8', { fatal: false });
            body = td.decode(buf);
          } catch {
            body = buf.toString('utf8');
          }
          resolve({ ok: r.statusCode >= 200 && r.statusCode < 300, status: r.statusCode, body, charset: charset || 'utf-8' });
        });
      });
      req.on('error', (e) => resolve({ ok: false, status: 0, body: '', error: String(e) }));
      req.on('timeout', () => { try { req.destroy(new Error('timeout')); } catch {} });
      req.end();
    } catch (e) {
      resolve({ ok: false, status: 0, body: '', error: String(e) });
    }
  });
}

// ---------- 시세 소스 ----------
async function fetchUpbit(tickers) {
  if (!tickers.length) return {};
  const url = `https://api.upbit.com/v1/ticker?markets=${tickers.map(encodeURIComponent).join(',')}`;
  const r = await httpsGet(url);
  if (r.ok) {
    try {
      const arr = JSON.parse(r.body);
      if (Array.isArray(arr) && arr.length) {
        const out = {};
        for (const it of arr) {
          out[it.market] = { priceKRW: it.trade_price, ts: nowKST(), source: 'upbit', change24h: it.signed_change_rate };
        }
        if (Object.keys(out).length === tickers.length) {
          logLine('info', 'upbit.ok', { count: Object.keys(out).length, via: 'batch' });
          return out;
        }
      }
    } catch (e) {
      logLine('warn', 'upbit.parse', { err: String(e) });
    }
  }
  const out = {};
  await Promise.all(tickers.map(async (m) => {
    const u = `https://api.upbit.com/v1/ticker?markets=${encodeURIComponent(m)}`;
    const rr = await httpsGet(u);
    if (!rr.ok) {
      logLine('warn', 'upbit.http.single', { market: m, status: rr.status });
      return;
    }
    try {
      const arr = JSON.parse(rr.body);
      if (Array.isArray(arr) && arr[0]?.trade_price) {
        out[m] = {
          priceKRW: arr[0].trade_price, ts: nowKST(),
          source: 'upbit', change24h: arr[0].signed_change_rate,
        };
      }
    } catch (e) {
      logLine('warn', 'upbit.parse.single', { market: m, err: String(e) });
    }
  }));
  logLine('info', 'upbit.ok', { count: Object.keys(out).length, via: 'fallback' });
  return out;
}

function parseKRNumber(v) {
  if (v == null) return NaN;
  if (typeof v === 'number') return v;
  return Number(String(v).replace(/,/g, '').trim());
}
async function fetchNaver(codes) {
  const out = {};
  await Promise.all(codes.map(async (code) => {
    const url1 = `https://polling.finance.naver.com/api/realtime/domestic/stock/${code}`;
    const r1 = await httpsGet(url1, { headers: { 'Referer': 'https://finance.naver.com/' } });
    if (r1.ok) {
      try {
        const j = JSON.parse(r1.body);
        const d = j?.datas?.[0];
        const priceRaw = d?.nv ?? d?.closePrice ?? d?.tradePrice ?? d?.currentPrice;
        const price = parseKRNumber(priceRaw);
        if (d && isFinite(price) && price > 0) {
          out[code] = {
            priceKRW: price,
            ts: nowKST(),
            source: 'naver-polling',
            change: d.cr != null ? parseKRNumber(d.cr) : null,
            name: d.nm || d.stockName || null,
          };
          return;
        }
      } catch (e) {
        logLine('warn', 'naver.polling.parse', { code, err: String(e) });
      }
    } else {
      logLine('warn', 'naver.polling.http', { code, status: r1.status, err: r1.error || null });
    }
    const url2 = `https://m.stock.naver.com/api/stock/${code}/basic`;
    const r2 = await httpsGet(url2, { headers: { 'Referer': 'https://m.stock.naver.com/' } });
    if (r2.ok) {
      try {
        const j = JSON.parse(r2.body);
        const price = parseKRNumber(j?.closePrice);
        if (isFinite(price) && price > 0) {
          out[code] = {
            priceKRW: price,
            ts: nowKST(),
            source: 'naver-m',
            change: j.compareToPreviousPrice?.text || null,
            name: j.stockName || null,
          };
          return;
        }
      } catch (e) {
        logLine('warn', 'naver.m.parse', { code, err: String(e) });
      }
    }
  }));
  return out;
}

// 야후는 클래스 주식을 BRK-B 로 적는다(우리 장부·종목 목록은 BRK.B).
const yahooSymbol = (s) => String(s).replace(/^([A-Z]{1,5})\.([AB])$/, '$1-$2');

async function fetchYahooHistory(symbol, interval, range) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol(symbol))}?interval=${encodeURIComponent(interval)}&range=${encodeURIComponent(range)}`;
  const r = await httpsGet(url, { timeoutMs: 8000 });
  if (!r.ok) {
    return { ok: false, error: `yahoo http ${r.status}`, source: 'yahoo' };
  }
  try {
    const j = JSON.parse(r.body);
    const res = j?.chart?.result?.[0];
    if (!res) return { ok: false, error: 'no result' };
    const ts = res.timestamp || [];
    const closes = res.indicators?.quote?.[0]?.close || [];
    const points = [];
    for (let i = 0; i < ts.length; i++) {
      const c = closes[i];
      if (c == null || !isFinite(c)) continue;
      points.push({ t: ts[i] * 1000, c });
    }
    return {
      ok: true,
      points,
      currency: res.meta?.currency || 'USD',
      prevClose: res.meta?.chartPreviousClose ?? null,
      source: 'yahoo',
    };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

async function fetchUpbitHistory(market, days) {
  // 업비트는 한 번에 200개까지라 기간마다 캔들 크기를 바꾼다.
  const [unit, count] = days <= 1 ? ['minutes/10', 145] : days <= 7 ? ['minutes/60', 169]
    : days <= 180 ? ['days', days + 1] : days <= 365 ? ['weeks', 54] : ['months', 61];
  const endpoint = `https://api.upbit.com/v1/candles/${unit}?market=${encodeURIComponent(market)}&count=${count}`;
  const r = await httpsGet(endpoint, { timeoutMs: 8000 });
  if (!r.ok) return { ok: false, error: `upbit http ${r.status}`, source: 'upbit' };
  try {
    const arr = JSON.parse(r.body);
    if (!Array.isArray(arr)) return { ok: false, error: 'not array' };
    const points = arr
      .map(it => ({ t: new Date(it.candle_date_time_utc + 'Z').getTime(), c: it.trade_price }))
      // 거래가 뜸한 코인은 빈 캔들이 빠져 같은 개수라도 기간이 길어진다.
      .filter(p => p.t >= Date.now() - days * 86400_000)
      .sort((a, b) => a.t - b.t);
    return { ok: true, points, currency: 'KRW', source: 'upbit' };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

async function fetchNaverHistory(code, range) {
  const sym = /^\d{6}$/.test(code) ? `${code}.KS` : code;
  const out = await fetchYahooHistory(sym, range.yahooInterval, range.yahooRange);
  if (out.ok && out.points.length) return { ...out, source: 'yahoo-ks' };
  if (/^\d{6}$/.test(code)) {
    const out2 = await fetchYahooHistory(`${code}.KQ`, range.yahooInterval, range.yahooRange);
    if (out2.ok && out2.points.length) return { ...out2, source: 'yahoo-kq' };
  }
  return out;
}

// 서버 메모리 캐시가 없는 경로라, 같은 야후 값을 쓰는 지수·미국 주식 시세 TTL(60초)에 맞춘다.
const HISTORY_CDN_TTL = 60_000;

async function handleHistory(req, res) {
  res.setHeader('Cache-Control', 'no-store');   // 성공 응답만 reply 의 cdnTtlMs 가 덮어쓴다
  if (req.method !== 'GET') return reply(res, 405, { ok: false, error: 'GET only' });
  // 이 핸들러는 캐시가 없어 **매 호출이 곧 야후·업비트 호출**이다(ticker×range×type 조합 무제한).
  if (rateLimited('history', clientIp(req), 60)) return replyRateLimited(res);
  const url = new URL(req.url, 'http://x');
  const type = url.searchParams.get('type') || '';
  const ticker = url.searchParams.get('ticker') || '';
  const range = url.searchParams.get('range') || '1mo';
  if (!ticker || !/^[A-Za-z0-9._\-^]+$/.test(ticker) || ticker.length > 20) {
    return reply(res, 400, { ok: false, error: 'invalid ticker' });
  }
  const rangeMap = {
    '1d':  { yahooRange: '1d',   yahooInterval: '5m',  days: 1   },
    '1w':  { yahooRange: '5d',   yahooInterval: '30m', days: 7   },
    '1mo': { yahooRange: '1mo',  yahooInterval: '1d',  days: 30  },
    '3mo': { yahooRange: '3mo',  yahooInterval: '1d',  days: 90  },
    '6mo': { yahooRange: '6mo',  yahooInterval: '1d',  days: 180 },
    '1y':  { yahooRange: '1y',   yahooInterval: '1d',  days: 365 },
    '5y':  { yahooRange: '5y',   yahooInterval: '1wk', days: 1825 },
  };
  const rg = rangeMap[range] || rangeMap['1mo'];

  let result;
  try {
    if (type === 'stock_us') {
      result = await fetchYahooHistory(ticker.toUpperCase(), rg.yahooInterval, rg.yahooRange);
    } else if (type === 'stock_kr') {
      result = await fetchNaverHistory(ticker, rg);
    } else if (type === 'crypto') {
      if (ticker.startsWith('KRW-')) {
        result = await fetchUpbitHistory(ticker, rg.days);
        if (!result.ok || !result.points.length) {
          const bare = ticker.replace(/^KRW-/, '');
          const yh = await fetchYahooHistory(`${bare}-USD`, rg.yahooInterval, rg.yahooRange);
          if (yh.ok) result = { ...yh, source: 'yahoo-crypto-fallback' };
        }
      } else if (ticker.endsWith('-USD')) {
        result = await fetchYahooHistory(ticker, rg.yahooInterval, rg.yahooRange);
      } else {
        result = { ok: false, error: 'unknown crypto ticker format' };
      }
    } else if (type === 'index') {
      const sym = INDEX_SYMBOL_MAP[ticker] || ticker;
      result = await fetchYahooHistory(sym, rg.yahooInterval, rg.yahooRange);
    } else {
      return reply(res, 400, { ok: false, error: 'invalid type' });
    }
  } catch (e) {
    // 전역 catch 와 같은 규율 — `e.message` 를 그대로 내보내면 내부 경로가 노출된다.
    // 상세는 로그로만 남긴다.
    logLine('error', 'history.fail', { ticker, type, range, err: String(e) });
    return reply(res, 500, { ok: false, error: 'internal error' });
  }
  if (!result || !result.ok) {
    return reply(res, 200, { ok: false, error: result?.error || 'no data', ticker, type });
  }
  reply(res, 200, {
    ok: true,
    ticker, type, range,
    currency: result.currency || 'USD',
    source: result.source || 'yahoo',
    points: result.points || [],
  }, result.points?.length ? HISTORY_CDN_TTL : 0);
}

async function fetchYahoo(symbols) {
  const out = {};
  await Promise.all(symbols.map(async (sym) => {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol(sym))}?interval=1m&range=1d`;
    const r = await httpsGet(url);
    if (!r.ok) {
      logLine('warn', 'yahoo.http', { sym, status: r.status, err: r.error || null });
      return;
    }
    try {
      const j = JSON.parse(r.body);
      const result = j?.chart?.result?.[0];
      const meta = result?.meta;
      if (!meta) return;
      const price = meta.regularMarketPrice ?? meta.chartPreviousClose;
      if (price == null) return;
      out[sym] = {
        price,
        currency: meta.currency || 'USD',
        ts: nowKST(),
        source: 'yahoo',
        previousClose: meta.chartPreviousClose ?? null,
        name: meta.longName || meta.shortName || null,
      };
    } catch (e) {
      logLine('warn', 'yahoo.parse', { sym, err: String(e) });
    }
  }));
  return out;
}

// ---------- 보유 종목 실적 일정 (Yahoo quoteSummary) ----------
// chart API 와 달리 quoteSummary 는 cookie + crumb 인증을 요구한다.
// fc.yahoo.com 이 404 를 주면서 세션 쿠키를 심어주고, 그 쿠키로 /v1/test/getcrumb 를 부르면 crumb 이 나온다.
const YF_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const YF_CRUMB_TTL = 60 * 60 * 1000;        // 세션 1시간
const YF_EARNINGS_TTL = 6 * 60 * 60 * 1000; // 실적일은 자주 바뀌지 않는다
let __yfSession = null;         // { cookie, crumb, at }
let __yfSessionInFlight = null;
const __yfEarningsCache = new Map();  // symbol → { at, data }

async function getYahooSession(force = false) {
  if (!force && __yfSession && Date.now() - __yfSession.at < YF_CRUMB_TTL) return __yfSession;
  // 동시 요청이 각자 세션을 새로 파지 않도록 in-flight 를 공유한다.
  if (__yfSessionInFlight) return __yfSessionInFlight;
  __yfSessionInFlight = (async () => {
    try {
      const c = await httpsGet('https://fc.yahoo.com/', { timeoutMs: 8000, headers: { 'User-Agent': YF_UA } });
      const setCookie = c.headers && c.headers['set-cookie'];
      const cookie = Array.isArray(setCookie) ? setCookie.map(s => String(s).split(';')[0]).join('; ') : '';
      if (!cookie) throw new Error('no cookie');
      const r = await httpsGet('https://query1.finance.yahoo.com/v1/test/getcrumb', {
        timeoutMs: 8000, headers: { 'User-Agent': YF_UA, Cookie: cookie },
      });
      const crumb = String(r.body || '').trim();
      // crumb 은 짧은 토큰이다. HTML 이나 빈 응답이면 실패로 본다.
      if (!r.ok || !crumb || crumb.length > 40 || crumb.includes('<')) throw new Error(`crumb http ${r.status}`);
      __yfSession = { cookie, crumb, at: Date.now() };
      return __yfSession;
    } catch (e) {
      logLine('warn', 'yahoo.crumb', { err: String(e && e.message || e) });
      __yfSession = null;
      return null;
    } finally {
      __yfSessionInFlight = null;
    }
  })();
  return __yfSessionInFlight;
}

// epoch(초) → KST 날짜 'YYYY-MM-DD'.
// Yahoo 의 earningsDate 는 거래소 마감 시각으로 들어온다 — 미국은 ET 16:00(=KST 익일 새벽),
// 한국은 KST 15:00. 그래서 KST 로 환산한 날짜가 곧 이 캘린더가 쓰는 날짜다.
function epochToKSTDate(sec) {
  return new Date((Number(sec) + 32400) * 1000).toISOString().slice(0, 10);
}

async function fetchYahooEarnings(symbol) {
  const hit = __yfEarningsCache.get(symbol);
  if (hit && Date.now() - hit.at < YF_EARNINGS_TTL) return hit.data;

  let sess = await getYahooSession();
  if (!sess) return null;
  const call = async (s) => httpsGet(
    `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(yahooSymbol(symbol))}`
    + `?modules=calendarEvents,price&crumb=${encodeURIComponent(s.crumb)}`,
    { timeoutMs: 8000, headers: { 'User-Agent': YF_UA, Cookie: s.cookie } }
  );
  let r = await call(sess);
  // crumb 만료(401)면 세션을 한 번만 새로 파서 재시도한다.
  if (r.status === 401) {
    sess = await getYahooSession(true);
    if (!sess) return null;
    r = await call(sess);
  }
  if (!r.ok) {
    logLine('warn', 'yahoo.earnings.http', { symbol, status: r.status });
    return null;
  }
  try {
    const j = JSON.parse(r.body);
    const res0 = j?.quoteSummary?.result?.[0];
    const e = res0?.calendarEvents?.earnings;
    const dates = Array.isArray(e?.earningsDate) ? e.earningsDate : [];
    if (!dates.length || dates[0]?.raw == null) {
      // 실적일이 없는 종목(ETF·리츠 등)도 정상 응답이다. null 을 캐시해 반복 조회를 막는다.
      __yfEarningsCache.set(symbol, { at: Date.now(), data: null });
      return null;
    }
    const data = {
      symbol,
      name: res0?.price?.longName || res0?.price?.shortName || null,
      // 배열 원소가 2개면 Yahoo 가 확정일 대신 추정 구간을 준 것이다. 시작일만 쓰고 구간은 따로 표기한다.
      date: epochToKSTDate(dates[0].raw),
      dateEnd: dates.length > 1 && dates[1]?.raw != null ? epochToKSTDate(dates[1].raw) : null,
      est: !!e.isEarningsDateEstimate || dates.length > 1,
      epsAvg: e.earningsAverage?.raw ?? null,
      revAvg: e.revenueAverage?.raw ?? null,
      currency: res0?.price?.currency || null,
    };
    __yfEarningsCache.set(symbol, { at: Date.now(), data });
    return data;
  } catch (err) {
    logLine('warn', 'yahoo.earnings.parse', { symbol, err: String(err) });
    return null;
  }
}

// ---------- 국내 실적일: DART '결산실적공시예고' ----------
// Yahoo 의 국내 실적일은 추정치라 실제와 어긋난다(실측: 에코프로비엠 Yahoo 7/29 vs 공시 7/31).
// DART 거래소공시(I001) 의 '결산실적공시예고' 는 기업이 직접 신고한 예정일이라 이쪽이 정확하다.
// 다만 모든 기업이 내는 공시가 아니다 — 삼성전자·SK하이닉스·LG에너지솔루션은 400일간 0건이었다.
// 그래서 DART 를 1순위로 쓰되, 없으면 Yahoo 로 폴백한다.

const DART_CORPCODE_TTL = 30 * 24 * 60 * 60 * 1000;
const DART_EARNINGS_TTL = 12 * 60 * 60 * 1000;
let __dartCorpIndex = null;          // { at, map: { '005930': '00126380', ... } }
let __dartCorpInFlight = null;
const __dartEarningsCache = new Map();  // stockCode → { at, data }

// corpCode.xml 은 27MB(압축 3.5MB) 라 통째로 문자열화하면 Render 무료 플랜 메모리에 부담이 된다.
// Buffer 에서 <list> 블록만 잘라 순회하며 상장사(stock_code 있는 것)만 추린다.
function parseDartCorpCodes(buf) {
  const map = {};
  const OPEN = Buffer.from('<list>'), CLOSE = Buffer.from('</list>');
  let pos = 0;
  for (;;) {
    const s = buf.indexOf(OPEN, pos);
    if (s < 0) break;
    const e = buf.indexOf(CLOSE, s);
    if (e < 0) break;
    const block = buf.subarray(s + OPEN.length, e).toString('utf8');
    pos = e + CLOSE.length;
    const stock = (block.match(/<stock_code>([^<]*)<\/stock_code>/) || [])[1];
    if (!stock || !/^\d{6}$/.test(stock.trim())) continue;   // 비상장사는 stock_code 가 공백
    const corp = (block.match(/<corp_code>([^<]*)<\/corp_code>/) || [])[1];
    if (corp && /^\d{8}$/.test(corp.trim())) map[stock.trim()] = corp.trim();
  }
  return map;
}

// 단일 파일 ZIP 해제 — DART 의 corpCode.xml·document.xml 이 둘 다 이 형식이다.
function unzipSingleFile(buf) {
  if (!buf || buf.length < 30 || buf.subarray(0, 2).toString() !== 'PK') return null;
  try {
    const method = buf.readUInt16LE(8);
    const nameLen = buf.readUInt16LE(26);
    const extraLen = buf.readUInt16LE(28);
    const start = 30 + nameLen + extraLen;
    if (method === 0) return buf.subarray(start);
    return zlib.inflateRawSync(buf.subarray(start));
  } catch (e) {
    return null;
  }
}

async function getDartCorpIndex() {
  if (__dartCorpIndex && Date.now() - __dartCorpIndex.at < DART_CORPCODE_TTL) return __dartCorpIndex.map;
  if (__dartCorpInFlight) return __dartCorpInFlight;
  __dartCorpInFlight = (async () => {
    try {
      // 디스크 캐시부터 — 27MB 다운로드를 재시작마다 반복하지 않는다.
      const cached = readJSON(DART_CORPCODE_FILE, null);
      if (cached && cached.map && cached.at && Date.now() - cached.at < DART_CORPCODE_TTL) {
        __dartCorpIndex = { at: cached.at, map: cached.map };
        return __dartCorpIndex.map;
      }
      if (!dartConfigured()) return null;
      const r = await httpsGetRaw(
        `https://opendart.fss.or.kr/api/corpCode.xml?crtfc_key=${dartKey()}`,
        { timeoutMs: 30_000 }
      );
      if (!r.ok || !r.body) throw new Error(`corpCode http ${r.status}`);
      const xml = unzipSingleFile(r.body);
      if (!xml) throw new Error('corpCode unzip failed');
      const map = parseDartCorpCodes(xml);
      if (!Object.keys(map).length) throw new Error('corpCode empty');
      __dartCorpIndex = { at: Date.now(), map };
      writeJSON(DART_CORPCODE_FILE, { at: __dartCorpIndex.at, map });
      logLine('info', 'dart.corpcode', { listed: Object.keys(map).length });
      return map;
    } catch (e) {
      logLine('warn', 'dart.corpcode.fail', { err: String(e && e.message || e) });
      // 만료됐어도 남아 있는 맵이 있으면 그거라도 쓴다 — 종목코드는 거의 바뀌지 않는다.
      return __dartCorpIndex ? __dartCorpIndex.map : null;
    } finally {
      __dartCorpInFlight = null;
    }
  })();
  return __dartCorpInFlight;
}

// 공시 본문에서 '결산실적 공시예정일' 과 결산대상기간을 뽑는다.
function parseDartEarningsBody(text) {
  const plain = String(text).replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;/g, ' ').replace(/\s+/g, ' ');
  const m = plain.match(/결산실적\s*공시\s*예정일\s*(\d{4})[-.\s]*(\d{1,2})[-.\s]*(\d{1,2})/);
  if (!m) return null;
  const date = `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
  if (!SAFE_DATE_RE.test(date)) return null;
  const per = plain.match(/결산대상기간\s*시작일\s*(\d{4}-\d{2}-\d{2})\s*종료일\s*(\d{4}-\d{2}-\d{2})/);
  return { date, periodStart: per ? per[1] : null, periodEnd: per ? per[2] : null };
}

async function fetchDartEarningsDate(stockCode) {
  const hit = __dartEarningsCache.get(stockCode);
  if (hit && Date.now() - hit.at < DART_EARNINGS_TTL) return hit.data;
  if (!dartConfigured()) return null;

  const miss = (data) => { __dartEarningsCache.set(stockCode, { at: Date.now(), data }); return data; };
  // 일시 장애는 '예고 없음'과 다르다 — 12시간이 아니라 10분 뒤에 다시 물어본다.
  const retrySoon = () => { __dartEarningsCache.set(stockCode, { at: Date.now() - DART_EARNINGS_TTL + 10 * 60_000, data: null }); return null; };
  const index = await getDartCorpIndex();
  if (!index) return retrySoon();
  const corp = index[stockCode];
  if (!corp) return miss(null);

  // 예고 공시는 실적 2~4주 전에 나온다. 정정공시까지 잡히도록 넉넉히 150일.
  const r = await httpsGet(
    `https://opendart.fss.or.kr/api/list.json?crtfc_key=${dartKey()}&corp_code=${encodeURIComponent(corp)}`
    + `&bgn_de=${ymdFromKST(150)}&end_de=${ymdFromKST(0)}&pblntf_detail_ty=I001&page_count=100&page_no=1`,
    { timeoutMs: 8000 }
  );
  if (!r.ok) return null;   // 일시 오류는 캐시하지 않는다
  let list;
  try {
    const j = JSON.parse(r.body);
    if (j.status === '013') return miss(null);          // 조회 결과 없음 = 이 회사는 예고 공시를 안 한다
    if (j.status !== '000') {
      logLine('warn', 'dart.earnings.status', { stockCode, status: j.status, msg: dartStatusMessage(j.status) });
      return null;
    }
    list = Array.isArray(j.list) ? j.list : [];
  } catch (e) {
    return null;
  }
  const pre = list.filter(x => /결산실적공시\s*예고/.test(String(x.report_nm || '')));
  if (!pre.length) return miss(null);
  // 접수일 최신 순 — 정정공시가 있으면 그쪽이 이긴다.
  pre.sort((a, b) => String(b.rcept_dt).localeCompare(String(a.rcept_dt)));

  const today = ymdFromKST(0).replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3');
  let failed = false;
  for (const item of pre.slice(0, 3)) {
    const doc = await httpsGetRaw(
      `https://opendart.fss.or.kr/api/document.xml?crtfc_key=${dartKey()}&rcept_no=${encodeURIComponent(item.rcept_no)}`,
      { timeoutMs: 10_000 }
    );
    if (!doc.ok || !doc.body) { failed = true; continue; }
    const xml = unzipSingleFile(doc.body);
    if (!xml) { failed = true; continue; }
    const parsed = parseDartEarningsBody(xml.toString('utf8'));
    if (!parsed) continue;
    // 이미 지난 분기의 예고는 버린다 — 다음 분기 예고가 아직 안 나온 상태일 수 있다.
    if (parsed.date < today) continue;
    return miss({
      date: parsed.date,
      periodStart: parsed.periodStart,
      periodEnd: parsed.periodEnd,
      rceptNo: String(item.rcept_no),
      corpName: String(item.corp_name || '').trim(),
      source: 'dart',
    });
  }
  return failed ? retrySoon() : miss(null);
}

// 국내 종목은 6자리 코드라 거래소 접미사를 알 수 없다 — .KS 먼저, 없으면 .KQ.
// (fetchNaverHistory 가 시세에 쓰는 것과 같은 폴백 규칙)
async function fetchYahooEarningsForKR(ticker) {
  if (!/^\d{6}$/.test(ticker)) return await fetchYahooEarnings(ticker.toUpperCase());
  const ks = await fetchYahooEarnings(`${ticker}.KS`);
  if (ks) return ks;
  return await fetchYahooEarnings(`${ticker}.KQ`);
}

async function fetchEarningsForTicker(type, ticker) {
  if (type === 'stock_us') {
    const d = await fetchYahooEarnings(ticker.toUpperCase());
    return d ? { ...d, source: 'yahoo' } : null;
  }
  if (type !== 'stock_kr') return null;

  // 국내는 DART 공시 예정일이 1순위. 컨센서스(EPS·매출)는 DART 에 없으니 Yahoo 것을 함께 쓴다.
  const [dart, yahoo] = await Promise.all([
    /^\d{6}$/.test(ticker) ? fetchDartEarningsDate(ticker).catch(() => null) : Promise.resolve(null),
    fetchYahooEarningsForKR(ticker).catch(() => null),
  ]);
  if (dart) {
    return {
      symbol: yahoo ? yahoo.symbol : ticker,
      name: yahoo?.name || dart.corpName || null,
      date: dart.date,
      dateEnd: null,
      est: false,                       // 기업이 신고한 예정일이라 추정이 아니다
      epsAvg: yahoo ? yahoo.epsAvg : null,
      revAvg: yahoo ? yahoo.revAvg : null,
      currency: yahoo ? yahoo.currency : 'KRW',
      source: 'dart',
      periodEnd: dart.periodEnd || null,
      rceptNo: dart.rceptNo,
    };
  }
  return yahoo ? { ...yahoo, source: 'yahoo' } : null;
}

const EARNINGS_MAX_TICKERS = 40;

async function handleEarningsCalendar(req, res) {
  if (req.method !== 'POST') return reply(res, 405, { ok: false, error: 'POST only' });
  let body;
  try {
    body = JSON.parse(await readBody(req, 16 * 1024));
  } catch (e) {
    return reply(res, 400, { ok: false, error: 'invalid body' });
  }
  const raw = Array.isArray(body && body.tickers) ? body.tickers : [];
  const seen = new Set();
  const wanted = [];
  for (const t of raw) {
    if (!t || (t.type !== 'stock_kr' && t.type !== 'stock_us')) continue;
    const tk = String(t.ticker || '').trim();
    if (!tk || !SAFE_TICKER_RE.test(tk)) continue;
    const key = `${t.type}:${tk.toUpperCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    wanted.push({ type: t.type, ticker: tk });
    if (wanted.length >= EARNINGS_MAX_TICKERS) break;
  }
  if (!wanted.length) return reply(res, 200, { ok: true, items: [], ts: nowKST() });

  const settled = await Promise.all(wanted.map(async (w) => {
    try {
      const d = await fetchEarningsForTicker(w.type, w.ticker);
      return d ? { ...d, type: w.type, ticker: w.ticker } : null;
    } catch (e) {
      return null;
    }
  }));
  const items = settled.filter(Boolean);
  logLine('info', 'earnings.calendar', { requested: wanted.length, resolved: items.length });
  res.setHeader('Cache-Control', 'private, max-age=600');
  return reply(res, 200, { ok: true, items, ts: nowKST() });
}

const INDEX_SYMBOL_MAP = {
  KOSPI: '^KS11',
  KOSDAQ: '^KQ11',
  NASDAQ: '^IXIC',
  SP500: '^GSPC',
  DOW: '^DJI',
  NIKKEI: '^N225',
  HANGSENG: '^HSI',
  SHANGHAI: '000001.SS',
  RUSSELL: '^RUT',
  GOLD: 'GC=F',
  WTI: 'CL=F',
  USDKRW: 'KRW=X',
  VIX: '^VIX',
};

async function handleQuotes(req, res) {
  if (req.method !== 'POST') return reply(res, 405, { ok: false, error: 'POST only' });
  // 🔴 요청 하나가 아웃바운드 200~400건이 될 수 있다(티커 200개 × 소스별 1~2회).
  //    티커 수 상한만으로는 **반복 호출**을 못 막는다. 화면은 15초마다 1회(=4회/분)
  //    부르므로 60 은 정상 사용의 15배 여유다.
  if (rateLimited('quotes', clientIp(req), 60)) return replyRateLimited(res);
  let body;
  try { body = JSON.parse((await readBody(req)) || '{}'); }
  catch { return reply(res, 400, { ok: false, error: 'invalid json' }); }
  const tickers = Array.isArray(body.tickers) ? body.tickers : [];
  // 공개 인스턴스 남용 방지 — 한 요청당 티커 제한.
  if (tickers.length > 200) return reply(res, 400, { ok: false, error: 'too many tickers (max 200)' });

  const isUsdCrypto = (t) => t?.type === 'crypto' && typeof t.ticker === 'string' && t.ticker.endsWith('-USD');
  const needFx = tickers.some(t => t?.type === 'stock_us' || isUsdCrypto(t));

  let cache = readJSON(QUOTE_CACHE_FILE, { updatedAt: '', quotes: {} });
  const TTL = { crypto: 10_000, stock_kr: 30_000, stock_us: 60_000, fx: 60_000, index: 60_000 };
  const now = Date.now();
  const freshEnough = (entry, ttl) => entry && entry.ts && (now - new Date(entry.ts).getTime() < ttl);

  const needUpbit = [];
  const needNaver = [];
  const needYahoo = [];
  const indexYahooToAlias = {};
  for (const t of tickers) {
    if (!t || typeof t.ticker !== 'string') continue;
    const tk = t.ticker;
    if (!SAFE_TICKER_RE.test(tk)) continue;
    if (t.type === 'crypto') {
      if (tk.startsWith('KRW-')) {
        if (!freshEnough(cache.quotes[tk], TTL.crypto)) needUpbit.push(tk);
      } else if (tk.endsWith('-USD')) {
        if (!freshEnough(cache.quotes[tk], TTL.crypto)) needYahoo.push(tk);
      }
    } else if (t.type === 'stock_kr' && !freshEnough(cache.quotes[tk], TTL.stock_kr)) needNaver.push(tk);
    else if (t.type === 'stock_us' && !freshEnough(cache.quotes[tk], TTL.stock_us)) needYahoo.push(tk);
    else if (t.type === 'index') {
      const sym = INDEX_SYMBOL_MAP[tk] || tk;
      indexYahooToAlias[sym] = tk;
      if (!freshEnough(cache.quotes[tk], TTL.index)) needYahoo.push(sym);
    }
  }
  if (needFx && !freshEnough(cache.quotes['USDKRW'], TTL.fx)) needYahoo.push('KRW=X');

  const [upbitRes, naverRes, yahooRes] = await Promise.all([
    needUpbit.length ? fetchUpbit(needUpbit) : Promise.resolve({}),
    needNaver.length ? fetchNaver(needNaver) : Promise.resolve({}),
    needYahoo.length ? fetchYahoo(needYahoo) : Promise.resolve({}),
  ]);
  // 기다리는 동안 다른 요청이 저장한 캐시를 옛 사본으로 덮지 않게 다시 읽는다.
  cache = readJSON(QUOTE_CACHE_FILE, cache);

  for (const [k, v] of Object.entries(upbitRes)) cache.quotes[k] = v;
  for (const [k, v] of Object.entries(naverRes)) cache.quotes[k] = v;
  for (const [k, v] of Object.entries(yahooRes)) {
    if (k === 'KRW=X') {
      cache.quotes['USDKRW'] = {
        rate: v.price,
        previousClose: v.previousClose,
        changePct: v.previousClose ? ((v.price - v.previousClose) / v.previousClose) * 100 : null,
        ts: v.ts,
        source: 'yahoo',
      };
      if (indexYahooToAlias[k]) cache.quotes[indexYahooToAlias[k]] = cache.quotes['USDKRW'];
    } else if (indexYahooToAlias[k]) {
      cache.quotes[indexYahooToAlias[k]] = {
        price: v.price,
        previousClose: v.previousClose,
        changePct: v.previousClose ? ((v.price - v.previousClose) / v.previousClose) * 100 : null,
        currency: v.currency,
        ts: v.ts,
        source: 'yahoo-index',
        name: v.name,
      };
    } else {
      cache.quotes[k] = v;
    }
  }
  const fetched = Object.keys(upbitRes).length + Object.keys(naverRes).length + Object.keys(yahooRes).length;
  const pruned = pruneQuoteCache(cache);
  // 새로 받은 값도 없고 지운 것도 없으면 파일을 건드리지 않는다.
  // (예전에는 캐시가 전부 fresh 한 요청에서도 매번 파일 전체를 다시 썼다)
  if (fetched || pruned) {
    cache.updatedAt = nowKST();
    try { writeJSON(QUOTE_CACHE_FILE, cache, { compact: true }); }
    catch (e) { logLine('error', 'quotes.cache.write', { err: String(e) }); }
  }

  const out = {};
  // 값을 못 구한 티커는 여기서 조용히 빠진다 — 예전에는 그대로 침묵해서,
  // 사용자는 자기 자산에 시세가 안 붙는 이유를 알 방법이 없었다(오타·상장폐지·미지원 거래소 전부 같은 모습).
  // 이제 못 구한 목록을 사유와 함께 돌려준다.
  const missing = [];
  for (const t of tickers) {
    if (!t || typeof t.ticker !== 'string') { missing.push({ ticker: null, reason: 'bad-shape' }); continue; }
    if (cache.quotes[t.ticker]) { out[t.ticker] = cache.quotes[t.ticker]; continue; }
    const reason = !SAFE_TICKER_RE.test(t.ticker) ? 'invalid-format'
      : (t.type === 'crypto' && !t.ticker.startsWith('KRW-') && !t.ticker.endsWith('-USD')) ? 'unsupported-pair'
      : 'not-found';
    missing.push({ ticker: t.ticker, type: t.type || null, reason });
  }
  if (missing.length) logLine('warn', 'quotes.missing', { count: missing.length, sample: missing.slice(0, 5) });
  const fx = cache.quotes['USDKRW'] || null;
  reply(res, 200, { ok: true, quotes: out, missing, exchangeRate: fx, cacheUpdatedAt: cache.updatedAt });
}

// PDF 파싱은 인증 없이 부를 수 있고 CPU 를 많이 쓴다(=서버를 눕히기 가장 쉬운 경로).
// 그래서 ①IP 단위 호출 상한 ②본문 크기 상한을 기본값(20MB)보다 낮게 둔다.
// 거래내역 PDF 는 보통 1MB 안팎이라 10MB 면 정상 사용을 막지 않는다.
// ⚠️ Vercel 함수는 요청 본문이 4.5MB 를 넘으면 함수에 닿기도 전에 413 으로 끊는다
//    (이 상수와 무관하게). 그래서 Vercel 에서는 실질 상한이 4.5MB 다.
const PDF_MAX_BYTES = 10 * 1024 * 1024;

async function handleImportPdf(req, res) {
  if (req.method !== 'POST') return reply(res, 405, { ok: false, error: 'POST only' });
  if (rateLimited('import-pdf', clientIp(req), 5)) return replyRateLimited(res);
  let buffer;
  try {
    buffer = await readBodyBytes(req, PDF_MAX_BYTES);
  } catch (e) {
    return reply(res, 413, { ok: false, error: e.message });
  }
  if (!buffer || buffer.length < 100) {
    return reply(res, 400, { ok: false, error: '빈 요청 본문' });
  }
  const magic = buffer.subarray(0, 5).toString('latin1');
  if (!magic.startsWith('%PDF-')) {
    return reply(res, 400, { ok: false, error: 'PDF 파일이 아닙니다 (헤더 불일치)' });
  }
  // pdfjs-dist + @napi-rs/canvas 로드가 무거워 여기서만 읽는다(콜드 스타트). 네이티브 의존이 없으면 이 기능만 503.
  // 경로는 문자열 그대로 둘 것 — Vercel 이 이 require 를 따라가 파일을 번들에 넣는다.
  let parsePdfBuffer;
  try {
    ({ parsePdfBuffer } = require('./pdfImport'));
  } catch (e) {
    logLine('error', 'pdf.load.fail', { err: String(e) });
    return reply(res, 503, { ok: false, error: 'PDF 파서가 이 서버에서 비활성 상태입니다.' });
  }
  const password = typeof req.headers['x-pdf-password'] === 'string' ? req.headers['x-pdf-password'] : '';
  try {
    const result = await parsePdfBuffer(buffer, password);
    if (!result.ok) {
      logLine('warn', 'pdf.parse.fail', { error: result.error, hint: result.hint || null });
      return reply(res, 200, result);
    }
    logLine('info', 'pdf.parse.ok', {
      format: result.format,
      accounts: (result.accounts || []).length,
      warnings: (result.warnings || []).length,
    });
    reply(res, 200, result);
  } catch (e) {
    logLine('error', 'pdf.parse.exception', { err: String(e) });
    reply(res, 500, { ok: false, error: `서버 오류: ${e.message}` });
  }
}

// 공개 프록시 남용 방지 — IP 단위 분당 호출 상한 (자격증명 스터핑 릴레이/아웃바운드 부하 완화).
//
// ⚠️ X-Forwarded-For 의 **맨 앞** 값을 IP 로 쓰면 안 된다.
//    이 헤더는 클라이언트가 직접 써서 보낼 수 있고, 프록시는 그 뒤에 자기가 본 주소를 덧붙일 뿐
//    앞쪽 값을 지우지 않는다. 따라서 맨 앞을 믿으면 요청마다 다른 값을 넣는 것만으로
//    IP 기반 제한이 통째로 무력화된다(예전 구현이 이랬다).
//    프록시가 붙인 값은 오른쪽에 쌓이므로 **신뢰하는 프록시 홉 수만큼 뒤에서** 세야 한다.
//    Render 는 프록시 1단이고 RENDER 환경변수를 자동 주입한다. 로컬은 프록시가 없으므로
//    헤더를 아예 무시하고 소켓 주소만 쓴다(로컬에서 헤더를 믿으면 같은 우회가 그대로 된다).
const TRUSTED_PROXY_HOPS = (() => {
  const v = process.env.TRUSTED_PROXY_HOPS;
  if (v != null && String(v).trim() !== '') return Math.max(0, parseInt(v, 10) || 0);
  // Render 는 프록시 1단. Vercel 은 x-forwarded-for 를 접속자 IP 하나로 **덮어쓴다**
  // (클라이언트가 보낸 값을 남기지 않는다) — 그래서 홉 1이면 맨 오른쪽 = 실제 접속자다.
  return (process.env.RENDER || process.env.VERCEL) ? 1 : 0;
})();

function clientIp(req) {
  const socketIp = (req.socket && req.socket.remoteAddress) || 'unknown';
  if (!TRUSTED_PROXY_HOPS) return socketIp;
  const list = String(req.headers['x-forwarded-for'] || '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  if (!list.length) return socketIp;
  // 홉이 1이면 맨 오른쪽 = 우리 프록시가 본 실제 접속자. 목록이 홉 수보다 짧으면(위조로 짧게 만든 경우)
  // 0 으로 잘려 맨 앞을 쓰게 되는데, 그때는 소켓 주소로 되돌리는 편이 안전하다.
  const idx = list.length - TRUSTED_PROXY_HOPS;
  return idx >= 0 ? (list[idx] || socketIp) : socketIp;
}

// 버킷별 슬라이딩 윈도우 제한. bucket 은 엔드포인트 이름, key 는 보통 clientIp(req).
const _rlBuckets = new Map(); // bucket -> Map(key -> [timestamps])
function rateLimited(bucket, key, max, windowMs = 60 * 1000) {
  const now = Date.now();
  let hits = _rlBuckets.get(bucket);
  if (!hits) { hits = new Map(); _rlBuckets.set(bucket, hits); }
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  arr.push(now);
  hits.set(key, arr);
  if (hits.size > 5000) { // 맵 비대화 방지 — 창이 지난 키 청소.
    for (const [k, v] of hits) {
      if (!v.length || now - v[v.length - 1] > windowMs) hits.delete(k);
    }
  }
  return arr.length > max;
}

// 표준 429 응답. retryAfterSec 은 헤더로도 내려 클라이언트가 백오프할 수 있게 한다.
function replyRateLimited(res, retryAfterSec = 60) {
  res.writeHead(429, {
    'Content-Type': 'application/json; charset=utf-8',
    'Retry-After': String(retryAfterSec),
  });
  return res.end(JSON.stringify({
    ok: false,
    error: '요청이 너무 잦습니다. 잠시 후 다시 시도하세요.',
    retryAfterSec,
  }));
}

// 증권사 Open API 무상태 프록시.
// 브라우저가 자기 앱키/시크릿을 담아 보내면, 서버는 토스/한국투자 API 를 대신 호출해
// 잔고를 조회하고 계좌 JSON 만 돌려준다. 키·잔고는 디스크/DB 에 저장하지 않으며,
// 접근토큰만 brokerSync 내부 메모리에 TTL 캐시한다(재시작 시 휘발).
async function handleBrokerSync(req, res) {
  if (req.method !== 'POST') return reply(res, 405, { ok: false, error: 'POST only' });
  if (!syncBroker) return reply(res, 503, { ok: false, error: '증권사 연동 모듈이 이 서버에서 비활성 상태입니다.' });

  // 분당 20회 — 정상 사용(계좌 몇 개 동기화)엔 충분.
  if (rateLimited('broker-sync', clientIp(req), 20)) return replyRateLimited(res);

  let body;
  try {
    const raw = await readBodyBytes(req, 16 * 1024); // 키 몇 개면 충분. 과대 요청 차단.
    body = JSON.parse(raw.toString('utf8'));
  } catch (e) {
    return reply(res, 400, { ok: false, error: '요청 본문 파싱 실패(JSON) 또는 크기 초과' });
  }

  const { broker, appKey, appSecret, accountNo, env } = body || {};
  if (!broker || !appKey || !appSecret) {
    return reply(res, 400, { ok: false, error: 'broker · appKey · appSecret 은 필수입니다.' });
  }

  try {
    const result = await syncBroker({ broker, appKey, appSecret, accountNo, env });
    // 키·계좌번호·잔고는 절대 로그에 남기지 않는다 (증권사/성패/건수만).
    logLine(result.ok ? 'info' : 'warn', 'broker.sync', {
      broker: String(broker).slice(0, 12),
      env: env === 'demo' ? 'demo' : 'real',
      ok: !!result.ok,
      accounts: (result.accounts || []).length,
      warnings: (result.warnings || []).length,
      error: result.ok ? undefined : String(result.error || '').slice(0, 140),
    });
    return reply(res, 200, result);
  } catch (e) {
    logLine('error', 'broker.sync.exception', { err: String(e && e.message || e).slice(0, 160) });
    return reply(res, 500, { ok: false, error: `서버 오류: ${e.message}` });
  }
}

// 서버가 외부(토스 등)로 나갈 때의 공인 IP. 토스 "허용 IP 관리" 에 등록할 IP 를 사용자에게
// 알려주기 위한 진단 엔드포인트. 이 IP 가 곧 토스가 보는 IP(동일 서버·NAT)라 정확하다.
let __egressIpCache = null; // { ip, source, ts }
async function handleBrokerEgressIp(req, res) {
  // Vercel 함수는 나가는 IP 가 고정되어 있지 않다(고정 IP 는 유료 Pro 플랜의 별도 기능).
  // 지금 조회한 IP 를 토스에 등록해도 다음 요청은 다른 IP 로 나갈 수 있으니 IP 를 안내하지 않는다.
  if (IS_SERVERLESS) {
    return reply(res, 200, {
      ok: false,
      dynamic: true,
      error: '이 서버(Vercel)는 나가는 IP가 고정되어 있지 않아 토스 허용 IP에 등록할 수 없습니다. 토스 실전 연동은 고정 IP가 있는 서버에서만 됩니다.',
    });
  }
  const now = Date.now();
  if (__egressIpCache && (now - __egressIpCache.ts) < 6 * 60 * 60 * 1000) {
    return reply(res, 200, { ok: true, ip: __egressIpCache.ip, source: __egressIpCache.source, cached: true });
  }
  const tries = [
    { url: 'https://api.ipify.org?format=json', pick: (b) => { try { return JSON.parse(b).ip; } catch { return null; } } },
    { url: 'https://ifconfig.me/ip',            pick: (b) => (b || '').trim() || null },
    { url: 'https://ipv4.icanhazip.com',        pick: (b) => (b || '').trim() || null },
  ];
  for (const t of tries) {
    const r = await httpsGet(t.url, { timeoutMs: 5000, headers: { 'Accept': 'text/plain, application/json' } });
    if (!r.ok) continue;
    const ip = t.pick(r.body);
    if (ip && /^[0-9a-fA-F:.]{3,45}$/.test(ip)) {
      __egressIpCache = { ip, source: new URL(t.url).hostname, ts: now };
      return reply(res, 200, { ok: true, ip, source: __egressIpCache.source });
    }
  }
  return reply(res, 200, { ok: false, error: '서버 외부 IP를 확인하지 못했습니다. Render 대시보드의 Outbound IP 목록을 참고하세요.' });
}

async function handleEvents(req, res) {
  if (req.method !== 'GET') {
    return reply(res, 403, { ok: false, error: 'public deployment: events are read-only' });
  }
  let data = await loadEventsData();
  if (IS_SERVERLESS) {
    // 서버리스는 응답 뒤에 남은 작업이 끝까지 돈다는 보장이 없다. 그래서 오래됐으면
    // **한 요청만**(Upstash 잠금) 기다려서 갱신하고, 나머지는 있는 값을 그대로 준다.
    if (eventsStale(data.updatedAt) && await kvClaim('seed:events:refresh-lock', 600)) {
      await refreshEvents();
      data = await loadEventsData();
    }
  } else {
    // 데이터가 오래됐으면(>1h) 백그라운드로 갱신 트리거. Render Free sleep 으로 6시간
    // 인터벌이 못 돌아도 방문 시 self-heal 되게 한다. (응답은 기다리지 않음 — 다음 로드부터 반영)
    maybeRefreshEvents(data.updatedAt);
  }
  if (Array.isArray(data.events)) {
    for (const e of data.events) {
      if (e && e.category == null) e.category = inferCategory(e);
    }
  }
  return reply(res, 200, { ok: true, ...data });
}

const EVENTS_KV_KEY = 'seed:events';

/** 이벤트 목록. Upstash 에 있으면 그것(모든 인스턴스가 같은 값), 없으면 파일. */
async function loadEventsData() {
  if (upstashEnabled()) {
    try {
      const kv = await kvGetJSON(EVENTS_KV_KEY);
      if (kv && Array.isArray(kv.events)) return kv;
    } catch (e) {
      logLine('warn', 'events.kv.read', { err: String(e) });   // 저장소 장애 → 파일로
    }
  }
  return readJSON(EVENTS_FILE, { version: 2, events: [] });
}

function eventsStale(updatedAt) {
  const ageMs = updatedAt ? (Date.now() - Date.parse(updatedAt)) : Infinity;
  return !(ageMs < 60 * 60 * 1000);
}

// 주식 캘린더 — 큐레이션된 정적 일정 데이터. 읽기 전용이라 프로세스 수명 동안 메모리에 캐시한다.
// (data/ 는 정적 서빙이 막혀 있어서 반드시 이 API 를 거쳐야 한다.)
let __marketCalendarCache = null;
async function handleMarketCalendar(req, res) {
  if (req.method !== 'GET') {
    return reply(res, 405, { ok: false, error: 'GET only' });
  }
  if (!__marketCalendarCache) {
    const data = readJSON(MARKET_CALENDAR_FILE, null);
    if (!data || !Array.isArray(data.events)) {
      return reply(res, 200, { ok: false, error: 'market-calendar.json 이 없거나 형식이 올바르지 않습니다.' });
    }
    __marketCalendarCache = { ok: true, ...data };
  }
  res.setHeader('Cache-Control', 'public, max-age=3600');
  return reply(res, 200, __marketCalendarCache);
}

let eventsRefreshInFlight = false;
let lastEventsRefreshAt = 0;
function maybeRefreshEvents(updatedAt) {
  if (!eventsStale(updatedAt)) return;                       // 1시간 이내면 스킵
  if (eventsRefreshInFlight) return;
  if (Date.now() - lastEventsRefreshAt < 10 * 60 * 1000) return;  // 10분 내 재시도 방지
  eventsRefreshInFlight = true;
  lastEventsRefreshAt = Date.now();
  Promise.resolve(refreshEvents()).finally(() => { eventsRefreshInFlight = false; });
}

// ============ STOCK TAB APIS ============
// /api/indices, /api/stock-movers, /api/stock-search, /api/stock-news
// quote-cache.json 의 quotes 객체에 prefixed key (__indices, __movers_kr, __search:..., __news) 로 캐싱.

const STOCK_TAB_TTL = {
  indices: 60_000,
  movers: 60_000,
  search: 60_000,
  news: 300_000,
  // 종목 상세 — 재무제표·업종비교는 장중에도 잘 안 바뀐다. 시세만 조금 늦을 뿐이라
  // 5분이면 충분하고, 그만큼 네이버 쪽 호출을 아낀다.
  detail: 300_000,
};

const STOCK_INDICES = [
  { key: 'SPX',    label: 'S&P 500',       symbol: '^GSPC', currency: 'USD' },
  { key: 'NDX',    label: 'NASDAQ',        symbol: '^IXIC', currency: 'USD' },
  { key: 'KOSPI',  label: 'KOSPI',         symbol: '^KS11', currency: 'KRW' },
  { key: 'KOSDAQ', label: 'KOSDAQ',        symbol: '^KQ11', currency: 'KRW' },
  { key: 'VIX',    label: 'VIX (공포지수)', symbol: '^VIX',  currency: 'USD' },
  { key: 'USDKRW', label: '원/달러',        symbol: 'KRW=X', currency: 'KRW' },
  { key: 'WTI',    label: 'WTI 원유',       symbol: 'CL=F',  currency: 'USD' },
  { key: 'GOLD',   label: '금 (Oz)',        symbol: 'GC=F',  currency: 'USD' },
];

function readStockCache() {
  return readJSON(QUOTE_CACHE_FILE, { updatedAt: '', quotes: {} });
}
function writeStockCacheKey(key, payload) {
  const cache = readStockCache();
  cache.quotes[key] = { _ts: Date.now(), payload };
  cache.updatedAt = nowKST();
  pruneQuoteCache(cache);
  try { writeJSON(QUOTE_CACHE_FILE, cache, { compact: true }); } catch (e) {
    logLine('warn', 'stock.cache.write', { key, err: String(e) });
  }
}
function getStockCacheEntry(key, ttl) {
  const cache = readStockCache();
  const entry = cache.quotes[key];
  if (!entry || !entry._ts || !entry.payload) return { entry: null, stale: true };
  const stale = (Date.now() - entry._ts) > ttl;
  return { entry, stale };
}

async function handleIndices(req, res) {
  res.setHeader('Cache-Control', 'no-store');   // 성공 응답만 reply 의 cdnTtlMs 가 덮어쓴다
  if (req.method !== 'GET') return reply(res, 405, { ok: false, error: 'GET only' });
  const cacheKey = '__indices';
  const { entry, stale } = getStockCacheEntry(cacheKey, STOCK_TAB_TTL.indices);
  if (entry && !stale) {
    return reply(res, 200, { ok: true, ...entry.payload, cached: true }, STOCK_TAB_TTL.indices);
  }
  const symbols = STOCK_INDICES.map(i => i.symbol);
  const yahoo = await fetchYahoo(symbols);
  const indices = STOCK_INDICES.map(meta => {
    const y = yahoo[meta.symbol];
    if (!y) {
      return {
        key: meta.key, label: meta.label, symbol: meta.symbol, currency: meta.currency,
        price: null, previousClose: null, change: null, changePct: null,
        ts: null, source: 'unavailable',
      };
    }
    const price = y.price;
    const prev = y.previousClose;
    const change = (prev != null && price != null) ? (price - prev) : null;
    const changePct = (prev && prev !== 0 && price != null) ? ((price - prev) / prev) * 100 : null;
    return {
      key: meta.key, label: meta.label, symbol: meta.symbol,
      price, previousClose: prev, change, changePct,
      currency: y.currency || meta.currency,
      ts: y.ts, source: 'yahoo', name: y.name || null,
    };
  });
  const okCount = indices.filter(i => i.price != null).length;
  const payload = { indices, ts: nowKST() };
  if (okCount > 0) {
    writeStockCacheKey(cacheKey, payload);
    logLine('info', 'indices.ok', { count: okCount });
  } else {
    logLine('warn', 'indices.fail', { reason: 'all-symbols-failed' });
    if (entry) return reply(res, 200, { ok: true, ...entry.payload, cached: true, stale: true });
  }
  reply(res, 200, { ok: true, ...payload }, okCount ? STOCK_TAB_TTL.indices : 0);
}

// ---------- 사이드카 (코스피·코스닥 사이드카 발동/해제 실시간 추적) ----------
// 실제 사이드카는 KOSPI200/KOSDAQ150 선물 ±5%/±6% 가 1분 지속될 때 발동 → 5분 후 자동해제.
// 공개 JSON 피드가 없어, 발동 즉시 보도되는 네이버 뉴스(연합/머투 등 "[속보] … 매도 사이드카 발동")를
// 파싱해 실시간 판정한다. 현물 지수(^KS11/^KQ11) 등락률은 베이시스 차이로 실제 발동을 놓치므로
// 판정 기준이 아니라 보조(툴팁 컨텍스트)로만 사용한다.
let _sidecarCache = { ts: 0, payload: null, cdnTtl: 0 };
const SIDECAR_TTL = 30_000;
let _sidecarLatch = { date: null, triggers: {} };    // 뉴스 일시 누락 대비 메모리 래치. 시장별 최초 발동(시장을 모르면 any)
const SIDECAR_WINDOW_MIN = 6;                          // 발동 후 active 로 보는 시간(5분 + 버퍼)

const SIDECAR_NOTE = '네이버 속보 기반 코스피·코스닥 사이드카 발동/해제 실시간 판정 (현물 등락률은 참고용)';

// ISO(UTC) 문자열 → KST { date:'YYYY-MM-DD', hhmm:'HH:MM', timeMin }
function isoToKstParts(iso) {
  if (!iso) return null;
  let d;
  try { d = new Date(iso); } catch { return null; }
  if (isNaN(d.getTime())) return null;
  const s = d.toLocaleString('sv', { timeZone: 'Asia/Seoul' }); // 'YYYY-MM-DD HH:MM:SS'
  const hh = parseInt(s.slice(11, 13), 10);
  const mm = parseInt(s.slice(14, 16), 10);
  if (!Number.isFinite(hh) || !Number.isFinite(mm)) return null;
  return { date: s.slice(0, 10), hhmm: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`, timeMin: hh * 60 + mm };
}

// 네이버 뉴스에서 오늘(KST) 코스피·코스닥 사이드카 발동/해제 이벤트 추출.
// 1차 네이버 OpenAPI(키 필요) → 키 없거나 빈 결과면 2차 Google News RSS(키 불필요)로 폴백.
async function fetchSidecarNewsEvents(todayKST) {
  let items = null;
  // 1차: 네이버 OpenAPI (NAVER_CLIENT_ID/SECRET 있을 때만 non-null)
  try { items = await fetchNaverOpenApiNews('사이드카', 30); } catch { items = null; }
  // 2차: 키 미설정/빈 결과 → Google News RSS (키 불필요)
  if (!items || !items.length) {
    try {
      const g = await fetchGoogleNewsRss('사이드카', 30);
      if (Array.isArray(g)) items = g;
    } catch {}
  }
  // 조회 실패도 빈 배열로 온다 — 기사가 하나도 없으면 '못 읽음'으로 본다.
  if (!items || !items.length) return { available: false, events: [] };
  const events = [];
  for (const it of items) {
    const title = String(it.title || '');
    if (!/사이드카/.test(title)) continue;
    // 설명/개념 기사 제외 (오탐 방지): "사이드카 뜻/조건/이란/…"
    if (/조건|뜻|이란|무엇|설명|개념|차이|역사|용어|가능성|우려|전망|임박/.test(title)) continue;
    const isRelease = /해제/.test(title);
    // 발동은 '속보' 표시가 있는 실제 속보만 채택 — 전망/분석/리캡 기사의 pubDate 오탐 방지.
    // (실제 사이드카 속보는 다수 매체가 [속보]로 동시 보도하므로 누락 위험 낮음)
    const isTrigger = !isRelease && /발동|효력\s*정지/.test(title) && /속보/.test(title);
    if (!isTrigger && !isRelease) continue;
    // 방향: 매도=하락(sell) · 매수=상승(buy). 없으면 급락/급등으로 추정.
    let direction = null;
    if (/매도/.test(title)) direction = 'sell';
    else if (/매수/.test(title)) direction = 'buy';
    else if (/급락|폭락/.test(title)) direction = 'sell';
    else if (/급등|폭등|급반등/.test(title)) direction = 'buy';
    // 시장
    let market = null;
    if (/코스닥|KOSDAQ/i.test(title)) market = 'kosdaq';
    else if (/코스피|유가증권|KOSPI/i.test(title)) market = 'kospi';
    const tm = isoToKstParts(it.publishedAt);
    if (!tm || tm.date !== todayKST) continue;   // 오늘 이벤트만
    events.push({ type: isRelease ? 'release' : 'trigger', direction, market, hhmm: tm.hhmm, timeMin: tm.timeMin });
  }
  return { available: true, events };
}

async function handleSidecar(req, res) {
  res.setHeader('Cache-Control', 'no-store');   // 성공 응답만 reply 의 cdnTtlMs 가 덮어쓴다
  if (req.method !== 'GET') return reply(res, 405, { ok: false, error: 'GET only' });

  // 30초 TTL 모듈 캐시
  const now = Date.now();
  if (_sidecarCache.payload && (now - _sidecarCache.ts) < SIDECAR_TTL) {
    return reply(res, 200, { ..._sidecarCache.payload, cached: true }, _sidecarCache.cdnTtl);
  }

  // graceful: 절대 throw 로 500 내지 않는다.
  try {
    const nowStr = nowKST();              // 'YYYY-MM-DDTHH:MM:SS+09:00'
    const today = nowStr.slice(0, 10);    // 'YYYY-MM-DD'
    const hh = parseInt(nowStr.slice(11, 13), 10);
    const mm = parseInt(nowStr.slice(14, 16), 10);
    const nowMin = hh * 60 + mm;

    // 요일 계산 (KST 날짜 기준) — 0=일 ~ 6=토. 장중: 평일 09:00 ~ 15:30
    const dow = new Date(today + 'T00:00:00Z').getUTCDay();
    const marketOpen = dow >= 1 && dow <= 5 && nowMin >= (9 * 60) && nowMin <= (15 * 60 + 30);

    if (_sidecarLatch.date !== today) _sidecarLatch = { date: today, triggers: {} };

    // 뉴스(판정 기준) + 현물 등락률(툴팁 보조) 병렬 — 둘 다 best-effort.
    const [newsRes, spot] = await Promise.all([
      fetchSidecarNewsEvents(today),
      (async () => { try { return await fetchYahoo(['^KS11', '^KQ11']); } catch { return {}; } })(),
    ]);
    const ks = spot['^KS11'];
    const kq = spot['^KQ11'];
    const calcPct = (y) => (!y || y.price == null || y.previousClose == null || y.previousClose === 0)
      ? null : ((y.price - y.previousClose) / y.previousClose) * 100;
    const kospiPct = calcPct(ks);
    const kosdaqPct = calcPct(kq);

    // 시장별 오늘 '최초' 발동 이벤트 — 사이드카는 시장마다 1일 1회라, 가장 이른 속보가 실제 발동 시각에 가장 근접.
    // (최신 기사를 쓰면 마감 후 리캡 기사의 pubDate 가 잡혀 시각이 틀리고 가짜 active 가 생김)
    // 메모리 래치에 병합한다 (뉴스가 잠깐 비어도 발동 사실 유지) — 더 이른 발동을 보존.
    const releases = newsRes.events.filter(e => e.type === 'release');
    const latched = _sidecarLatch.triggers;
    for (const t of newsRes.events) {
      if (t.type !== 'trigger' || !t.direction) continue;
      const key = t.market || 'any';
      if (!latched[key] || t.timeMin < latched[key].timeMin) latched[key] = t;
    }
    // 시장을 못 읽은 기사는 다른 후보가 없을 때만 쓴다(같은 발동의 뒤늦은 기사일 수 있다).
    const known = [latched.kospi, latched.kosdaq].filter(Boolean);
    // 해제: 발동 이후 같은 시장의 해제 기사 존재 OR 5분(+버퍼) 경과
    const isReleased = (t) => {
      const elapsed = nowMin - t.timeMin;
      return elapsed > SIDECAR_WINDOW_MIN || elapsed < 0
        || releases.some(r => r.timeMin >= t.timeMin && (!r.market || !t.market || r.market === t.market));
    };
    // 진행 중인 것을 먼저, 없으면 가장 최근 발동.
    const effTrigger = (known.length ? known : [latched.any].filter(Boolean))
      .sort((a, b) => (isReleased(a) - isReleased(b)) || (b.timeMin - a.timeMin))[0] || null;

    let status, time = null, active = false, today_ = null;

    if (effTrigger) {
      const released = isReleased(effTrigger);
      active = !released;
      today_ = { fired: true, direction: effTrigger.direction, market: effTrigger.market, time: effTrigger.hhmm, released };
      if (active) { status = effTrigger.direction; time = effTrigger.hhmm; }
      else { status = marketOpen ? 'normal' : 'closed'; }
    } else {
      // 발동 이벤트 미검출 → 정상(장중) / 장마감.
      // 뉴스 소스를 전혀 못 받아도 사이드카는 극히 드문 이벤트라 'normal' 이 올바른 기본값
      // (양성 발동을 포착했을 때만 buy/sell 로 뒤집는다). 'unknown' 으로 "확인 불가" 표시하지 않음.
      status = marketOpen ? 'normal' : 'closed';
    }

    const payload = {
      ok: true,
      status,
      time,
      active,
      today: today_,
      kospi: { changePct: kospiPct, price: ks && ks.price != null ? ks.price : null },
      kosdaq: { changePct: kosdaqPct, price: kq && kq.price != null ? kq.price : null },
      marketOpen,
      source: 'naver-news',
      note: SIDECAR_NOTE,
      ts: nowKST(),
    };
    // 뉴스를 못 읽은 회차의 'normal' 은 추정값이라 모두에게 퍼뜨리지 않는다.
    const cdnTtl = newsRes.available ? SIDECAR_TTL : 0;
    _sidecarCache = { ts: now, payload, cdnTtl };
    logLine('info', 'sidecar.ok', { status, active, trig: effTrigger ? effTrigger.hhmm : null, kospiPct, kosdaqPct });
    return reply(res, 200, payload, cdnTtl);
  } catch (e) {
    // 실패해도 200 + unknown 으로 graceful 반환
    logLine('warn', 'sidecar.fail', { err: String(e) });
    return reply(res, 200, {
      ok: true, status: 'unknown', time: null, active: false, today: null,
      kospi: { changePct: null, price: null }, kosdaq: { changePct: null, price: null },
      marketOpen: false, source: 'naver-news', note: SIDECAR_NOTE, ts: nowKST(),
    });
  }
}

// 시장별 거래소 코드 — stock.naver.com 페이지가 사용하는 API 와 동일한 식별자.
// 국내: KOSPI + KOSDAQ. 해외: NASDAQ + NYSE.
const MARKET_EXCHANGES = {
  kr: ['KOSPI', 'KOSDAQ'],
  us: ['NASDAQ', 'NYSE'],
};

function normalizeMoverItem(it, exchange) {
  if (!it) return null;
  const code = it.itemCode || it.code || it.symbolCode || it.cd || null;
  const name = it.stockName || it.stockNameEng || it.name || it.nm || null;
  if (!code || !name) return null;
  const price = parseKRNumber(it.closePrice ?? it.nv ?? it.tradePrice);
  const compare = it.compareToPreviousClosePrice ?? it.compareToPreviousPrice ?? it.cv;
  const change = parseKRNumber(typeof compare === 'object' ? compare?.text : compare);
  const pctRaw = it.fluctuationsRatio ?? it.changeRate ?? it.fluctuationRate ?? it.cr;
  const changePct = parseKRNumber(typeof pctRaw === 'object' ? pctRaw?.text : pctRaw);
  const volume = parseKRNumber(it.accumulatedTradingVolume ?? it.accTradeVolume ?? it.aq);
  const sign = it.compareToPreviousPriceType || it.signType || (typeof compare === 'object' ? compare?.signType : null);
  // 일부 응답은 절대값만 주므로 signType 으로 음/양 보정
  const isDown = sign === '5' || sign === '4' || sign === 'DOWN';
  return {
    code: String(code),
    name: String(name).trim(),
    market: exchange,
    price: isFinite(price) ? price : null,
    change: isFinite(change) ? (isDown && change > 0 ? -change : change) : null,
    changePct: isFinite(changePct) ? (isDown && changePct > 0 ? -changePct : changePct) : null,
    volume: isFinite(volume) ? volume : null,
  };
}

async function fetchExchangeMovers(exchange, direction) {
  // direction: 'up' (급상승) | 'down' (급하락)
  // 1차: api.stock.naver.com 정식 API (UTF-8 JSON)
  const url1 = `https://api.stock.naver.com/stock/exchange/${exchange}/${direction}?page=1&pageSize=20`;
  const r1 = await httpsGet(url1, { headers: { 'Referer': 'https://stock.naver.com/' } });
  if (r1.ok) {
    try {
      const j = JSON.parse(r1.body);
      const items = j?.stocks || j?.items || j?.result?.stocks || j?.list || [];
      if (Array.isArray(items) && items.length) {
        const out = items.map(it => normalizeMoverItem(it, exchange)).filter(Boolean);
        if (out.length) return out;
      }
    } catch (e) {
      logLine('warn', 'movers.parse.stock', { exchange, direction, err: String(e) });
    }
  } else {
    logLine('warn', 'movers.http.stock', { exchange, direction, status: r1.status, err: r1.error || null });
  }

  // 2차: m.stock.naver.com 모바일 API (UTF-8 JSON)
  const url2 = `https://m.stock.naver.com/api/stocks/${direction}/${exchange}?page=1&pageSize=20`;
  const r2 = await httpsGet(url2, { headers: { 'Referer': 'https://m.stock.naver.com/' } });
  if (r2.ok) {
    try {
      const j = JSON.parse(r2.body);
      const items = j?.stocks || j?.items || j?.result || j?.list || [];
      if (Array.isArray(items) && items.length) {
        const out = items.map(it => normalizeMoverItem(it, exchange)).filter(Boolean);
        if (out.length) return out;
      }
    } catch (e) {
      logLine('warn', 'movers.parse.m', { exchange, direction, err: String(e) });
    }
  } else {
    logLine('warn', 'movers.http.m', { exchange, direction, status: r2.status, err: r2.error || null });
  }

  return [];
}

async function fetchNaverHtmlMovers(direction) {
  // 마지막 안전망 — EUC-KR HTML 페이지를 디코딩해서 스크래핑.
  // 국내 시장만 지원 (finance.naver.com 은 한국 시장 전용).
  const url = direction === 'up'
    ? 'https://finance.naver.com/sise/sise_rise.naver'
    : 'https://finance.naver.com/sise/sise_fall.naver';
  const r = await httpsGetBuffer(url, { headers: { 'Referer': 'https://finance.naver.com/' } });
  if (!r.ok) return [];
  try {
    const html = r.body;
    const rows = [];
    const rowRe = /<a href="\/item\/main\.naver\?code=(\d{6})"[^>]*class="tltle"[^>]*>([^<]+)<\/a>([\s\S]*?)<\/tr>/g;
    let m;
    while ((m = rowRe.exec(html)) && rows.length < 10) {
      const code = m[1];
      const name = m[2].trim();
      const tail = m[3];
      const nums = [...tail.matchAll(/<td class="number"[^>]*>([\s\S]*?)<\/td>/g)]
        .map(x => x[1].replace(/<[^>]+>/g, '').replace(/[,\s%]/g, '').trim());
      const price = parseFloat(nums[0]) || null;
      let change = parseFloat(nums[1]) || null;
      let changePct = parseFloat(nums[2]) || null;
      const volume = parseFloat(nums[3]) || null;
      if (direction === 'down' && changePct != null && changePct > 0) changePct = -changePct;
      if (direction === 'down' && change != null && change > 0) change = -change;
      rows.push({ code, name, market: 'KOSPI', price, change, changePct, volume });
    }
    return rows;
  } catch (e) {
    logLine('warn', 'movers.parse.html', { direction, err: String(e) });
    return [];
  }
}

async function fetchMoversForMarket(market, direction) {
  const exchanges = MARKET_EXCHANGES[market] || [];
  // 거래소별 동시 호출 → 결과 병합 → changePct 기준 정렬 → Top 5.
  const results = await Promise.all(exchanges.map(ex => fetchExchangeMovers(ex, direction)));
  const merged = results.flat().filter(x => x.changePct != null);   // 등락률이 없으면 순위를 매길 수 없다
  if (merged.length === 0 && market === 'kr') {
    // 정식 API 가 모두 실패하면 EUC-KR HTML 디코딩으로 폴백 (국내만).
    const html = await fetchNaverHtmlMovers(direction);
    if (html.length) return html.slice(0, 5);
  }
  // 정렬: 상승은 changePct 내림차순, 하락은 오름차순.
  merged.sort((a, b) => (direction === 'up' ? b.changePct - a.changePct : a.changePct - b.changePct));
  return merged.slice(0, 5);
}

async function handleStockMovers(req, res) {
  res.setHeader('Cache-Control', 'no-store');   // 성공 응답만 reply 의 cdnTtlMs 가 덮어쓴다
  if (req.method !== 'GET') return reply(res, 405, { ok: false, error: 'GET only' });
  const url = new URL(req.url, 'http://x');
  const market = (url.searchParams.get('market') || 'kr').toLowerCase();
  if (!MARKET_EXCHANGES[market]) {
    return reply(res, 400, { ok: false, error: 'invalid market (kr|us)' });
  }
  const cacheKey = `__movers_${market}`;
  const { entry, stale } = getStockCacheEntry(cacheKey, STOCK_TAB_TTL.movers);
  if (entry && !stale) {
    return reply(res, 200, { ok: true, ...entry.payload, cached: true }, STOCK_TAB_TTL.movers);
  }
  const [gainers, losers] = await Promise.all([
    fetchMoversForMarket(market, 'up'),
    fetchMoversForMarket(market, 'down'),
  ]);
  const payload = { market, gainers, losers, ts: nowKST() };
  const hasData = gainers.length + losers.length > 0;
  if (hasData) {
    writeStockCacheKey(cacheKey, payload);
    logLine('info', 'movers.ok', { market, gainers: gainers.length, losers: losers.length });
  } else {
    logLine('warn', 'movers.fail', { market });
    if (entry) return reply(res, 200, { ok: true, ...entry.payload, cached: true, stale: true });
  }
  reply(res, 200, { ok: true, ...payload }, hasData ? STOCK_TAB_TTL.movers : 0);
}

// ============ 종목 마스터 ============
// Render 같은 데이터센터 IP 가 매 요청마다 네이버 검색에 차단당해도
// 부팅 시 1회 시도는 종종 성공한다. 그걸로 시총 상위 종목 마스터를 만들어
// 메모리에 보관하고, 검색 시 한글 부분일치로 즉시 응답한다.
const STOCK_MASTER = { stocks: [], updatedAt: null, loaded: false };

const STOCK_MASTER_SEED = [
  // 시드 데이터 — 부팅 시 fetch 실패해도 최소한의 한글 검색을 보장.
  // 한국 대표주 (시총 + 거래량 상위)
  { code: '005930', name: '삼성전자',     market: 'KOSPI',  type: 'stock_kr' },
  { code: '000660', name: 'SK하이닉스',    market: 'KOSPI',  type: 'stock_kr' },
  { code: '373220', name: 'LG에너지솔루션', market: 'KOSPI',  type: 'stock_kr' },
  { code: '207940', name: '삼성바이오로직스', market: 'KOSPI', type: 'stock_kr' },
  { code: '005380', name: '현대차',        market: 'KOSPI',  type: 'stock_kr' },
  { code: '005935', name: '삼성전자우',     market: 'KOSPI',  type: 'stock_kr' },
  { code: '000270', name: '기아',          market: 'KOSPI',  type: 'stock_kr' },
  { code: '068270', name: '셀트리온',       market: 'KOSPI',  type: 'stock_kr' },
  { code: '105560', name: 'KB금융',        market: 'KOSPI',  type: 'stock_kr' },
  { code: '055550', name: '신한지주',       market: 'KOSPI',  type: 'stock_kr' },
  { code: '012450', name: '한화에어로스페이스', market: 'KOSPI', type: 'stock_kr' },
  { code: '329180', name: 'HD현대중공업',   market: 'KOSPI',  type: 'stock_kr' },
  { code: '035420', name: 'NAVER',         market: 'KOSPI',  type: 'stock_kr' },
  { code: '035720', name: '카카오',         market: 'KOSPI',  type: 'stock_kr' },
  { code: '003550', name: 'LG',           market: 'KOSPI',  type: 'stock_kr' },
  { code: '051910', name: 'LG화학',        market: 'KOSPI',  type: 'stock_kr' },
  { code: '006400', name: '삼성SDI',       market: 'KOSPI',  type: 'stock_kr' },
  { code: '028260', name: '삼성물산',       market: 'KOSPI',  type: 'stock_kr' },
  { code: '066570', name: 'LG전자',        market: 'KOSPI',  type: 'stock_kr' },
  { code: '015760', name: '한국전력',       market: 'KOSPI',  type: 'stock_kr' },
  { code: '034730', name: 'SK',           market: 'KOSPI',  type: 'stock_kr' },
  { code: '017670', name: 'SK텔레콤',      market: 'KOSPI',  type: 'stock_kr' },
  { code: '030200', name: 'KT',           market: 'KOSPI',  type: 'stock_kr' },
  { code: '003670', name: '포스코퓨처엠',    market: 'KOSPI',  type: 'stock_kr' },
  { code: '009540', name: 'HD한국조선해양',  market: 'KOSPI',  type: 'stock_kr' },
  { code: '011200', name: 'HMM',          market: 'KOSPI',  type: 'stock_kr' },
  { code: '009830', name: '한화솔루션',     market: 'KOSPI',  type: 'stock_kr' },
  { code: '011170', name: '롯데케미칼',     market: 'KOSPI',  type: 'stock_kr' },
  { code: '096770', name: 'SK이노베이션',   market: 'KOSPI',  type: 'stock_kr' },
  { code: '316140', name: '우리금융지주',    market: 'KOSPI',  type: 'stock_kr' },
  // KOSDAQ 인기주
  { code: '247540', name: '에코프로비엠',    market: 'KOSDAQ', type: 'stock_kr' },
  { code: '086520', name: '에코프로',       market: 'KOSDAQ', type: 'stock_kr' },
  { code: '091990', name: '셀트리온헬스케어', market: 'KOSDAQ', type: 'stock_kr' },
  { code: '196170', name: '알테오젠',       market: 'KOSDAQ', type: 'stock_kr' },
  { code: '028300', name: 'HLB',           market: 'KOSDAQ', type: 'stock_kr' },
  { code: '263750', name: '펄어비스',       market: 'KOSDAQ', type: 'stock_kr' },
  { code: '293490', name: '카카오게임즈',    market: 'KOSDAQ', type: 'stock_kr' },
  { code: '041510', name: 'SM',           market: 'KOSDAQ', type: 'stock_kr' },
  { code: '035900', name: 'JYP Ent.',     market: 'KOSDAQ', type: 'stock_kr' },
  { code: '215000', name: '골프존',         market: 'KOSDAQ', type: 'stock_kr' },
  // 미국 인기주
  { code: 'AAPL',  name: 'Apple',          market: 'NASDAQ', type: 'stock_us' },
  { code: 'MSFT',  name: 'Microsoft',      market: 'NASDAQ', type: 'stock_us' },
  { code: 'NVDA',  name: 'NVIDIA',         market: 'NASDAQ', type: 'stock_us' },
  { code: 'GOOGL', name: 'Alphabet (Google)', market: 'NASDAQ', type: 'stock_us' },
  { code: 'AMZN',  name: 'Amazon',         market: 'NASDAQ', type: 'stock_us' },
  { code: 'META',  name: 'Meta Platforms', market: 'NASDAQ', type: 'stock_us' },
  { code: 'TSLA',  name: 'Tesla',          market: 'NASDAQ', type: 'stock_us' },
  { code: 'BRK.B', name: 'Berkshire Hathaway', market: 'NYSE', type: 'stock_us' },
  { code: 'JPM',   name: 'JPMorgan Chase', market: 'NYSE',   type: 'stock_us' },
  { code: 'V',     name: 'Visa',           market: 'NYSE',   type: 'stock_us' },
  { code: 'JNJ',   name: 'Johnson & Johnson', market: 'NYSE', type: 'stock_us' },
  { code: 'WMT',   name: 'Walmart',        market: 'NYSE',   type: 'stock_us' },
  { code: 'XOM',   name: 'Exxon Mobil',    market: 'NYSE',   type: 'stock_us' },
  { code: 'BAC',   name: 'Bank of America', market: 'NYSE',  type: 'stock_us' },
  { code: 'KO',    name: 'Coca-Cola',      market: 'NYSE',   type: 'stock_us' },
  { code: 'NFLX',  name: 'Netflix',        market: 'NASDAQ', type: 'stock_us' },
  { code: 'AMD',   name: 'AMD',            market: 'NASDAQ', type: 'stock_us' },
  { code: 'INTC',  name: 'Intel',          market: 'NASDAQ', type: 'stock_us' },
  { code: 'PYPL',  name: 'PayPal',         market: 'NASDAQ', type: 'stock_us' },
  { code: 'DIS',   name: 'Disney',         market: 'NYSE',   type: 'stock_us' },
  { code: 'BABA',  name: 'Alibaba',        market: 'NYSE',   type: 'stock_us' },
  { code: 'TSM',   name: 'TSMC (Taiwan Semi)', market: 'NYSE', type: 'stock_us' },
];

// 네이버가 pageSize 상한을 100 으로 제한한다. 100 씩 나눠 받는다.
// 국내 시총 API(api.stock.naver.com)는 장외·주말에 stocks 가 빈 배열이다.
// m.stock.naver.com 은 그때도 종목 목록을 준다. 미국은 반대로 api.stock 이 목록을 준다.
const MASTER_PAGE_SIZE = 100;
const MASTER_MAX_PAGES = 5;   // 국내 거래소당 상위 500 종목
const MASTER_US_PAGES = 3;    // 미국 거래소당 상위 300 종목
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function stocksFromFile(file) {
  const parsed = readJSON(file, null);
  if (!parsed) return [];
  if (Array.isArray(parsed)) return parsed;
  if (Array.isArray(parsed.stocks)) return parsed.stocks;
  return [];
}

function installMaster(list, updatedAt) {
  const merged = [];
  const seen = new Set();
  for (const raw of [...(list || []), ...STOCK_MASTER_SEED]) {
    const s = indexStock(raw || {});
    if (!s.code || seen.has(s.code)) continue;
    seen.add(s.code);
    merged.push(s);
  }
  STOCK_MASTER.stocks = merged;
  if (updatedAt) STOCK_MASTER.updatedAt = updatedAt;
  STOCK_MASTER.loaded = true;
  return merged.length;
}

function loadLocalStockMaster() {
  const cached = stocksFromFile(STOCK_MASTER_FILE);
  const bundled = stocksFromFile(STOCK_SYMBOLS_FILE);
  const base = cached.length > 100 ? cached : bundled;
  const n = installMaster(base, null);
  if (cached.length > 100) {
    const meta = readJSON(STOCK_MASTER_FILE, {});
    STOCK_MASTER.updatedAt = meta && meta.updatedAt || null;
  }
  logLine('info', cached.length > 100 ? 'master.cached' : 'master.bundled', {
    count: n, bundled: bundled.length,
  });
}

function masterRowFromKr(it, exchange) {
  const code = normalizeTicker(it.itemCode || it.symbolCode || '');
  const name = String(it.stockName || it.stockNameEng || '').trim();
  if (!code || !name) return null;
  return { code, name, market: exchange, type: 'stock_kr' };
}

function masterRowFromUs(it, exchange) {
  // itemCode 가 비어 있고 reutersCode 가 AAPL.O 인 응답이 있다. 티커는 symbolCode.
  const code = normalizeTicker(it.symbolCode || it.itemCode || it.reutersCode || '');
  const name = String(it.stockName || it.stockNameEng || '').trim();
  if (!code || !name) return null;
  const row = { code, name, market: exchange, type: 'stock_us' };
  const eng = String(it.stockNameEng || '').trim();
  if (eng && eng.toLowerCase() !== name.toLowerCase()) row.aliases = [eng];
  return row;
}

async function fetchPagedMaster(urlFor, referer, pages, mapItem, logTag) {
  const out = [];
  for (let page = 1; page <= pages; page++) {
    const url = urlFor(page);
    const r = await httpsGet(url, {
      headers: { 'Referer': referer, 'User-Agent': BROWSER_UA },
      timeoutMs: 8000,
    });
    if (!r.ok) {
      logLine('warn', 'master.http', { tag: logTag, page, status: r.status });
      break;
    }
    let items = [];
    try {
      const j = JSON.parse(r.body);
      items = j?.stocks || [];
      if (page === 1 && (!Array.isArray(items) || !items.length)) {
        logLine('info', 'master.empty', { tag: logTag, marketStatus: j?.marketStatus || '' });
      }
    } catch (e) {
      logLine('warn', 'master.parse', { tag: logTag, page, err: String(e) });
      break;
    }
    if (!Array.isArray(items) || !items.length) break;
    for (const it of items) {
      const row = it ? mapItem(it) : null;
      if (row) out.push(row);
    }
    if (items.length < MASTER_PAGE_SIZE) break;
  }
  return out;
}

function fetchKrExchangeMaster(exchange) {
  return fetchPagedMaster(
    (page) => `https://m.stock.naver.com/api/stocks/marketValue/${exchange}?page=${page}&pageSize=${MASTER_PAGE_SIZE}`,
    'https://m.stock.naver.com/',
    MASTER_MAX_PAGES,
    (it) => masterRowFromKr(it, exchange),
    exchange,
  );
}

function fetchUsExchangeMaster(exchange) {
  return fetchPagedMaster(
    (page) => `https://api.stock.naver.com/stock/exchange/${exchange}/marketValue?page=${page}&pageSize=${MASTER_PAGE_SIZE}`,
    'https://stock.naver.com/',
    MASTER_US_PAGES,
    (it) => masterRowFromUs(it, exchange),
    exchange,
  );
}

async function buildStockMaster() {
  // 실패해도 loadLocalStockMaster 가 깔아 둔 목록으로 검색은 계속된다.
  const results = await Promise.all([
    fetchKrExchangeMaster('KOSPI'),
    fetchKrExchangeMaster('KOSDAQ'),
    fetchUsExchangeMaster('NASDAQ'),
    fetchUsExchangeMaster('NYSE'),
  ]);
  const fetched = results.flat();
  if (fetched.length > 100) {
    const n = installMaster(fetched, nowKST());
    try {
      writeJSON(STOCK_MASTER_FILE, {
        stocks: STOCK_MASTER.stocks.map((s) => {
          const row = { code: s.code, name: s.name, market: s.market, type: s.type };
          if (s.aliases && s.aliases.length) row.aliases = s.aliases;
          return row;
        }),
        updatedAt: STOCK_MASTER.updatedAt,
      });
    } catch (e) {
      logLine('warn', 'master.write', { err: String(e) });
    }
    if (upstashEnabled()) {
      try {
        await kvSetJSON(STOCK_MASTER_KV_KEY, { stocks: fetched, updatedAt: STOCK_MASTER.updatedAt });
      } catch (e) {
        logLine('warn', 'master.kv.write', { err: String(e) });
      }
    }
    logLine('info', 'master.refresh.ok', { count: n, fetched: fetched.length });
  } else {
    logLine('warn', 'master.refresh.fail', { fetched: fetched.length });
  }
}

loadLocalStockMaster();

// 서버리스: 매일 Cron(/api/cron/daily)이 만든 종목 마스터를 Upstash 에서 가져온다.
// 인스턴스마다 처음 검색할 때 한 번, 이후 6시간마다 한 번. 실패하면 번들 목록으로 계속 검색된다.
const STOCK_MASTER_KV_KEY = 'seed:stock-master';
let _masterKvCheckedAt = 0;
async function ensureStoredStockMaster() {
  if (!IS_SERVERLESS || !upstashEnabled()) return;
  if (Date.now() - _masterKvCheckedAt < 6 * 60 * 60 * 1000) return;
  _masterKvCheckedAt = Date.now();
  try {
    const kv = await kvGetJSON(STOCK_MASTER_KV_KEY);
    if (kv && Array.isArray(kv.stocks) && kv.stocks.length > 100 && kv.updatedAt !== STOCK_MASTER.updatedAt) {
      installMaster(kv.stocks, kv.updatedAt);
    }
  } catch (e) {
    logLine('warn', 'master.kv.read', { err: String(e) });
  }
}

function mapNaverSearchItem(it) {
  if (!it) return null;
  if (it.category && it.category !== 'stock') return null;
  const code = normalizeTicker(it.code || it.symbolCode || it.reutersCode || '');
  const name = String(it.name || it.stockName || it.nm || '').trim();
  if (!code || !name) return null;
  const nation = String(it.nationCode || it.nation || '').toUpperCase();
  const market = String(it.typeCode || it.stockExchangeType || it.market || '').toUpperCase();
  // 홍콩·기타 시장 종목은 이 앱의 시세 경로(국내 6자리·미국 티커)로 조회가 안 된다.
  if (nation && nation !== 'KOR' && nation !== 'KR' && nation !== 'USA' && nation !== 'US') return null;
  const type = (nation === 'USA' || nation === 'US') ? 'stock_us'
    : (nation === 'KOR' || nation === 'KR') ? 'stock_kr'
    : inferStockType(code, market);
  return { code, name, market, type };
}

async function fetchNaverSearchItems(url) {
  const r = await httpsGet(url, {
    headers: { 'Referer': 'https://m.stock.naver.com/', 'User-Agent': BROWSER_UA },
    timeoutMs: 4000,
  });
  if (!r.ok) {
    logLine('warn', 'search.http.naver', { url, status: r.status, err: r.error || null });
    return [];
  }
  try {
    const j = JSON.parse(r.body);
    const items = j?.result?.items || j?.items || [];
    if (!Array.isArray(items)) return [];
    return items.map(mapNaverSearchItem).filter(Boolean);
  } catch (e) {
    logLine('warn', 'search.parse.naver', { url, err: String(e) });
    return [];
  }
}

async function fetchYahooSearch(q) {
  const url = `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=8&newsCount=0`;
  const r = await httpsGet(url, { timeoutMs: 4000 });
  if (!r.ok) return [];
  try {
    const j = JSON.parse(r.body);
    const out = [];
    for (const it of j?.quotes || []) {
      if (!it || !it.symbol) continue;
      if (it.quoteType !== 'EQUITY' && it.quoteType !== 'ETF') continue;
      const ksMatch = /^(\d{6})\.(KS|KQ)$/.exec(it.symbol);
      if (ksMatch) {
        out.push({
          code: ksMatch[1],
          name: it.shortname || it.longname || ksMatch[1],
          market: ksMatch[2] === 'KS' ? 'KOSPI' : 'KOSDAQ',
          type: 'stock_kr',
        });
      } else if (/^[A-Z][A-Z.0-9-]*$/.test(it.symbol)) {
        out.push({
          code: normalizeTicker(it.symbol),
          name: it.shortname || it.longname || it.symbol,
          market: it.exchDisp || it.exchange || 'US',
          type: 'stock_us',
        });
      }
    }
    return out;
  } catch (e) {
    logLine('warn', 'search.parse.yahoo', { q, err: String(e) });
    return [];
  }
}

async function fetchStockSearch(q) {
  // 0) 로컬 목록은 항상 즉시 매칭된다. 네이버가 죽어도 이 결과가 남는다.
  const local = STOCK_MASTER.loaded ? STOCK_MASTER.stocks : [];
  let remote = [];
  const qEnc = encodeURIComponent(q);
  // 2026-11 확인: /search/total, m.stock autoComplete(v1), ac.finance.naver.com,
  // polling etcStockNameSearch, finance.naver.com/search/searchList 는 404 이거나 DNS 가 없다.
  // 살아 있는 주소는 m.stock.naver.com/front-api/search (q, target, size, page).
  try {
    remote = await fetchNaverSearchItems(
      `https://m.stock.naver.com/front-api/search?q=${qEnc}&target=stock&size=15&page=1`,
    );
    if (!remote.length) {
      remote = await fetchNaverSearchItems(
        `https://m.stock.naver.com/front-api/search/autoComplete?query=${qEnc}&target=stock&size=10&page=1`,
      );
    }
  } catch (e) {
    logLine('warn', 'search.naver', { q, err: String(e) });
  }
  // 야후는 한글 질의에 400, 연속 호출에 429 를 낸다. 영문이고 로컬·네이버가 모두 비었을 때만.
  if (!remote.length && !searchStocks(local, q, 1).length && /^[\x00-\x7F]+$/.test(q)) {
    remote = await fetchYahooSearch(q);
  }
  const merged = mergeSearchResults(local, remote, q, 12);
  if (remote.length) logLine('info', 'search.ok', { q, remote: remote.length, out: merged.length });
  return merged;
}


async function handleStockSearch(req, res) {
  if (req.method !== 'GET') return reply(res, 405, { ok: false, error: 'GET only' });
  // 🔴 캐시 키가 `__search:{q}` 라 **검색어를 매번 다르게 보내면 캐시를 통째로 우회**한다
  //    (`__detail:{code}` 와 같은 구조인데 그쪽만 고쳐져 있었다). 게다가 신선한 키를
  //    대량으로 밀어넣으면 `pruneQuoteCache` 가 오래된 `__indices`·`__movers_kr` 를
  //    밀어내 아웃바운드가 오히려 더 늘어난다.
  if (rateLimited('stock-search', clientIp(req), 60)) return replyRateLimited(res);
  await ensureStoredStockMaster();
  const url = new URL(req.url, 'http://x');
  const q = (url.searchParams.get('q') || '').trim();
  if (!q || q.length < 1 || q.length > 30) {
    return reply(res, 400, { ok: false, error: 'invalid q (1-30 chars)' });
  }
  // 공백·문장부호만 다른 검색어("삼성 전자" / "삼성전자", "BRK.B" / "brk b")는 같은 캐시.
  const cacheKey = `__search:${normalizeSearchKey(q) || q.toLowerCase()}`;
  const { entry, stale } = getStockCacheEntry(cacheKey, STOCK_TAB_TTL.search);
  if (entry && !stale) {
    return reply(res, 200, { ok: true, q, ...entry.payload, cached: true });
  }
  const results = await fetchStockSearch(q);
  const payload = { results };
  if (results.length) writeStockCacheKey(cacheKey, payload);
  else if (entry) return reply(res, 200, { ok: true, q, ...entry.payload, cached: true, stale: true });
  reply(res, 200, { ok: true, q, ...payload });
}

// ── /api/stock-detail ────────────────────────────────────────────────
// 종목 하나를 "한눈에" 보여 주기 위한 묶음 조회.
// 로고·시세 + 투자지표 + 재무제표 + 동종업계 비교를 한 번에 돌려준다.
// (뉴스는 이미 /api/stock-news 가 있으므로 여기서 중복해 부르지 않는다)
//
// 소스는 m.stock.naver.com — 이 파일이 이미 쓰고 있는 호스트다.
//   basic           시세·등락·로고 이미지
//   integration     totalInfos(투자지표) · industryCompareInfo(동종업계) · consensusInfo
//   finance/annual  financeInfo(연간 재무제표)
//
// ⚠️ api.stock.naver.com/stock(s)/{code}/integration 은 404/409 다. 호스트가 다르다.
//    반드시 m.stock.naver.com/api/stock/{code}/... 를 쓸 것.

/** 종목 코드 검증. 경로에 그대로 들어가므로 여기서 막지 않으면 경로 조작이 된다. */
function safeStockCode(raw) {
  const s = String(raw || '').trim().toUpperCase();
  // 국내 6자리 숫자 또는 해외 티커(영문·숫자·점·하이픈). 그 외는 거부.
  if (!/^[A-Z0-9][A-Z0-9.-]{0,11}$/.test(s)) return null;
  return s;
}

async function fetchNaverStockJson(code, path) {
  const url = `https://m.stock.naver.com/api/stock/${encodeURIComponent(code)}/${path}`;
  const r = await httpsGet(url, {
    headers: { 'Referer': 'https://m.stock.naver.com/', 'User-Agent': BROWSER_UA },
    timeoutMs: 8000,
  });
  if (!r.ok) {
    logLine('warn', 'detail.http', { code, path, status: r.status, err: r.error || null });
    return null;
  }
  try {
    return JSON.parse(r.body);
  } catch {
    logLine('warn', 'detail.parse', { code, path });
    return null;
  }
}

/** "1,234" · "N/A" · "-" → 숫자 또는 null. 화면에서 정렬·비교하려면 숫자여야 한다. */
function parseKrNumber(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).replace(/,/g, '').trim();
  if (!s || s === '-' || s.toUpperCase() === 'N/A') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/**
 * 네이버 기업개요를 문장으로 합친다.
 * `{comment1, comment2, comment3}` 모양이라 그냥 쓰면 "[object Object]" 가 된다.
 * 문자열이 올 수도 있으므로 양쪽을 다 받는다.
 */
function naverSummaryText(raw) {
  if (!raw) return '';
  if (typeof raw === 'string') return stripTags(raw).slice(0, 400);
  if (typeof raw !== 'object') return '';
  const parts = Object.keys(raw)
    .filter((k) => /^comment\d+$/.test(k))
    .sort()
    .map((k) => stripTags(raw[k]))
    .filter(Boolean);
  return parts.join(' ').slice(0, 400);
}

async function fetchStockDetail(code) {
  // 셋을 동시에. 하나가 죽어도 나머지는 살린다 —
  // 반쪽이라도 보여 주는 편이 통째로 실패하는 것보다 낫다.
  const [basic, integration, finance] = await Promise.all([
    fetchNaverStockJson(code, 'basic'),
    fetchNaverStockJson(code, 'integration'),
    fetchNaverStockJson(code, 'finance/annual'),
  ]);

  // 🔴 무엇을 못 가져왔는지 반드시 알린다. 빈 값을 "없음"처럼 보여 주면
  //    사용자가 "이 회사는 재무가 없구나"로 오해한다. 연결 실패와 진짜 빈 값은 다르다.
  const failed = [];
  if (!basic) failed.push('basic');
  if (!integration) failed.push('integration');
  if (!finance) failed.push('finance');

  const profile = basic ? {
    code: basic.itemCode || code,
    name: basic.stockName || '',
    logo: basic.itemLogoPngUrl || basic.itemLogoUrl || null,
    price: parseKrNumber(basic.closePrice),
    priceText: basic.closePrice || null,
    change: parseKrNumber(basic.compareToPreviousClosePrice),
    changeRate: parseKrNumber(basic.fluctuationsRatio),
    direction: basic?.compareToPreviousPrice?.name || null, // RISING / FALLING / ...
    market: basic?.stockExchangeType?.nameKor || basic.sosok || null,
    marketStatus: basic.marketStatus || null,
    tradedAt: basic.localTradedAt || null,
  } : null;

  // 투자지표 — [{code, key, value}] 를 그대로 살리되 숫자도 같이 담는다.
  const metrics = Array.isArray(integration?.totalInfos)
    ? integration.totalInfos.map((m) => ({
        code: m.code || '',
        label: m.key || '',
        value: m.value ?? null,
        num: parseKrNumber(m.value),
        direction: m?.compareToPreviousPrice?.name || null,
      })).filter((m) => m.label)
    : [];

  // 동종업계 비교 — 같은 업종 종목들. 화면에서 내 종목과 나란히 놓는다.
  const peers = Array.isArray(integration?.industryCompareInfo)
    ? integration.industryCompareInfo.map((p) => ({
        code: p.itemCode || '',
        name: p.stockName || '',
        price: parseKrNumber(p.closePrice),
        priceText: p.closePrice || null,
        changeRate: parseKrNumber(p.fluctuationsRatio),
        direction: p?.compareToPreviousPrice?.name || null,
        // 🔴 marketValue 는 **백만원** 단위다. 억으로 착각하면 100배 부풀려진다.
        //    실측: SK하이닉스 1,350,680,382 → 13,506,803억 = 1,350조. (억으로 읽으면 135,068조)
        //    화면이 억 단위를 기대하므로 여기서 변환해 넘긴다.
        marketCapEok: parseKrNumber(p.marketValue) == null ? null : parseKrNumber(p.marketValue) / 100,
        market: p?.stockExchangeType?.nameKor || null,
      })).filter((p) => p.code && p.name)
    : [];

  // 비교표에 **기준 종목 자신**을 넣기 위한 값.
  // industryCompareInfo 에는 자기 자신이 빠져 있어서, 그대로 두면
  // "무엇과 비교하는 표인지"가 없는 비교표가 된다.
  // 시총은 totalInfos 의 이미 다듬어진 문자열("1,520조 324억")을 그대로 쓴다.
  const selfMarketCapText = (Array.isArray(integration?.totalInfos)
    ? integration.totalInfos.find((m) => /시총/.test(m?.key || ''))?.value
    : null) || null;

  // 재무제표 — 세로(항목) × 가로(기간) 표를 화면이 바로 그릴 수 있는 모양으로.
  // isConsensus === 'Y' 는 **추정치**다. 확정 실적과 섞어 보여 주면 안 된다.
  const fi = finance?.financeInfo;
  const periods = Array.isArray(fi?.trTitleList)
    ? fi.trTitleList.map((t) => ({
        key: t.key || '',
        label: t.title || '',
        estimate: t.isConsensus === 'Y',
      })).filter((t) => t.key)
    : [];
  const rows = Array.isArray(fi?.rowList)
    ? fi.rowList.map((r) => ({
        label: r.title || '',
        values: periods.map((p) => parseKrNumber(r?.columns?.[p.key]?.value)),
        valueTexts: periods.map((p) => r?.columns?.[p.key]?.value ?? null),
      })).filter((r) => r.label)
    : [];

  return {
    profile,
    metrics,
    peers,
    selfMarketCapText,
    financials: { periods, rows, unit: '억원' },
    // ⚠️ corporationSummary 는 문자열이 아니라 {comment1, comment2, ...} 객체다.
    //    그대로 넘기면 화면에 "[object Object]" 가 찍힌다(실제로 그랬다).
    summary: naverSummaryText(finance?.corporationSummary) || stripTags(integration?.description || '').slice(0, 400) || null,
    industryCode: integration?.industryCode || null,
    failed,
  };
}

async function handleStockDetail(req, res) {
  if (req.method !== 'GET') return reply(res, 405, { ok: false, error: 'GET only' });
  const url = new URL(req.url, 'http://x');
  const code = safeStockCode(url.searchParams.get('code'));
  if (!code) return reply(res, 400, { ok: false, error: 'invalid code' });

  // 🔴 속도 제한이 필요하다.
  //    ⚠️ 예전 주석은 "이 파일의 다른 외부 호출 엔드포인트에는 다 붙어 있다"라고 적혀
  //       있었는데 **사실이 아니었다** — 실제로는 이 한 곳만 고쳐졌고 quotes·history·
  //       stock-search·stock-news·pension-flows·nps-portfolio 는 전부 빠져 있었다.
  //       그 틀린 문장이 다음 점검을 통과시키는 근거가 됐다(2026-09-22 에 채웠다).
  //       **"다 붙어 있다"는 식의 단언을 주석에 쓰지 말 것** — 확인은 grep 으로 한다.
  //    캐시 키가 `__detail:{code}` 라 **없는 코드를 매번 다르게 보내면 캐시를 통째로 우회**하고,
  //    요청 하나가 네이버로 3번(basic·integration·finance) 나간다.
  //    두들겨 맞으면 우리 아웃바운드 IP 가 차단되어 **검색·뉴스·급등락까지 같이 죽는다**
  //    (같은 IP 를 쓰기 때문). 이번 라운드에 krx-auth-check 를 고친 것과 같은 종류다.
  if (rateLimited('stock-detail', clientIp(req), 30)) return replyRateLimited(res);

  const cacheKey = `__detail:${code}`;
  const { entry, stale } = getStockCacheEntry(cacheKey, STOCK_TAB_TTL.detail);
  if (entry && !stale) return reply(res, 200, { ok: true, code, ...entry.payload, cached: true });

  const payload = await fetchStockDetail(code);

  // 🔴 반쪽 결과를 캐시하지 않는다. 캐시되면 일시적 실패가 TTL 동안 고정되어
  //    "원래 데이터가 없는 종목"처럼 굳어 버린다.
  if (!payload.failed.length && payload.profile) {
    writeStockCacheKey(cacheKey, payload);
  } else if (entry) {
    // 새로 못 가져왔으면 낡은 것이라도 준다. 단 stale 임을 밝힌다.
    return reply(res, 200, { ok: true, code, ...entry.payload, cached: true, stale: true });
  }

  if (!payload.profile) {
    return reply(res, 404, { ok: false, error: 'not found', code, failed: payload.failed });
  }
  reply(res, 200, { ok: true, code, ...payload });
}

function stripTags(s) {
  return String(s || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
}

function normalizeNewsItem(it) {
  if (!it) return null;
  const officeId = it.officeId || it.pressId || it.media || '';
  const articleId = it.articleId || it.aid || it.id || '';
  let url = it.linkUrl || it.url || it.officeUrl || '';
  if (!url && officeId && articleId) {
    url = `https://n.news.naver.com/mnews/article/${officeId}/${articleId}`;
  }
  // 상대 URL 보정
  if (url && url.startsWith('/')) url = `https://stock.naver.com${url}`;
  const title = stripTags(it.title || it.subject || it.headline);
  if (!title || !url) return null;
  return {
    title,
    summary: stripTags(it.body || it.summary || it.content || it.subContent || '').slice(0, 200),
    source: stripTags(it.officeName || it.press || it.source || ''),
    url,
    publishedAt: it.datetime || it.publishedAt || it.serviceDate || it.regDateTime || it.regTime || '',
    image: it.imageUrl || it.thumbnailUrl || it.thumb || null,
  };
}

// 네이버 OpenAPI 뉴스 검색 — NAVER_CLIENT_ID/SECRET 가 있을 때만 동작.
// 일일 25,000 요청 무료. query 기반 검색이라 종목/키워드별 뉴스 제공 가능.
// 응답 포맷: { items: [{ title, link, originallink, description, pubDate }] }
async function fetchNaverOpenApiNews(query, limit) {
  const cid = process.env.NAVER_CLIENT_ID;
  const csec = process.env.NAVER_CLIENT_SECRET;
  if (!cid || !csec) return null; // 키 없으면 폴백으로 진입
  const display = Math.max(1, Math.min(50, limit));
  // sort=date 최신순. query 가 비면 '코스피' 로 디폴트 (한국 경제뉴스 거의 모두에 매칭).
  const q = (query && query.trim()) || '코스피';
  const url = `https://openapi.naver.com/v1/search/news.json?query=${encodeURIComponent(q)}&display=${display}&sort=date`;
  const r = await httpsGet(url, {
    headers: {
      'X-Naver-Client-Id': cid,
      'X-Naver-Client-Secret': csec,
      'Referer': 'https://developers.naver.com/',
    },
    timeoutMs: 8000,
  });
  if (!r.ok) {
    logLine('warn', 'news.openapi.http', { status: r.status, err: r.error || null });
    return [];
  }
  try {
    const j = JSON.parse(r.body);
    const items = Array.isArray(j?.items) ? j.items : [];
    const out = items.slice(0, limit).map(it => {
      const title = stripTags(it.title || '');
      // 원문 URL 우선. originallink 가 비면 link (네이버 캐시) 사용.
      const url = safeNewsUrl(it.originallink || it.link || '');
      if (!title || !url) return null;
      // pubDate 예: "Wed, 04 Jun 2026 09:30:00 +0900"
      let publishedAt = it.pubDate || '';
      try { if (publishedAt) publishedAt = new Date(publishedAt).toISOString(); } catch {}
      return {
        title,
        summary: stripTags(it.description || '').slice(0, 200),
        source: extractSourceFromUrl(it.originallink || it.link || ''),
        url,
        publishedAt,
        image: null,
      };
    }).filter(Boolean);
    if (out.length) {
      logLine('info', 'news.openapi.ok', { count: out.length, query: q });
      return out;
    }
  } catch (e) {
    logLine('warn', 'news.openapi.parse', { err: String(e) });
  }
  return [];
}

function safeNewsUrl(u) {
  if (typeof u !== 'string') return '';
  const s = u.trim();
  return /^https?:\/\//i.test(s) ? s : '';
}
function extractSourceFromUrl(u) {
  try {
    const host = new URL(u).hostname;
    // www. 제거 + 한국 주요 매체 매핑
    const h = host.replace(/^www\./, '').toLowerCase();
    const map = {
      'hankyung.com': '한국경제', 'mk.co.kr': '매일경제', 'mt.co.kr': '머니투데이',
      'sedaily.com': '서울경제', 'edaily.co.kr': '이데일리', 'chosun.com': '조선일보',
      'donga.com': '동아일보', 'joongang.co.kr': '중앙일보', 'yna.co.kr': '연합뉴스',
      'news1.kr': '뉴스1', 'newsis.com': '뉴시스', 'fnnews.com': '파이낸셜뉴스',
      'biz.heraldcorp.com': '헤럴드경제', 'heraldcorp.com': '헤럴드경제',
      'asiae.co.kr': '아시아경제', 'thebell.co.kr': '더벨',
    };
    if (map[h]) return map[h];
    // {sub}.{main}.co.kr 의 경우 main.co.kr 로 다시 시도
    const trimmed = h.replace(/^[^.]+\./, '');
    if (map[trimmed]) return map[trimmed];
    return h;
  } catch { return ''; }
}

// Google News RSS — 최종 폴백. 키 불필요, Render IP 차단 사례 없음.
// 응답: RSS 2.0 XML. <description> 안에 원문 매체 링크가 <a href="..."> 로 들어가 있음.
async function fetchGoogleNewsRss(query, limit) {
  const q = (query && query.trim()) || '코스피 OR 코스닥 OR 주식시황';
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=ko&gl=KR&ceid=KR:ko`;
  const r = await httpsGet(url, {
    headers: { 'Referer': 'https://news.google.com/', 'User-Agent': BROWSER_UA, 'Accept': 'application/rss+xml, application/xml, */*' },
    timeoutMs: 8000,
  });
  if (!r.ok) {
    logLine('warn', 'news.gnews.http', { status: r.status, err: r.error || null });
    return [];
  }
  try {
    const xml = r.body;
    const out = [];
    const itemRe = /<item>([\s\S]*?)<\/item>/g;
    let m;
    while ((m = itemRe.exec(xml)) && out.length < limit) {
      const inner = m[1];
      const titleMatch = inner.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/);
      const linkMatch = inner.match(/<link>([\s\S]*?)<\/link>/);
      const pubMatch = inner.match(/<pubDate>([^<]+)<\/pubDate>/);
      const srcMatch = inner.match(/<source[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/source>/);
      const descMatch = inner.match(/<description>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/description>/);
      const title = stripTags(titleMatch ? titleMatch[1] : '');
      const link = (linkMatch ? linkMatch[1] : '').trim();
      let originalUrl = '';
      if (descMatch) {
        const hrefMatch = descMatch[1].match(/<a\s+href="([^"]+)"/i);
        if (hrefMatch) originalUrl = hrefMatch[1].trim();
      }
      let publishedAt = '';
      if (pubMatch) {
        try { publishedAt = new Date(pubMatch[1].trim()).toISOString(); } catch {}
      }
      const finalUrl = safeNewsUrl(originalUrl) || safeNewsUrl(link);
      if (!title || !finalUrl) continue;
      out.push({
        title,
        summary: '',
        source: srcMatch ? stripTags(srcMatch[1]) : (extractSourceFromUrl(finalUrl) || 'Google News'),
        url: finalUrl,
        publishedAt,
        image: null,
      });
    }
    if (out.length) {
      logLine('info', 'news.gnews.ok', { count: out.length, query: q });
    }
    return out;
  } catch (e) {
    logLine('warn', 'news.gnews.parse', { err: String(e) });
    return [];
  }
}

// publishedAt 기준 desc 정렬 (파싱 실패 항목은 원본 순서 유지). 폴백 경로(HTML/RSS)
// 가 정렬을 보장하지 않을 수 있어 호출부에서 항상 한 번 통과시킨다.
function sortNewsByPublishedDesc(items) {
  if (!Array.isArray(items) || items.length < 2) return items;
  return items
    .map((it, idx) => {
      const t = it && it.publishedAt ? Date.parse(it.publishedAt) : NaN;
      return { it, idx, t: Number.isFinite(t) ? t : -Infinity };
    })
    .sort((a, b) => (b.t - a.t) || (a.idx - b.idx))
    .map(x => x.it);
}

async function fetchStockNews(limit, query) {
  // 네이버 검색 API 전용 — 사용자 명시 선호 (라운드 12-bis).
  // 키 있을 때는 OpenAPI 결과만 사용한다 (빈 응답이어도 다른 매체로 폴백하지 않음).
  // 다른 매체가 섞여 들어오는 걸 막기 위함.
  if (process.env.NAVER_CLIENT_ID && process.env.NAVER_CLIENT_SECRET) {
    const out = await fetchNaverOpenApiNews(query, limit);
    return sortNewsByPublishedDesc(Array.isArray(out) ? out : []);
  }

  // 키 미설정 시에만 폴백 체인 활성화.
  // 1차: api.stock.naver.com — stock.naver.com/news 페이지가 사용하는 정식 API.
  const candidates = [
    `https://api.stock.naver.com/news/main?pageSize=${limit}&page=1`,
    `https://api.stock.naver.com/news/homeNews?pageSize=${limit}&page=1`,
    `https://api.stock.naver.com/news?pageSize=${limit}&page=1`,
  ];
  for (const url of candidates) {
    const r = await httpsGet(url, { headers: { 'Referer': 'https://stock.naver.com/' }, timeoutMs: 8000 });
    if (!r.ok) {
      logLine('warn', 'news.http.stock', { url, status: r.status, err: r.error || null });
      continue;
    }
    try {
      const j = JSON.parse(r.body);
      const items = j?.newsList || j?.items || j?.result?.list || j?.news || j?.list || [];
      if (Array.isArray(items) && items.length) {
        const out = items.slice(0, limit).map(normalizeNewsItem).filter(Boolean);
        if (out.length) return sortNewsByPublishedDesc(out);
      }
    } catch (e) {
      logLine('warn', 'news.parse.stock', { url, err: String(e) });
    }
  }

  // 2차: m.stock.naver.com 모바일 뉴스 API
  const mUrl = `https://m.stock.naver.com/api/news/news/category/HOME?pageSize=${limit}`;
  const r2 = await httpsGet(mUrl, { headers: { 'Referer': 'https://m.stock.naver.com/' }, timeoutMs: 8000 });
  if (r2.ok) {
    try {
      const j = JSON.parse(r2.body);
      const items = j?.items || j?.newsList || j?.result || j?.news || [];
      if (Array.isArray(items) && items.length) {
        const out = items.slice(0, limit).map(normalizeNewsItem).filter(Boolean);
        if (out.length) return sortNewsByPublishedDesc(out);
      }
    } catch (e) {
      logLine('warn', 'news.parse.m', { err: String(e) });
    }
  }

  // 3차: EUC-KR HTML 폴백 (finance.naver.com)
  const r3 = await httpsGetBuffer('https://finance.naver.com/news/mainnews.naver', {
    headers: { 'Referer': 'https://finance.naver.com/' }, timeoutMs: 8000,
  });
  if (r3.ok) {
    try {
      const html = r3.body;
      const items = [];
      const itemRe = /<dt class="articleSubject">\s*<a href="([^"]+)"[^>]*>([^<]+)<\/a>[\s\S]*?<dd class="articleSummary">([\s\S]*?)<\/dd>/g;
      let m;
      while ((m = itemRe.exec(html)) && items.length < limit) {
        let url = m[1].trim();
        if (url.startsWith('/')) url = `https://finance.naver.com${url}`;
        const title = stripTags(m[2]);
        const inner = m[3];
        const wdateMatch = inner.match(/<span class="wdate">([^<]+)<\/span>/);
        const pressMatch = inner.match(/<span class="press">([^<]+)<\/span>/);
        const summary = stripTags(inner).slice(0, 200);
        items.push({
          title,
          summary,
          source: pressMatch ? stripTags(pressMatch[1]) : '네이버 금융',
          url,
          publishedAt: wdateMatch ? stripTags(wdateMatch[1]) : '',
          image: null,
        });
      }
      if (items.length) return sortNewsByPublishedDesc(items);
    } catch (e) {
      logLine('warn', 'news.parse.html', { err: String(e) });
    }
  }

  // 4차 (최종): Google News RSS — 키 불필요, 매우 안정적인 폴백.
  // 1-3차가 모두 빈 응답이거나 차단되는 환경(Render 등)에서도 동작.
  const gout = await fetchGoogleNewsRss(query, limit);
  if (gout && gout.length) return sortNewsByPublishedDesc(gout);

  return [];
}

// ---------- 주식 하위 메뉴 (주도주 · 주도섹터 · 시장종합 · 증시지도 · 수급 · 뉴스) ----------
// 파서와 집계는 marketData.js 에 있다. 여기서는 http 헬퍼를 넘겨 주고 라우팅만 한다.
const { createMarketService, mapLimit } = require('./marketData');
const marketService = createMarketService({
  httpsGet,
  httpsGetBuffer,
  fetchYahoo,
  getYahooSession,
  logLine,
  browserUA: BROWSER_UA,
  awaitRefresh: IS_SERVERLESS,
  // 국장/미장 뉴스를 나눠 보여야 하므로 검색어가 반영되는 경로를 먼저 쓴다.
  //   네이버 검색 API 키가 있으면 그것(fetchStockNews 가 키 있을 때 검색어를 쓴다),
  //   없으면 Google 뉴스 RSS 검색 → 그래도 비면 네이버 금융 주요뉴스.
  fetchNews: async (query, limit) => {
    const hasKey = !!(process.env.NAVER_CLIENT_ID && process.env.NAVER_CLIENT_SECRET);
    if (hasKey) {
      const out = await fetchStockNews(limit, query);
      if (out.length) return out;
    }
    const g = await fetchGoogleNewsRss(query, limit);
    if (g && g.length) return sortNewsByPublishedDesc(g);
    return hasKey ? [] : fetchStockNews(limit, query);   // 키가 있으면 방금 실패한 것과 같은 요청이다
  },
});

async function handleMarket(req, res, urlPath) {
  if (req.method !== 'GET') return reply(res, 405, { ok: false, error: 'GET only' });
  const ip = clientIp(req);
  if (rateLimited('market', ip, 90)) return replyRateLimited(res);
  const url = new URL(req.url, 'http://x');
  const mkt = url.searchParams.get('mkt') === 'us' ? 'us' : 'kr';
  // 새로고침(force)은 원본을 다시 긁으므로 따로 더 빡빡하게 막는다.
  const force = url.searchParams.get('force') === '1' && !rateLimited('market-force', ip, 6);
  const sort = url.searchParams.get('sort') === 'value' ? 'value' : 'change';
  const name = urlPath.slice('/api/market/'.length);
  let data;
  try {
    if (name === 'status') data = { ok: true, ...marketService.status() };
    else if (name === 'leaders') data = await marketService.leaders(mkt, force);
    else if (name === 'sectors') data = await marketService.sectors(mkt, sort, force);
    else if (name === 'overview') data = await marketService.overview(mkt);
    else if (name === 'map') data = await marketService.map(mkt, force);
    else if (name === 'flows') data = await marketService.flows(mkt, force);
    else if (name === 'news') data = await marketService.news(mkt);
    else return reply(res, 404, { ok: false, error: 'unknown market endpoint' });
  } catch (e) {
    logLine('error', 'market.fail', { name, mkt, err: String(e) });
    return reply(res, 500, { ok: false, error: 'internal error' });
  }
  if (!data || !data.ok) {
    logLine('warn', 'market.empty', { name, mkt, err: data && data.error });
    return reply(res, 200, { ok: false, error: (data && data.error) || 'no data', mkt, status: marketService.status() });
  }
  reply(res, 200, { ...data, mkt, status: marketService.status(), ts: nowKST() });
}

async function handleStockNews(req, res) {
  res.setHeader('Cache-Control', 'no-store');   // 성공 응답만 reply 의 cdnTtlMs 가 덮어쓴다
  if (req.method !== 'GET') return reply(res, 405, { ok: false, error: 'GET only' });
  // 캐시 키가 `__news:{q}` — 검색과 같은 우회 경로다.
  if (rateLimited('stock-news', clientIp(req), 40)) return replyRateLimited(res);
  const url = new URL(req.url, 'http://x');
  let limit = parseInt(url.searchParams.get('limit') || '10', 10);
  if (!Number.isFinite(limit) || limit < 1) limit = 10;
  if (limit > 30) limit = 30;
  const query = (url.searchParams.get('q') || '').trim().slice(0, 80);
  const cacheKey = query ? `__news:${query.toLowerCase()}` : '__news';
  const { entry, stale } = getStockCacheEntry(cacheKey, STOCK_TAB_TTL.news);
  // 캐시에는 limit 상한만큼 담고 응답에서 자른다 — 먼저 온 요청의 건수가 남에게 넘어가지 않게.
  const cut = (p) => ({ ...p, news: p.news.slice(0, limit) });
  if (entry && !stale) {
    return reply(res, 200, { ok: true, ...cut(entry.payload), cached: true }, STOCK_TAB_TTL.news);
  }
  const news = await fetchStockNews(30, query);
  const payload = { news, query, ts: nowKST() };
  if (news.length) {
    writeStockCacheKey(cacheKey, payload);
    logLine('info', 'news.ok', { count: news.length, query });
  } else {
    logLine('warn', 'news.fail', { query });
    if (entry) return reply(res, 200, { ok: true, ...cut(entry.payload), cached: true, stale: true });
  }
  reply(res, 200, { ok: true, ...cut(payload) }, news.length ? STOCK_TAB_TTL.news : 0);
}


const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'text/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg':  'image/svg+xml',
  '.png':  'image/png',
  '.pdf':  'application/pdf',
  '.woff2':'font/woff2',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.ico':  'image/x-icon',
};

// ============================================================================
// DART OpenAPI — 국민연금 매수/매도 표
// ----------------------------------------------------------------------------
// goinsider.kr 와 동일한 원리: 전자공시시스템의 "주식등의 대량보유상황보고서
// (D001)" 를 검색해 제출자(flr_nm)가 국민연금공단인 것만 추려, 각 건마다
// majorstock API 로 변동수량·변동비율을 보강한다. DART_API_KEY 가 없으면
// 비활성 상태로 503 응답. 키는 process.env 에서만 읽고 로그·응답에 노출 X.
// ----------------------------------------------------------------------------

const PENSION_FLR_NAME = '국민연금공단';
const STOCK_TAB_TTL_PENSION = 24 * 60 * 60 * 1000; // 24h

function dartConfigured() {
  // DART 인증키는 40자 영숫자. 너무 엄격한 길이 검증으로 정상 키가 false 처리되는 걸 방지.
  const k = (process.env.DART_API_KEY || '').trim();
  return Boolean(k && k.length >= 20);
}
function dartKey() { return (process.env.DART_API_KEY || '').trim(); }

// DART status 코드 → 한국어 사유 (응답 메시지 보강용)
const DART_STATUS_MSG = {
  '000': '정상',
  '010': '등록되지 않은 인증키 (발급 직후라면 1-2시간 대기 후 재시도)',
  '011': '사용할 수 없는 인증키',
  '012': '접근할 수 없는 IP',
  '013': '조회된 데이터가 없음 (최근 기간 내 국민연금 대량보유 보고 0건)',
  '020': '요청 제한 초과 (일일 1만 호출)',
  '021': '조회 가능한 회사 개수 초과',
  '100': '부적절한 파라미터',
  '101': '부적절한 접근',
  '800': 'DART 점검 시간',
};
function dartStatusMessage(code) {
  return DART_STATUS_MSG[String(code || '')] || `알 수 없는 코드 (${code})`;
}

function dartListUrl({ bgnDe, endDe, pageNo, pageCount = 100 }) {
  const key = dartKey();
  return `https://opendart.fss.or.kr/api/list.json?crtfc_key=${key}&bgn_de=${bgnDe}&end_de=${endDe}&pblntf_detail_ty=D001&page_count=${pageCount}&page_no=${pageNo}`;
}
function dartMajorStockUrl(corpCode) {
  return `https://opendart.fss.or.kr/api/majorstock.json?crtfc_key=${dartKey()}&corp_code=${encodeURIComponent(corpCode)}`;
}
function dartReportUrl(rceptNo) {
  return `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${encodeURIComponent(rceptNo)}`;
}
function ymdFromKST(daysAgo = 0) {
  const d = new Date(Date.now() - daysAgo * 86400_000);
  const k = d.toLocaleString('sv', { timeZone: 'Asia/Seoul' }).slice(0, 10);
  return k.replace(/-/g, '');
}
function parseDartDate(s) {
  if (!s || s.length !== 8) return '';
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
}
function parseDartSignedNumber(s) {
  if (s == null) return null;
  const t = String(s).replace(/,/g, '').trim();
  if (!t || t === '-') return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

const DART_LIST_MAX_PAGES = 30;   // 3,000건. 대량보유보고는 하루 평균 ~30건이라 90일치 정도

async function fetchDartList(daysBack) {
  const bgnDe = ymdFromKST(daysBack);
  const endDe = ymdFromKST(0);
  // partial: 일부 페이지를 못 읽었거나 상한에서 잘렸다 → 하루 캐시하지 않는다.
  const meta = { lastStatus: null, lastMessage: '', httpStatus: null, dateRange: { bgnDe, endDe }, partial: false, truncated: false };
  const readPage = async (page) => {
    const r = await httpsGet(dartListUrl({ bgnDe, endDe, pageNo: page }), { timeoutMs: 8000 });
    meta.httpStatus = r.status;
    if (!r.ok) {
      logLine('warn', 'dart.list.http', { page, status: r.status, err: r.error || null });
      meta.lastMessage = `HTTP ${r.status}`;
      meta.partial = true;
      return null;
    }
    try {
      const j = JSON.parse(r.body);
      meta.lastStatus = j.status || '000';
      meta.lastMessage = j.message || dartStatusMessage(meta.lastStatus);
      if (j.status && j.status !== '000') {
        logLine('warn', 'dart.list.status', { page, status: j.status, message: j.message || '' });
        if (j.status !== '013') meta.partial = true;   // 013 = 조회 결과 없음
        return null;
      }
      return { list: Array.isArray(j.list) ? j.list : [], totalPage: Number(j.total_page) || 1 };
    } catch (e) {
      logLine('warn', 'dart.list.parse', { page, err: String(e) });
      meta.lastMessage = '응답 파싱 실패';
      meta.partial = true;
      return null;
    }
  };
  const first = await readPage(1);
  if (!first) return { list: [], meta };
  const lastPage = Math.min(first.totalPage, DART_LIST_MAX_PAGES);
  if (first.totalPage > lastPage) meta.truncated = true;
  const rest = await mapLimit(Array.from({ length: lastPage - 1 }, (_, i) => i + 2), 5,
    // 한도 초과(020)처럼 한 번 막히면 남은 페이지도 막히므로 더 부르지 않는다.
    async (page) => (meta.partial ? null : readPage(page)));
  return { list: [first, ...rest].flatMap(p => (p ? p.list : [])), meta };
}

// 실패는 null, 보고가 없으면 [].
async function fetchDartMajorStockByCorp(corpCode) {
  const r = await httpsGet(dartMajorStockUrl(corpCode), { timeoutMs: 8000 });
  if (!r.ok) {
    logLine('warn', 'dart.major.http', { corpCode, status: r.status });
    return null;
  }
  try {
    const j = JSON.parse(r.body);
    if (j.status && j.status !== '000') {
      if (j.status === '013') return [];
      logLine('warn', 'dart.major.status', { corpCode, status: j.status });
      return null;
    }
    return Array.isArray(j.list) ? j.list : [];
  } catch (e) {
    logLine('warn', 'dart.major.parse', { corpCode, err: String(e) });
    return null;
  }
}

function inferPensionEventType(reportNm, qtyDelta, rateDelta) {
  // 보고 사유 + 변동량으로 매수/매도/신규 구분.
  const nm = String(reportNm || '');
  if (/신규/.test(nm)) return 'new';
  if (qtyDelta != null) return qtyDelta > 0 ? 'buy' : qtyDelta < 0 ? 'sell' : 'hold';
  if (rateDelta != null) return rateDelta > 0 ? 'buy' : rateDelta < 0 ? 'sell' : 'hold';
  return 'unknown';
}

async function fetchPensionFlows(daysBack) {
  if (!dartConfigured()) {
    return { ok: false, reason: 'DART_API_KEY 미설정' };
  }
  const { list, meta: dartMeta } = await fetchDartList(daysBack);
  // 제출자 = 국민연금공단 인 것만 필터.
  const pensionReports = list.filter(it => String(it.flr_nm || '').includes(PENSION_FLR_NAME));
  if (!pensionReports.length) {
    return { ok: true, rows: [], totalReports: list.length, daysBack, dartMeta };
  }
  // 같은 발행회사(corp_code) 의 majorstock 응답을 한 번씩만 받아 캐시(이번 호출 한정).
  const corpCodes = [...new Set(pensionReports.map(r => r.corp_code).filter(Boolean))];
  const corpLists = await mapLimit(corpCodes, 5, fetchDartMajorStockByCorp);
  if (corpLists.some(l => !l)) dartMeta.partial = true;
  const corpCache = new Map(corpCodes.map((c, i) => [c, corpLists[i] || []]));
  const rows = [];
  for (const r of pensionReports) {
    const corpCode = r.corp_code;
    if (!corpCode) continue;
    const majorList = corpCache.get(corpCode);
    // rcept_no 매칭으로 정확한 한 보고를 찾기.
    const match = majorList.find(m => m.rcept_no === r.rcept_no)
      || majorList.find(m => String(m.repror || '').includes(PENSION_FLR_NAME)
          && m.rcept_dt === r.rcept_dt)
      || null;
    const qty = match ? parseDartSignedNumber(match.stkqy) : null;
    const qtyDelta = match ? parseDartSignedNumber(match.stkqy_irds) : null;
    const rate = match ? parseDartSignedNumber(match.stkrt) : null;
    const rateDelta = match ? parseDartSignedNumber(match.stkrt_irds) : null;
    const type = inferPensionEventType(r.report_nm, qtyDelta, rateDelta);
    rows.push({
      rceptNo: r.rcept_no,
      rceptDt: parseDartDate(r.rcept_dt),
      corpName: r.corp_name || '',
      stockCode: r.stock_code || '',
      reportNm: r.report_nm || '',
      type,
      holdingQty: qty,
      changeQty: qtyDelta,
      holdingRate: rate,
      changeRate: rateDelta,
      reportResn: match?.report_resn || '',
      dartUrl: dartReportUrl(r.rcept_no),
    });
  }
  // 최신 보고 우선.
  rows.sort((a, b) => (b.rceptDt || '').localeCompare(a.rceptDt || ''));

  // 종목별 최신 보유 정보 → 도넛 차트용 holdings 배열.
  // 같은 corpName 의 여러 보고가 있으면 가장 최근 rceptDt 의 값을 채택.
  // holdingQty / holdingRate 가 둘 다 없는 종목은 제외.
  const byCorp = new Map();
  for (const r of rows) {
    if (!r.corpName) continue;
    const key = r.corpName;
    const prev = byCorp.get(key);
    const isNewer = !prev || (r.rceptDt || '').localeCompare(prev.rceptDt || '') > 0;
    if (isNewer && (r.holdingQty != null || r.holdingRate != null)) {
      byCorp.set(key, {
        corpName: r.corpName,
        stockCode: r.stockCode,
        holdingQty: r.holdingQty,
        holdingRate: r.holdingRate,
        rceptDt: r.rceptDt,
      });
    }
  }
  const holdings = Array.from(byCorp.values())
    .sort((a, b) => (b.holdingRate || 0) - (a.holdingRate || 0));

  return { ok: true, rows, holdings, totalReports: list.length, daysBack, dartMeta };
}

// ----------------------------------------------------------------------------
// 폴백 소스: goinsider.kr/entity/national-pension
// DART 가 비활성/인증대기/IP차단/빈 응답인 경우 자동으로 사용.
// 페이지가 SSR HTML 이라 별도 API 키 불필요. 표는 8 컬럼 <tr> 구조:
//   [순번 | 종목명+코드+시장 | 보유금액 | 비중 | 변동 | 지분율 | 보고유형 | 보고일]
// ----------------------------------------------------------------------------

const GOINSIDER_URL = 'https://goinsider.kr/entity/national-pension/?tab=timeline&timeline_limit=200';

function stripHtmlTags(s) {
  return String(s || '').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
}

// "▲ +1.3M주" / "▼ -59.9M" / "1,234,567주" 등의 변동 텍스트를 부호 + 수량으로 분리.
function parseGoinsiderDelta(text) {
  const t = String(text || '').trim();
  if (!t) return { sign: 0, qty: null, raw: '' };
  const up = /▲|\+/.test(t);
  const down = /▼|\-/.test(t);
  // 숫자 + 단위 (K/M/B/만/억/조). 한국식 우선.
  const m = t.replace(/[▲▼\s주]/g, '').match(/^([+\-]?[\d,.]+)([KMB만억조]?)/i);
  if (!m) return { sign: up ? 1 : down ? -1 : 0, qty: null, raw: t };
  let n = parseFloat(m[1].replace(/,/g, ''));
  if (!Number.isFinite(n)) return { sign: up ? 1 : down ? -1 : 0, qty: null, raw: t };
  const unit = m[2] || '';
  const mult = ({
    'K': 1e3, 'M': 1e6, 'B': 1e9,
    '만': 1e4, '억': 1e8, '조': 1e12,
  })[unit] || 1;
  n = Math.abs(n) * mult;
  const sign = up ? 1 : down ? -1 : (m[1].startsWith('-') ? -1 : 1);
  return { sign, qty: sign * n, raw: t };
}

function parseGoinsiderPercent(text) {
  const m = String(text || '').replace(/,/g, '').match(/[+\-]?\d+(?:\.\d+)?/);
  return m ? parseFloat(m[0]) : null;
}

// "삼성전자 005930 KOSPI" → { corpName, stockCode, market }.
// goinsider 의 <a> 텍스트는 공백 분리. 6자리 숫자가 종목코드, 마지막 토큰이 시장.
function parseGoinsiderName(text) {
  const t = String(text || '').trim();
  const codeM = t.match(/\b(\d{6})\b/);
  const stockCode = codeM ? codeM[1] : '';
  let market = '';
  const marketM = t.match(/\b(KOSPI|KOSDAQ|KONEX)\b/i);
  if (marketM) market = marketM[1].toUpperCase();
  const corpName = t
    .replace(stockCode, '')
    .replace(/\b(KOSPI|KOSDAQ|KONEX)\b/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  return { corpName, stockCode, market };
}

async function fetchGoinsiderPension(daysBack) {
  const r = await httpsGetBuffer(GOINSIDER_URL, {
    headers: {
      'User-Agent': BROWSER_UA,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
    },
    timeoutMs: 10_000,
  });
  if (!r.ok) {
    logLine('warn', 'goinsider.http', { status: r.status, err: r.error || null });
    return { ok: false, reason: `goinsider HTTP ${r.status}`, rows: [], debug: { httpStatus: r.status, err: r.error || null } };
  }
  const html = r.body;

  // 진단 — 응답 구조 추적용. Cloudflare challenge 가 떴는지 등.
  const debug = {
    bodyLength: html.length,
    trCount: (html.match(/<tr\b/g) || []).length,
    tableCount: (html.match(/<table\b/g) || []).length,
    code6Count: (html.match(/\b\d{6}\b/g) || []).length,
    hasCloudflare: /cloudflare|Just a moment|cf-browser-verification/i.test(html),
    snippet: html.slice(0, 300).replace(/\s+/g, ' '),
  };

  // <tr> 들 중 6자리 종목코드가 들어있는 것만 후보로 잡는다.
  const rows = [];
  const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/g;
  let m;
  while ((m = trRe.exec(html)) !== null) {
    const inner = m[1];
    if (!/\b\d{6}\b/.test(inner)) continue;
    const tdRe = /<td\b[^>]*>([\s\S]*?)<\/td>/g;
    const cells = [];
    let mm;
    while ((mm = tdRe.exec(inner)) !== null) cells.push(stripHtmlTags(mm[1]));
    if (cells.length < 7) continue;
    // 표가 [순번, 종목명, 보유금액, 비중, 변동, 지분율, 보고유형, 보고일] 8칸 기준.
    // 다만 페이지 마크업이 살짝 바뀔 수 있어 마지막 칸을 날짜로 가정.
    const lastCell = cells[cells.length - 1] || '';
    const dateM = lastCell.match(/(\d{4})[-./](\d{2})[-./](\d{2})/);
    const rceptDt = dateM ? `${dateM[1]}-${dateM[2]}-${dateM[3]}` : '';
    if (!rceptDt) continue;
    const reportNm = cells[cells.length - 2] || '';
    const holdingPctRaw = cells[cells.length - 3];
    const changeRaw = cells[cells.length - 4];
    const nameCell = cells.find(c => /\b\d{6}\b/.test(c)) || cells[1] || '';
    const { corpName, stockCode, market } = parseGoinsiderName(nameCell);
    if (!corpName || !stockCode) continue;
    const { sign, qty } = parseGoinsiderDelta(changeRaw);
    const holdingRate = parseGoinsiderPercent(holdingPctRaw);
    const type = /신규/.test(reportNm) ? 'new'
      : sign > 0 ? 'buy'
      : sign < 0 ? 'sell'
      : 'hold';
    rows.push({
      rceptNo: '',
      rceptDt,
      corpName,
      stockCode,
      market,
      reportNm,
      type,
      holdingQty: null,
      changeQty: qty,
      holdingRate,
      changeRate: null,
      reportResn: '',
      dartUrl: '', // goinsider 행에는 개별 rcept_no 가 없어서 미연결.
    });
  }
  // 날짜 필터.
  const cutoff = new Date(Date.now() - daysBack * 86400_000).toISOString().slice(0, 10);
  const filtered = rows.filter(r => (r.rceptDt || '') >= cutoff);
  filtered.sort((a, b) => (b.rceptDt || '').localeCompare(a.rceptDt || ''));
  // holdings: 종목별 최신 지분율로 도넛 채우기.
  const byCorp = new Map();
  for (const r of filtered) {
    if (!r.corpName || r.holdingRate == null) continue;
    const prev = byCorp.get(r.corpName);
    if (!prev || (r.rceptDt || '').localeCompare(prev.rceptDt || '') > 0) {
      byCorp.set(r.corpName, {
        corpName: r.corpName,
        stockCode: r.stockCode,
        holdingQty: null,
        holdingRate: r.holdingRate,
        rceptDt: r.rceptDt,
      });
    }
  }
  const holdings = Array.from(byCorp.values()).sort((a, b) => (b.holdingRate || 0) - (a.holdingRate || 0));
  debug.matchedRows = rows.length;
  debug.filteredRows = filtered.length;
  return { ok: true, rows: filtered, holdings, totalReports: filtered.length, debug };
}

async function handlePensionFlows(req, res) {
  res.setHeader('Cache-Control', 'no-store');   // 성공 응답만 reply 의 cdnTtlMs 가 덮어쓴다
  if (req.method !== 'GET') return reply(res, 405, { ok: false, error: 'GET only' });
  const url = new URL(req.url, 'http://x');
  let daysBack = parseInt(url.searchParams.get('days') || '30', 10);
  if (!Number.isFinite(daysBack) || daysBack < 1) daysBack = 30;
  if (daysBack > 180) daysBack = 180;

  // 🔴 **화이트리스트로 좁힌다.** 예전에는 임의 문자열이 그대로 통과했고, 그러면
  //    `!== 'goinsider'` 와 `!== 'dart'` 둘 다 참이라 **DART 파이프라인과 goinsider 폴백이
  //    매번 함께 돌았다.** 게다가 그 값이 캐시 키에 들어가서 `?source=a1`, `?source=a2` …
  //    로 24시간 캐시를 100% 우회할 수 있었다 — 운영자의 `DART_API_KEY` 일일 1만 호출
  //    한도를 태우면 연기금 기능이 자정까지 죽는다.
  //    바로 옆 `handleKrxPensionTrading`·`handleKrxInvestorFlows` 는 이미 화이트리스트를 쓴다.
  const PENSION_SOURCES = ['auto', 'dart', 'goinsider'];
  const rawSource = url.searchParams.get('source') || 'auto';
  const sourceParam = PENSION_SOURCES.includes(rawSource) ? rawSource : 'auto';

  // 회사마다 majorstock 을 1회씩 부르는 무거운 경로다.
  if (rateLimited('pension-flows', clientIp(req), 30)) return replyRateLimited(res);

  const cacheKey = `__pension:${daysBack}:${sourceParam}`;
  const { entry, stale } = getStockCacheEntry(cacheKey, STOCK_TAB_TTL_PENSION);
  // 일부가 빠진 결과는 10분만 쓴다. 아예 안 담으면 한도 초과 때 요청마다 DART 를 다시 두드린다.
  const isPartial = (p) => !!(p.dartMeta && p.dartMeta.partial);
  if (entry && !stale && !(isPartial(entry.payload) && Date.now() - entry._ts > 10 * 60_000)) {
    return reply(res, 200, { ok: true, ...entry.payload, cached: true },
      entry.payload.rows.length && !isPartial(entry.payload) ? STOCK_TAB_TTL_PENSION : 0);
  }

  let payload = null;
  let usedSource = null;
  // 진단 — 두 소스 모두 실패했을 때 사용자에게 정확히 어디서 실패했는지 보여주기 위함.
  const sourceTrace = { dart: null, goinsider: null };

  // 1) DART 시도 — 키 있고 source≠goinsider 일 때.
  if (sourceParam !== 'goinsider' && dartConfigured()) {
    const dartResult = await fetchPensionFlows(daysBack);
    sourceTrace.dart = {
      tried: true,
      ok: !!dartResult.ok,
      rows: dartResult.rows?.length || 0,
      totalReports: dartResult.totalReports || 0,
      status: dartResult.dartMeta?.lastStatus || null,
      message: dartResult.dartMeta?.lastMessage || dartResult.reason || '',
    };
    if (dartResult.ok && (dartResult.rows.length || dartResult.totalReports > 0)) {
      usedSource = 'dart';
      payload = {
        rows: dartResult.rows,
        holdings: dartResult.holdings || [],
        totalReports: dartResult.totalReports,
        daysBack,
        source: 'dart',
        dartMeta: dartResult.dartMeta || null,
        ts: nowKST(),
      };
    } else {
      logLine('info', 'pension.dart-fallback', {
        reason: dartResult.reason || 'empty',
        dartStatus: dartResult.dartMeta?.lastStatus || null,
      });
    }
  } else if (!dartConfigured()) {
    sourceTrace.dart = { tried: false, reason: 'DART_API_KEY 미설정' };
  }

  // 2) DART 실패/빈 결과/키 없음 → goinsider 폴백.
  if (!payload && sourceParam !== 'dart') {
    const giResult = await fetchGoinsiderPension(daysBack);
    sourceTrace.goinsider = {
      tried: true,
      ok: !!giResult.ok,
      rows: giResult.rows?.length || 0,
      reason: giResult.reason || (giResult.rows?.length ? 'ok' : 'no-rows-after-filter'),
      debug: giResult.debug || null,
    };
    if (giResult.ok && giResult.rows.length) {
      usedSource = 'goinsider';
      payload = {
        rows: giResult.rows,
        holdings: giResult.holdings || [],
        totalReports: giResult.totalReports,
        daysBack,
        source: 'goinsider',
        sourceUrl: 'https://goinsider.kr/entity/national-pension',
        ts: nowKST(),
      };
    } else {
      logLine('warn', 'pension.goinsider.empty', {
        reason: giResult.reason || 'no-rows',
        debug: giResult.debug || null,
      });
    }
  }

  if (!payload) {
    if (entry) return reply(res, 200, { ok: true, ...entry.payload, cached: true, stale: true });
    // 양쪽 다 실패 — 진단 정보를 사용자에게 보여주기 위해 sourceTrace 포함.
    return reply(res, 200, {
      ok: false,
      error: '국민연금 데이터를 가져오지 못했습니다.',
      sourceTrace,
      rows: [], holdings: [], source: null, daysBack,
    });
  }

  writeStockCacheKey(cacheKey, payload);
  logLine('info', 'pension.ok', { source: usedSource, count: payload.rows.length });
  reply(res, 200, { ok: true, ...payload }, payload.rows.length && !isPartial(payload) ? STOCK_TAB_TTL_PENSION : 0);
}

// ============================================================================
// Hyperliquid — 삼성·SK하이닉스 야간선물 (HIP-3 RWA perp)
// ----------------------------------------------------------------------------
// app.hyperliquid.xyz/trade/xyz:SAMSUNG, :SKHYNIX 의 mark price 를 받아온다.
// HIP-3 빌더 DEX 형식: { type:'metaAndAssetCtxs', dex:'xyz' }.
// 메인 DEX 에도 있을 수 있어 둘 다 시도. universe[i].name 매칭 후 ctxs[i] 가격.
// 키 불필요. TTL 30초.
// ----------------------------------------------------------------------------

const HYPERLIQUID_API = 'https://api.hyperliquid.xyz/info';
const HYPERLIQUID_TTL = 30_000;
const HYPERLIQUID_BUILDER = 'xyz';
const USDKRW_FX_TTL = 60_000;

// USDKRW 환율 — autoPoll 또는 /api/quotes 가 캐시에 채워둔 값을 우선.
// 60초 이내면 그대로 쓰고, 오래됐으면 KRW=X 만 즉시 fetch.
async function getUsdKrwRate() {
  const entry = readJSON(QUOTE_CACHE_FILE, { updatedAt: '', quotes: {} }).quotes['USDKRW'];
  const fresh = entry && entry.ts && (Date.now() - new Date(entry.ts).getTime() < USDKRW_FX_TTL);
  if (fresh && Number.isFinite(Number(entry.rate))) return Number(entry.rate);
  try {
    const yh = await fetchYahoo(['KRW=X']);
    const v = yh['KRW=X'];
    if (v && Number.isFinite(Number(v.price))) {
      const cache = readJSON(QUOTE_CACHE_FILE, { updatedAt: '', quotes: {} });   // 기다리는 동안 저장된 것을 지키려고 쓰기 직전에 읽는다
      cache.quotes['USDKRW'] = {
        rate: v.price,
        previousClose: v.previousClose,
        changePct: v.previousClose ? ((v.price - v.previousClose) / v.previousClose) * 100 : null,
        ts: v.ts,
        source: 'yahoo',
      };
      cache.updatedAt = nowKST();
      pruneQuoteCache(cache);
      writeJSON(QUOTE_CACHE_FILE, cache, { compact: true });
      return Number(v.price);
    }
  } catch (e) {
    logLine('warn', 'fx.usdkrw.fail', { err: String(e && e.message || e) });
  }
  return entry && Number.isFinite(Number(entry.rate)) ? Number(entry.rate) : null;
}
// URL 슬러그(사용자 페이지) ≠ universe asset 이름 (Hyperliquid 내부).
// 라운드 12-tri 확정: SAMSUNG → SMSN (Samsung ADR 티커), SKHYNIX → SKHX.
// app.hyperliquid.xyz 가 URL 에는 친숙한 별칭을 쓰지만 실제 perp 이름은 ADR 티커.
const HYPERLIQUID_ASSETS = [
  { key: 'SAMSUNG', universeName: 'xyz:SMSN', urlSlug: 'xyz:SAMSUNG', label: '삼성전자',  unit: 'USD' },
  { key: 'SKHYNIX', universeName: 'xyz:SKHX', urlSlug: 'xyz:SKHYNIX', label: 'SK하이닉스', unit: 'USD' },
];

async function fetchHyperliquidPerp() {
  const aggregated = {};
  const diagnostics = { triedDexs: [], errors: [] };

  // 1) HIP-3 'xyz' builder DEX 의 metaAndAssetCtxs — 라운드 12-tri 의 검증된 정답.
  const body = { type: 'metaAndAssetCtxs', dex: HYPERLIQUID_BUILDER };
  diagnostics.triedDexs.push(HYPERLIQUID_BUILDER);
  const r = await httpsPostJson(HYPERLIQUID_API, body, {
    headers: { 'Referer': 'https://app.hyperliquid.xyz/' },
    timeoutMs: 8000,
  });
  if (!r.ok) {
    logLine('warn', 'hl.http', { dex: HYPERLIQUID_BUILDER, status: r.status, err: r.error || null });
    diagnostics.errors.push({ dex: HYPERLIQUID_BUILDER, status: r.status });
    return { symbols: aggregated, diagnostics };
  }
  try {
    const j = JSON.parse(r.body);
    if (!Array.isArray(j) || j.length < 2) {
      diagnostics.errors.push({ dex: HYPERLIQUID_BUILDER, err: 'unexpected response shape' });
      return { symbols: aggregated, diagnostics };
    }
    const universe = Array.isArray(j[0]?.universe) ? j[0].universe : [];
    const ctxs = Array.isArray(j[1]) ? j[1] : [];
    diagnostics.universeSize = universe.length;
    for (const asset of HYPERLIQUID_ASSETS) {
      // exact match on universeName (예: 'xyz:SMSN').
      const idx = universe.findIndex(u => String(u?.name || '') === asset.universeName);
      if (idx < 0 || !ctxs[idx]) {
        diagnostics.errors.push({ key: asset.key, universeName: asset.universeName, err: 'not-found-in-universe' });
        continue;
      }
      const c = ctxs[idx];
      const markPx = Number(c.markPx);
      const prevDayPx = Number(c.prevDayPx);
      aggregated[asset.key] = {
        markPx: Number.isFinite(markPx) ? markPx : null,
        oraclePx: c.oraclePx != null ? Number(c.oraclePx) : null,
        prevDayPx: Number.isFinite(prevDayPx) ? prevDayPx : null,
        midPx: c.midPx != null ? Number(c.midPx) : null,
        funding: c.funding != null ? Number(c.funding) : null,
        openInterest: c.openInterest != null ? Number(c.openInterest) : null,
        dayNtlVlm: c.dayNtlVlm != null ? Number(c.dayNtlVlm) : null,
        universeName: asset.universeName,
        unit: asset.unit,
        dex: HYPERLIQUID_BUILDER,
      };
    }
  } catch (e) {
    logLine('warn', 'hl.parse', { dex: HYPERLIQUID_BUILDER, err: String(e) });
    diagnostics.errors.push({ dex: HYPERLIQUID_BUILDER, parseErr: String(e) });
  }
  return { symbols: aggregated, diagnostics };
}

async function handleNightFutures(req, res) {
  res.setHeader('Cache-Control', 'no-store');   // 성공 응답만 reply 의 cdnTtlMs 가 덮어쓴다
  if (req.method !== 'GET') return reply(res, 405, { ok: false, error: 'GET only' });
  const cacheKey = '__hl_night';
  const { entry, stale } = getStockCacheEntry(cacheKey, HYPERLIQUID_TTL);
  if (entry && !stale) {
    return reply(res, 200, { ok: true, ...entry.payload, cached: true }, HYPERLIQUID_TTL);
  }
  // Hyperliquid 가격 + USDKRW 환율 병렬 호출. 환율은 KRW 메인 표시용.
  const [result, usdKrwRate] = await Promise.all([
    fetchHyperliquidPerp(),
    getUsdKrwRate(),
  ]);
  const symbols = result.symbols || {};
  const sources = {};
  const labels = {};
  const units = {};
  for (const a of HYPERLIQUID_ASSETS) {
    sources[a.key] = `https://app.hyperliquid.xyz/trade/${a.urlSlug}`;
    labels[a.key] = a.label;
    units[a.key] = a.unit;
  }
  const payload = {
    symbols, sources, labels, units,
    usdKrwRate,
    diagnostics: result.diagnostics || null,
    ts: nowKST(),
  };
  if (Object.keys(symbols).length) {
    writeStockCacheKey(cacheKey, payload);
    logLine('info', 'hl.ok', { found: Object.keys(symbols), dexs: Object.values(symbols).map(s => s.dex) });
  } else {
    logLine('warn', 'hl.empty', { triedDexs: result.diagnostics?.triedDexs || [] });
    if (entry) return reply(res, 200, { ok: true, ...entry.payload, cached: true, stale: true });
  }
  reply(res, 200, { ok: true, ...payload }, Object.keys(symbols).length ? HYPERLIQUID_TTL : 0);
}

// ============ 암호화폐 심리지표 — 공포·탐욕 지수 + 김치프리미엄 ============
// 공포·탐욕: alternative.me (무료, 키 불필요). 김치프리미엄: Upbit KRW-BTC 대비
// 글로벌 BTC(USD)×USDKRW. 글로벌은 Binance 우선, 실패 시 Yahoo BTC-USD 폴백.
const CRYPTO_INDICATORS_TTL = 180_000; // 3분

async function fetchFearGreed() {
  const r = await httpsGet('https://api.alternative.me/fng/?limit=1', { timeoutMs: 8000 });
  if (!r.ok) { logLine('warn', 'fng.http', { status: r.status }); return null; }
  try {
    const j = JSON.parse(r.body);
    const d = Array.isArray(j?.data) ? j.data[0] : null;
    if (!d) return null;
    const value = parseInt(d.value, 10);
    if (!Number.isFinite(value)) return null;
    return { value, classification: d.value_classification || '', ts: d.timestamp || null };
  } catch (e) { logLine('warn', 'fng.parse', { err: String(e) }); return null; }
}

// 글로벌 BTC 가격(USD) — Binance 우선, 실패 시 Yahoo BTC-USD.
async function fetchGlobalBtcUsd() {
  const r = await httpsGet('https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT', { timeoutMs: 7000 });
  if (r.ok) {
    try { const j = JSON.parse(r.body); const p = Number(j?.price); if (Number.isFinite(p) && p > 0) return p; }
    catch {}
  }
  logLine('warn', 'kimp.binance.fail', { status: r.status });
  try {
    const yh = await fetchYahoo(['BTC-USD']);
    const p = Number(yh['BTC-USD']?.price);
    if (Number.isFinite(p) && p > 0) return p;
  } catch (e) { logLine('warn', 'kimp.yahoo.fail', { err: String(e && e.message || e) }); }
  return null;
}

async function fetchKimchiPremium() {
  const [up, btcUsd, usdKrw] = await Promise.all([
    fetchUpbit(['KRW-BTC']),
    fetchGlobalBtcUsd(),
    getUsdKrwRate(),
  ]);
  const upbitKRW = Number(up?.['KRW-BTC']?.priceKRW);
  if (!Number.isFinite(upbitKRW) || !Number.isFinite(btcUsd) || !Number.isFinite(usdKrw)) {
    return null;
  }
  const globalKRW = btcUsd * usdKrw;
  const pct = (upbitKRW / globalKRW - 1) * 100;
  return {
    pct: Math.round(pct * 100) / 100,
    basis: 'BTC',
    upbitKRW: Math.round(upbitKRW),
    globalUSD: Math.round(btcUsd * 100) / 100,
    usdKrw: Math.round(usdKrw * 100) / 100,
  };
}

async function handleCryptoIndicators(req, res) {
  res.setHeader('Cache-Control', 'no-store');   // 성공 응답만 reply 의 cdnTtlMs 가 덮어쓴다
  if (req.method !== 'GET') return reply(res, 405, { ok: false, error: 'GET only' });
  const cacheKey = '__crypto_ind';
  const { entry, stale } = getStockCacheEntry(cacheKey, CRYPTO_INDICATORS_TTL);
  if (entry && !stale) return reply(res, 200, { ok: true, ...entry.payload, cached: true }, CRYPTO_INDICATORS_TTL);

  const [fearGreed, kimchiPremium] = await Promise.all([fetchFearGreed(), fetchKimchiPremium()]);
  const payload = { fearGreed, kimchiPremium, ts: nowKST() };
  if (fearGreed || kimchiPremium) {
    writeStockCacheKey(cacheKey, payload);
  } else if (entry) {
    return reply(res, 200, { ok: true, ...entry.payload, cached: true, stale: true });
  }
  reply(res, 200, { ok: true, ...payload }, (fearGreed || kimchiPremium) ? CRYPTO_INDICATORS_TTL : 0);
}

// ============================================================================
// KRX 정보데이터시스템 — 연기금 일별 매매 (시장 전체)
// ----------------------------------------------------------------------------
// pykrx 의 투자자별_거래실적_전체시장_일별추이_상세 패턴.
//   POST https://data.krx.co.kr/comm/bldAttendant/getJsonData.cmd
//   bld = dbms/MDC/STAT/standard/MDCSTAT02203
//   detailView=1 → 응답에 TRDVAL7 (연기금) 컬럼 노출.
// 인증 불필요. 비공식 endpoint 라 KRX 가 변경 가능 — 실패 로그 모니터링 필요.
// ----------------------------------------------------------------------------

const KRX_API = 'https://data.krx.co.kr/comm/bldAttendant/getJsonData.cmd';
const KRX_LOADER_URL = 'https://data.krx.co.kr/contents/MDC/MDI/outerLoader/index.cmd';
// 2025-12-27 이후 KRX 로그인 필수화. pykrx auth.py 의 3단계 플로우를 재구현.
const KRX_LOGIN_PAGE  = 'https://data.krx.co.kr/contents/MDC/COMS/client/MDCCOMS001.cmd';
const KRX_LOGIN_JSP   = 'https://data.krx.co.kr/contents/MDC/COMS/client/view/login.jsp?site=mdc';
const KRX_LOGIN_URL   = 'https://data.krx.co.kr/contents/MDC/COMS/client/MDCCOMS001D1.cmd';
const KRX_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const KRX_PENSION_TTL    = 60 * 60 * 1000;  // 1h
const KRX_PENSION_BLD_TTL = 10 * 60 * 1000; // 종목 조회 10분
const KRX_SESSION_TTL    = 50 * 60 * 1000;  // 세션 50분 (만료 전 갱신)

// ─────────────────────────────────────────────────────────────────────────────
// KRX 로그인 세션 관리.
// 2025-12-27 이후 KRX 는 로그인 필수. pykrx auth.py 의 3단계 플로우를 재구현:
//   1) GET MDCCOMS001.cmd  → 초기 JSESSIONID 발급
//   2) GET login.jsp       → iframe 세션 초기화
//   3) POST MDCCOMS001D1.cmd (mbrId/pw) → 실제 로그인 → 인증된 JSESSIONID 갱신
// 환경변수: KRX_ID, KRX_PW. 미설정 시 인증 없이 진행(로그인 전 조회 가능한 bld 한정).
// ─────────────────────────────────────────────────────────────────────────────

// 세션 캐시. cookieJar 는 'key=val; key2=val2' 형식으로 Set-Cookie 누적.
let krxSessionCache = null; // { cookieJar: string, expiresAt: ms, authenticated: bool, errorCode: string }
// 마지막 로그인 시도 결과 (진단용 — 자격증명 값은 절대 담지 않음).
let krxLastAuth = null; // { authenticated: bool, errorCode: string, ts: string }

// 🔴 자격증명 오류면 재로그인을 멈춘다. (2026-09-25 · 실제로 계정이 잠겼다)
//    KRX 는 비밀번호가 틀릴 때마다 실패 횟수를 세고(CD006 응답의 loginErrCnt/loginErrMaxCnt),
//    한도를 넘으면 ID 를 잠근다(CD007). 그런데 이 서버는 실패한 세션도 캐시만 해 둘 뿐,
//    KRX 조회가 400 이면 캐시를 비우고 **즉시 재로그인**했다 — 비밀번호가 틀린 상태에서는
//    방문자가 KRX 화면을 열 때마다 실패 횟수를 깎아 먹는 구조였다.
//    이 코드들은 기다린다고 풀리지 않는다. 고치려면 사람이 비밀번호를 바꾸거나 잠금을
//    풀어야 하고, 환경변수를 바꾸면 Render 가 재시작하므로 차단도 함께 풀린다.
//    그래서 **시간이 아니라 재시작(또는 관리자의 강제 판정)으로만** 푼다. 시간으로 풀면
//    틀린 비밀번호가 하루 몇 번씩 조용히 실패 횟수를 쌓는다.
//    코드 뜻은 KRX 로그인 화면(login.jsp?site=mdc)과 /inc/js/i18n/messages_ko.json 에서 확인.
const KRX_CRED_ERRORS = new Set(['CD005', 'CD006', 'CD007', 'CD010']);
let krxAuthBlock = null;    // { errorCode: string, ts: string } — 있으면 자동 로그인 안 함
// 동시에 들어온 조회들이 각자 로그인하지 않도록 진행 중인 로그인 하나를 나눠 쓴다.
let krxLoginInFlight = null;

/** 단일 GET/POST 요청을 보내고 Set-Cookie 헤더 배열을 반환 */
function krxRawRequest(method, urlStr, { headers = {}, formObj = null, timeoutMs = 12_000 } = {}) {
  return new Promise((resolve) => {
    try {
      const u = new URL(urlStr);
      let payload = null;
      const reqHeaders = {
        'User-Agent': KRX_UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
        ...headers,
      };
      if (formObj) {
        payload = Buffer.from(
          Object.entries(formObj)
            .map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v ?? ''))
            .join('&'),
          'utf8'
        );
        reqHeaders['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
        reqHeaders['Content-Length'] = payload.length;
      }
      const opts = {
        method,
        hostname: u.hostname,
        path: u.pathname + u.search,
        headers: reqHeaders,
        timeout: timeoutMs,
      };
      const req = https.request(opts, (r) => {
        let body = '';
        r.on('data', (c) => { body += c.toString('utf8'); });
        r.on('end', () => resolve({
          ok: r.statusCode >= 200 && r.statusCode < 300,
          status: r.statusCode,
          body,
          setCookie: r.headers['set-cookie'] || [],
        }));
      });
      req.on('error', (e) => resolve({ ok: false, status: 0, body: '', setCookie: [], error: String(e) }));
      req.on('timeout', () => { try { req.destroy(new Error('timeout')); } catch {} });
      if (payload) req.write(payload);
      req.end();
    } catch (e) {
      resolve({ ok: false, status: 0, body: '', setCookie: [], error: String(e) });
    }
  });
}

/**
 * Set-Cookie 배열을 기존 cookieJar 문자열에 병합.
 * 같은 키가 오면 덮어쓴다.
 */
function mergeCookies(jar, setCookieArr) {
  const map = new Map();
  // 기존 jar 파싱
  for (const part of (jar || '').split(';')) {
    const kv = part.trim();
    const eq = kv.indexOf('=');
    if (eq > 0) map.set(kv.slice(0, eq).trim(), kv.slice(eq + 1).trim());
  }
  // 새 Set-Cookie 병합
  for (const raw of setCookieArr) {
    const segment = String(raw).split(';')[0].trim();
    const eq = segment.indexOf('=');
    if (eq > 0) map.set(segment.slice(0, eq).trim(), segment.slice(eq + 1).trim());
  }
  return Array.from(map.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
}

/**
 * KRX 3단계 로그인. 성공 시 인증된 cookieJar 반환.
 * KRX_ID / KRX_PW 환경변수 미설정이면 warmup 만 수행(비인증 cookieJar 반환).
 */
async function buildKrxAuthSession() {
  let jar = '';

  // 1단계: MDCCOMS001.cmd GET — 초기 JSESSIONID 발급
  const r1 = await krxRawRequest('GET', KRX_LOGIN_PAGE, {
    headers: { 'Accept': 'text/html,application/xhtml+xml,*/*' },
  });
  jar = mergeCookies(jar, r1.setCookie);

  // 2단계: login.jsp GET — iframe 세션 초기화
  const r2 = await krxRawRequest('GET', KRX_LOGIN_JSP, {
    headers: { 'Referer': KRX_LOGIN_PAGE, 'Cookie': jar },
  });
  jar = mergeCookies(jar, r2.setCookie);

  const id = (process.env.KRX_ID || '').trim();
  const pw = (process.env.KRX_PW || '').trim();
  if (!id || !pw) {
    logLine('warn', 'krx.session.no-creds', { hint: 'KRX_ID/KRX_PW 미설정 — 비인증 세션으로 진행' });
    return { cookieJar: jar, authenticated: false, errorCode: 'NO_CREDS' };
  }

  // 3단계: MDCCOMS001D1.cmd POST — 실제 로그인
  const loginPayload = { mbrNm: '', telNo: '', di: '', certType: '', mbrId: id, pw };
  const r3 = await krxRawRequest('POST', KRX_LOGIN_URL, {
    headers: {
      'Referer': KRX_LOGIN_PAGE,
      'Cookie': jar,
      'Accept': 'application/json, text/javascript, */*; q=0.01',
      'X-Requested-With': 'XMLHttpRequest',
      'Origin': 'https://data.krx.co.kr',
    },
    formObj: loginPayload,
  });
  jar = mergeCookies(jar, r3.setCookie);

  let errorCode = '';
  let body = null;
  try { body = JSON.parse(r3.body); errorCode = body?._error_code || ''; } catch {}

  // CD011: 중복 로그인 → skipDup=Y 재전송
  if (errorCode === 'CD011') {
    const r3b = await krxRawRequest('POST', KRX_LOGIN_URL, {
      headers: {
        'Referer': KRX_LOGIN_PAGE,
        'Cookie': jar,
        'Accept': 'application/json, text/javascript, */*; q=0.01',
        'X-Requested-With': 'XMLHttpRequest',
        'Origin': 'https://data.krx.co.kr',
      },
      formObj: { ...loginPayload, skipDup: 'Y' },
    });
    jar = mergeCookies(jar, r3b.setCookie);
    body = null;
    try { body = JSON.parse(r3b.body); errorCode = body?._error_code || ''; } catch {}
  }

  const authenticated = errorCode === 'CD001';
  // CD006 이면 KRX 가 실패 횟수를 같이 준다 — 잠금까지 몇 번 남았는지 로그로 남긴다.
  const errCnt = body?.loginErrCnt != null ? `${body.loginErrCnt}/${body.loginErrMaxCnt}` : null;
  if (!authenticated) {
    logLine('warn', 'krx.login.fail', { errorCode, errCnt, hint: KRX_AUTH_HINT[errorCode] || '자격증명 오류' });
  } else {
    logLine('info', 'krx.login.ok', { cookieLen: jar.length });
  }
  return { cookieJar: jar, authenticated, errorCode: errorCode || (authenticated ? 'CD001' : 'UNKNOWN'), errCnt };
}

/**
 * KRX 세션 쿠키를 돌려준다.
 * force=true 는 관리자 강제 판정(/api/krx-auth-check) 전용 — 자격증명 오류 차단을 넘어선다.
 * 차단 중이면 로그인하지 않고 빈 쿠키('')를 돌려준다. 호출부의 "400 이면 재시도"는
 * 새 쿠키가 있을 때만 재요청하므로 여기서 멈춘다.
 */
async function getKrxSession({ force = false } = {}) {
  if (krxSessionCache && krxSessionCache.expiresAt > Date.now()) return krxSessionCache.cookieJar;
  if (krxAuthBlock && !force) return '';
  if (krxLoginInFlight) return krxLoginInFlight;
  const p = (async () => {
    const result = await buildKrxAuthSession();
    krxSessionCache = {
      cookieJar: result.cookieJar,
      expiresAt: Date.now() + KRX_SESSION_TTL,
      authenticated: result.authenticated,
      errorCode: result.errorCode,
    };
    // 진단용 마지막 로그인 결과 기록 (자격증명 값은 미포함).
    krxLastAuth = { authenticated: result.authenticated, errorCode: result.errorCode, errCnt: result.errCnt, ts: nowKST() };
    if (KRX_CRED_ERRORS.has(result.errorCode)) {
      krxAuthBlock = { errorCode: result.errorCode, ts: krxLastAuth.ts };
      // 실패한 쿠키를 들고 있어 봐야 조회가 400 만 받는다 — 캐시에서도 뺀다.
      krxSessionCache = null;
      logLine('warn', 'krx.login.blocked', {
        errorCode: result.errorCode,
        hint: '자동 재로그인 중단 — 비밀번호를 고친 뒤 재시작하거나 관리자 강제 판정으로 푼다',
      });
      return '';
    }
    if (result.authenticated) krxAuthBlock = null;
    return result.cookieJar;
  })();
  krxLoginInFlight = p;
  // 기다리던 쪽이 여럿이어도 자기 것일 때만 비운다(뒤에 시작된 로그인을 지우지 않게).
  p.finally(() => { if (krxLoginInFlight === p) krxLoginInFlight = null; }).catch(() => {});
  return p;
}

function ymdNoDash(d) {
  // KST 기준 YYYYMMDD.
  const k = d.toLocaleString('sv', { timeZone: 'Asia/Seoul' }).slice(0, 10);
  return k.replace(/-/g, '');
}

function parseKrxNumber(s) {
  if (s == null) return null;
  const t = String(s).replace(/,/g, '').trim();
  if (!t || t === '-') return 0;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

// pykrx core.py 의 투자자별_거래실적_전체시장_일별추이_상세.fetch 가 보내는 파라미터.
// 우리가 임의로 추가한 share/money/csvxls_isNo 가 KRX 400 의 원인이라 제거.
async function fetchKrxPensionTradingSingle(daysBack, market) {
  const endDt = new Date();
  const strtDt = new Date(Date.now() - daysBack * 86400_000);
  const form = {
    bld: 'dbms/MDC/STAT/standard/MDCSTAT02203',
    locale: 'ko_KR',
    strtDd: ymdNoDash(strtDt),
    endDd: ymdNoDash(endDt),
    mktId: market,
    etf: 'EF',
    etn: 'EN',
    elw: 'ES',
    inqTpCd: '2',
    trdVolVal: '2',  // 거래대금
    askBid: '3',     // 순매수
    detailView: '1',
  };
  // pykrx 가 보내는 정확한 Referer + JSESSIONID Cookie. 쿠키 없으면 400.
  const cookie = await getKrxSession();
  const r = await httpsPostForm(KRX_API, form, {
    headers: {
      'Referer': KRX_LOADER_URL,
      'User-Agent': KRX_UA,
      'X-Requested-With': 'XMLHttpRequest',
      'Origin': 'https://data.krx.co.kr',
      'Accept': 'application/json, text/javascript, */*; q=0.01',
      'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
      ...(cookie ? { 'Cookie': cookie } : {}),
    },
    timeoutMs: 12_000,
  });
  // 400 이면 세션 만료 가능성 — 캐시 무효화 후 한 번 더 시도.
  if (r.status === 400 && cookie) {
    krxSessionCache = null;
    const cookie2 = await getKrxSession();
    if (cookie2 && cookie2 !== cookie) {
      const r2 = await httpsPostForm(KRX_API, form, {
        headers: {
          'Referer': KRX_LOADER_URL,
          'User-Agent': KRX_UA,
          'X-Requested-With': 'XMLHttpRequest',
          'Origin': 'https://data.krx.co.kr',
          'Accept': 'application/json, text/javascript, */*; q=0.01',
          'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
          'Cookie': cookie2,
        },
        timeoutMs: 12_000,
      });
      Object.assign(r, r2);
    }
  }
  if (!r.ok) {
    const snippet = (r.body || '').slice(0, 200);
    logLine('warn', 'krx.http', { market, status: r.status, snippet, err: r.error || null });
    return { ok: false, status: r.status, reason: `KRX HTTP ${r.status}`, rows: [] };
  }
  try {
    const j = JSON.parse(r.body);
    const output = Array.isArray(j.output) ? j.output : [];
    const rows = output.map(rec => {
      const dateStr = rec.TRD_DD || rec.trdDd || '';
      const dateNorm = dateStr.includes('/') ? dateStr.replace(/\//g, '-')
        : dateStr.includes('-') ? dateStr
          : dateStr.length === 8 ? `${dateStr.slice(0,4)}-${dateStr.slice(4,6)}-${dateStr.slice(6,8)}`
          : dateStr;
      const netBuy = parseKrxNumber(rec.TRDVAL7 ?? rec.trdval7 ?? rec.PENSION ?? null);
      return { date: dateNorm, netBuyValue: netBuy };
    }).filter(r => r.date && r.netBuyValue != null);
    rows.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    return { ok: true, rows };
  } catch (e) {
    logLine('warn', 'krx.parse', { market, err: String(e) });
    return { ok: false, reason: 'KRX 응답 파싱 실패', rows: [] };
  }
}

// market: 'STK' (KOSPI) / 'KSQ' (KOSDAQ) / 'ALL' (둘 다 합산).
async function fetchKrxPensionTrading(daysBack, market = 'ALL') {
  if (market !== 'ALL') return fetchKrxPensionTradingSingle(daysBack, market);
  // ALL = STK + KSQ. KRX 가 'ALL' 을 안 받으면 따로 호출해서 합산.
  const direct = await fetchKrxPensionTradingSingle(daysBack, 'ALL');
  if (direct.ok && direct.rows.length) return direct;
  const [kospi, kosdaq] = await Promise.all([
    fetchKrxPensionTradingSingle(daysBack, 'STK'),
    fetchKrxPensionTradingSingle(daysBack, 'KSQ'),
  ]);
  if (!kospi.ok && !kosdaq.ok) {
    return { ok: false, reason: kospi.reason || kosdaq.reason || 'KRX 호출 실패', rows: [] };
  }
  // 같은 날짜끼리 합산.
  const byDate = new Map();
  for (const row of (kospi.rows || [])) byDate.set(row.date, (byDate.get(row.date) || 0) + (row.netBuyValue || 0));
  for (const row of (kosdaq.rows || [])) byDate.set(row.date, (byDate.get(row.date) || 0) + (row.netBuyValue || 0));
  const rows = Array.from(byDate.entries())
    .map(([date, netBuyValue]) => ({ date, netBuyValue }))
    .sort((a, b) => b.date.localeCompare(a.date));
  return { ok: true, rows };
}

async function handleKrxPensionTrading(req, res) {
  res.setHeader('Cache-Control', 'no-store');   // 성공 응답만 reply 의 cdnTtlMs 가 덮어쓴다
  if (req.method !== 'GET') return reply(res, 405, { ok: false, error: 'GET only' });
  const url = new URL(req.url, 'http://x');
  let daysBack = parseInt(url.searchParams.get('days') || '30', 10);
  if (!Number.isFinite(daysBack) || daysBack < 1) daysBack = 30;
  if (daysBack > 180) daysBack = 180;
  const market = (url.searchParams.get('market') || 'ALL').toUpperCase();
  const validMarket = ['STK', 'KSQ', 'ALL'].includes(market) ? market : 'ALL';

  const cacheKey = `__krx-pension:${daysBack}:${validMarket}`;
  const { entry, stale } = getStockCacheEntry(cacheKey, KRX_PENSION_TTL);
  if (entry && !stale) {
    return reply(res, 200, { ok: true, ...entry.payload, cached: true }, KRX_PENSION_TTL);
  }
  const result = await fetchKrxPensionTrading(daysBack, validMarket);
  if (!result.ok || !result.rows.length) {
    if (entry) return reply(res, 200, { ok: true, ...entry.payload, cached: true, stale: true });
    return reply(res, 200, {
      ok: false,
      error: result.reason || 'KRX 응답 없음',
      rows: [],
      daysBack,
      market: validMarket,
    });
  }
  // 통계 — 매수 우세 일수 / 매도 우세 일수 / 누적 순매수.
  let buyDays = 0, sellDays = 0, netSum = 0;
  for (const r of result.rows) {
    if (r.netBuyValue > 0) buyDays++;
    else if (r.netBuyValue < 0) sellDays++;
    netSum += r.netBuyValue;
  }
  const payload = {
    rows: result.rows,
    daysBack,
    market: validMarket,
    summary: { buyDays, sellDays, netSum },
    source: 'krx',
    sourceUrl: 'https://data.krx.co.kr/contents/MDC/MDI/mdiLoader/index.cmd?menuId=MDC0201020201',
    ts: nowKST(),
  };
  writeStockCacheKey(cacheKey, payload);
  logLine('info', 'krx.ok', { market: validMarket, days: daysBack, rowsCount: result.rows.length });
  reply(res, 200, { ok: true, ...payload }, KRX_PENSION_TTL);
}

// ============================================================================
// 국민연금공단 기금 포트폴리오 (data.go.kr 자동변환 OpenAPI)
// ----------------------------------------------------------------------------
// 데이터셋 15106894 — 월별 자산군별/세부 포트폴리오 현황.
// 호출: GET https://api.odcloud.kr/api/15106894/v1/uddi:{uuid}
//        ?page=1&perPage=100&returnType=JSON&serviceKey=<DATA_GO_KR_SERVICE_KEY>
// 인증: serviceKey (Encoding 키 — URL-safe %2B/%2F 포함). data.go.kr 마이페이지 발급.
// ----------------------------------------------------------------------------

const NPS_PORTFOLIO_BASE = 'https://api.odcloud.kr/api/15106894/v1';
const NPS_PORTFOLIO_DEFAULT_UDDI = 'uddi:365e3f72-e17e-4b10-a6ef-db2587ac3ee0';
const NPS_PORTFOLIO_TTL = 6 * 60 * 60 * 1000; // 6h (월별 데이터라 길게)

function dataGoKrKey() { return (process.env.DATA_GO_KR_SERVICE_KEY || '').trim(); }
function dataGoKrConfigured() { return dataGoKrKey().length >= 30; }

async function fetchNpsPortfolio({ uddi, page = 1, perPage = 100 } = {}) {
  if (!dataGoKrConfigured()) {
    return { ok: false, reason: 'DATA_GO_KR_SERVICE_KEY 미설정' };
  }
  const u = uddi || NPS_PORTFOLIO_DEFAULT_UDDI;
  const rawKey = dataGoKrKey();
  // 사용자가 data.go.kr 에서 등록한 키가 Encoding(%2B/%2F 이미 포함) 또는 Decoding(+,/ 그대로) 형태일 수 있어
  // 둘 다 시도. raw 그대로 안되면 encodeURIComponent, 그 다음 decodeURIComponent.
  const keyVariants = [];
  keyVariants.push(rawKey);
  try { const enc = encodeURIComponent(rawKey); if (enc !== rawKey) keyVariants.push(enc); } catch {}
  try { const dec = decodeURIComponent(rawKey); if (dec !== rawKey && !keyVariants.includes(dec)) keyVariants.push(dec); } catch {}

  const trace = [];
  for (const k of keyVariants) {
    const url = `${NPS_PORTFOLIO_BASE}/${u}`
      + `?page=${page}&perPage=${perPage}&returnType=JSON&serviceKey=${k}`;
    const r = await httpsGet(url, {
      headers: { 'Accept': 'application/json' },
      timeoutMs: 12_000,
    });
    trace.push({ keyForm: k === rawKey ? 'raw' : (k === encodeURIComponent(rawKey) ? 'encoded' : 'decoded'), status: r.status });
    if (r.ok) {
      try {
        const j = JSON.parse(r.body);
        const data = Array.isArray(j.data) ? j.data : [];
        return {
          ok: true,
          data,
          currentCount: j.currentCount ?? data.length,
          matchCount: j.matchCount ?? null,
          totalCount: j.totalCount ?? null,
          page: j.page ?? page,
          perPage: j.perPage ?? perPage,
        };
      } catch (e) {
        logLine('warn', 'nps.parse', { err: String(e) });
        return { ok: false, reason: 'data.go.kr 응답 파싱 실패' };
      }
    }
    // 400 + code -3 (등록되지 않은 서비스) 면 다음 인코딩 시도. 그 외 즉시 중단.
    let bodyCode = null;
    try { bodyCode = JSON.parse(r.body || '{}')?.code; } catch {}
    if (r.status === 400 && bodyCode === -3) continue;
    const snippet = (r.body || '').slice(0, 200);
    logLine('warn', 'nps.http', { status: r.status, snippet, err: r.error || null });
    return { ok: false, reason: `data.go.kr HTTP ${r.status}`, status: r.status, snippet, trace };
  }
  return {
    ok: false,
    reason: 'data.go.kr 응답: 등록되지 않은 서비스 입니다. (모든 키 인코딩 시도 실패)',
    status: 400,
    snippet: '{"code":-3,"msg":"등록되지 않은 서비스 입니다."}',
    trace,
  };
}

async function handleNpsPortfolio(req, res) {
  res.setHeader('Cache-Control', 'no-store');   // 성공 응답만 reply 의 cdnTtlMs 가 덮어쓴다
  if (req.method !== 'GET') return reply(res, 405, { ok: false, error: 'GET only' });
  if (!dataGoKrConfigured()) {
    return reply(res, 200, {
      ok: false,
      error: 'DATA_GO_KR_SERVICE_KEY 환경변수가 설정되지 않았습니다.',
      hint: 'Render Environment 메뉴에서 등록 후 자동 재배포 완료까지 1-2분.',
    });
  }
  const url = new URL(req.url, 'http://x');

  // 🔴 `uddi` 는 data.go.kr **URL 경로에 그대로 들어간다.** 검증이 없으면 ①캐시 키가
  //    무한히 늘어나 24시간 캐시를 우회하고 ②요청마다 운영자 서비스키로 호출이 나간다
  //    (키 형식별 최대 3회 재시도). 호스트는 `httpsGet` 이 `new URL` 로 정규화해
  //    SSRF 까지는 가지 않지만, 쿼터를 태우는 것만으로 기능이 죽는다.
  //    형식은 `uddi:` + UUID 고정이다.
  const rawUddi = url.searchParams.get('uddi') || '';
  const uddi = /^uddi:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawUddi)
    ? rawUddi
    : NPS_PORTFOLIO_DEFAULT_UDDI;

  // 음수·초대형 페이지는 캐시 키만 늘리고 쓸모가 없다.
  const page = Math.min(Math.max(parseInt(url.searchParams.get('page') || '1', 10) || 1, 1), 1000);
  const perPage = Math.min(parseInt(url.searchParams.get('perPage') || '100', 10) || 100, 1000);

  if (rateLimited('nps-portfolio', clientIp(req), 30)) return replyRateLimited(res);

  const cacheKey = `__nps:${uddi}:${page}:${perPage}`;
  const { entry, stale } = getStockCacheEntry(cacheKey, NPS_PORTFOLIO_TTL);
  if (entry && !stale) {
    return reply(res, 200, { ok: true, ...entry.payload, cached: true }, entry.payload.data.length ? NPS_PORTFOLIO_TTL : 0);
  }
  const result = await fetchNpsPortfolio({ uddi, page, perPage });
  if (!result.ok) {
    if (entry) return reply(res, 200, { ok: true, ...entry.payload, cached: true, stale: true });
    return reply(res, 200, {
      ok: false,
      error: result.reason || 'data.go.kr 호출 실패',
      status: result.status || null,
      snippet: result.snippet || null,
    });
  }
  const payload = {
    data: result.data,
    currentCount: result.currentCount,
    matchCount: result.matchCount,
    totalCount: result.totalCount,
    page: result.page,
    perPage: result.perPage,
    uddi,
    source: 'data.go.kr',
    sourceUrl: 'https://www.data.go.kr/data/15106894/fileData.do',
    ts: nowKST(),
  };
  writeStockCacheKey(cacheKey, payload);
  logLine('info', 'nps.ok', { rows: result.data.length, totalCount: result.totalCount });
  reply(res, 200, { ok: true, ...payload }, payload.data.length ? NPS_PORTFOLIO_TTL : 0);
}

// ============================================================================
// KRX 연기금 순매수 상위 종목 (개별 종목 리스트)
// ----------------------------------------------------------------------------
// pykrx 의 투자자별_순매수상위종목 클래스 패턴.
//   bld  = dbms/MDC/STAT/standard/MDCSTAT02401
//   invstTpCd = '6000' (연기금)
//   mktId: STK(KOSPI) / KSQ(KOSDAQ) / KNX(코넥스) / ALL
// 응답 컬럼: ISU_SRT_CD(단축코드), ISU_NM(종목명),
//   ASK_TRDVOL/BID_TRDVOL/NETBID_TRDVOL (매도/매수/순매수 수량),
//   ASK_TRDVAL/BID_TRDVAL/NETBID_TRDVAL  (매도/매수/순매수 금액)
// KRX_ID/KRX_PW 환경변수로 로그인 세션이 필요하다.
// ----------------------------------------------------------------------------

// invstTpCd: '6000'=연기금 · '9000'=외국인 (pykrx 투자자코드)
async function fetchKrxPensionTopStocks(daysBack, market, invstTpCd = '6000') {
  const endDt = new Date();
  const strtDt = new Date(Date.now() - daysBack * 86400_000);
  // pykrx 투자자별_순매수상위종목.fetch 파라미터 — askBid/trdVolVal 불필요
  const form = {
    bld:       'dbms/MDC/STAT/standard/MDCSTAT02401',
    locale:    'ko_KR',
    strtDd:    ymdNoDash(strtDt),
    endDd:     ymdNoDash(endDt),
    mktId:     market,
    invstTpCd,  // 6000=연기금 / 9000=외국인
  };
  const cookieJar = await getKrxSession();
  const r = await httpsPostForm(KRX_API, form, {
    headers: {
      'Referer': KRX_LOADER_URL,
      'User-Agent': KRX_UA,
      'X-Requested-With': 'XMLHttpRequest',
      'Origin': 'https://data.krx.co.kr',
      'Accept': 'application/json, text/javascript, */*; q=0.01',
      'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
      ...(cookieJar ? { 'Cookie': cookieJar } : {}),
    },
    timeoutMs: 15_000,
  });

  // 400 → 세션 만료 가능성. 캐시 무효화 후 1회 재시도.
  if (r.status === 400) {
    krxSessionCache = null;
    const cookieJar2 = await getKrxSession();
    if (cookieJar2 && cookieJar2 !== cookieJar) {
      const r2 = await httpsPostForm(KRX_API, form, {
        headers: {
          'Referer': KRX_LOADER_URL,
          'User-Agent': KRX_UA,
          'X-Requested-With': 'XMLHttpRequest',
          'Origin': 'https://data.krx.co.kr',
          'Accept': 'application/json, text/javascript, */*; q=0.01',
          'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
          'Cookie': cookieJar2,
        },
        timeoutMs: 15_000,
      });
      Object.assign(r, r2);
    }
  }

  if (!r.ok) {
    const snippet = (r.body || '').slice(0, 300);
    logLine('warn', 'krx.top.http', { market, status: r.status, snippet, err: r.error || null });
    return { ok: false, status: r.status, reason: `KRX HTTP ${r.status}`, stocks: [] };
  }

  try {
    const j = JSON.parse(r.body);
    const output = Array.isArray(j.output) ? j.output : [];
    const stocks = output.map(rec => ({
      code:         rec.ISU_SRT_CD  || rec.isu_srt_cd  || '',
      name:         rec.ISU_NM      || rec.isu_nm      || '',
      sellVol:      parseKrxNumber(rec.ASK_TRDVOL   || rec.ask_trdvol),
      buyVol:       parseKrxNumber(rec.BID_TRDVOL   || rec.bid_trdvol),
      netBuyVol:    parseKrxNumber(rec.NETBID_TRDVOL || rec.netbid_trdvol),
      sellVal:      parseKrxNumber(rec.ASK_TRDVAL   || rec.ask_trdval),
      buyVal:       parseKrxNumber(rec.BID_TRDVAL   || rec.bid_trdval),
      netBuyVal:    parseKrxNumber(rec.NETBID_TRDVAL || rec.netbid_trdval),
    })).filter(s => s.code || s.name);
    // 연기금 순매수 금액 기준 내림차순 정렬
    stocks.sort((a, b) => (b.netBuyVal || 0) - (a.netBuyVal || 0));
    return { ok: true, stocks };
  } catch (e) {
    logLine('warn', 'krx.top.parse', { market, err: String(e) });
    return { ok: false, reason: 'KRX 응답 파싱 실패', stocks: [] };
  }
}

// GET /api/krx-pension-top-stocks?days=30&market=ALL&limit=50
async function handleKrxPensionTopStocks(req, res) {
  if (req.method !== 'GET') return reply(res, 405, { ok: false, error: 'GET only' });
  const url = new URL(req.url, 'http://x');
  let daysBack = parseInt(url.searchParams.get('days') || '30', 10);
  if (!Number.isFinite(daysBack) || daysBack < 1) daysBack = 30;
  if (daysBack > 180) daysBack = 180;
  const market = (url.searchParams.get('market') || 'ALL').toUpperCase();
  const validMarket = ['STK', 'KSQ', 'KNX', 'ALL'].includes(market) ? market : 'ALL';
  const limit = Math.min(parseInt(url.searchParams.get('limit') || '50', 10) || 50, 200);

  const cacheKey = `__krx-top:${daysBack}:${validMarket}`;
  const { entry, stale } = getStockCacheEntry(cacheKey, KRX_PENSION_BLD_TTL);
  if (entry && !stale) {
    const cached = { ...entry.payload };
    if (limit < (cached.stocks || []).length) cached.stocks = cached.stocks.slice(0, limit);
    return reply(res, 200, { ok: true, ...cached, cached: true });
  }

  const result = await fetchKrxPensionTopStocks(daysBack, validMarket);
  if (!result.ok || !result.stocks.length) {
    if (entry) {
      const cached = { ...entry.payload };
      if (limit < (cached.stocks || []).length) cached.stocks = cached.stocks.slice(0, limit);
      return reply(res, 200, { ok: true, ...cached, cached: true, stale: true });
    }
    return reply(res, 200, {
      ok: false,
      error: result.reason || 'KRX 응답 없음',
      status: result.status || null,
      hint: 'KRX_ID / KRX_PW 환경변수가 설정되어 있는지 확인하세요. /api/config-status 로 키 등록 여부 확인 가능.',
      stocks: [],
      daysBack,
      market: validMarket,
    });
  }

  const payload = {
    stocks: result.stocks,
    totalCount: result.stocks.length,
    daysBack,
    market: validMarket,
    source: 'krx',
    sourceUrl: 'https://data.krx.co.kr/contents/MDC/MDI/outerLoader/index.cmd?screenId=MDCSTAT024',
    ts: nowKST(),
  };
  writeStockCacheKey(cacheKey, payload);
  logLine('info', 'krx.top.ok', { market: validMarket, days: daysBack, count: result.stocks.length });
  const out = { ...payload };
  if (limit < out.stocks.length) out.stocks = out.stocks.slice(0, limit);
  reply(res, 200, { ok: true, ...out });
}

// ============================================================================
// 투자자별 순매수/순매도 상위 종목 (연기금 6000 / 외국인 9000)
// ----------------------------------------------------------------------------
// 한 번의 KRX 호출(MDCSTAT02401)로 전체 종목 순매수액을 받아
// 순매수(netBuyVal>0 내림차순) / 순매도(netBuyVal<0 → 절대값 내림차순) 두 리스트로 분리.
// judal.co.kr 의 연기금/외국인 순매수·순매도 목록과 같은 구성.
// ----------------------------------------------------------------------------
const INVESTOR_CODE = { pension: '6000', foreign: '9000' };
const INVESTOR_LABEL = { pension: '연기금', foreign: '외국인' };

async function handleKrxInvestorFlows(req, res) {
  res.setHeader('Cache-Control', 'no-store');   // 성공 응답만 reply 의 cdnTtlMs 가 덮어쓴다
  if (req.method !== 'GET') return reply(res, 405, { ok: false, error: 'GET only' });
  const url = new URL(req.url, 'http://x');
  const investor = (url.searchParams.get('investor') || 'pension').toLowerCase();
  const invKey = INVESTOR_CODE[investor] ? investor : 'pension';
  const invstTpCd = INVESTOR_CODE[invKey];
  let daysBack = parseInt(url.searchParams.get('days') || '30', 10);
  if (!Number.isFinite(daysBack) || daysBack < 1) daysBack = 30;
  if (daysBack > 180) daysBack = 180;
  const market = (url.searchParams.get('market') || 'ALL').toUpperCase();
  const validMarket = ['STK', 'KSQ', 'KNX', 'ALL'].includes(market) ? market : 'ALL';
  const limit = Math.min(parseInt(url.searchParams.get('limit') || '10', 10) || 10, 50);

  const cacheKey = `__krx-flows:${invKey}:${daysBack}:${validMarket}`;
  const sliceOut = (p) => ({
    ...p,
    buy: (p.buy || []).slice(0, limit),
    sell: (p.sell || []).slice(0, limit),
  });
  const { entry, stale } = getStockCacheEntry(cacheKey, KRX_PENSION_BLD_TTL);
  if (entry && !stale) {
    return reply(res, 200, { ok: true, ...sliceOut(entry.payload), cached: true }, KRX_PENSION_BLD_TTL);
  }

  const result = await fetchKrxPensionTopStocks(daysBack, validMarket, invstTpCd);
  if (!result.ok || !result.stocks.length) {
    if (entry) return reply(res, 200, { ok: true, ...sliceOut(entry.payload), cached: true, stale: true });
    return reply(res, 200, {
      ok: false,
      error: result.reason || 'KRX 응답 없음',
      status: result.status || null,
      hint: 'KRX_ID / KRX_PW 환경변수 확인. /api/krx-auth-check 로 로그인 상태 확인 가능.',
      investor: invKey, market: validMarket, daysBack, buy: [], sell: [],
    });
  }

  // 순매수: netBuyVal>0 내림차순(이미 정렬됨). 순매도: netBuyVal<0 → 순매도액(절대값) 내림차순.
  const buy = result.stocks.filter(s => (s.netBuyVal || 0) > 0).slice(0, 50);
  const sell = result.stocks
    .filter(s => (s.netBuyVal || 0) < 0)
    .sort((a, b) => (a.netBuyVal || 0) - (b.netBuyVal || 0))
    .slice(0, 50)
    .map(s => ({ ...s, netSellVal: -(s.netBuyVal || 0) }));

  const payload = {
    investor: invKey,
    investorLabel: INVESTOR_LABEL[invKey],
    market: validMarket,
    daysBack,
    buy,
    sell,
    source: 'krx',
    sourceUrl: 'https://data.krx.co.kr/contents/MDC/MDI/outerLoader/index.cmd?screenId=MDCSTAT024',
    ts: nowKST(),
  };
  writeStockCacheKey(cacheKey, payload);
  logLine('info', 'krx.flows.ok', { investor: invKey, market: validMarket, days: daysBack, buy: buy.length, sell: sell.length });
  reply(res, 200, { ok: true, ...sliceOut(payload) }, KRX_PENSION_BLD_TTL);
}

// 사용자가 새 환경변수 등록 후 활성 여부를 확인할 수 있도록 boolean 만 노출.
// 민감 키(NAVER_CLIENT_SECRET / ANTHROPIC_API_KEY / TELEGRAM_BOT_TOKEN) 는 응답에서 제외.
// 길이 노출도 형식 추측 단서가 되므로 제거. 이 endpoint 는 셋업 확인 후 제거 가능.
// KRX 로그인 errorCode → 사람이 읽는 사유 (자격증명 노출 없음).
const KRX_AUTH_HINT = {
  CD001:    '로그인 성공',
  CD010:    '비밀번호 변경 필요 — data.krx.co.kr 에 로그인해 비밀번호를 갱신하세요',
  CD011:    '중복 로그인 (skipDup 재시도 후에도 실패)',
  // 2026-09-24 실측: 사용자가 data.krx.co.kr 에서 비밀번호를 바꾼 직후 CD010 → CD006 으로
  // 바뀌었고, **옛 비밀번호가 그대로 있는 로컬에서도 같은 CD006** 이 나왔다.
  // 즉 "만료"는 풀렸고 이제 값이 안 맞는 상태다. KRX 는 `_error_code` 만 주고 메시지를
  // 주지 않아 단정은 못 하지만, 관측된 전이(CD010 → 비번 변경 → CD006)가 근거다.
  //    → 2026-09-25 KRX 로그인 화면 코드(login.jsp?site=mdc)와 메시지 사전
  //      (/inc/js/i18n/messages_ko.json)에서 뜻을 **직접 확인**했다. 추측이 맞았다.
  CD005:    '아이디가 존재하지 않음 — KRX_ID 를 확인하세요',
  CD006:    '비밀번호 불일치 — KRX_PW 를 Render 와 로컬 .env 양쪽에 같은 값으로 넣으세요 (틀릴 때마다 실패 횟수가 쌓여 잠긴다)',
  CD007:    '로그인 시도 횟수 초과로 ID 잠금 — data.krx.co.kr 에서 잠금을 푼 뒤 KRX_PW 를 갱신하세요',
  NO_CREDS: 'KRX_ID/KRX_PW 미설정 — 환경변수를 등록하세요',
  // 🔴 "아직 안 해봄"은 실패가 아니다. 예전에는 이 상태가 UNKNOWN 으로 나가서
  //    "알 수 없는 로그인 실패 (… IP 차단 가능)" 이라고 **단언**했고, 그 문장 하나로
  //    HANDOFF 가 몇 달간 「Render IP 차단 의심」을 이어받았다. 실제 원인은 CD010
  //    (비밀번호 만료)이었고, 강제 판정은 관리자만 할 수 있어 아무도 그 코드를 못 봤다.
  //    (2026-09-24 · 로컬에서 관리자 토큰으로 강제 로그인해 확인)
  NOT_CHECKED: '아직 로그인을 시도한 적이 없다 — 실패가 아니다. ADMIN_TOKEN 으로 이 엔드포인트를 부르면 강제 판정한다',
  UNKNOWN:  '알 수 없는 로그인 실패 (자격증명 오류 또는 IP 차단 가능)',
};

async function handleConfigStatus(req, res) {
  if (req.method !== 'GET') return reply(res, 405, { ok: false, error: 'GET only' });
  reply(res, 200, {
    ok: true,
    keys: {
      DART_API_KEY:           dartConfigured(),
      DATA_GO_KR_SERVICE_KEY: !!(process.env.DATA_GO_KR_SERVICE_KEY || '').trim(),
      KRX_ID:                 !!(process.env.KRX_ID || '').trim(),
      KRX_PW:                 !!(process.env.KRX_PW || '').trim(),
      // 🔴 뉴스가 OpenAPI 로 도는지 폴백(Google News RSS)으로 도는지 구분할 방법이
      //    응답 출처 추측뿐이었다. 키 유무만 있으면 한 번에 갈린다(값은 안 내보낸다).
      NAVER_CLIENT_ID:        !!(process.env.NAVER_CLIENT_ID || '').trim(),
      NAVER_CLIENT_SECRET:    !!(process.env.NAVER_CLIENT_SECRET || '').trim(),
    },
    // 마지막 로그인 시도 결과 (아직 시도 전이면 null). /api/krx-auth-check 로 강제 갱신 가능.
    krxAuth: krxLastAuth
      ? { authenticated: krxLastAuth.authenticated, errorCode: krxLastAuth.errorCode, errCnt: krxLastAuth.errCnt ?? null, loginBlocked: !!krxAuthBlock, ts: krxLastAuth.ts }
      : null,
    // 🔴 배포 반영 확인용. **200 도, 갱신된 시각도 새 코드의 증거가 아니다** — 예전에
    //    배포 검증에 두 번 속았다(edge 전파 지연 · 응답 캐시). 그래서 "새 코드에만 있는
    //    모양"을 응답에 싣는다. 값이 아니라 **설정의 모양**만 — 시크릿은 내보내지 않는다.
    //
    //    이게 없으면 `?scheduled=1` 응답으로 확인할 수밖에 없는데, 구 코드면 그 호출이
    //    **실제 발송**을 해버려서 확인 수단으로 쓸 수 없다.
    newsTrigger: {
      graceMin: NEWS_TRIGGER_GRACE_MIN,
      secretRequired: !!NEWS_CRON_SECRET,
    },
    syncCred: {
      version: CRED_VERSION,
      ttlDays: Math.round(CRED_TTL_MS / (24 * 60 * 60 * 1000)),
    },
    // 어디서 도는지, 공유 저장소가 붙었는지(값은 내보내지 않는다).
    runtime: {
      host: IS_SERVERLESS ? 'vercel' : (process.env.RENDER ? 'render' : 'node'),
      kv: upstashEnabled(),
      telegramMode: TG_WEBHOOK_MODE ? 'webhook' : 'polling',
      cronSecretRequired: !!VERCEL_CRON_SECRET,
    },
    ts: nowKST(),
  });
}

// GET /api/krx-auth-check — 강제로 KRX 로그인 1회 시도 후 성패만 반환 (자격증명 미노출).
// 이 엔드포인트는 호출될 때마다 KRX 에 실제 로그인을 시도한다.
// 무인증·무제한이면 외부에서 반복 호출해 계정 잠금이나 IP 차단을 유발할 수 있어 쿨다운을 둔다.
let krxAuthCheckLastAt = 0;
const KRX_AUTH_CHECK_COOLDOWN = 60 * 1000;

async function handleKrxAuthCheck(req, res) {
  if (req.method !== 'GET') return reply(res, 405, { ok: false, error: 'GET only' });
  const hasCreds = !!(process.env.KRX_ID || '').trim() && !!(process.env.KRX_PW || '').trim();
  const sinceLast = Date.now() - krxAuthCheckLastAt;

  // 🔴 로그인 "강제"는 관리자만. (보안 점검 2026-09-19)
  //    이 경로는 운영자 본인의 실제 KRX_ID/KRX_PW 로 data.krx.co.kr 에 진짜 로그인을 일으킨다.
  //    방어가 전역 쿨다운 60초 하나뿐이라, 주소만 알면 누구나 60초마다 실계정 로그인을
  //    돌릴 수 있었다 — 하루 1,440회. KRX 가 봇으로 판단하면 **계정이 잠긴다.**
  //
  //    통째로 막지 않는 이유: isAdminReq 는 ADMIN_TOKEN 이 없으면 무조건 false 라,
  //    막아 버리면 토큰을 안 쓰는 운영자는 상태 확인조차 못 한다.
  //    그래서 관리자가 아니면 **마지막 판정 결과만** 돌려준다(부작용 없음).
  const mayForce = isAdminReq(req);
  if (!mayForce || sinceLast < KRX_AUTH_CHECK_COOLDOWN) {
    // 쿨다운 중이거나 권한이 없으면 재로그인 없이 마지막 판정 결과만 돌려준다.
    // 🔴 시도한 적이 없는 것과 실패한 것을 구분한다. 예전에는 둘 다
    //    `authenticated:false` + `UNKNOWN` 으로 나가서, 서버를 막 띄운 직후의 초기값이
    //    "로그인 실패 (IP 차단 가능)" 으로 읽혔다.
    const checked = !!krxLastAuth;
    const lastCode = checked ? (krxLastAuth.errorCode || 'UNKNOWN') : 'NOT_CHECKED';
    return reply(res, 200, {
      ok: true,
      hasCreds,
      // 아직 안 해봤으면 false 가 아니라 null 이다.
      authenticated: checked ? !!krxLastAuth.authenticated : null,
      checked,
      errorCode: lastCode,
      hint: KRX_AUTH_HINT[lastCode] || lastCode,
      cooldown: true,
      // 자격증명 오류로 자동 재로그인을 멈춘 상태인지. true 면 재시작이나 강제 판정 전엔 안 풀린다.
      loginBlocked: !!krxAuthBlock,
      // 왜 재로그인을 안 했는지 밝힌다. 안 그러면 호출한 쪽이 "쿨다운인가 보다" 하고
      // 계속 두드린다 — 권한 문제면 영원히 안 풀리는데도.
      reason: mayForce ? 'cooldown' : 'admin-only',
      retryAfterSec: mayForce
        ? Math.max(0, Math.ceil((KRX_AUTH_CHECK_COOLDOWN - sinceLast) / 1000))
        : null,
      ts: nowKST(),
    });
  }
  krxAuthCheckLastAt = Date.now();
  // 캐시 무효화 후 새 로그인 강제.
  krxSessionCache = null;
  try {
    // 관리자 강제 판정만 자격증명 오류 차단을 넘어선다(재시작 없이 고친 비밀번호를 확인할 때).
    await getKrxSession({ force: true });
  } catch (e) {
    logLine('warn', 'krx.authcheck.err', { err: String(e) });
  }
  const errorCode = krxLastAuth?.errorCode || 'UNKNOWN';
  reply(res, 200, {
    ok: true,
    hasCreds,
    authenticated: !!krxLastAuth?.authenticated,
    errorCode,
    hint: KRX_AUTH_HINT[errorCode] || errorCode,
    ts: nowKST(),
  });
}

async function requestHandler(req, res) {
  applySecurityHeaders(res);
  try {
    const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);

    // 헬스체크 — Render 는 / 를 보내고 200 이면 OK 로 판정.
    if (urlPath === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end('ok');
    }

    if (urlPath === '/api/quotes')        return await handleQuotes(req, res);
    if (urlPath === '/api/events')        return await handleEvents(req, res);
    if (urlPath === '/api/history')       return await handleHistory(req, res);
    if (urlPath === '/api/import-pdf')    return await handleImportPdf(req, res);
    if (urlPath === '/api/broker-sync')   return await handleBrokerSync(req, res);
    if (urlPath === '/api/broker-egress-ip') return await handleBrokerEgressIp(req, res);

    // 주식 탭
    if (urlPath === '/api/indices')       return await handleIndices(req, res);
    if (urlPath.startsWith('/api/market/')) return await handleMarket(req, res, urlPath);
    if (urlPath === '/api/stock-movers')  return await handleStockMovers(req, res);
    if (urlPath === '/api/stock-search')  return await handleStockSearch(req, res);
    if (urlPath === '/api/stock-news')    return await handleStockNews(req, res);
    if (urlPath === '/api/stock-detail')  return await handleStockDetail(req, res);
    if (urlPath === '/api/news-push-now') return await handleNewsPushNow(req, res);
    // Vercel Cron (vercel.json 의 crons). 서버리스에서 setInterval 을 대신한다.
    if (urlPath.startsWith('/api/cron/'))  return await handleCron(req, res, urlPath);
    // 텔레그램 웹훅 — 서버리스에서는 getUpdates 롱폴링을 쓸 수 없다.
    if (urlPath === '/api/telegram/webhook') return await handleTelegramWebhook(req, res);
    if (urlPath === '/api/pension-flows') return await handlePensionFlows(req, res);
    if (urlPath === '/api/krx-pension-trading') return await handleKrxPensionTrading(req, res);
    if (urlPath === '/api/krx-pension-top-stocks') return await handleKrxPensionTopStocks(req, res);
    if (urlPath === '/api/krx-investor-flows') return await handleKrxInvestorFlows(req, res);
    if (urlPath === '/api/nps-portfolio') return await handleNpsPortfolio(req, res);
    if (urlPath === '/api/night-futures') return await handleNightFutures(req, res);
    if (urlPath === '/api/sidecar')       return await handleSidecar(req, res);
    if (urlPath === '/api/crypto-indicators') return await handleCryptoIndicators(req, res);
    if (urlPath === '/api/market-calendar') return await handleMarketCalendar(req, res);
    if (urlPath === '/api/earnings-calendar') return await handleEarningsCalendar(req, res);
    if (urlPath === '/api/config-status') return await handleConfigStatus(req, res);
    if (urlPath === '/api/krx-auth-check') return await handleKrxAuthCheck(req, res);

    // 공지 (admin 작성 / 누구나 읽기)
    if (urlPath === '/api/notices')       return await handleNotices(req, res);
    if (urlPath === '/api/broadcast')     return await handleBroadcast(req, res);

    // 기기 간 동기화 (텔레그램 봇 기반)
    if (urlPath === '/api/sync/status')      return await handleSyncStatus(req, res);
    if (urlPath === '/api/sync/init')        return await handleSyncInit(req, res);
    if (urlPath === '/api/sync/check')       return await handleSyncCheck(req, res);
    if (urlPath === '/api/sync/confirm')     return await handleSyncConfirm(req, res);
    if (urlPath === '/api/sync/push')        return await handleSyncPush(req, res);
    if (urlPath === '/api/sync/pull')        return await handleSyncPull(req, res);
    if (urlPath === '/api/sync/disconnect')  return await handleSyncDisconnect(req, res);

    // 공개 배포판에서 차단되는 쓰기 엔드포인트 — 클라이언트가 실수로 호출해도 안전하게 반환.
    if (urlPath === '/api/accounts' ||
        urlPath === '/api/transactions' ||
        urlPath === '/api/snapshot' ||
        urlPath === '/api/snapshots') {
      return reply(res, 410, {
        ok: false,
        error: 'disabled-on-public',
        hint: '이 엔드포인트는 배포판에서 비활성. 개인 데이터는 브라우저 localStorage 에 저장됩니다.',
      });
    }

    // 정적 파일: data/ 폴더는 서빙 금지 (quote-cache, events 같은 민감한 원본 노출 방지).
    // data 내용은 전용 API 를 통해서만 접근 가능.
    if (/^\/data(\/|$)/.test(urlPath)) {
      res.writeHead(403); return res.end('Forbidden');
    }

    // 화이트리스트에 없는 경로는 전부 404. dotfile(.env)·문서(HANDOFF.md)·서버 소스(server.js)가
    // 여기서 함께 막힌다. 목록은 PUBLIC_FILES 참조.
    const reqPath = urlPath === '/' ? '/index.html' : urlPath;
    if (!PUBLIC_FILES.has(reqPath)) { res.writeHead(404); return res.end('Not Found'); }

    const target = path.normalize(path.join(root, reqPath));
    // path.sep 을 붙여야 형제 디렉터리(예: root 가 /app 일 때 /app-old)로 새지 않는다.
    if (!target.startsWith(root + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
    if (!fs.existsSync(target))   { res.writeHead(404); return res.end('Not Found'); }

    const ext = path.extname(target).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    const stream = fs.createReadStream(target);
    // error 리스너가 없으면 스트림 오류가 uncaughtException 으로 튀고 응답은 영원히 매달린다.
    stream.on('error', (e) => {
      logLine('error', 'static.stream', { path: reqPath, err: String(e) });
      res.destroy();
    });
    stream.pipe(res);
  } catch (err) {
    // err.message 를 그대로 내보내면 내부 경로가 노출된다. 상세는 로그로만.
    logLine('error', 'request.fail', { path: String(req.url || ''), err: String(err && err.stack || err) });
    res.writeHead(500);
    res.end('Server Error');
  }
}

const server = http.createServer(requestHandler);

// 공개 배포판은 외부 IP 에 바인딩해야 함 (Render 는 0.0.0.0 필수).
// Vercel 에서는 api/index.js 가 requestHandler 만 가져다 쓰므로 listen 하지 않는다.
if (IS_MAIN) server.listen(port, '0.0.0.0', () => {
  console.log('');
  console.log('  ╔══════════════════════════════════════════╗');
  console.log('  ║   Seed (Liquid Ledger) — Public Edition   ║');
  console.log('  ╠══════════════════════════════════════════╣');
  console.log(`  ║   Listening on port ${String(port).padEnd(20, ' ')}║`);
  console.log('  ║   개인 데이터는 브라우저 localStorage      ║');
  console.log('  ╚══════════════════════════════════════════╝');
  console.log('');
  console.log(`  데이터 폴더: ${DATA_DIR}`);
  console.log('');
});

if (IS_MAIN) {
  process.on('unhandledRejection', (err) => {
    logLine('error', 'unhandledRejection', { err: String(err && err.stack || err) });
  });
  process.on('uncaughtException', (err) => {
    logLine('error', 'uncaughtException', { err: String(err && err.stack || err) });
  });
}

// 백그라운드 주기 작업은 `node server.js` 로 띄운 상시 서버에서만 돈다.
// 서버리스에서는 vercel.json 의 crons 가 /api/cron/* 을 불러 같은 일을 한다.
const BACKGROUND_JOBS_ON = IS_MAIN && !IS_SERVERLESS;

// ---------- 백그라운드 시세 자동 폴링 (공유 캐시 예열) ----------
// 공개 인스턴스에서는 사용자별 티커를 알 수 없으므로, data/popular-tickers.json 목록의 시세를
// 주기적으로 캐시해둔다. 첫 방문자도 즉시 시세를 볼 수 있도록 캐시를 뜨겁게 유지하는 게 목적.
const AUTO_POLL_MS = 120_000; // 2분 간격

async function autoPollQuotes() {
  try {
    const cfg = readJSON(POPULAR_TICKERS_FILE, { tickers: [] });
    const tickers = Array.isArray(cfg.tickers) ? cfg.tickers : [];
    if (!tickers.length) return;
    const cache = readJSON(QUOTE_CACHE_FILE, { updatedAt: '', quotes: {} });
    const TTL = { crypto: 10_000, stock_kr: 30_000, stock_us: 60_000, fx: 60_000, index: 60_000 };
    const now = Date.now();
    const freshEnough = (e, ttl) => e && e.ts && (now - new Date(e.ts).getTime() < ttl);
    const needUpbit = [], needNaver = [], needYahoo = [];
    const indexYahooToAlias = {};
    let needFx = false;
    for (const t of tickers) {
      const tk = t.ticker;
      if (!tk || !SAFE_TICKER_RE.test(tk)) continue;
      if (t.type === 'crypto') {
        if (tk.startsWith('KRW-')) {
          if (!freshEnough(cache.quotes[tk], TTL.crypto)) needUpbit.push(tk);
        } else if (tk.endsWith('-USD')) {
          if (!freshEnough(cache.quotes[tk], TTL.crypto)) needYahoo.push(tk);
        }
      } else if (t.type === 'stock_kr' && !freshEnough(cache.quotes[tk], TTL.stock_kr)) needNaver.push(tk);
      else if (t.type === 'stock_us') {
        needFx = true;
        if (!freshEnough(cache.quotes[tk], TTL.stock_us)) needYahoo.push(tk);
      } else if (t.type === 'index') {
        const sym = INDEX_SYMBOL_MAP[tk] || tk;
        indexYahooToAlias[sym] = tk;
        if (!freshEnough(cache.quotes[tk], TTL.index)) needYahoo.push(sym);
      }
    }
    if (needFx && !freshEnough(cache.quotes['USDKRW'], TTL.fx)) needYahoo.push('KRW=X');
    if (!needUpbit.length && !needNaver.length && !needYahoo.length) return;

    const [up, nv, yh] = await Promise.all([
      needUpbit.length ? fetchUpbit(needUpbit) : Promise.resolve({}),
      needNaver.length ? fetchNaver(needNaver) : Promise.resolve({}),
      needYahoo.length ? fetchYahoo(needYahoo) : Promise.resolve({}),
    ]);
    for (const [k, v] of Object.entries(up)) cache.quotes[k] = v;
    for (const [k, v] of Object.entries(nv)) cache.quotes[k] = v;
    for (const [k, v] of Object.entries(yh)) {
      if (k === 'KRW=X') {
        cache.quotes['USDKRW'] = {
          rate: v.price, previousClose: v.previousClose,
          changePct: v.previousClose ? ((v.price - v.previousClose) / v.previousClose) * 100 : null,
          ts: v.ts, source: 'yahoo',
        };
      } else if (indexYahooToAlias[k]) {
        cache.quotes[indexYahooToAlias[k]] = {
          price: v.price,
          previousClose: v.previousClose,
          changePct: v.previousClose ? ((v.price - v.previousClose) / v.previousClose) * 100 : null,
          currency: v.currency,
          ts: v.ts,
          source: 'yahoo-index',
          name: v.name,
        };
      } else {
        cache.quotes[k] = v;
      }
    }
    cache.updatedAt = nowKST();
    // 2분 주기 폴링이 캐시 청소도 겸한다.
    const pruned = pruneQuoteCache(cache);
    writeJSON(QUOTE_CACHE_FILE, cache, { compact: true });
    if (pruned) logLine('info', 'quotes.cache.pruned', { removed: pruned });
    logLine('info', 'autopoll.ok', {
      upbit: Object.keys(up).length,
      naver: Object.keys(nv).length,
      yahoo: Object.keys(yh).length,
    });
  } catch (e) {
    logLine('error', 'autopoll.fail', { err: String(e && e.stack || e) });
  }
}

if (BACKGROUND_JOBS_ON) {
  setTimeout(autoPollQuotes, 5_000);
  setInterval(autoPollQuotes, AUTO_POLL_MS);
}

// ---------- 경제 캘린더 자동 수집 (토스증권 공개 API) ----------
// 토스증권이 토스인베스트 캘린더 페이지에서 공개로 노출하는 "이번 주 핵심 이벤트"
// AI 큐레이션 엔드포인트를 그대로 사용한다. 이미 토스 측에서 중요도 높은 항목만
// 선별되어 있어서 앞의 Top 5 만 추려 events.json 에 덮어쓴다.
//
//   GET https://wts-info-api.tossinvest.com/api/v1/calendar/ai-summary/key-events
//     → result.eci.indicators[]  경제지표 (한국어 title 포함)
//     → result.earnings[]        실적 발표 (한국어 회사명 포함)
//
// 실패하면 기존 events.json 은 그대로 둔다 (프런트가 빈 목록을 보지 않도록 보수적 처리).
const TOSS_CALENDAR_URL = 'https://wts-info-api.tossinvest.com/api/v1/calendar/ai-summary/key-events';
const EVENTS_REFRESH_MS = 6 * 60 * 60 * 1000; // 6시간
const EVENTS_TOP_N = 5;

function todayKST() {
  return nowKST().slice(0, 10);
}

function slugifyRic(ric) {
  return String(ric || '').toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 14) || 'evt';
}

async function fetchTossKeyEvents() {
  const r = await httpsGet(TOSS_CALENDAR_URL, {
    timeoutMs: 8000,
    headers: {
      'Referer': 'https://www.tossinvest.com/calendar',
      'Origin':  'https://www.tossinvest.com',
    },
  });
  if (!r.ok) {
    logLine('warn', 'toss.calendar.http', { status: r.status });
    return null;
  }
  let j;
  try { j = JSON.parse(r.body); }
  catch (e) { logLine('warn', 'toss.calendar.parse', { err: String(e) }); return null; }

  const events = [];

  // 경제지표
  const indicators = Array.isArray(j?.result?.eci?.indicators) ? j.result.eci.indicators : [];
  for (const i of indicators) {
    if (!i || !i.eciActDt || !i.title) continue;
    const date = String(i.eciActDt).slice(0, 10);
    if (!SAFE_DATE_RE.test(date)) continue;
    const timeHHMM = /^\d{2}:\d{2}/.test(i.actValNs || '') ? String(i.actValNs).slice(0, 5) : '';
    const country = String(i.ric || '').slice(0, 2).toUpperCase();
    const tag = /^[A-Z]{2}$/.test(country) ? country : '지표';
    let unitSuffix = '';
    if (i.displayUnit) unitSuffix = i.displayUnit;
    else if (i.unit === 'Percent') unitSuffix = '%';
    const hist = (i.historical != null) ? `이전 ${i.historical}${unitSuffix ? ' ' + unitSuffix : ''}`.trim() : '';
    events.push({
      id: `ev-${date.replace(/-/g, '')}-${slugifyRic(i.ric)}`,
      date,
      title: timeHHMM ? `${i.title} (${timeHHMM} KST)` : i.title,
      category: 'economic',
      importance: 'high',
      tag,
      note: hist,
    });
  }

  // 실적 발표
  const earnings = Array.isArray(j?.result?.earnings) ? j.result.earnings : [];
  for (const e of earnings) {
    if (!e || !e.announceDateTime || !e.companyName) continue;
    const date = String(e.announceDateTime).slice(0, 10);
    if (!SAFE_DATE_RE.test(date)) continue;
    const ms = String(e.announceMarketStatus || '');
    const marketCountry = ms.split('_')[0] === 'KR' ? 'kr' : 'us';
    const statusText = e.announceMarketStatusText ? ` (${e.announceMarketStatusText})` : '';
    const code = String(e.companyCode || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 10).toLowerCase();
    const noteBits = [];
    if (e.operatingProfitEstDisplay) noteBits.push(`영업이익 예상 ${e.operatingProfitEstDisplay}`);
    if (e.salesEstDisplay) noteBits.push(`매출 예상 ${e.salesEstDisplay}`);
    events.push({
      id: `ev-${date.replace(/-/g, '')}-${marketCountry}${code || 'co'}`,
      date,
      title: `${e.companyName} 실적 발표${statusText}`,
      category: 'earnings',
      importance: 'critical',
      tag: '실적',
      note: noteBits.join(' · '),
    });
  }

  return events;
}

async function refreshEvents() {
  try {
    const fresh = await fetchTossKeyEvents();
    if (!fresh || !fresh.length) {
      logLine('warn', 'events.refresh.empty');
      return;
    }
    const today = todayKST();
    const sorted = fresh.slice().sort((a, b) => a.date.localeCompare(b.date));
    const upcoming = sorted.filter(e => e.date >= today);

    // 다가오는 일정이 있으면 그걸, 없으면(주말/주중 갱신 공백) 가장 최근 일정이라도 기록한다.
    // 예전엔 upcoming 0건이면 갱신을 건너뛰어 파일이 영구히 stale 에 빠졌음.
    const chosen = upcoming.length ? upcoming.slice(0, EVENTS_TOP_N) : sorted.slice(-EVENTS_TOP_N);
    if (!chosen.length) {
      logLine('warn', 'events.refresh.empty-after-filter', { total: fresh.length });
      return;
    }

    const payload = {
      version: 2,
      updatedAt: nowKST(),
      source: 'toss-invest-ai-key-events',
      events: chosen,
    };
    try { writeJSON(EVENTS_FILE, payload); } catch (e) {
      logLine('warn', 'events.write', { err: String(e) });
    }
    if (upstashEnabled()) {
      try { await kvSetJSON(EVENTS_KV_KEY, payload); } catch (e) {
        logLine('warn', 'events.kv.write', { err: String(e) });
      }
    }
    logLine('info', 'events.refresh.ok', { count: chosen.length, upcoming: upcoming.length, first: chosen[0].date, last: chosen[chosen.length - 1].date });
  } catch (e) {
    logLine('error', 'events.refresh.fail', { err: String(e && e.stack || e) });
  }
}

if (BACKGROUND_JOBS_ON) {
  setTimeout(refreshEvents, 10_000);
  setInterval(refreshEvents, EVENTS_REFRESH_MS);

  // 종목 마스터 — 부팅 직후 + 매일 1회 갱신.
  setTimeout(buildStockMaster, 3_000);
  setInterval(buildStockMaster, 24 * 60 * 60 * 1000);
}

// ============================================================================
// 기기 간 동기화 (Telegram 봇을 클라우드 저장소로)
// ----------------------------------------------------------------------------
// 사용자가 텔레그램에서 봇과 채팅을 시작 → 봇이 사용자의 채팅에 자산 데이터를
// JSON 파일로 보내고 핀(고정) → 다른 기기에서 같은 텔레그램 계정으로 페어링하면
// 핀된 메시지를 다시 받아 복원. Render 무료 플랜의 휘발성 디스크 문제를 피해서
// 서버는 stateless 로 동작. 사용자 데이터는 자기 텔레그램 클라우드에만 보관.
// ============================================================================

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const SYNC_ENABLED = !!TELEGRAM_BOT_TOKEN;
let TELEGRAM_BOT_USERNAME = '';   // 부팅 시 getMe 로 채움
const SYNC_SECRET = SYNC_ENABLED
  ? crypto.createHash('sha256').update(TELEGRAM_BOT_TOKEN + ':seed-sync-v1').digest('hex')
  : null;

const SYNC_PAIR_TTL_MS = 8 * 60 * 1000;     // 1단계: 6자리 코드 만료 (텔레그램에서 /start 누르기 전까지)
const SYNC_CONFIRM_TTL_MS = 5 * 60 * 1000;  // 2단계: 4자리 확인 만료 (텔레그램에서 /start 누른 뒤부터)
const SYNC_CONFIRM_MAX_ATTEMPTS = 3;        // 4자리 오답 허용 횟수
const SYNC_POLL_TTL_MS = 8 * 60 * 1000;     // 페어링 폴링 워커 수명
const SYNC_MAX_BODY = 4 * 1024 * 1024;      // 4MB (텔레그램 sendDocument 한도 50MB 와는 별개로 클라가 보내는 JSON 한도)
const SYNC_MAX_PENDING = 500;               // 동시에 대기 가능한 페어링 수 상한 (메모리 고갈 방지)

const pendingPairs = new Map();             // code -> { createdAt, chatId? , userName? }
let syncPollerActive = false;
let syncPollerOffset = 0;

// 서버리스에서는 getUpdates 롱폴링(요청 없이 계속 도는 루프)을 쓸 수 없다. 대신 텔레그램이
// /api/telegram/webhook 으로 메시지를 밀어 주는 웹훅 방식을 쓴다.
// 🔴 한 봇에서 웹훅과 getUpdates 는 같이 못 쓴다. 웹훅을 걸었으면 폴링 서버(Render)는
//    멈춰 둬야 한다 — 폴링 서버는 부팅할 때 deleteWebhook 으로 웹훅을 지워 버린다.
const TG_WEBHOOK_MODE = IS_SERVERLESS || (process.env.TELEGRAM_MODE || '').trim() === 'webhook';
const TELEGRAM_WEBHOOK_SECRET = (process.env.TELEGRAM_WEBHOOK_SECRET || '').trim();

// 페어링 대기열. 상시 서버는 프로세스 메모리(pendingPairs), 서버리스는 Upstash —
// /api/sync/init 를 받은 인스턴스와 웹훅·확인 요청을 받는 인스턴스가 다를 수 있다.
const PAIR_KV_PREFIX = 'seed:sync:pair:';
function pairsInKv() { return TG_WEBHOOK_MODE && upstashEnabled(); }
function pairTtlMs(pair) { return pair && pair.confirmCreatedAt ? SYNC_CONFIRM_TTL_MS : SYNC_PAIR_TTL_MS; }
function pairExpired(pair, now = Date.now()) {
  if (!pair) return true;
  if (pair.confirmCreatedAt) return now - pair.confirmCreatedAt > SYNC_CONFIRM_TTL_MS;
  return now - (pair.createdAt || 0) > SYNC_PAIR_TTL_MS;
}
async function pairGet(code) {
  if (pairsInKv()) {
    const p = await kvGetJSON(PAIR_KV_PREFIX + code);
    return p && !pairExpired(p) ? p : null;
  }
  gcPendingPairs();
  return pendingPairs.get(code) || null;
}
async function pairSet(code, pair) {
  if (pairsInKv()) {
    await kvSetJSON(PAIR_KV_PREFIX + code, pair, Math.ceil(pairTtlMs(pair) / 1000));
    return;
  }
  pendingPairs.set(code, pair);
}
async function pairDel(code) {
  if (pairsInKv()) { await kvDel(PAIR_KV_PREFIX + code); return; }
  pendingPairs.delete(code);
}
/** 새 6자리 코드를 잡아 pair 를 넣는다. 못 잡으면 null. */
async function pairReserve(pair) {
  for (let i = 0; i < 20; i++) {
    // 페어링 코드는 추측 가능하면 안 되므로 Math.random 대신 CSPRNG 를 쓴다.
    const c = String(crypto.randomInt(100000, 1000000));
    if (pairsInKv()) {
      if (await kvSetNXJSON(PAIR_KV_PREFIX + c, pair, Math.ceil(SYNC_PAIR_TTL_MS / 1000))) return c;
      continue;
    }
    if (!pendingPairs.has(c)) { pendingPairs.set(c, pair); return c; }
  }
  return null;
}

function tgPostJson(method, body) {
  return new Promise((resolve, reject) => {
    if (!SYNC_ENABLED) return reject(new Error('TELEGRAM_BOT_TOKEN not set'));
    const json = Buffer.from(JSON.stringify(body || {}));
    const opts = {
      method: 'POST',
      hostname: 'api.telegram.org',
      path: `/bot${TELEGRAM_BOT_TOKEN}/${method}`,
      headers: { 'Content-Type': 'application/json', 'Content-Length': json.length },
      timeout: 30_000,
    };
    const r = https.request(opts, (resp) => {
      let buf = '';
      resp.on('data', (c) => { buf += c.toString('utf8'); });
      resp.on('end', () => {
        try {
          const j = JSON.parse(buf);
          if (j.ok) resolve(j.result);
          else reject(new Error(`telegram ${method}: ${j.description || resp.statusCode}`));
        } catch (e) { reject(e); }
      });
    });
    r.on('error', reject);
    r.on('timeout', () => { try { r.destroy(new Error('telegram timeout')); } catch {} });
    r.write(json); r.end();
  });
}

function tgPostMultipart(method, fields, fileField, fileName, fileBuffer, contentType) {
  return new Promise((resolve, reject) => {
    if (!SYNC_ENABLED) return reject(new Error('TELEGRAM_BOT_TOKEN not set'));
    const boundary = '----seed' + crypto.randomBytes(8).toString('hex');
    const parts = [];
    for (const [k, v] of Object.entries(fields || {})) {
      parts.push(Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${String(v)}\r\n`,
        'utf8'));
    }
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${fileField}"; filename="${fileName}"\r\nContent-Type: ${contentType}\r\n\r\n`,
      'utf8'));
    parts.push(fileBuffer);
    parts.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
    const body = Buffer.concat(parts);
    const opts = {
      method: 'POST',
      hostname: 'api.telegram.org',
      path: `/bot${TELEGRAM_BOT_TOKEN}/${method}`,
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': body.length },
      timeout: 60_000,
    };
    const r = https.request(opts, (resp) => {
      let buf = '';
      resp.on('data', (c) => { buf += c.toString('utf8'); });
      resp.on('end', () => {
        try {
          const j = JSON.parse(buf);
          if (j.ok) resolve(j.result);
          else reject(new Error(`telegram ${method}: ${j.description || resp.statusCode}`));
        } catch (e) { reject(e); }
      });
    });
    r.on('error', reject);
    r.on('timeout', () => { try { r.destroy(new Error('telegram timeout')); } catch {} });
    r.write(body); r.end();
  });
}

function tgDownloadFile(filePath) {
  return new Promise((resolve, reject) => {
    const opts = {
      method: 'GET',
      hostname: 'api.telegram.org',
      path: `/file/bot${TELEGRAM_BOT_TOKEN}/${filePath}`,
      timeout: 30_000,
    };
    const r = https.request(opts, (resp) => {
      if (resp.statusCode !== 200) {
        reject(new Error('download status ' + resp.statusCode));
        resp.resume(); return;
      }
      const chunks = [];
      resp.on('data', (c) => chunks.push(c));
      resp.on('end', () => resolve(Buffer.concat(chunks)));
    });
    r.on('error', reject);
    r.on('timeout', () => { try { r.destroy(new Error('download timeout')); } catch {} });
    r.end();
  });
}

// ---------- 자격증명(cred) ----------
//
// 형식: `v2:<chatId>:<발급시각ms>:<서명>`
//
// 🔴 v1(`<chatId>:<서명>`)에는 **발급 시각도 버전도 없었다.** 한 번 새면 영구 유효였고,
//    `/api/sync/disconnect` 를 눌러도 서버가 무상태라 그 cred 는 계속 먹혔다. 무효화할
//    유일한 방법이 봇 토큰 교체인데 그러면 전체 사용자가 같이 끊긴다.
//    → 발급 시각을 서명에 넣어 **만료**를 두고, 계정별 **폐기 시점**을 저장해 해제가
//      실제로 동작하게 했다.
//
// ⚠️ **v1 cred 는 더 이상 받지 않는다.** 앱은 401 을 받으면 cred 를 지우므로
//    (app.js 의 syncPushNow/syncPullNow) 사용자는 **한 번만 다시 페어링**하면 된다.
const CRED_VERSION = 'v2';
const CRED_TTL_MS = Math.max(1, Number(process.env.SYNC_CRED_TTL_DAYS) || 180) * 24 * 60 * 60 * 1000;
const REVOKED_KEY = 'seed:sync:revoked';   // { [chatId]: 이 시각 이전 발급분은 폐기 }
const REVOKED_FILE = path.join(DATA_DIR, 'sync-revoked.json');
let _revokedCache = { at: 0, map: null };

function credSig(payload) {
  return crypto.createHmac('sha256', SYNC_SECRET).update(payload).digest('hex').slice(0, 32);
}

function signCred(chatId, issuedAt = Date.now()) {
  const payload = `${CRED_VERSION}:${chatId}:${issuedAt}`;
  return `${payload}:${credSig(payload)}`;
}

/**
 * 서명·형식·만료를 본다(동기). **폐기 여부는 credRevoked 로 따로 확인한다** —
 * 저장소를 읽어야 해서 비동기이기 때문이다.
 * @returns {{chatId: string, issuedAt: number} | null}
 */
function verifyCred(s) {
  if (!s || typeof s !== 'string') return null;
  const parts = s.split(':');
  if (parts.length !== 4 || parts[0] !== CRED_VERSION) return null;   // v1 은 거부 → 앱이 재페어링
  const [, chatId, issuedAtRaw, sig] = parts;
  if (!/^-?\d{1,20}$/.test(chatId)) return null;
  if (!/^\d{10,16}$/.test(issuedAtRaw)) return null;
  const expected = credSig(`${CRED_VERSION}:${chatId}:${issuedAtRaw}`);
  if (sig.length !== expected.length) return null;
  try {
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  } catch { return null; }
  const issuedAt = Number(issuedAtRaw);
  if (!Number.isFinite(issuedAt) || Date.now() - issuedAt > CRED_TTL_MS) return null;   // 만료
  return { chatId, issuedAt };
}

/** 폐기 목록. 공지와 같은 방식 — Upstash 우선, 없으면 파일. */
async function loadRevoked() {
  if (_revokedCache.map && Date.now() - _revokedCache.at < 30_000) return _revokedCache.map;
  let map = {};
  try {
    if (upstashEnabled()) {
      const raw = await upstashCmd(['GET', REVOKED_KEY]);
      if (raw) {
        const o = JSON.parse(raw);
        if (o && typeof o === 'object' && !Array.isArray(o)) map = o;
      }
    } else {
      const o = readJSON(REVOKED_FILE, {});
      if (o && typeof o === 'object' && !Array.isArray(o)) map = o;
    }
  } catch (e) {
    logLine('warn', 'sync.revoked.load', { err: String(e) });
    // 🔴 못 읽었으면 **캐시에 넣지 않는다.** 빈 목록을 30초 붙잡으면 그동안 폐기가 무시된다.
    return _revokedCache.map || {};
  }
  _revokedCache = { at: Date.now(), map };
  return map;
}

/** 이 계정의 기존 cred 를 전부 폐기한다(해제 시점 기록). */
async function revokeCredsFor(chatId) {
  const map = await loadRevoked();
  const next = { ...map, [String(chatId)]: Date.now() };
  // TTL 이 지난 폐기 기록은 어차피 만료로 걸리므로 정리한다(목록 무한 증가 방지).
  const cutoff = Date.now() - CRED_TTL_MS;
  for (const [k, v] of Object.entries(next)) if (Number(v) < cutoff) delete next[k];
  if (upstashEnabled()) await upstashCmd(['SET', REVOKED_KEY, JSON.stringify(next)]);
  else writeJSON(REVOKED_FILE, next);
  _revokedCache = { at: Date.now(), map: next };
}

async function credRevoked(chatId, issuedAt) {
  try {
    const at = Number((await loadRevoked())[String(chatId)] || 0);
    return at > 0 && issuedAt < at;
  } catch {
    return false;   // 저장소 장애로 정상 사용자를 막지는 않는다
  }
}

/** 세 동기화 핸들러가 함께 쓰는 인증 — 서명·만료·폐기를 한 벌로 본다. */
async function authSync(req, res) {
  const claim = verifyCred(getCredFromHeaders(req));
  if (!claim) { reply(res, 401, { ok: false, error: 'bad-cred' }); return null; }
  if (await credRevoked(claim.chatId, claim.issuedAt)) {
    reply(res, 401, { ok: false, error: 'revoked', hint: '해제된 자격입니다. 다시 페어링해주세요.' });
    return null;
  }
  return claim.chatId;
}

function gcPendingPairs() {
  const now = Date.now();
  for (const [k, v] of pendingPairs) {
    if (v.confirmCreatedAt) {
      // 2단계 (4자리 확인 대기) 만료
      if (now - v.confirmCreatedAt > SYNC_CONFIRM_TTL_MS) pendingPairs.delete(k);
    } else {
      // 1단계 (6자리 코드 발급, /start 대기) 만료
      if (now - v.createdAt > SYNC_PAIR_TTL_MS) pendingPairs.delete(k);
    }
  }
}

/**
 * 텔레그램에서 들어온 메시지 1건 처리 — `/start link_<6자리>` 면 4자리 확인 코드를 보낸다.
 * 롱폴링(상시 서버)과 웹훅(서버리스)이 같이 쓴다.
 */
async function handlePairingMessage(msg) {
  if (!msg || !msg.text || !msg.chat) return;
  const m = /^\/start\s+link_(\d{6})\b/.exec(msg.text);
  if (!m) return;
  const code = m[1];
  const pair = await pairGet(code);
  if (!pair) {
    // 만료/잘못된 코드
    try {
      await tgPostJson('sendMessage', {
        chat_id: msg.chat.id,
        text: '⚠️ 페어링 코드가 만료됐거나 유효하지 않습니다. 앱에서 새 코드를 받아주세요.',
      });
    } catch {}
    return;
  }
  pair.chatId = String(msg.chat.id);
  pair.userName = msg.from?.first_name || msg.chat?.first_name || '';
  pair.pairedAt = Date.now();
  // 2단계: 4자리 확인 코드 발급 (어깨너머 도용 차단)
  pair.confirmCode = String(crypto.randomInt(1000, 10000));
  pair.confirmCreatedAt = Date.now();
  pair.confirmAttempts = 0;
  await pairSet(code, pair);
  try {
    await tgPostJson('sendMessage', {
      chat_id: msg.chat.id,
      text: `🔐 Seed Ledger 페어링 확인 코드\n\n*${pair.confirmCode}*\n\n앱에 이 4자리를 5분 안에 입력해주세요. 본인이 시작한 페어링이 아니라면 그냥 무시하시면 자동으로 폐기됩니다.`,
      parse_mode: 'Markdown',
    });
  } catch (e) {
    logLine('warn', 'tg.pair.confirm-send-fail', { err: String(e) });
    // 메시지 못 보낸 경우 페어링 폐기 (사용자가 4자리 못 받음 → 입력 불가)
    await pairDel(code);
    return;
  }
  logLine('info', 'tg.pair.confirm-sent', { code, chatId: pair.chatId });
}

async function startPairingPoller() {
  if (syncPollerActive) return;
  syncPollerActive = true;
  const stopAt = Date.now() + SYNC_POLL_TTL_MS;
  logLine('info', 'tg.poll.start');
  try {
    while (syncPollerActive && Date.now() < stopAt && pendingPairs.size > 0) {
      try {
        const updates = await tgPostJson('getUpdates', {
          offset: syncPollerOffset || undefined,
          timeout: 25,
          allowed_updates: ['message'],
        });
        for (const u of (updates || [])) {
          if (u.update_id >= syncPollerOffset) syncPollerOffset = u.update_id + 1;
          await handlePairingMessage(u.message);
        }
        gcPendingPairs();
      } catch (e) {
        logLine('warn', 'tg.poll.iter', { err: String(e) });
        await new Promise(r => setTimeout(r, 3000));
      }
    }
  } finally {
    syncPollerActive = false;
    logLine('info', 'tg.poll.stop', { remaining: pendingPairs.size });
  }
}

async function bootTelegram() {
  if (!SYNC_ENABLED) {
    logLine('info', 'sync.disabled', { reason: 'TELEGRAM_BOT_TOKEN env var not set' });
    return;
  }
  try {
    const me = await tgPostJson('getMe', {});
    TELEGRAM_BOT_USERNAME = me.username || '';
    // 다른 인스턴스가 webhook 을 걸어둔 적 있다면 폴링이 막혀서 충돌. 보장 차원에서 webhook 해제.
    // 웹훅 모드에서는 반대로 **지우면 안 된다**(그게 우리 수신 경로다).
    if (!TG_WEBHOOK_MODE) {
      try { await tgPostJson('deleteWebhook', { drop_pending_updates: false }); } catch {}
    }
    logLine('info', 'sync.enabled', { bot: TELEGRAM_BOT_USERNAME });
  } catch (e) {
    logLine('error', 'sync.boot.fail', { err: String(e) });
  }
}
if (BACKGROUND_JOBS_ON) setTimeout(bootTelegram, 2000);

// POST /api/telegram/webhook — 텔레그램이 봇에 온 메시지를 밀어 준다(웹훅 모드).
// setWebhook 때 넣은 secret_token 을 텔레그램이 X-Telegram-Bot-Api-Secret-Token 헤더로
// 돌려준다. 이 값이 맞아야만 처리한다(fail-closed). 그 외에는 누구나 가짜 /start 를 보낼 수 있다.
async function handleTelegramWebhook(req, res) {
  if (req.method !== 'POST') return reply(res, 405, { ok: false, error: 'POST only' });
  if (!SYNC_ENABLED) return reply(res, 503, { ok: false, error: 'sync-disabled' });
  if (!TELEGRAM_WEBHOOK_SECRET) {
    logLine('warn', 'tg.webhook.no-secret', {});
    return reply(res, 503, { ok: false, error: 'webhook-secret-not-configured' });
  }
  const got = String(req.headers['x-telegram-bot-api-secret-token'] || '');
  let okSecret = false;
  try {
    const a = Buffer.from(got), b = Buffer.from(TELEGRAM_WEBHOOK_SECRET);
    okSecret = a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch { okSecret = false; }
  if (!okSecret) {
    logLine('warn', 'tg.webhook.unauthorized', { ip: clientIp(req) });
    return reply(res, 401, { ok: false, error: 'unauthorized' });
  }
  let update = null;
  try { update = JSON.parse((await readBody(req, 256 * 1024)) || 'null'); } catch { update = null; }
  // 처리 실패도 200 으로 답한다 — 텔레그램은 200 이 아니면 같은 업데이트를 계속 다시 보낸다.
  try {
    if (update && update.message) await handlePairingMessage(update.message);
  } catch (e) {
    logLine('warn', 'tg.webhook.handle', { err: String(e) });
  }
  return reply(res, 200, { ok: true });
}

// ---------- 일일 주식 뉴스 푸시 (매일 09:30 / 18:00 KST) ----------
// 자산 포트폴리오 주식 뉴스(사이트에 표시되는 최신 뉴스)를 제목+요약으로 정리해
// 텔레그램 채팅방(TELEGRAM_NEWS_CHAT_ID)으로 하루 두 번 자동 발송한다.
//
// 봇 토큰은 뉴스 전용 TELEGRAM_NEWS_BOT_TOKEN 을 사용한다. 이렇게 분리하면
// 기기 동기화용 봇(TELEGRAM_BOT_TOKEN)과 뉴스 발송용 봇을 서로 다른 봇으로
// 운영할 수 있다. 미설정 시 TELEGRAM_BOT_TOKEN 으로 폴백(하위 호환).
const NEWS_BOT_TOKEN = (process.env.TELEGRAM_NEWS_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || '').trim();
const NEWS_PUSH_CHAT_ID = (process.env.TELEGRAM_NEWS_CHAT_ID || '').trim();
// 뉴스 메시지 하단에 항상 붙이는 사이트 주소. env 로 재정의 가능.
// Vercel 은 운영 도메인을 VERCEL_PROJECT_PRODUCTION_URL(https:// 없이)로 넣어 준다.
const PUBLIC_SITE_URL = (process.env.PUBLIC_SITE_URL
  || (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : '')
  || 'https://seed-ledger-six.vercel.app').trim();
const NEWS_PUSH_ENABLED = !!(NEWS_BOT_TOKEN && NEWS_PUSH_CHAT_ID);
// 발송 시각 (KST). { hour, minute } 객체 배열로 분 단위까지 지정.
const NEWS_PUSH_SLOTS_KST = [
  { hour: 9, minute: 30 },
  { hour: 18, minute: 0 },
];
const NEWS_PUSH_WINDOW_MIN = 5;         // slot 분 ±N분 윈도우 안에서 1회 발송(in-process 틱용)
const NEWS_PUSH_COUNT = 10;             // 발송할 뉴스 건수

// 외부 트리거(`?scheduled=1`)가 slot 을 인정해 주는 유예 시간(분).
//
// 🔴 **짧게 조이지 말 것. 실측 없이 숫자를 고르지도 말 것.**
//    처음에 인계 문서의 "GHA cron 은 100~150분 늦는다"를 믿고 240분으로 잡았는데,
//    **이 저장소의 실제 실행 이력은 260~276분**이었다(`gh run list` 로 8회 확인):
//      아침 slot(09:30) 트리거 도착 = KST 13:52~14:04
//      저녁 slot(18:00) 트리거 도착 = KST 22:25~22:36
//    240 이면 두 창이 각각 13:30·22:00 에 닫혀 **트리거가 전부 유예 밖으로 떨어진다.**
//    게다가 유예 밖 응답이 200(`skipped`)이라 GitHub Actions 는 **계속 초록불**이다 —
//    일일 뉴스가 조용히 끊기고 아무도 모른다. ("성공"은 "일을 했다"가 아니다)
//
// 20회 실측(`gh run list`): 최소 209 · 평균 267 · **최대 356분**
// (2026-09-07 저녁분이 KST 23:56 도착 — 자정까지 4분 남았다).
// 즉 **자정을 넘겨 도착하는 일이 실제로 일어날 수 있고**, 그러면 날짜가 바뀌어
// slot 을 못 찾고 그날 저녁 뉴스가 조용히 사라진다.
// → 유예는 420분(관측 최대 +64분)으로 두고, 자정을 넘긴 트리거는
//   **전날 slot 으로 넘겨 받는다**(triggerSlot 의 wrap).
// 발송 상한은 유예가 아니라 **slot 키**가 지킨다 — 하루에 인정되는 키는 2개뿐이다.
const NEWS_TRIGGER_GRACE_MIN = Math.max(5, Number(process.env.NEWS_TRIGGER_GRACE_MIN) || 420);

// 외부 트리거 공유 비밀. 설정되어 있으면 `?scheduled=1` 에 요구한다.
// 미설정이면 예전처럼 열려 있다 — 설정을 강제하면 갱신 전까지 뉴스가 끊기므로,
// 잠그는 것은 사람이 GitHub Secret 을 넣은 뒤에 켜지도록 했다.
const NEWS_CRON_SECRET = (process.env.NEWS_CRON_SECRET || '').trim();
// 중복 발송 방지. 예전에는 `lastNewsPushSlot` 변수 하나(프로세스 메모리)였다 — Render 가
// 잠들었다 깨면 지워지고, 서버리스처럼 인스턴스가 여럿이면 서로 모른다. 이제는 slot 키
// (YYYY-MM-DD:HH:MM)를 Upstash 에 SET NX 로 선점한다. Upstash 가 없으면 프로세스 메모리.
const NEWS_SLOT_KV_PREFIX = 'seed:newsslot:';
const NEWS_SLOT_TTL_SEC = 3 * 24 * 60 * 60;
function claimNewsSlot(key) { return kvClaim(NEWS_SLOT_KV_PREFIX + key, NEWS_SLOT_TTL_SEC); }
function releaseNewsSlot(key) { return kvRelease(NEWS_SLOT_KV_PREFIX + key); }
let lastManualNewsPush = 0;             // 수동 트리거 쿨다운용 타임스탬프

/**
 * HTML parse_mode 용 escape.
 *
 * ⚠️ 예전 주석은 "텔레그램은 & < > 만 escape 하면 됨"이었는데, 그건 **텍스트 노드에만**
 *    맞는 말이다. 이 함수의 결과는 `<a href="...">` 의 **속성값**으로도 들어가므로
 *    `"` 도 반드시 막아야 한다. 뉴스 URL 은 외부에서 온 값이고, 인코딩되지 않은 `"` 가
 *    하나라도 섞이면 태그가 깨져 `sendMessage` 가 `can't parse entities` 로 실패한다 —
 *    그러면 **그 회차 일일 뉴스가 통째로 안 나가고 로그에만 남는다**(캐시 TTL 동안
 *    재시도도 같은 이유로 실패한다).
 */
function tgEscapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// 뉴스 전용 봇 토큰으로 sendMessage 호출 (동기화용 tgPostJson 과 토큰 분리).
function tgSendNews(method, body) {
  return new Promise((resolve, reject) => {
    if (!NEWS_BOT_TOKEN) return reject(new Error('TELEGRAM_NEWS_BOT_TOKEN not set'));
    const json = Buffer.from(JSON.stringify(body || {}));
    const opts = {
      method: 'POST',
      hostname: 'api.telegram.org',
      path: `/bot${NEWS_BOT_TOKEN}/${method}`,
      headers: { 'Content-Type': 'application/json', 'Content-Length': json.length },
      timeout: 30_000,
    };
    const r = https.request(opts, (resp) => {
      let buf = '';
      resp.on('data', (c) => { buf += c.toString('utf8'); });
      resp.on('end', () => {
        try {
          const j = JSON.parse(buf);
          if (j.ok) resolve(j.result);
          else reject(new Error(`telegram ${method}: ${j.description || resp.statusCode}`));
        } catch (e) { reject(e); }
      });
    });
    r.on('error', reject);
    r.on('timeout', () => { try { r.destroy(new Error('telegram timeout')); } catch {} });
    r.write(json); r.end();
  });
}

// KST 기준 날짜/시/분 분해.
function kstClockParts(d = new Date()) {
  const s = d.toLocaleString('sv', { timeZone: 'Asia/Seoul' }); // "YYYY-MM-DD HH:MM:SS"
  const [date, time] = s.split(' ');
  const [hour, minute] = time.split(':').map(Number);
  return { date, hour, minute };
}

// 최신 뉴스 NEWS_PUSH_COUNT 건을 제목+요약으로 묶어 텔레그램 메시지로 발송.
async function sendDailyNews(reason) {
  if (!NEWS_BOT_TOKEN) { logLine('warn', 'newspush.skip', { reason: 'no-token' }); return false; }
  if (!NEWS_PUSH_CHAT_ID) { logLine('warn', 'newspush.skip', { reason: 'no-chat-id' }); return false; }

  let news = [];
  try {
    news = await fetchStockNews(NEWS_PUSH_COUNT, '');
  } catch (e) {
    logLine('error', 'newspush.fetch.fail', { err: String(e) });
  }
  if (!Array.isArray(news) || !news.length) {
    logLine('warn', 'newspush.empty', { reason });
    return false;
  }

  const { date, hour, minute } = kstClockParts();
  const hh = String(hour).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  const header =
    `📈 <b>오늘의 주식 뉴스</b> · ${date} ${hh}:${mm}\n` +
    `자산 포트폴리오 관련 최신 뉴스 ${Math.min(news.length, NEWS_PUSH_COUNT)}건`;

  const items = news.slice(0, NEWS_PUSH_COUNT).map((n, i) => {
    const title = tgEscapeHtml(n.title || '');
    const url = safeNewsUrl(n.url || '');
    const src = tgEscapeHtml(n.source || '');
    const summary = tgEscapeHtml((n.summary || '').slice(0, 120));
    const head = url
      ? `${i + 1}. <a href="${tgEscapeHtml(url)}">${title}</a>`
      : `${i + 1}. ${title}`;
    const meta = src ? `   <i>${src}</i>` : '';
    const sum = summary ? `   ${summary}` : '';
    return [head, meta, sum].filter(Boolean).join('\n');
  });

  // 메시지 하단에 항상 사이트 주소 링크를 붙인다.
  const footer = `🔗 <a href="${tgEscapeHtml(PUBLIC_SITE_URL)}">자산 포트폴리오 사이트 바로가기 →</a>`;

  // 텔레그램 메시지 길이 한도(4096자) 안전 여유. 넘으면 뉴스 본문에서 잘라내되 푸터는 보존.
  let body = [header, ...items].join('\n\n');
  const maxBody = 3900 - footer.length - 2;
  if (body.length > maxBody) body = body.slice(0, maxBody) + '\n…';
  const text = `${body}\n\n${footer}`;

  try {
    await tgSendNews('sendMessage', {
      chat_id: NEWS_PUSH_CHAT_ID,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    });
    logLine('info', 'newspush.sent', { count: items.length, reason, slot: `${date}:${hh}:${mm}` });
    return true;
  } catch (e) {
    logLine('error', 'newspush.send.fail', { err: String(e) });
    return false;
  }
}

// 현재 KST 시각에 해당하는 발송 slot(`{hour,minute}`) 을 찾아 반환. 윈도우 밖이면 null.
// 윈도우: slot.minute 이상 slot.minute+NEWS_PUSH_WINDOW_MIN 미만 (같은 시각 hour 안에서만 매칭).
function currentNewsSlot(parts) {
  for (const slot of NEWS_PUSH_SLOTS_KST) {
    if (parts.hour !== slot.hour) continue;
    if (parts.minute < slot.minute) continue;
    if (parts.minute >= slot.minute + NEWS_PUSH_WINDOW_MIN) continue;
    return slot;
  }
  return null;
}

function slotKey(date, slot) {
  const hh = String(slot.hour).padStart(2, '0');
  const mm = String(slot.minute).padStart(2, '0');
  return `${date}:${hh}:${mm}`;
}

/** 'YYYY-MM-DD' 의 하루 전. 자정을 넘겨 도착한 트리거를 전날 slot 으로 묶을 때 쓴다. */
function prevDate(d) {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() - 1);
  return t.toISOString().slice(0, 10);
}

/**
 * 외부 트리거가 인정받을 slot — slot 시각부터 NEWS_TRIGGER_GRACE_MIN 분 안이면 그 slot.
 * 여러 개가 걸리면 **가장 최근** slot. 유예 밖이면 null(=발송하지 않는다).
 *
 * @returns {{ slot: {hour:number,minute:number}, date: string } | null}
 *   `date` 는 **그 slot 이 속한 날짜**다. 자정을 넘겨 도착하면 전날이 된다 —
 *   오늘 날짜로 키를 만들면 어제 저녁분이 오늘 키를 먹어 오늘 아침 발송이 막힌다.
 *
 * 예전에는 slot 을 못 찾으면 `${date}:${hour}:adhoc` 키로 **그냥 발송**했다. 키가
 * 시간마다 새로 생기므로 주석이 말하던 "하루 2회"가 아니라 **하루 24회**가 상한이었다.
 */
function triggerSlot(parts) {
  const nowMin = parts.hour * 60 + parts.minute;
  let best = null;
  let bestAge = Infinity;
  for (const s of NEWS_PUSH_SLOTS_KST) {
    let age = nowMin - (s.hour * 60 + s.minute);
    let date = parts.date;
    if (age < 0) {
      // 자정을 넘겨 도착했다 — 전날 slot 으로 본다(실측 최대 지연이 356분이었다)
      age += 24 * 60;
      date = prevDate(parts.date);
    }
    if (age > NEWS_TRIGGER_GRACE_MIN) continue;
    if (age < bestAge) { best = { slot: s, date }; bestAge = age; }
  }
  return best;
}

/** 외부 트리거 비밀 확인 — 헤더 또는 ?key=. timing-safe 비교. */
function cronSecretOk(req, url) {
  const got = String(req.headers['x-cron-secret'] || url.searchParams.get('key') || '');
  if (!got) return false;
  try {
    const a = Buffer.from(got), b = Buffer.from(NEWS_CRON_SECRET);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch { return false; }
}

// 1분 주기 틱 — KST 09:30 / 18:00 윈도우 안에서 1회만 발송.
// 윈도우 + slot dedupe 로 setInterval 드리프트/중복을 흡수한다.
function newsPushTick() {
  if (!NEWS_PUSH_ENABLED) return;
  const parts = kstClockParts();
  const slot = currentNewsSlot(parts);
  if (!slot) return;
  const key = slotKey(parts.date, slot);
  // slot 선점 (GitHub Actions HTTP 트리거와 중복 발송 방지). 실패 시 해제 → 다음 트리거 재시도.
  claimNewsSlot(key)
    .then(async (got) => {
      if (!got) return;
      const ok = await sendDailyNews('scheduled');
      if (!ok) await releaseNewsSlot(key);
    })
    .catch(async (e) => {
      await releaseNewsSlot(key);
      logLine('error', 'newspush.tick.fail', { err: String(e) });
    });
}

/** 정해진 slot 으로 1회 발송. 이미 나간 slot 이면 건너뛴다(외부 트리거·Cron 공용). */
async function runScheduledNews(matched, reason) {
  const key = slotKey(matched.date, matched.slot);
  if (!(await claimNewsSlot(key))) {
    return { status: 200, body: { ok: true, skipped: 'already-sent', slot: key } };
  }
  let sent = false;
  try { sent = await sendDailyNews(reason); }
  finally { if (!sent) await releaseNewsSlot(key); }
  return { status: sent ? 200 : 502, body: { ok: sent, slot: key } };
}

// Vercel Hobby 의 Cron 은 "그 UTC 시각의 1시간 안 아무 때"에 실행된다. 09:30 slot 을
// `30 0 * * *` 로 걸어도 09:00~09:59 사이에 올 수 있다. slot 보다 **먼저** 오면
// triggerSlot 은 전날 저녁 slot 으로 보고 유예 밖이라 건너뛰므로, Cron 경로에서만
// slot 30분 전부터 그 slot 으로 인정한다. (외부 트리거 `?scheduled=1` 은 예전 그대로.)
const NEWS_CRON_EARLY_MIN = 30;
function cronSlot(parts, earlyMin = NEWS_CRON_EARLY_MIN) {
  const nowMin = parts.hour * 60 + parts.minute;
  for (const s of NEWS_PUSH_SLOTS_KST) {
    const ahead = (s.hour * 60 + s.minute) - nowMin;
    if (ahead > 0 && ahead <= earlyMin) return { slot: s, date: parts.date };
  }
  return triggerSlot(parts);
}

// ---------- Vercel Cron ----------
// Vercel 은 Cron 요청에 `Authorization: Bearer <CRON_SECRET>` 를 붙인다(CRON_SECRET 환경변수를
// 넣었을 때만). fail-closed — 비밀이 없으면 아무것도 하지 않고 503.
const VERCEL_CRON_SECRET = (process.env.CRON_SECRET || '').trim();

function vercelCronAuthOk(req) {
  const m = /^Bearer\s+(.+)$/i.exec(String(req.headers['authorization'] || ''));
  const got = m ? m[1].trim() : '';
  if (!got || !VERCEL_CRON_SECRET) return false;
  try {
    const a = Buffer.from(got), b = Buffer.from(VERCEL_CRON_SECRET);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch { return false; }
}

async function handleCron(req, res, urlPath) {
  if (req.method !== 'GET') return reply(res, 405, { ok: false, error: 'GET only' });
  if (!VERCEL_CRON_SECRET) {
    logLine('warn', 'cron.no-secret', { path: urlPath });
    return reply(res, 503, { ok: false, error: 'cron-secret-not-configured', hint: 'Vercel 환경변수 CRON_SECRET 을 넣으세요.' });
  }
  if (!vercelCronAuthOk(req)) {
    logLine('warn', 'cron.unauthorized', { path: urlPath, ip: clientIp(req) });
    return reply(res, 401, { ok: false, error: 'unauthorized' });
  }
  const job = urlPath.slice('/api/cron/'.length);

  // 뉴스 — am/pm 두 개로 나눈 건 Cron 항목이 하나에 시각 하나라서다. 어느 slot 인지는 시계로 정한다.
  if (job === 'news-am' || job === 'news-pm') {
    if (!NEWS_PUSH_ENABLED) return reply(res, 503, { ok: false, error: !NEWS_BOT_TOKEN ? 'no-token' : 'no-chat-id' });
    const matched = cronSlot(kstClockParts());
    if (!matched) return reply(res, 200, { ok: true, skipped: 'outside-window' });
    const r = await runScheduledNews(matched, `vercel-cron:${job}`);
    return reply(res, r.status, r.body);
  }

  // 하루 한 번 — 상시 서버에서 setInterval 이 하던 이벤트·종목 마스터 갱신.
  if (job === 'daily') {
    const t0 = Date.now();
    const [ev, ms] = await Promise.allSettled([refreshEvents(), buildStockMaster()]);
    logLine('info', 'cron.daily', { ms: Date.now() - t0, events: ev.status, master: ms.status });
    return reply(res, 200, { ok: true, job, ms: Date.now() - t0 });
  }

  return reply(res, 404, { ok: false, error: 'unknown-job' });
}

// 🔴 테스트에서는 스케줄러를 띄우지 않는다.
//    `loadDotEnv()` 는 무조건 돌아 .env 의 실제 봇 토큰·채팅ID 를 읽으므로, 테스트가
//    서버를 spawn 하면 이 틱도 같이 떴다. 테스트 코드는 발송 엔드포인트를 조심해서
//    부르지 않지만 **스케줄러는 그것과 무관하게 시계만 본다** — KST 09:30~09:34 /
//    18:00~18:04 에 `npm test` 를 돌리면 공개 채널로 진짜 뉴스가 나갔다.
//    (라운드 25 실발송 사고와 같은 문. 2026-09-12 점검에서 발견)
// 서버리스에서도 띄우지 않는다 — 응답 뒤 함수가 얼면 slot 만 차지하고 발송을 못 끝낸다(거기선 vercel.json crons 가 보낸다).
const NEWS_PUSH_SCHEDULER_ON = NEWS_PUSH_ENABLED && BACKGROUND_JOBS_ON && process.env.NODE_ENV !== 'test';

if (NEWS_PUSH_SCHEDULER_ON) {
  setInterval(newsPushTick, 60_000);
  logLine('info', 'newspush.enabled', { slotsKst: NEWS_PUSH_SLOTS_KST, count: NEWS_PUSH_COUNT });
} else if (NEWS_PUSH_ENABLED) {
  logLine('info', 'newspush.scheduler-off', { reason: process.env.NODE_ENV === 'test' ? 'NODE_ENV=test' : 'no-background-jobs' });
} else {
  logLine('info', 'newspush.disabled', {
    reason: !NEWS_BOT_TOKEN ? 'no-token' : 'no-chat-id',
  });
}

// GET /api/news-push-now — 외부 스케줄러(GitHub Actions) / 수동 검증용 트리거.
// 항상 고정 채팅방으로만 발송.
//   ?scheduled=1 : 스케줄 트리거. KST 시각 slot 으로 in-process 틱과 중복 발송 방지
//                  (같은 slot 이미 발송 시 skip). GitHub Actions 가 이 형태로 호출.
//   (파라미터 없음) : 수동 테스트. slot 무관, 30초 쿨다운.
async function handleNewsPushNow(req, res) {
  if (req.method !== 'GET') return reply(res, 405, { ok: false, error: 'GET only' });
  if (!NEWS_BOT_TOKEN) return reply(res, 503, { ok: false, error: 'no-token' });
  if (!NEWS_PUSH_CHAT_ID) return reply(res, 503, { ok: false, error: 'no-chat-id' });

  const url = new URL(req.url, 'http://x');
  if (url.searchParams.get('scheduled') === '1') {
    // 🔴 이 경로는 인증이 없다(GitHub Actions 가 부른다). 예전에는 slot 을 못 찾으면
    //    `${date}:${hour}:adhoc` 키로 그냥 발송해서, 주석이 말하던 "하루 2회"가 아니라
    //    **하루 24회**까지 나갈 수 있었다. 더 나쁜 것은 09:00 에 때리면 키가 09:30 슬롯으로
    //    잡혀 **정규 발송이 `already-sent` 로 건너뛰어졌다** — 외부인이 발송 시각을 정하고
    //    정규 발송을 가로챌 수 있었다. (2026-09-12 점검)
    // 🔴 fail-closed. 예전에는 `if (NEWS_CRON_SECRET && !cronSecretOk(...))` 였다 —
    //    **시크릿이 비면 조건이 거짓이 되어 검사가 통째로 사라졌다.** 남는 방어선은
    //    창(graceMin)·IP 속도제한·slot 중복차단뿐이라, 창 안에서 외부인이 정규 발송을
    //    먼저 눌러버릴 수 있었다. 같은 저장소의 `/api/broadcast` 나 형제 프로젝트
    //    budongsan `/api/telegram/announce` 는 처음부터 fail-closed 였는데 여기만
    //    열려 있었다(2026-09-24 · 프로덕션 `secretRequired:false` 로 확인).
    //
    //    ⚠️ **대가**: 시크릿이 없으면 정규 발송도 멈춘다(503). 그게 조용히 열려 있는
    //    것보다 낫다 — 503 이면 워크플로 스텝이 빨갛게 실패해서 사람이 알아챈다.
    //    🔴 Render 환경변수와 GitHub Secret **두 곳에 같은 값**이 있어야 한다.
    if (!NEWS_CRON_SECRET) {
      logLine('warn', 'newspush.cron.no-secret', {});
      return reply(res, 503, {
        ok: false,
        error: 'cron-secret-not-configured',
        hint: 'NEWS_CRON_SECRET 을 Render 환경변수와 GitHub Secret 양쪽에 등록하세요.',
      });
    }
    if (!cronSecretOk(req, url)) {
      logLine('warn', 'newspush.cron.unauthorized', { ip: clientIp(req) });
      return reply(res, 401, { ok: false, error: 'unauthorized' });
    }
    if (rateLimited('news-push', clientIp(req), 10)) return replyRateLimited(res);

    const parts = kstClockParts();
    const matched = triggerSlot(parts);
    if (!matched) {
      // 200 으로 답한다 — GitHub Actions 의 `curl -fsS` 는 4xx 에서 스텝을 실패시킨다.
      return reply(res, 200, {
        ok: true,
        skipped: 'outside-window',
        hint: `발송 slot 기준 ${NEWS_TRIGGER_GRACE_MIN}분 유예 밖입니다.`,
      });
    }
    const r = await runScheduledNews(matched, 'scheduled-http');
    return reply(res, r.status, r.body);
  }

  // ⚠️ 여기부터는 **수동 발송** 경로다.
  //    예전에는 인증이 전혀 없고 30초 쿨다운만 있어서, URL 을 아는 사람이면 누구나
  //    공개 채널로 하루 2,880번까지 발송을 시킬 수 있었다(라운드 25 의 실발송 사고와 같은 문). 
  //    cron 이 쓰는 위쪽 `?scheduled=1` 경로는 slot dedupe 로 하루 2회가 상한이라 그대로 두고,
  //    무제한으로 열려 있던 이 경로만 관리자 인증을 요구한다.
  if (!ADMIN_TOKEN) {
    return reply(res, 503, { ok: false, error: 'admin-disabled', hint: '수동 발송은 ADMIN_TOKEN 설정이 필요합니다.' });
  }
  if (!isAdminReq(req)) {
    // ⚠️ `x-forwarded-for` 의 맨 앞 값을 직접 쓰지 말 것 — 클라이언트가 위조할 수 있다.
    //    여기는 로그에만 쓰이지만, 위조된 IP 가 남으면 나중에 침입을 조사할 때 엉뚱한
    //    주소를 쫓게 된다. 라운드 31 이 만든 clientIp() 를 이 한 곳이 안 쓰고 있었다.
    logLine('warn', 'newspush.unauthorized', { ip: clientIp(req) });
    return reply(res, 401, { ok: false, error: 'unauthorized', hint: '수동 발송은 관리자 토큰이 필요합니다.' });
  }

  const now = Date.now();
  if (now - lastManualNewsPush < 30_000) {
    return reply(res, 429, { ok: false, error: 'cooldown', hint: '30초 후 다시 시도' });
  }
  lastManualNewsPush = now;
  const sent = await sendDailyNews('manual');
  return reply(res, sent ? 200 : 502, { ok: sent });
}

// POST /api/broadcast — admin 전용. 뉴스 봇으로 임의 텍스트를 고정 채널(NEWS_PUSH_CHAT_ID)에 발송.
// 공지 admin 토큰(ADMIN_TOKEN)으로 인증. 포트폴리오 소개글 등 1회성 공지/홍보 발송용.
async function handleBroadcast(req, res) {
  if (req.method !== 'POST') return reply(res, 405, { ok: false, error: 'POST only' });
  if (!ADMIN_TOKEN) return reply(res, 503, { ok: false, error: 'admin-disabled', hint: 'ADMIN_TOKEN 미설정' });
  if (!isAdminReq(req)) return reply(res, 401, { ok: false, error: 'unauthorized' });
  if (!NEWS_BOT_TOKEN) return reply(res, 503, { ok: false, error: 'no-token', hint: 'TELEGRAM_NEWS_BOT_TOKEN/TELEGRAM_BOT_TOKEN 미설정' });
  if (!NEWS_PUSH_CHAT_ID) return reply(res, 503, { ok: false, error: 'no-chat-id', hint: 'TELEGRAM_NEWS_CHAT_ID 미설정' });

  let body;
  try { body = JSON.parse((await readBody(req, 64 * 1024)) || '{}'); }
  catch { return reply(res, 400, { ok: false, error: 'bad-json' }); }

  const text = String(body.text == null ? '' : body.text).replace(/\r\n/g, '\n').trim();
  if (!text) return reply(res, 400, { ok: false, error: 'empty-text' });
  if (text.length > 4096) return reply(res, 400, { ok: false, error: 'too-long', hint: '텔레그램 4096자 제한' });

  // parse_mode 화이트리스트. 기본 plain. 'HTML' | 'Markdown' | 'MarkdownV2' 허용.
  const pm = String(body.parse_mode || '').trim();
  const parseMode = ['HTML', 'Markdown', 'MarkdownV2'].includes(pm) ? pm : null;
  const payload = {
    chat_id: NEWS_PUSH_CHAT_ID,
    text,
    disable_web_page_preview: body.disable_web_page_preview === true, // 기본: 링크 미리보기 표시
  };
  if (parseMode) payload.parse_mode = parseMode;

  try {
    const result = await tgSendNews('sendMessage', payload);
    logLine('info', 'broadcast.sent', { len: text.length, mid: result && result.message_id });
    return reply(res, 200, { ok: true, message_id: result && result.message_id, chat: NEWS_PUSH_CHAT_ID });
  } catch (e) {
    logLine('error', 'broadcast.fail', { err: String(e) });
    return reply(res, 502, { ok: false, error: 'send-failed', detail: String((e && e.message) || e) });
  }
}

// ---------- 공지(notice) ----------
// admin 만 작성/수정/삭제, 누구나 읽기. 영속성 위해 Upstash Redis REST 우선,
// 미설정 시 data/notices.json 파일로 폴백(로컬 개발/임시 — Render Free 에선 휘발).
const ADMIN_TOKEN = (process.env.ADMIN_TOKEN || '').trim();
const UPSTASH_URL = (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/\/+$/, '');
const UPSTASH_TOKEN = (process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
const NOTICES_KEY = 'seed:notices';
const NOTICES_FILE = path.join(DATA_DIR, 'notices.json');
const NOTICE_MAX_TITLE = 200;
const NOTICE_MAX_BODY = 4000;
const NOTICE_MAX_COUNT = 100;

function upstashEnabled() { return !!(UPSTASH_URL && UPSTASH_TOKEN); }

// Upstash Redis REST 단일 명령. 결과(.result) 반환, 실패 시 throw.
async function upstashCmd(args) {
  const r = await httpsPostJson(UPSTASH_URL, args, {
    timeoutMs: 8000,
    headers: { Authorization: `Bearer ${UPSTASH_TOKEN}` },
  });
  if (!r.ok) throw new Error(`upstash http ${r.status}`);
  let j;
  try { j = JSON.parse(r.body); } catch { throw new Error('upstash parse'); }
  if (j.error) throw new Error(`upstash: ${j.error}`);
  return j.result;
}

// ---------- 공유 저장소 (Upstash 있으면 Redis, 없으면 이 프로세스 메모리) ----------
// 서버리스에서는 인스턴스끼리 메모리를 나누지 않는다. 여러 요청·인스턴스가 함께 봐야 하는
// 값(뉴스 slot · 페어링 · 이벤트 · 종목 마스터)은 여기를 거친다.
const _memKv = new Map();   // key -> { v: string, exp: ms|0 }

function memKvGet(key) {
  const e = _memKv.get(key);
  if (!e) return null;
  if (e.exp && e.exp < Date.now()) { _memKv.delete(key); return null; }
  return e.v;
}
function memKvSet(key, v, ttlSec) {
  _memKv.set(key, { v, exp: ttlSec ? Date.now() + ttlSec * 1000 : 0 });
  if (_memKv.size > 2000) {
    const now = Date.now();
    for (const [k, e] of _memKv) if (e.exp && e.exp < now) _memKv.delete(k);
  }
}

async function kvGetJSON(key) {
  const raw = upstashEnabled() ? await upstashCmd(['GET', key]) : memKvGet(key);
  if (raw == null) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

async function kvSetJSON(key, obj, ttlSec) {
  const raw = JSON.stringify(obj);
  if (!upstashEnabled()) { memKvSet(key, raw, ttlSec); return; }
  await upstashCmd(ttlSec ? ['SET', key, raw, 'EX', String(ttlSec)] : ['SET', key, raw]);
}

/** 키가 없을 때만 쓴다. 썼으면 true. */
async function kvSetNXJSON(key, obj, ttlSec) {
  const raw = JSON.stringify(obj);
  if (!upstashEnabled()) {
    if (memKvGet(key) != null) return false;
    memKvSet(key, raw, ttlSec);
    return true;
  }
  const r = await upstashCmd(['SET', key, raw, 'NX', 'EX', String(ttlSec)]);
  return r === 'OK';
}

async function kvDel(key) {
  if (!upstashEnabled()) { _memKv.delete(key); return; }
  await upstashCmd(['DEL', key]);
}

/**
 * 한 번만 해야 하는 일(뉴스 발송 · 이벤트 갱신)의 선점. 선점했으면 true.
 * 저장소 장애로 뉴스가 통째로 끊기는 것보다 드물게 두 번 나가는 쪽이 낫다고 보고,
 * Upstash 가 실패하면 이 프로세스 메모리로 대신한다.
 */
async function kvClaim(key, ttlSec) {
  try {
    return await kvSetNXJSON(key, Date.now(), ttlSec);
  } catch (e) {
    logLine('warn', 'kv.claim.fallback', { key, err: String(e) });
    if (memKvGet(key) != null) return false;
    memKvSet(key, '1', ttlSec);
    return true;
  }
}

async function kvRelease(key) {
  try { await kvDel(key); } catch (e) { logLine('warn', 'kv.release', { key, err: String(e) }); }
  _memKv.delete(key);
}

async function loadNotices() {
  if (upstashEnabled()) {
    const raw = await upstashCmd(['GET', NOTICES_KEY]);
    if (!raw) return [];
    // 손상된 값을 []로 돌려주면 다음 작성이 원본을 덮어쓴다 — 던져서 502 로 끝낸다.
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) throw new Error('notices: not an array');
    return arr;
  }
  const arr = readJSON(NOTICES_FILE, []);
  return Array.isArray(arr) ? arr : [];
}

async function saveNotices(arr) {
  if (upstashEnabled()) { await upstashCmd(['SET', NOTICES_KEY, JSON.stringify(arr)]); return; }
  writeJSON(NOTICES_FILE, arr);
}

// admin 인증 — Authorization: Bearer <token> 또는 X-Admin-Token 헤더. timing-safe 비교.
function isAdminReq(req) {
  if (!ADMIN_TOKEN) return false;
  const auth = req.headers['authorization'] || '';
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  const tok = (m ? m[1] : (req.headers['x-admin-token'] || '')).trim();
  if (!tok) return false;
  try {
    const a = Buffer.from(tok), b = Buffer.from(ADMIN_TOKEN);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch { return false; }
}

function cleanNoticeText(s, max) {
  return String(s == null ? '' : s).replace(/\r\n/g, '\n').trim().slice(0, max);
}

async function handleNotices(req, res) {
  // 공개 읽기
  if (req.method === 'GET') {
    let notices = [];
    try { notices = await loadNotices(); }
    catch (e) { logLine('error', 'notices.load', { err: String(e) }); }
    notices.sort((a, b) => String(b.ts || '').localeCompare(String(a.ts || '')));
    return reply(res, 200, {
      ok: true, notices,
      admin: isAdminReq(req),
      adminEnabled: !!ADMIN_TOKEN,
      persistent: upstashEnabled(),
    });
  }

  // 쓰기 — admin 전용
  if (!ADMIN_TOKEN) return reply(res, 503, { ok: false, error: 'admin-disabled', hint: 'ADMIN_TOKEN 미설정' });
  if (!isAdminReq(req)) return reply(res, 401, { ok: false, error: 'unauthorized' });

  const url = new URL(req.url, 'http://x');

  if (req.method === 'POST' || req.method === 'PUT') {
    let body;
    try { body = JSON.parse((await readBody(req, 64 * 1024)) || '{}'); }
    catch { return reply(res, 400, { ok: false, error: 'bad-json' }); }
    const title = cleanNoticeText(body.title, NOTICE_MAX_TITLE);
    const text = cleanNoticeText(body.body, NOTICE_MAX_BODY);
    if (!title && !text) return reply(res, 400, { ok: false, error: 'empty' });

    let notices;
    try { notices = await loadNotices(); }
    catch (e) { logLine('error', 'notices.load', { err: String(e) }); return reply(res, 502, { ok: false, error: 'load-failed' }); }

    const id = (body.id || '').toString();
    if (req.method === 'PUT' && id) {
      const n = notices.find(x => x.id === id);
      if (!n) return reply(res, 404, { ok: false, error: 'not-found' });
      n.title = title; n.body = text; n.updatedAt = nowKST();
    } else {
      notices.unshift({ id: crypto.randomBytes(8).toString('hex'), title, body: text, ts: nowKST(), updatedAt: nowKST() });
      if (notices.length > NOTICE_MAX_COUNT) notices.length = NOTICE_MAX_COUNT;
    }
    try { await saveNotices(notices); }
    catch (e) { logLine('error', 'notices.save', { err: String(e) }); return reply(res, 502, { ok: false, error: 'save-failed' }); }
    return reply(res, 200, { ok: true });
  }

  if (req.method === 'DELETE') {
    const id = url.searchParams.get('id') || '';
    let notices;
    try { notices = await loadNotices(); }
    catch (e) { return reply(res, 502, { ok: false, error: 'load-failed' }); }
    const before = notices.length;
    notices = notices.filter(x => x.id !== id);
    if (notices.length === before) return reply(res, 404, { ok: false, error: 'not-found' });
    try { await saveNotices(notices); }
    catch (e) { logLine('error', 'notices.save', { err: String(e) }); return reply(res, 502, { ok: false, error: 'save-failed' }); }
    return reply(res, 200, { ok: true });
  }

  return reply(res, 405, { ok: false, error: 'method' });
}

// ---------- /api/sync/* 핸들러 ----------

async function handleSyncStatus(req, res) {
  // 앱을 열 때마다 불리므로 텔레그램을 기다리지 않는다. 봇 이름은 페어링을 시작할 때 채운다(handleSyncInit).
  return reply(res, 200, {
    ok: true,
    enabled: SYNC_ENABLED,
    bot: TELEGRAM_BOT_USERNAME || null,
  });
}

async function handleSyncInit(req, res) {
  if (!SYNC_ENABLED) return reply(res, 503, { ok: false, error: 'sync-disabled', hint: '서버에 TELEGRAM_BOT_TOKEN 이 설정되지 않음.' });
  if (req.method !== 'POST') return reply(res, 405, { ok: false, error: 'method' });
  // 페어링 시작은 사람이 하는 일이라 드물다. 무제한이면 pendingPairs 가 메모리에 계속 쌓이고
  // gcPendingPairs 가 매 요청 전체를 훑으므로 CPU 도 같이 먹힌다.
  if (rateLimited('sync-init', clientIp(req), 5)) return replyRateLimited(res);
  // 서버리스는 인스턴스끼리 메모리를 나누지 않아 페어링 대기열을 Upstash 에 둬야 한다.
  if (IS_SERVERLESS && !upstashEnabled()) {
    return reply(res, 503, { ok: false, error: 'sync-needs-kv', hint: '서버에 KV_REST_API_URL/KV_REST_API_TOKEN(Upstash)이 설정되지 않음.' });
  }
  if (!TELEGRAM_BOT_USERNAME) {
    try { await bootTelegram(); } catch {}
    if (!TELEGRAM_BOT_USERNAME) return reply(res, 503, { ok: false, error: 'bot-not-ready' });
  }
  gcPendingPairs();
  // 전역 상한 — 한 IP 를 우회해도(분산 요청) 맵이 무한히 커지지 않게 막는 2차 방어선.
  // (Upstash 에 둘 때는 키마다 만료가 걸려 있어 저절로 비워진다.)
  if (!pairsInKv() && pendingPairs.size >= SYNC_MAX_PENDING) {
    logLine('warn', 'sync.init.pending-full', { size: pendingPairs.size });
    return reply(res, 503, { ok: false, error: 'too-many-pending', hint: '잠시 후 다시 시도해주세요.' });
  }
  const code = await pairReserve({ createdAt: Date.now() });
  if (!code) return reply(res, 503, { ok: false, error: 'too-many-pending' });
  if (!TG_WEBHOOK_MODE) startPairingPoller().catch(() => {});
  return reply(res, 200, {
    ok: true,
    code,
    bot: TELEGRAM_BOT_USERNAME,
    deepLink: `https://t.me/${TELEGRAM_BOT_USERNAME}?start=link_${code}`,
    expiresInSec: Math.floor(SYNC_PAIR_TTL_MS / 1000),
  });
}

async function handleSyncCheck(req, res) {
  if (!SYNC_ENABLED) return reply(res, 503, { ok: false, error: 'sync-disabled' });
  // 6자리 코드는 열거가 가능하다. 맞히기만 하면 계정이 넘어가진 않지만(2단계 4자리가 막는다),
  // 진행 중인 페어링을 찾아 confirm 을 3회 틀려 **남의 페어링을 폐기**시킬 수는 있다.
  // 클라이언트 폴링이 2.5초 간격(분당 24회)이므로 40회면 정상 사용에 여유가 있다.
  if (rateLimited('sync-check', clientIp(req), 40)) return replyRateLimited(res, 30);
  const url = new URL(req.url, 'http://localhost');
  const code = url.searchParams.get('code') || '';
  if (!/^\d{6}$/.test(code)) return reply(res, 400, { ok: false, error: 'bad-code' });
  const pair = await pairGet(code);
  if (!pair) return reply(res, 404, { ok: false, error: 'expired' });
  if (!pair.chatId) {
    // 1단계 대기 — 텔레그램에서 /start 아직 안 누름
    return reply(res, 200, { ok: true, paired: false });
  }
  if (pair.confirmCode) {
    // 2단계 진입 — 텔레그램으로 4자리 코드 갔고, 사용자 입력 대기 중
    const elapsed = Date.now() - (pair.confirmCreatedAt || 0);
    return reply(res, 200, {
      ok: true,
      paired: false,
      awaitingConfirm: true,
      confirmExpiresInSec: Math.max(0, Math.floor((SYNC_CONFIRM_TTL_MS - elapsed) / 1000)),
    });
  }
  // chatId 는 있는데 confirmCode 가 없는 상태는 정상 흐름에 존재하지 않는다.
  // (startPairingPoller 가 chatId 를 넣는 그 자리에서 confirmCode 도 함께 넣고,
  //  4자리를 못 보내면 페어를 지운다.)
  // 예전에는 여기서 4자리 확인을 건너뛰고 cred 를 바로 내줬는데 — 그 분기가 살아나면
  // 6자리만 맞히면 계정이 넘어간다. 확인 단계를 우회하는 경로는 남겨두지 않는다.
  await pairDel(code);
  logLine('warn', 'sync.check.inconsistent-pair', { code });
  return reply(res, 409, { ok: false, error: 'inconsistent-pair', hint: '페어링을 다시 시작해주세요.' });
}

// 4자리 확인 코드 검증 → 일치 시 cred 발급, 불일치 시 시도 카운터 증가, 3회 초과 시 폐기.
async function handleSyncConfirm(req, res) {
  if (!SYNC_ENABLED) return reply(res, 503, { ok: false, error: 'sync-disabled' });
  if (req.method !== 'POST') return reply(res, 405, { ok: false, error: 'method' });
  // 코드별 3회 제한은 아래에 있다. 이건 여러 코드를 옮겨 다니며 시도하는 것을 막는 IP 단위 제한.
  if (rateLimited('sync-confirm', clientIp(req), 10)) return replyRateLimited(res);
  let body;
  try { body = await readBody(req, 1024); }
  catch { return reply(res, 400, { ok: false, error: 'bad-body' }); }
  let parsed;
  try { parsed = JSON.parse(body); }
  catch { return reply(res, 400, { ok: false, error: 'bad-json' }); }
  const code = String(parsed.code || '');
  const confirm = String(parsed.confirm || '');
  if (!/^\d{6}$/.test(code)) return reply(res, 400, { ok: false, error: 'bad-code' });
  if (!/^\d{4}$/.test(confirm)) return reply(res, 400, { ok: false, error: 'bad-confirm-format' });

  const pair = await pairGet(code);
  if (!pair || !pair.confirmCode) {
    return reply(res, 404, { ok: false, error: 'no-pending-confirm' });
  }
  // 만료 (gc 가 잡지 못한 경계 케이스)
  if (Date.now() - pair.confirmCreatedAt > SYNC_CONFIRM_TTL_MS) {
    await pairDel(code);
    return reply(res, 410, { ok: false, error: 'confirm-expired' });
  }
  pair.confirmAttempts = (pair.confirmAttempts || 0) + 1;

  // 일치
  if (confirm === pair.confirmCode) {
    await pairDel(code);
    const cred = signCred(pair.chatId);
    // 텔레그램에 완료 알림 (실패해도 cred 는 발급)
    tgPostJson('sendMessage', {
      chat_id: pair.chatId,
      text: `✅ Seed Ledger 연동 완료, ${pair.userName || '사용자'}님.\n앞으로 자산 데이터가 이 채팅에 JSON 파일로 안전하게 백업됩니다.`,
    }).catch((e) => logLine('warn', 'tg.confirm.replyfail', { err: String(e) }));
    logLine('info', 'tg.confirm.ok', { code, chatId: pair.chatId, attempts: pair.confirmAttempts });
    return reply(res, 200, {
      ok: true,
      paired: true,
      cred,
      chatId: pair.chatId,
      userName: pair.userName || '',
    });
  }

  // 불일치
  if (pair.confirmAttempts >= SYNC_CONFIRM_MAX_ATTEMPTS) {
    await pairDel(code);
    tgPostJson('sendMessage', {
      chat_id: pair.chatId,
      text: '⚠️ Seed Ledger 페어링 시도 3회를 초과해 폐기됐습니다. 앱에서 다시 시작해주세요.',
    }).catch(() => {});
    logLine('warn', 'tg.confirm.too-many', { code, chatId: pair.chatId });
    return reply(res, 429, { ok: false, error: 'too-many-attempts' });
  }
  await pairSet(code, pair);
  return reply(res, 200, {
    ok: false,
    error: 'wrong-code',
    remainingAttempts: SYNC_CONFIRM_MAX_ATTEMPTS - pair.confirmAttempts,
  });
}

function getCredFromHeaders(req) {
  const h = req.headers['authorization'] || req.headers['Authorization'] || '';
  const m = /^Bearer\s+(.+)$/i.exec(String(h));
  return m ? m[1].trim() : null;
}

async function handleSyncPush(req, res) {
  if (!SYNC_ENABLED) return reply(res, 503, { ok: false, error: 'sync-disabled' });
  if (req.method !== 'POST') return reply(res, 405, { ok: false, error: 'method' });
  if (rateLimited('sync-push', clientIp(req), 10)) return replyRateLimited(res);
  const chatId = await authSync(req, res);   // 서명·만료·폐기를 한 벌로 본다
  if (!chatId) return;
  // cred 소유자 단위로도 제한한다. 백업 1회가 텔레그램 업로드 + 핀 2번 호출이라,
  // 한 계정이 폭주하면 봇 전체가 텔레그램 API 제한에 걸려 다른 사용자까지 막힌다.
  if (rateLimited('sync-push-cred', chatId, 6)) return replyRateLimited(res);
  let body;
  try { body = await readBody(req, SYNC_MAX_BODY); }
  catch (e) { return reply(res, 413, { ok: false, error: 'too-large' }); }
  let parsed;
  try { parsed = JSON.parse(body); }
  catch { return reply(res, 400, { ok: false, error: 'bad-json' }); }
  // 클라가 보내는 payload 는 그대로 받아서 텔레그램에 다시 JSON 으로 업로드.
  // 무결성 + 시점 메타데이터 추가.
  const payload = {
    schema: 'seed-ledger/v1',
    savedAt: nowKST(),
    payload: parsed,
  };
  const fileBuf = Buffer.from(JSON.stringify(payload), 'utf8');
  const stamp = nowKST().replace(/[^0-9]/g, '').slice(0, 14); // YYYYMMDDHHMMSS
  const filename = `seed-state-${stamp}.json`;
  try {
    const sent = await tgPostMultipart('sendDocument',
      {
        chat_id: chatId,
        caption: `📦 Seed Ledger 자산 백업\n저장 시각: ${payload.savedAt}\n바이트: ${fileBuf.length.toLocaleString('en-US')}`,
        disable_notification: 'true',
      },
      'document', filename, fileBuf, 'application/json',
    );
    // 핀: 가장 최근 백업을 채팅 상단에 고정. 텔레그램은 1회 1핀(직전 핀 자동 해제)이 되므로 unpin 호출 불필요.
    // 복원이 이 핀 하나만 보므로, 핀 성공 여부가 곧 "복원 가능 여부"다.
    let pinned = true;
    try {
      await tgPostJson('pinChatMessage', {
        chat_id: chatId,
        message_id: sent.message_id,
        disable_notification: true,
      });
    } catch (e) {
      logLine('warn', 'tg.pin.fail', { err: String(e) });
      pinned = false;
    }
    // 🔴 핀 실패를 조용히 넘기면 데이터가 날아간다. (2026-09-19 수정)
    //
    //   복원(handleSyncPull)은 채팅의 **고정된 메시지 하나만** 본다. 그런데 핀이 실패하면
    //   새 백업 파일은 올라가 있어도 고정은 옛 백업에 그대로 남는다.
    //   그 상태에서 다른 기기가 복원하면 **방금 백업한 자산이 아니라 예전 상태**로 돌아간다.
    //   화면에는 "백업 완료"라고 떴으므로 사용자는 끝까지 알아채지 못한다.
    //
    //   그래서 성공 응답에 pinned 를 실어 보낸다. 실패해도 파일 자체는 올라갔으므로
    //   500 으로 처리하지는 않는다 — 대신 화면이 경고할 수 있게 사실을 알린다.
    return reply(res, 200, {
      ok: true,
      pinned,
      pinWarning: pinned ? null : '백업 파일은 올라갔지만 고정에 실패했습니다. 다른 기기에서 복원하면 이전 백업을 받을 수 있습니다.',
      messageId: sent.message_id,
      bytes: fileBuf.length,
      savedAt: payload.savedAt,
    });
  } catch (e) {
    logLine('error', 'tg.push.fail', { err: String(e) });
    return reply(res, 502, { ok: false, error: 'telegram-push-failed', detail: String(e.message || e) });
  }
}

async function handleSyncPull(req, res) {
  if (!SYNC_ENABLED) return reply(res, 503, { ok: false, error: 'sync-disabled' });
  if (req.method !== 'POST' && req.method !== 'GET') return reply(res, 405, { ok: false, error: 'method' });
  if (rateLimited('sync-pull', clientIp(req), 20)) return replyRateLimited(res);
  const chatId = await authSync(req, res);
  if (!chatId) return;
  // 복원 1회가 getChat + getFile + 파일 다운로드 3연속이라 계정 단위로도 묶는다.
  if (rateLimited('sync-pull-cred', chatId, 12)) return replyRateLimited(res);
  try {
    const chat = await tgPostJson('getChat', { chat_id: chatId });
    const pinned = chat && chat.pinned_message;
    if (!pinned) return reply(res, 404, { ok: false, error: 'no-backup' });
    const doc = pinned.document;
    if (!doc || !doc.file_id) return reply(res, 404, { ok: false, error: 'no-document' });
    const fileInfo = await tgPostJson('getFile', { file_id: doc.file_id });
    const buf = await tgDownloadFile(fileInfo.file_path);
    let parsed;
    try { parsed = JSON.parse(buf.toString('utf8')); }
    catch (e) { return reply(res, 502, { ok: false, error: 'corrupt-backup' }); }
    return reply(res, 200, {
      ok: true,
      savedAt: parsed.savedAt || null,
      schema: parsed.schema || null,
      payload: parsed.payload != null ? parsed.payload : parsed,
      bytes: buf.length,
    });
  } catch (e) {
    logLine('error', 'tg.pull.fail', { err: String(e) });
    return reply(res, 502, { ok: false, error: 'telegram-pull-failed', detail: String(e.message || e) });
  }
}

async function handleSyncDisconnect(req, res) {
  // 서버 측에는 사용자별 영구 상태가 없으므로, 사실상 클라이언트가 cred 를 폐기하는 것으로 끝.
  // 다만 텔레그램 채팅에서 핀을 해제하는 편의 동작은 제공.
  if (!SYNC_ENABLED) return reply(res, 503, { ok: false, error: 'sync-disabled' });
  if (req.method !== 'POST') return reply(res, 405, { ok: false, error: 'method' });
  if (rateLimited('sync-disconnect', clientIp(req), 10)) return replyRateLimited(res);
  const chatId = await authSync(req, res);
  if (!chatId) return;
  // 해제는 채팅에 메시지를 남긴다. cred 하나로 반복 호출하면 도배가 되므로 계정 단위로도 묶는다.
  if (rateLimited('sync-disconnect-cred', chatId, 5)) return replyRateLimited(res);

  // 🔴 **해제가 실제로 무언가를 하게 만드는 줄이다.** 예전에는 서버가 무상태라
  //    "클라이언트가 cred 를 지우는 것"이 전부였고, 이미 새어 나간 cred 는 그대로 살아 있었다.
  //    이제 이 시점 이전에 발급된 이 계정의 cred 는 전부 못 쓰게 된다.
  try {
    await revokeCredsFor(chatId);
  } catch (e) {
    // 폐기를 기록하지 못했는데 성공이라고 답하면, 사용자는 끊었다고 믿는데 cred 는 살아 있다.
    logLine('error', 'sync.revoke.fail', { err: String(e) });
    return reply(res, 502, { ok: false, error: 'revoke-failed', hint: '잠시 후 다시 시도해주세요.' });
  }

  try {
    await tgPostJson('unpinAllChatMessages', { chat_id: chatId }).catch(() => {});
    await tgPostJson('sendMessage', {
      chat_id: chatId,
      text: '🔌 Seed Ledger 연동을 이 기기에서 해제했습니다. 다른 기기에서 다시 페어링하시면 그때까지의 백업이 그대로 복원됩니다.',
    }).catch(() => {});
  } catch {}
  return reply(res, 200, { ok: true });
}

// Vercel(api/index.js)과 테스트가 쓰는 진입점. `node server.js` 실행에는 영향이 없다.
module.exports = {
  requestHandler,
  server,
  // 테스트용
  _test: { triggerSlot, cronSlot, kstClockParts, slotKey, NEWS_PUSH_SLOTS_KST },
};
