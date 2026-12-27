/* SEED — Liquid Ledger. 단일 SPA. Chart.js 사용.
   공개 배포판: 사용자별 계좌/거래/스냅샷은 모두 브라우저 localStorage 에 저장.
   공유 API: /api/quotes, /api/events (GET), /api/history, /api/import-pdf.
*/
(function () {
'use strict';

// ---------- 상태 ----------
const state = {
  tab: 'assets',
  accounts: [],
  transactions: [],
  quotes: {},           // { ticker: {priceKRW|priceUSD|rate, ts, source, ...} }
  missingQuotes: [],    // [{ticker, type, reason}] 이번 갱신에서 시세를 못 구한 것들
  exchangeRate: null,   // { rate, ts }
  snapshots: [],
  events: [],
  totalsByType: {},
  totalKRW: 0,
  lastSnapshotTotal: null,   // 어제 스냅샷으로 Δ 계산
  txFilter: 'all',
  txSearch: '',
  txSelectedDate: null,        // 'YYYY-MM-DD' 혹은 null (선택 없음 = 전체)
  calMonth: null,              // 'YYYY-MM' — 달력 표시 중인 월
  graphRange: 30,
  graphUnit: 'day',            // 'day' | 'month' — 자본 그래프 단위
  graphRangeByUnit: { day: 30, month: 12 },  // 단위를 바꿔도 각자 고른 기간을 기억
  quotesReady: false,          // 시세를 한 번이라도 정상으로 받았는지 (자동 기록 전제)
  charts: {},
  editingTxId: null,
  txSelected: new Set(),
  txPageShown: 30,       // 리스트 표시 개수 (더보기로 +30 씩 증가)
  stockMarket: 'kr',          // 주식 탭 시장 토글
  stockRefreshTimer: null,    // 주식 탭 5분 폴링 타이머
  sidecarTimer: null,        // 사이드카 배지 폴링 타이머
  stockSearchDebounce: null,  // 종목 검색 디바운스 핸들
  stockSearchSeq: 0,          // 늦게 도착한 이전 검색 결과가 최신 결과를 덮지 않게
  pensionDays: 30,            // 국민연금 매수/매도 표 조회 기간 (일)
  krxPensionDays: 30,         // KRX 연기금 일별 매매 조회 기간 (일). 기본 버튼과 같은 값으로 둔다
  flowsDays: 30,              // 연기금·외국인 순매수/순매도 조회 기간 (일)
  flowsNextRefreshAt: 0,      // 다음 자동 갱신 예정 시각 (ms)
  flowsTicker: null,          // 카운트다운/자동 갱신 1분 틱 타이머
  kimchiPremiumPct: null,     // 최신 김치프리미엄 % (야간선물 보정용)
  kimpApplied: false,         // 야간선물 가격에 김프 보정 적용 여부 (토글)
  lastNightFutures: null,     // 야간선물 마지막 payload (토글 시 재렌더용)
};

const API = {
  accounts: '/api/accounts',
  tx: '/api/transactions',
  quotes: '/api/quotes',
  snapshot: '/api/snapshot',
  snapshots: '/api/snapshots',
  events: '/api/events',
  history: '/api/history',
  notices: '/api/notices',
  marketCalendar: '/api/market-calendar',
  earningsCalendar: '/api/earnings-calendar',
  sidecar: '/api/sidecar',
  broadcast: '/api/broadcast',
};

// ---------- 유틸 ----------
const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => Array.from(el.querySelectorAll(sel));

// 캔버스를 화면 밀도(DPR)에 맞춰 확대해서 그리도록 준비한다.
// 이 처리가 없으면 레티나·고해상도 폰에서 도넛과 글자가 뭉개져 보인다.
//
// cssW/cssH 는 이 캔버스가 차지할 논리 크기(CSS 픽셀)로, 호출부가 고정값을 준다.
// clientWidth 를 매번 다시 재면 안 된다 — CSS 로 크기를 고정하지 않은 캔버스는
// width 속성이 곧 레이아웃 크기라서 clientWidth -> canvas.width -> clientWidth 가 물려
// 렌더할 때마다 dpr 배씩 커진다(자산 구성 도넛이 실제로 계속 커졌다).
// style.width/height 로 논리 크기를 못박아 그 고리를 끊는다.
function setupCanvasDPR(canvas, ctx, cssW, cssH) {
  const dpr = window.devicePixelRatio || 1;
  canvas.style.width = cssW + 'px';
  canvas.style.height = cssH + 'px';
  const pw = Math.round(cssW * dpr), ph = Math.round(cssH * dpr);
  if (canvas.width !== pw || canvas.height !== ph) {
    canvas.width = pw;
    canvas.height = ph;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { W: cssW, H: cssH };
}
function fmtKRW(n) {
  if (n == null || !isFinite(n)) return '—';
  return '₩ ' + Math.round(n).toLocaleString('ko-KR');
}
function fmtKRWShort(n) {
  if (n == null || !isFinite(n)) return '—';
  const a = Math.abs(n);
  if (a >= 1e8) return '₩ ' + (n / 1e8).toFixed(a >= 1e10 ? 0 : 2) + '억';
  if (a >= 1e4) return '₩ ' + (n / 1e4).toFixed(a >= 1e6 ? 0 : 1) + '만';
  return '₩ ' + Math.round(n).toLocaleString('ko-KR');
}
function fmtPct(n, digits = 2) {
  if (n == null || !isFinite(n)) return '';
  return (n >= 0 ? '+' : '') + n.toFixed(digits) + '%';
}
function todayKST() {
  return new Date().toLocaleString('sv', { timeZone: 'Asia/Seoul' }).slice(0, 10);
}
function nowKSTDisplay() {
  return new Date().toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', dateStyle: 'long', timeStyle: 'short' });
}
function genId(prefix, ...parts) {
  const r = Math.random().toString(36).slice(2, 8);
  return [prefix, ...parts, r].filter(Boolean).join('-');
}

// ============================================================
// localStorage 기반 클라이언트 사이드 스토어 (공개 배포판 전용)
// ============================================================
// 개인 자산/거래/스냅샷은 브라우저에만 저장 → 다른 사용자와 섞이지 않는다.
// 기존 코드베이스가 /api/... 를 호출하던 것을 apiGet/apiPost 에서 가로채
// 동일한 응답 형태(ok + payload)로 돌려줘 상위 로직은 수정 없이 동작.

const LS_KEYS = {
  accounts: 'seed:accounts',
  tx: 'seed:transactions',
  snapshots: 'seed:snapshots',       // { [date]: snapshot }
  eventsPersonal: 'seed:events:personal',
  ledger: 'seed:ledger',             // 가계부 설정 (월급·모으기·고정비) — ledger.js
  customCats: 'seed:customCats',     // 사용자 카테고리 — 여기 없으면 백업·복원에서 빠진다
};

function lsReadJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw);
  } catch { return fallback; }
}
// localStorage 한도는 브라우저마다 다르지만 보통 도메인당 5MB 다.
// 텔레그램 기기 동기화(백업)는 서버가 4MB 에서 413 을 준다 — 그쪽이 먼저 막힌다.
// 그래서 백업 한도보다 조금 앞선 지점에서 미리 알린다.
const LS_BACKUP_LIMIT_BYTES = 4 * 1024 * 1024;
const LS_WARN_BYTES = Math.round(LS_BACKUP_LIMIT_BYTES * 0.85);
let lsBudgetWarned = false;

function fmtBytes(n) {
  if (n < 1024) return n + 'B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + 'KB';
  return (n / 1024 / 1024).toFixed(2) + 'MB';
}

/** seed* 키가 실제로 쓰고 있는 바이트 수(근사). */
function lsUsageBytes() {
  let total = 0;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith('seed')) continue;
      total += k.length + (localStorage.getItem(k) || '').length;
    }
  } catch { /* 접근 불가 환경 */ }
  return total;
}

/**
 * 저장 공간이 백업 한도에 가까워지면 한 세션에 한 번 알린다.
 * 조용히 두면 어느 날 저장이 통째로 실패하고, 그 시점엔 이미 손쓸 게 없다.
 */
function checkStorageBudget() {
  const used = lsUsageBytes();
  if (used > LS_WARN_BYTES && !lsBudgetWarned) {
    lsBudgetWarned = true;
    console.warn(`[storage] ${fmtBytes(used)} 사용 중 — 백업 한도 ${fmtBytes(LS_BACKUP_LIMIT_BYTES)} 에 근접`);
    setTimeout(() => alert(
      `자산 데이터가 ${fmtBytes(used)} 를 넘었습니다.\n\n` +
      `텔레그램 기기 동기화는 ${fmtBytes(LS_BACKUP_LIMIT_BYTES)} 까지만 백업할 수 있어, 이대로 두면 백업이 실패합니다.\n` +
      `오래된 자산 스냅샷은 자동으로 정리되지만, 거래 내역이 많다면 오래된 연도를 따로 내보낸 뒤 지우는 것을 권합니다.`
    ), 0);
  }
  return used;
}

function lsWriteJSON(key, obj) {
  const json = JSON.stringify(obj);
  try { localStorage.setItem(key, json); } catch (e) {
    // QuotaExceededError 는 브라우저마다 이름·코드가 제각각이다.
    const quota = e && (e.name === 'QuotaExceededError'
      || e.name === 'NS_ERROR_DOM_QUOTA_REACHED'
      || e.code === 22 || e.code === 1014);
    console.warn('[localStorage] 저장 실패:', e);
    if (quota) {
      throw new Error(
        `브라우저 저장 공간이 가득 찼습니다 (${key} 에 ${fmtBytes(json.length)} 저장 시도). ` +
        `방금 입력한 내용은 저장되지 않았습니다. 오래된 거래 내역을 정리한 뒤 다시 시도해 주세요.`
      );
    }
    throw new Error('localStorage 저장 실패 (' + e.message + ')');
  }
}

function lsGetAccounts() {
  return lsReadJSON(LS_KEYS.accounts, { version: 1, updatedAt: '', accounts: [] });
}
function lsSetAccounts(data) {
  data.version = 1;
  data.updatedAt = new Date().toISOString();
  lsWriteJSON(LS_KEYS.accounts, data);
}
function lsGetTx() {
  return lsReadJSON(LS_KEYS.tx, { version: 1, updatedAt: '', transactions: [] });
}
function lsSetTx(data) {
  data.version = 1;
  data.updatedAt = new Date().toISOString();
  lsWriteJSON(LS_KEYS.tx, data);
}
function lsGetSnapshots() {
  return lsReadJSON(LS_KEYS.snapshots, {});
}
function lsSetSnapshots(map) {
  lsWriteJSON(LS_KEYS.snapshots, map);
}
function lsGetPersonalEvents() {
  return lsReadJSON(LS_KEYS.eventsPersonal, []);
}
function lsSetPersonalEvents(arr) {
  lsWriteJSON(LS_KEYS.eventsPersonal, arr);
}

function safeMergeObj(base, patch) {
  const out = (base && typeof base === 'object') ? { ...base } : {};
  for (const k of Object.keys(patch || {})) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    out[k] = patch[k];
  }
  return out;
}

// 로컬에서 계좌 CRUD 를 서버 응답 포맷으로 흉내낸다.
function localAccountsOp(body) {
  const data = lsGetAccounts();
  if (!Array.isArray(data.accounts)) data.accounts = [];
  const { op, account, id, accounts } = body || {};

  if (op === 'create') {
    if (!account) throw new Error('account missing');
    if (data.accounts.some(x => x.id === account.id)) throw new Error('duplicate id');
    data.accounts.push(account);
  } else if (op === 'update') {
    if (!account) throw new Error('account missing');
    const i = data.accounts.findIndex(x => x.id === account.id);
    if (i < 0) throw new Error('not found');
    // 🔴 계좌 갱신에서는 **null 이 "이 필드를 지워라"** 는 뜻이다. (2026-09-19 수정)
    //
    // 왜 필요한가: PDF 재가져오기·증권사 재동기화가 "새 결과에 예수금이 없으면 옛 예수금을
    // 지운다"는 의도로 `delete upd.cashKRW` 를 했는데, safeMergeObj 는 **합집합 병합**이라
    // patch 에 없는 키는 건드리지 않는다 — 즉 지워지지 않고 **옛 예수금이 영원히 남았다.**
    // 그 결과 자산 총액이 실제보다 계속 부풀려지는데 사용자는 알 방법이 없다.
    // (라운드 22 에서 고쳤다고 적혀 있었지만 실제로는 동작하지 않았다.)
    //
    // ⚠️ safeMergeObj 자체를 고치지 않는 이유: 거래·이벤트·breakdown 등 5곳이 같이 쓰는데,
    //    거기서는 null 이 "지워라"가 아니라 그냥 값일 수 있다. 계좌 경로에만 한정한다.
    const mergedAccount = safeMergeObj(data.accounts[i], account);
    for (const k of Object.keys(account || {})) {
      if (account[k] === null) delete mergedAccount[k];
    }
    data.accounts[i] = mergedAccount;
  } else if (op === 'delete') {
    data.accounts = data.accounts.filter(x => x.id !== id);
  } else if (op === 'bulk_create') {
    if (!Array.isArray(accounts)) throw new Error('accounts must be array');
    const existingIds = new Set(data.accounts.map(x => x.id));
    const existingKeys = new Set(data.accounts.map(x => x.dedupeKey).filter(Boolean));
    let added = 0, skipped = 0;
    for (const a of accounts) {
      if (existingIds.has(a.id)) { skipped++; continue; }
      if (a.dedupeKey && existingKeys.has(a.dedupeKey)) { skipped++; continue; }
      data.accounts.push(a);
      existingIds.add(a.id);
      if (a.dedupeKey) existingKeys.add(a.dedupeKey);
      added++;
    }
    lsSetAccounts(data);
    return { ok: true, added, skipped, ...data };
  } else {
    throw new Error('invalid op');
  }
  lsSetAccounts(data);
  return { ok: true, ...data };
}

function localTxOp(body) {
  const data = lsGetTx();
  if (!Array.isArray(data.transactions)) data.transactions = [];
  const { op, transaction, id, transactions } = body || {};

  if (op === 'create') {
    if (!transaction) throw new Error('tx missing');
    if (data.transactions.some(x => x.id === transaction.id)) throw new Error('duplicate id');
    data.transactions.push(transaction);
  } else if (op === 'update') {
    if (!transaction) throw new Error('tx missing');
    const i = data.transactions.findIndex(x => x.id === transaction.id);
    if (i < 0) throw new Error('not found');
    data.transactions[i] = safeMergeObj(data.transactions[i], transaction);
  } else if (op === 'delete') {
    data.transactions = data.transactions.filter(x => x.id !== id);
  } else if (op === 'bulk_create') {
    if (!Array.isArray(transactions)) throw new Error('transactions must be array');
    const existingIds = new Set(data.transactions.map(x => x.id));
    const existingKeys = new Set(data.transactions.map(x => x.dedupeKey).filter(Boolean));
    let added = 0, skipped = 0;
    for (const t of transactions) {
      if (existingIds.has(t.id)) { skipped++; continue; }
      if (t.dedupeKey && existingKeys.has(t.dedupeKey)) { skipped++; continue; }
      data.transactions.push(t);
      existingIds.add(t.id);
      if (t.dedupeKey) existingKeys.add(t.dedupeKey);
      added++;
    }
    lsSetTx(data);
    return { ok: true, added, skipped, ...data };
  } else {
    throw new Error('invalid op');
  }
  lsSetTx(data);
  return { ok: true, ...data };
}

function localSnapshotSave(body) {
  const { date, totalKRW, breakdown, quotesUsed } = body || {};
  const d = (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)) ? date : todayKST();
  if (typeof totalKRW !== 'number' || !isFinite(totalKRW)) throw new Error('invalid totalKRW');
  const snap = {
    date: d,
    capturedAt: new Date().toISOString(),
    totalKRW: Math.round(totalKRW),
    breakdown: safeMergeObj({}, breakdown || {}),
    quotesUsed: safeMergeObj({}, quotesUsed || {}),
  };
  const map = lsGetSnapshots();
  map[d] = snap;
  const pruned = pruneSnapshots(map);
  lsSetSnapshots(map);
  if (pruned) console.info(`[snapshots] 1년 넘은 기록 ${pruned}건을 월 1건으로 압축했습니다.`);
  checkStorageBudget();
  return { ok: true, snapshot: snap, pruned };
}

/** 스냅샷을 매일 남기는 기간. 이 뒤로는 월 1건만 남긴다. */
const SNAPSHOT_DAILY_DAYS = 365;

/**
 * 오래된 스냅샷 솎아내기.
 *
 * 스냅샷은 날짜별로 **정리 없이 무한히** 쌓이는데, localStorage 는 보통 5MB,
 * 텔레그램 백업은 4MB 가 한도다. 자산 항목이 많은 사용자는 몇 해만 지나도
 * 한도에 부딪히고, 그 순간 저장이 통째로 실패한다(그때는 이미 늦다).
 *
 * 최근 1년은 손대지 않고, 그 이전 구간만 **그 달의 마지막 기록 1건**으로 압축한다.
 * 자산 추이 그래프의 장기 구간은 어차피 월 단위로 읽으므로 체감 손실이 거의 없다.
 * @returns {number} 지운 개수
 */
function pruneSnapshots(map) {
  const keys = Object.keys(map).filter((k) => /^\d{4}-\d{2}-\d{2}$/.test(k)).sort();
  const cutoff = new Date(Date.now() - SNAPSHOT_DAILY_DAYS * 86400000).toISOString().slice(0, 10);

  // 정렬돼 있으므로 마지막에 기록된 값이 그 달의 대표로 남는다.
  const keepOfMonth = new Map();
  for (const k of keys) {
    if (k >= cutoff) continue;
    keepOfMonth.set(k.slice(0, 7), k);
  }

  let removed = 0;
  for (const k of keys) {
    if (k >= cutoff) continue;
    if (keepOfMonth.get(k.slice(0, 7)) === k) continue;
    delete map[k];
    removed++;
  }
  return removed;
}

function localSnapshotsList(qs) {
  // qs: URLSearchParams 인스턴스
  const map = lsGetSnapshots();
  const from = qs?.get?.('from') || '';
  const to = qs?.get?.('to') || '';
  const keys = Object.keys(map).filter(k => /^\d{4}-\d{2}-\d{2}$/.test(k)).sort();
  const out = [];
  for (const k of keys) {
    if (from && k < from) continue;
    if (to && k > to) continue;
    out.push(map[k]);
  }
  return { ok: true, snapshots: out };
}

function localEventsMerged(serverEvents) {
  // 서버가 제공하는 공유 이벤트 + 사용자 개인 이벤트(localStorage) 합쳐서 반환.
  const personal = lsGetPersonalEvents();
  const marked = personal.map(e => ({ ...e, personal: true }));
  return [...(serverEvents || []), ...marked];
}

function localEventsOp(body) {
  const personal = lsGetPersonalEvents();
  const { op, event, id } = body || {};
  if (op === 'create') {
    if (!event) throw new Error('event missing');
    if (personal.some(x => x.id === event.id)) throw new Error('duplicate id');
    personal.push({ ...event, personal: true });
  } else if (op === 'update') {
    if (!event) throw new Error('event missing');
    const i = personal.findIndex(x => x.id === event.id);
    if (i < 0) throw new Error('personal event 만 수정 가능합니다');
    personal[i] = safeMergeObj(personal[i], event);
  } else if (op === 'delete') {
    const before = personal.length;
    const after = personal.filter(x => x.id !== id);
    if (after.length === before) throw new Error('personal event 만 삭제 가능합니다');
    lsSetPersonalEvents(after);
    return { ok: true, events: after };
  } else {
    throw new Error('invalid op');
  }
  lsSetPersonalEvents(personal);
  return { ok: true, events: personal };
}

// fetch 래퍼 — localStorage 라우팅 포함
async function apiGet(url) {
  const u = new URL(url, window.location.origin);
  const p = u.pathname;

  if (p === '/api/accounts') return lsGetAccounts();
  if (p === '/api/transactions') return lsGetTx();
  if (p === '/api/snapshots') return localSnapshotsList(u.searchParams);

  if (p === '/api/events') {
    // 서버의 공유 이벤트를 가져오되, 실패해도 개인 이벤트는 보여준다.
    let serverEvents = [];
    try {
      const r = await fetch(url);
      if (r.ok) {
        const j = await r.json();
        if (Array.isArray(j.events)) serverEvents = j.events;
      }
    } catch {}
    const merged = localEventsMerged(serverEvents);
    return { ok: true, version: 2, events: merged };
  }

  // 그 외는 일반 네트워크
  const r = await fetch(url);
  if (!r.ok) throw new Error(url + ' ' + r.status);
  return r.json();
}

async function apiPost(url, body) {
  const u = new URL(url, window.location.origin);
  const p = u.pathname;

  try {
    let result;
    if (p === '/api/accounts')      result = localAccountsOp(body);
    else if (p === '/api/transactions') result = localTxOp(body);
    else if (p === '/api/snapshot')     result = localSnapshotSave(body);
    else if (p === '/api/events')       result = localEventsOp(body);
    if (result !== undefined) {
      // 사용자 데이터 변경 → 디바운스 백업 예약
      try { notifyDataChanged && notifyDataChanged(); } catch {}
      return result;
    }
  } catch (e) {
    throw new Error(e.message || String(e));
  }

  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ok) throw new Error(j.error || ('POST ' + url + ' ' + r.status));
  return j;
}

// ---------- 타입 메타 ----------
const TYPE_LABEL = {
  cash: '현금', savings: '저축', deposit: '예/적금',
  stock_kr: '국내 주식', stock_us: '해외 주식',
  crypto: '암호화폐', brokerage: '증권 계좌',
  realestate: '부동산', custom: '기타',
};
const TYPE_ORDER = ['cash','savings','deposit','stock_kr','stock_us','crypto','brokerage','realestate','custom'];

const CAT_LABEL = {
  // 지출
  card: '카드', cash: '현금', rent: '월세', utility: '공과금',
  subscription: '구독', other: '기타',
  // 저축 기여
  savings: '저축',
  // 자금 이동
  transfer: '자금 이동',
  // 수입
  salary: '월급',
  parttime: '아르바이트',
  bonus: '보너스 / 인센티브',
  interest: '이자 / 배당',
  crypto_income: '코인',
  stock_income: '주식',
  realestate_income: '부동산',
  recurring_income: '고정 수입',
  refund: '환급 / 리펀드',
  other_income: '기타 수입',
};
const CAT_COLOR = {
  // 지출
  card: '#3182F6', cash: '#8B95A1', rent: '#F04452',
  utility: '#0AC17B', subscription: '#F7BE2E', other: '#B0B8C1',
  // 저축 / 이동
  savings: '#7E5BEF', transfer: '#64748B',
  // 수입 — 녹색·청색·골드 계열로 시각 구분
  salary: '#0AC17B',
  parttime: '#34D399',
  bonus: '#F59E0B',
  interest: '#06B6D4',
  crypto_income: '#A855F7',
  stock_income: '#3B82F6',
  realestate_income: '#84CC16',
  recurring_income: '#14B8A6',
  refund: '#FBBF24',
  other_income: '#94A3B8',
};

// 유형별로 보여줄 카테고리 — type 변경 시 카테고리 드롭다운이 이 목록으로 재구성됨.
// 사용자 커스텀 카테고리는 어떤 유형에서도 선택 가능하도록 모든 유형 목록 끝에 합쳐진다.
const TYPE_CATS = {
  expense:              ['card', 'cash', 'rent', 'utility', 'subscription', 'other'],
  income:               ['salary', 'parttime', 'bonus', 'interest', 'crypto_income', 'stock_income', 'realestate_income', 'recurring_income', 'refund', 'other_income'],
  savings_contribution: ['savings'],
  transfer:             ['transfer'],
};

// 사용자 커스텀 카테고리 — localStorage 에 저장. 기본 카테고리 외에 자유 추가 가능.
function getCustomCats() {
  try { return JSON.parse(localStorage.getItem('seed:customCats') || '[]'); }
  catch { return []; }
}
function saveCustomCats(list) {
  localStorage.setItem('seed:customCats', JSON.stringify([...new Set(list)]));
}
function addCustomCat(name) {
  const clean = String(name || '').trim();
  if (!clean || !/^[A-Za-z0-9가-힣_\- /]{1,30}$/.test(clean)) return false;
  const list = getCustomCats();
  if (!list.includes(clean) && !CAT_LABEL[clean]) {
    list.push(clean);
    saveCustomCats(list);
  }
  return true;
}
// 기본 + 커스텀 + 거래에서 나온 카테고리 모두 포함한 목록
function allCategories() {
  const set = new Set(Object.keys(CAT_LABEL));
  for (const c of getCustomCats()) set.add(c);
  for (const t of state.transactions) if (t.category) set.add(t.category);
  return [...set];
}
// 레이블/색상 조회 — 커스텀이면 키 그대로 / 해시 기반 파스텔 색
function catLabel(key) { return CAT_LABEL[key] || key; }
function catColor(key) {
  if (CAT_COLOR[key]) return CAT_COLOR[key];
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) & 0xffff;
  return `hsl(${h % 360}, 55%, 58%)`;
}

// 기관 상수 — 주요 시중·인터넷 은행 + 증권사
const BANKS = [
  'KB국민','신한','우리','하나','NH농협','IBK기업',
  'SC제일','씨티','수협','부산','대구','광주','경남','전북','제주',
  '카카오뱅크','토스뱅크','케이뱅크',
  '새마을금고','신협','우체국',
];
const BROKERS = [
  '미래에셋증권','삼성증권','한국투자증권','NH투자증권','키움증권',
  '신한투자증권','KB증권','하나증권','대신증권','유안타증권','유진투자증권',
  '메리츠증권','DB금융투자','토스증권','카카오페이증권',
];

// CSV 가져오기 프리셋 — 은행 8 / 카드 6 / 마이데이터 통합 앱 4.
// 컬럼 자동 추정은 `autoMapColumns` 가 헤더명으로 추론. 프리셋은 인코딩·날짜포맷·카테고리 힌트만 제공.
const CSV_PRESETS = {
  // --- 마이데이터 통합 앱 (여러 카드사·은행이 한 파일로 모여 있음) ---
  banksalad:  { kind: 'aggregator', label: '뱅크샐러드',            encoding: 'utf-8', defaultCat: 'other' },
  tossmoney:  { kind: 'aggregator', label: '토스 가계부 / 소비내역', encoding: 'utf-8', defaultCat: 'other' },
  kakaopay:   { kind: 'aggregator', label: '카카오페이 이용내역',    encoding: 'utf-8', defaultCat: 'card'  },
  payco:      { kind: 'aggregator', label: 'PAYCO 이용내역',         encoding: 'utf-8', defaultCat: 'card'  },
  // --- 은행 ---
  shinhan:   { kind: 'bank', label: '신한은행',     encoding: 'euc-kr', defaultCat: 'cash' },
  kakaobank: { kind: 'bank', label: '카카오뱅크',   encoding: 'utf-8',  defaultCat: 'cash' },
  toss:      { kind: 'bank', label: '토스뱅크',     encoding: 'utf-8',  defaultCat: 'cash' },
  kbbank:    { kind: 'bank', label: 'KB국민은행',   encoding: 'euc-kr', defaultCat: 'cash' },
  nhbank:    { kind: 'bank', label: 'NH농협은행',   encoding: 'euc-kr', defaultCat: 'cash' },
  woori:     { kind: 'bank', label: '우리은행',     encoding: 'euc-kr', defaultCat: 'cash' },
  scfirst:   { kind: 'bank', label: 'SC제일은행',   encoding: 'euc-kr', defaultCat: 'cash' },
  welcome:   { kind: 'bank', label: '웰컴저축은행', encoding: 'euc-kr', defaultCat: 'cash' },
  // --- 카드 ---
  samsungcard: { kind: 'card', label: '삼성카드', encoding: 'euc-kr', defaultCat: 'card' },
  hyundaicard: { kind: 'card', label: '현대카드', encoding: 'euc-kr', defaultCat: 'card' },
  bccard:      { kind: 'card', label: 'BC카드',   encoding: 'euc-kr', defaultCat: 'card' },
  kbcard:      { kind: 'card', label: 'KB국민카드', encoding: 'euc-kr', defaultCat: 'card' },
  lottecard:   { kind: 'card', label: '롯데카드', encoding: 'euc-kr', defaultCat: 'card' },
  shinhancard: { kind: 'card', label: '신한카드', encoding: 'euc-kr', defaultCat: 'card' },
};

// 헤더 키워드 힌트 (한글/영문 혼용). 점수 합산으로 가장 높은 열 선택.
// 마이데이터 앱(뱅크샐러드/토스/카카오페이)은 컬럼 이름이 제각각이라 상세히.
const HEADER_HINTS = {
  date:     ['날짜','거래일','거래일자','이용일','이용일자','승인일','승인일자','매출일자','date','사용일','결제일','결제일시','거래일시','사용일시'],
  desc:     ['내용','적요','거래내용','사용처','가맹점','가맹점명','적요내용','이용내역','이용하신곳','상호','description','memo','거래처','이용처','메모','설명'],
  amount:   ['금액','이용금액','사용금액','거래금액','승인금액','합계','amount','결제금액','지출금액'],
  out:      ['출금','출금액','지출','출금금액','withdrawal','debit','지출액','사용액'],
  in:       ['입금','입금액','수입','수령','입금금액','credit','deposit','수입액'],
  txType:   ['타입','구분','거래구분','종류','수입/지출','수입지출','type'],
  category: ['대분류','카테고리','분류','소분류','category'],
  method:   ['결제수단','수단','사용수단','계좌','payment method'],
};

// 마이데이터 앱(뱅크샐러드 등)의 "대분류" 한글 → 우리 앱의 category 로 매핑.
// 매칭되지 않으면 preset.defaultCat 사용.
const CSV_CAT_MAP = {
  // 카드 / 카드성 일반 지출
  '식사': 'card', '식비': 'card', '음식': 'card', '외식': 'card',
  '카페/간식': 'card', '카페': 'card', '간식': 'card',
  '교통': 'card', '대중교통': 'card', '택시': 'card',
  '자동차': 'card', '주유': 'card', '자동차관리': 'card',
  '문화/여가': 'card', '여가': 'card', '문화': 'card', '취미': 'card',
  '의료/건강': 'card', '의료': 'card', '건강': 'card', '병원': 'card',
  '의복/미용': 'card', '의류': 'card', '미용': 'card',
  '쇼핑': 'card', '생활': 'card', '생활용품': 'card',
  '경조/선물': 'card', '경조사': 'card', '선물': 'card',
  '교육': 'card', '자녀': 'card', '여행/숙박': 'card', '여행': 'card',
  '반려동물': 'card', '펫': 'card',
  // 주거·통신
  '주거/통신': 'utility', '주거': 'utility', '통신': 'utility',
  '공과금': 'utility', '관리비': 'utility', '전기': 'utility', '가스': 'utility',
  '월세': 'rent', '임대': 'rent',
  // 구독
  '구독': 'subscription', '정기결제': 'subscription',
  // 현금
  '현금': 'cash', 'ATM': 'cash',
  // 저축·투자
  '저축': 'savings', '적금': 'savings', '예금': 'savings',
  '투자': 'savings',
  // 이체·자금이동
  '이체': 'transfer', '송금': 'transfer', '카드대금': 'transfer',
  '금융수입': 'other', '수수료': 'other',
  '미분류': 'other', '기타': 'other',
};
function normalizeCategoryCell(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  // 1차: 정확 일치
  if (CSV_CAT_MAP[s]) return CSV_CAT_MAP[s];
  // 2차: 부분 일치 (대분류가 "카페/간식" 같이 슬래시 포함이라 부분검사)
  for (const key of Object.keys(CSV_CAT_MAP)) {
    if (s.includes(key)) return CSV_CAT_MAP[key];
  }
  return null;
}
function normalizeTxTypeCell(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return null;
  if (/지출|expense|결제|출금/.test(s)) return 'expense';
  if (/수입|income|입금|급여/.test(s)) return 'income';
  if (/이체|송금|transfer/.test(s)) return 'transfer';
  return null;
}

// ----- 자산(계좌) 가져오기 프리셋 / 힌트 -----
// kind: stocks_kr | stocks_us | crypto | bank
const ASSET_PRESETS = {
  // 국내 주식 (증권사 보유종목)
  'sec_samsung_kr':    { kind: 'stocks_kr', label: '삼성증권 · 국내주식',   institution: '삼성증권',     encoding: 'euc-kr' },
  'sec_kiwoom_kr':     { kind: 'stocks_kr', label: '키움증권 · 국내주식',   institution: '키움증권',     encoding: 'euc-kr' },
  'sec_miraeasset_kr': { kind: 'stocks_kr', label: '미래에셋 · 국내주식',   institution: '미래에셋증권', encoding: 'euc-kr' },
  'sec_kbsec_kr':      { kind: 'stocks_kr', label: 'KB증권 · 국내주식',    institution: 'KB증권',       encoding: 'euc-kr' },
  'sec_nh_kr':         { kind: 'stocks_kr', label: 'NH투자 · 국내주식',    institution: 'NH투자증권',   encoding: 'euc-kr' },
  'sec_shinhan_kr':    { kind: 'stocks_kr', label: '신한투자 · 국내주식',  institution: '신한투자증권', encoding: 'euc-kr' },
  'sec_koreainv_kr':   { kind: 'stocks_kr', label: '한국투자 · 국내주식',  institution: '한국투자증권', encoding: 'euc-kr' },
  'sec_toss_kr':       { kind: 'stocks_kr', label: '토스증권 · 국내주식',  institution: '토스증권',     encoding: 'utf-8'  },
  // 해외 주식
  'sec_samsung_us':    { kind: 'stocks_us', label: '삼성증권 · 해외주식',   institution: '삼성증권',     encoding: 'euc-kr' },
  'sec_kiwoom_us':     { kind: 'stocks_us', label: '키움증권 · 해외주식',   institution: '키움증권',     encoding: 'euc-kr' },
  'sec_miraeasset_us': { kind: 'stocks_us', label: '미래에셋 · 해외주식',   institution: '미래에셋증권', encoding: 'euc-kr' },
  'sec_kbsec_us':      { kind: 'stocks_us', label: 'KB증권 · 해외주식',    institution: 'KB증권',       encoding: 'euc-kr' },
  'sec_nh_us':         { kind: 'stocks_us', label: 'NH투자 · 해외주식',    institution: 'NH투자증권',   encoding: 'euc-kr' },
  'sec_shinhan_us':    { kind: 'stocks_us', label: '신한투자 · 해외주식',  institution: '신한투자증권', encoding: 'euc-kr' },
  'sec_koreainv_us':   { kind: 'stocks_us', label: '한국투자 · 해외주식',  institution: '한국투자증권', encoding: 'euc-kr' },
  'sec_toss_us':       { kind: 'stocks_us', label: '토스증권 · 해외주식',  institution: '토스증권',     encoding: 'utf-8'  },
  // 암호화폐 (거래소 보유현황)
  'ex_upbit':    { kind: 'crypto', label: '업비트',       institution: '업비트',     currency: 'KRW', encoding: 'utf-8' },
  'ex_bithumb':  { kind: 'crypto', label: '빗썸',         institution: '빗썸',       currency: 'KRW', encoding: 'utf-8' },
  'ex_coinone':  { kind: 'crypto', label: '코인원',       institution: '코인원',     currency: 'KRW', encoding: 'utf-8' },
  'ex_korbit':   { kind: 'crypto', label: '코빗',         institution: '코빗',       currency: 'KRW', encoding: 'utf-8' },
  'ex_binance':  { kind: 'crypto', label: '바이낸스',     institution: '바이낸스',   currency: 'USD', encoding: 'utf-8' },
  'ex_coinbase': { kind: 'crypto', label: '코인베이스',   institution: '코인베이스', currency: 'USD', encoding: 'utf-8' },
  // 은행 잔액
  'bank_shinhan_bal':   { kind: 'bank', label: '신한은행 · 잔액목록',     institution: '신한은행',     encoding: 'euc-kr' },
  'bank_kakaobank_bal': { kind: 'bank', label: '카카오뱅크 · 잔액목록',   institution: '카카오뱅크',   encoding: 'utf-8'  },
  'bank_toss_bal':      { kind: 'bank', label: '토스뱅크 · 잔액목록',     institution: '토스뱅크',     encoding: 'utf-8'  },
  'bank_kb_bal':        { kind: 'bank', label: 'KB국민은행 · 잔액목록',   institution: 'KB국민은행',   encoding: 'euc-kr' },
  'bank_nh_bal':        { kind: 'bank', label: 'NH농협 · 잔액목록',       institution: 'NH농협은행',   encoding: 'euc-kr' },
  'bank_woori_bal':     { kind: 'bank', label: '우리은행 · 잔액목록',     institution: '우리은행',     encoding: 'euc-kr' },
  'bank_sc_bal':        { kind: 'bank', label: 'SC제일은행 · 잔액목록',   institution: 'SC제일은행',   encoding: 'euc-kr' },
  'bank_welcome_bal':   { kind: 'bank', label: '웰컴저축은행 · 잔액목록', institution: '웰컴저축은행', encoding: 'euc-kr' },
};

const ASSET_HEADER_HINTS = {
  // 공통
  stocks: {
    ticker:   ['종목코드','티커','symbol','code','종목번호','종목id'],
    name:     ['종목명','종목','이름','name','상품명'],
    quantity: ['수량','보유수량','잔고수량','잔고','체결수량','보유주수','shares','quantity'],
    avgCost:  ['평균단가','매입단가','평단','평균매입단가','매입평단','매입평균','매입가','avg','average'],
    currentPrice: ['현재가','시장가','종가','price','현재가격'],
    value:    ['평가금액','평가가치','평가','valuation','market value'],
  },
  crypto: {
    ticker:   ['코인','심볼','symbol','종목','자산','asset','currency','통화','코인명','자산명','화폐','화폐종류','종목명','상품','상품명'],
    quantity: ['수량','보유수량','잔고','balance','available','quantity','보유'],
    avgCost:  ['매수평균가','평균단가','매수가','평단','매수평균','avg','average'],
    value:    ['평가금액','평가','valuation','value','환산금액'],
  },
  bank: {
    label:    ['상품명','계좌명','상품','별칭','alias','name','계좌별칭','통장명'],
    account:  ['계좌번호','account','accountno','번호','계좌'],
    balance:  ['잔액','현재잔액','balance','원금','예수금','현재금액','잔금','원화잔액'],
    rate:     ['금리','이자율','이율','rate','연이율','이자'],
    maturity: ['만기','만기일','만기일자','maturity'],
    product:  ['상품종류','종류','type','구분','유형','카테고리','계좌종류'],
  },
};

function scoreAssetHeader(h, kind, field) {
  const n = normHeader(h);
  const list = ASSET_HEADER_HINTS[kind]?.[field];
  if (!list) return 0;
  let best = 0;
  for (const k of list) {
    const kk = k.toLowerCase();
    if (n === kk) best = Math.max(best, 3);
    else if (n.includes(kk)) best = Math.max(best, 2);
  }
  return best;
}

function autoMapAssetColumns(headers, kind) {
  // stocks_kr/stocks_us 는 'stocks' 힌트집합 공유
  const hintKind = kind === 'stocks_kr' || kind === 'stocks_us' ? 'stocks' : kind;
  const fields = Object.keys(ASSET_HEADER_HINTS[hintKind] || {});
  const m = {};
  for (const f of fields) {
    let bestIdx = -1, bestScore = 0;
    for (let i = 0; i < headers.length; i++) {
      const s = scoreAssetHeader(headers[i], hintKind, f);
      if (s > bestScore) { bestScore = s; bestIdx = i; }
    }
    m[f] = bestIdx;
  }
  return m;
}

function normHeader(s) {
  return String(s ?? '').replace(/\s+/g,'').replace(/["'()\[\]]/g,'').toLowerCase();
}

function scoreHeader(h, kind) {
  const n = normHeader(h);
  // '수입/지출' 은 금액이 아니라 유형 열이다. 부분 일치로 출금·입금에 잡히면 안 된다.
  if ((kind === 'out' || kind === 'in') && n.includes('수입') && n.includes('지출')) return 0;
  let best = 0;
  for (const k of HEADER_HINTS[kind]) {
    if (n === k.toLowerCase()) best = Math.max(best, 3);
    else if (n.includes(k.toLowerCase())) best = Math.max(best, 2);
  }
  return best;
}

function autoMapColumns(headers) {
  const m = { date: -1, desc: -1, amount: -1, out: -1, in: -1, txType: -1, category: -1 };
  for (const kind of Object.keys(m)) {
    let bestIdx = -1, bestScore = 0;
    for (let i = 0; i < headers.length; i++) {
      const s = scoreHeader(headers[i], kind);
      if (s > bestScore) { bestScore = s; bestIdx = i; }
    }
    m[kind] = bestIdx;
  }
  return m;
}

// CSV 파서 (따옴표·이스케이프 처리)
function parseCSV(text) {
  const rows = [];
  let row = [], cell = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i], n = text[i + 1];
    if (inQ) {
      if (c === '"' && n === '"') { cell += '"'; i++; }
      else if (c === '"') inQ = false;
      else cell += c;
    } else {
      if (c === '"') inQ = true;
      else if (c === ',') { row.push(cell); cell = ''; }
      else if (c === '\r') { /* skip */ }
      else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
      else cell += c;
    }
  }
  if (cell.length || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(x => String(x || '').trim().length));
}

// 파일을 인코딩 판별해 텍스트로 읽기 (UTF-8 BOM / EUC-KR 폴백)
async function readCsvFile(file, hintEncoding) {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  // UTF-8 BOM
  if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
    return new TextDecoder('utf-8').decode(bytes.slice(3));
  }
  // 힌트가 euc-kr 이면 먼저 시도
  const tryOrder = hintEncoding === 'euc-kr' ? ['euc-kr', 'utf-8'] : ['utf-8', 'euc-kr'];
  for (const enc of tryOrder) {
    try {
      const dec = new TextDecoder(enc, { fatal: false });
      const txt = dec.decode(bytes);
      // 한글이 깨졌는지 간단 휴리스틱: 물음표/꺾은괄호·꺾쇠 비율
      const bad = (txt.match(/[\uFFFD]/g) || []).length;
      if (bad < txt.length * 0.02) return txt;
    } catch {}
  }
  // 최후수단
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

// "2026.04.17" / "2026-04-17" / "2026/04/17" / "20260417" → "YYYY-MM-DD"
function parseDateString(s) {
  const str = String(s || '').trim();
  if (!str) return null;
  // 날짜+시간일 수 있음 — 앞 10~11자만 추출
  const m = str.match(/(\d{4})[.\-\/년\s]*(\d{1,2})[.\-\/월\s]*(\d{1,2})/);
  if (m) {
    const y = m[1], mo = m[2].padStart(2,'0'), d = m[3].padStart(2,'0');
    return `${y}-${mo}-${d}`;
  }
  const c = str.match(/^(\d{8})$/);
  if (c) return `${c[1].slice(0,4)}-${c[1].slice(4,6)}-${c[1].slice(6,8)}`;
  return null;
}

function parseAmountString(s) {
  if (s == null) return NaN;
  const str = String(s).replace(/[,₩\s]/g, '').trim();
  if (!str) return NaN;
  const n = Number(str);
  return isFinite(n) ? n : NaN;
}

// XLSX/XLS 지원 — 필요 시 SheetJS CDN 레이지 로드.
let _xlsxPromise = null;
function loadXlsx() {
  if (window.XLSX) return Promise.resolve(window.XLSX);
  if (_xlsxPromise) return _xlsxPromise;
  _xlsxPromise = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js';
    s.integrity = 'sha384-vtjasyidUo0kW94K5MXDXntzOJpQgBKXmE7e2Ga4LG0skTTLeBi97eFAXsqewJjw';
    s.crossOrigin = 'anonymous';
    s.onload = () => resolve(window.XLSX);
    s.onerror = () => { _xlsxPromise = null; reject(new Error('XLSX 라이브러리 로드 실패 (인터넷 확인)')); };
    document.head.appendChild(s);
  });
  return _xlsxPromise;
}

// PDF 지원 — pdf.js CDN 레이지 로드 (text-PDF 만 동작, 스캔 이미지는 미지원).
let _pdfjsPromise = null;
function loadPdfjs() {
  if (window.pdfjsLib) return Promise.resolve(window.pdfjsLib);
  if (_pdfjsPromise) return _pdfjsPromise;
  _pdfjsPromise = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js';
    s.integrity = 'sha384-/1qUCSGwTur9vjf/z9lmu/eCUYbpOTgSjmpbMQZ1/CtX2v/WcAIKqRv+U1DUCG6e';
    s.crossOrigin = 'anonymous';
    s.onload = () => {
      try {
        window.pdfjsLib.GlobalWorkerOptions.workerSrc =
          'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';
        resolve(window.pdfjsLib);
      } catch (e) { reject(e); }
    };
    s.onerror = () => { _pdfjsPromise = null; reject(new Error('PDF 라이브러리 로드 실패 (인터넷 확인)')); };
    document.head.appendChild(s);
  });
  return _pdfjsPromise;
}

// PDF → 2D 배열. 텍스트 항목의 y 좌표로 행을, x 좌표 간격으로 셀을 재구성.
// password 인자는 암호화된 PDF 용 (pdf.js 가 내장 지원).
async function readPdfFile(file, password) {
  const pdfjsLib = await loadPdfjs();
  const buf = await file.arrayBuffer();
  const docTask = pdfjsLib.getDocument({ data: buf, password: password || undefined });
  let pdf;
  try {
    pdf = await docTask.promise;
  } catch (e) {
    // pdf.js 는 비밀번호 누락/오류 시 PasswordException 발생.
    const msg = String(e && (e.message || e.name) || e);
    if (/password/i.test(msg) || e?.name === 'PasswordException') {
      const err = new Error(password ? '비밀번호가 올바르지 않습니다.' : '비밀번호가 필요한 PDF 입니다.');
      err.needsPassword = true;
      throw err;
    }
    throw e;
  }
  const allRows = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    const byY = new Map();
    for (const it of content.items) {
      if (!it.str || !it.str.trim()) continue;
      const y = Math.round(it.transform[5]);
      if (!byY.has(y)) byY.set(y, []);
      byY.get(y).push({ x: it.transform[4], s: it.str, w: it.width || 0 });
    }
    const ys = Array.from(byY.keys()).sort((a, b) => b - a); // 위→아래
    for (const y of ys) {
      const items = byY.get(y).sort((a, b) => a.x - b.x);
      const cells = [];
      let cur = '', lastEnd = -Infinity;
      for (const it of items) {
        const gap = it.x - lastEnd;
        if (cur && gap > 12) {
          cells.push(cur.trim());
          cur = it.s;
        } else {
          cur = cur ? cur + ' ' + it.s : it.s;
        }
        lastEnd = it.x + it.w;
      }
      if (cur) cells.push(cur.trim());
      if (cells.some(c => c.length)) allRows.push(cells);
    }
  }
  return allRows;
}

// CSV/XLS/XLSX/PDF 파일을 2D 배열로 읽음. password 는 암호화된 파일용 (선택).
async function readSheetFile(file, hintEncoding, password) {
  const name = (file.name || '').toLowerCase();
  if (name.endsWith('.pdf')) {
    return await readPdfFile(file, password);
  }
  if (name.endsWith('.zip')) {
    // 현재 번들에는 ZIP 암호 해제 라이브러리가 없음 — 사용자에게 명확히 안내.
    const err = new Error('암호 걸린 ZIP 은 현재 지원하지 않습니다. 압축을 풀어 CSV/엑셀 파일을 직접 올려주세요.');
    err.needsPassword = false;
    throw err;
  }
  if (name.endsWith('.xlsx') || name.endsWith('.xls')) {
    const XLSX = await loadXlsx();
    const buf = await file.arrayBuffer();
    try {
      const wb = XLSX.read(new Uint8Array(buf), { type: 'array', password: password || undefined });
      const sheet = wb.Sheets[wb.SheetNames[0]];
      if (!sheet) throw new Error('빈 워크북');
      const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: '' });
      return rows.filter(r => r.some(x => String(x || '').trim().length));
    } catch (e) {
      const msg = String(e && (e.message || e.name) || e).toLowerCase();
      // SheetJS 는 encryption 감지 시 다양한 메시지를 던짐.
      if (/password|encrypt|protected|crypto/i.test(msg)) {
        const err = new Error(
          password
            ? '엑셀 비밀번호가 올바르지 않거나, 이 암호 방식(AES-256 등)은 내장 디코더에서 지원하지 않습니다. 엑셀에서 "파일 → 정보 → 통합 문서 보호 → 암호 제거" 후 다시 올려주세요.'
            : '비밀번호가 설정된 엑셀 파일입니다. 아래 비밀번호 칸에 입력 후 다시 시도하세요.'
        );
        err.needsPassword = true;
        throw err;
      }
      throw e;
    }
  }
  const text = await readCsvFile(file, hintEncoding);
  return parseCSV(text);
}

// 암호화폐 거래소 — 국내(KRW 호가) vs 해외(USD 호가)
const CRYPTO_EXCHANGES = [
  { name: '업비트',     currency: 'KRW' },
  { name: '빗썸',       currency: 'KRW' },
  { name: '코인원',     currency: 'KRW' },
  { name: '코빗',       currency: 'KRW' },
  { name: '바이낸스',   currency: 'USD' },
  { name: '코인베이스', currency: 'USD' },
  { name: '크라켄',     currency: 'USD' },
  { name: 'OKX',        currency: 'USD' },
  { name: '바이비트',   currency: 'USD' },
  { name: '기타 지갑',  currency: 'USD' },
];

function cryptoCurrency(a) {
  if (a.currency === 'USD' || a.currency === 'KRW') return a.currency;
  if (typeof a.ticker === 'string' && a.ticker.startsWith('KRW-')) return 'KRW';
  if (typeof a.ticker === 'string' && a.ticker.endsWith('-USD')) return 'USD';
  const ex = CRYPTO_EXCHANGES.find(e => e.name === a.institution);
  return ex?.currency || 'KRW';
}

function cryptoQuoteKey(a) {
  const t = String(a.ticker || '').trim().toUpperCase();
  if (!t) return null;
  if (t.startsWith('KRW-')) return t;
  if (t.endsWith('-USD')) return t;
  return cryptoCurrency(a) === 'USD' ? `${t}-USD` : `KRW-${t}`;
}

// 자산 유형별 팔레트 (도넛/스택 그래프 공통).
// 사용자 요청 팔레트: 현금=파랑, 예적금·저축=녹색, 국내주식=노랑, 해외주식=빨강, 암호화폐=보라, 부동산=회색.
const TYPE_COLOR = {
  cash:       '#3182F6',
  savings:    '#0AC17B',
  deposit:    '#0AC17B',
  stock_kr:   '#F7BE2E',
  stock_us:   '#F04452',
  crypto:     '#7E5BEF',
  brokerage:  '#1B64DA',
  realestate: '#8B95A1',
  custom:     '#B0B8C1',
};

// ---------- 로드 ----------
async function loadAll() {
  const [acc, tx, snaps, evs] = await Promise.all([
    apiGet(API.accounts).catch(() => ({ accounts: [] })),
    apiGet(API.tx).catch(() => ({ transactions: [] })),
    apiGet(API.snapshots).catch(() => ({ snapshots: [] })),
    apiGet(API.events).catch(() => ({ events: [] })),
  ]);
  state.accounts = acc.accounts || [];
  state.transactions = tx.transactions || [];
  state.snapshots = snaps.snapshots || [];
  state.events = evs.events || [];
  const sorted = state.snapshots.slice().sort((a, b) => a.date < b.date ? -1 : 1);
  const yday = sorted.length >= 2 ? sorted[sorted.length - 2] : null;
  state.lastSnapshotTotal = yday?.totalKRW ?? null;
}

// 상단 지수 스트립에 표시할 고정 목록. 한국어 짧은 이름과 단위.
const MARKET_INDICES = [
  { key: 'KOSPI',    label: '코스피',   unit: 'pt' },
  { key: 'KOSDAQ',   label: '코스닥',   unit: 'pt' },
  { key: 'NASDAQ',   label: '나스닥',   unit: 'pt' },
  { key: 'SP500',    label: 'S&P500',   unit: 'pt' },
  { key: 'NIKKEI',   label: '니케이',   unit: 'pt' },
  { key: 'USDKRW',   label: '원/달러',  unit: 'krw' },
  { key: 'GOLD',     label: '금',       unit: 'usd' },
  { key: 'WTI',      label: 'WTI',      unit: 'usd' },
];

// ---------- 시세 ----------
// 15초 폴링 중 계좌 편집/삭제가 동시에 일어나면 오래된 응답이 최신 state 를 덮어쓸
// 수 있다. 매 호출마다 시퀀스 번호를 증가시키고 응답 적용 전에 최신인지 확인.
let _quoteSeq = 0;
async function refreshQuotes() {
  const mySeq = ++_quoteSeq;
  const tickers = [];
  const seen = new Set();
  const push = (assetType, ticker, currency, institution) => {
    if (!ticker) return;
    if (!['stock_kr','stock_us','crypto'].includes(assetType)) return;
    const tk = assetType === 'crypto'
      ? cryptoQuoteKey({ ticker, currency, institution })
      : ticker;
    if (!tk) return;
    const key = assetType + ':' + tk;
    if (seen.has(key)) return;
    seen.add(key);
    tickers.push({ type: assetType, ticker: tk });
    // 크립토는 KRW↔USD 양방향 시세를 함께 요청.
    //   - KRW-X 요청 → X-USD 도 같이 (업비트 미상장 코인 fallback)
    //   - X-USD 요청 → KRW-X 도 같이 (Yahoo 가 동명이코인을 잘못 잡는 경우 업비트가 더 정확)
    if (assetType === 'crypto') {
      if (tk.startsWith('KRW-')) {
        const bare = tk.slice(4);
        const usdKey = `crypto:${bare}-USD`;
        // 업비트 시세가 이미 있으면 대체용 USD 시세는 필요 없다(코인마다 야후 호출 1건).
        if (bare && !state.quotes[tk] && !seen.has(usdKey)) {
          seen.add(usdKey);
          tickers.push({ type: 'crypto', ticker: `${bare}-USD` });
        }
      } else if (tk.endsWith('-USD')) {
        const bare = tk.slice(0, -4);
        const krwKey = `crypto:KRW-${bare}`;
        if (bare && !seen.has(krwKey)) {
          seen.add(krwKey);
          tickers.push({ type: 'crypto', ticker: `KRW-${bare}` });
        }
      }
    }
  };
  for (const a of state.accounts) {
    if (['stock_kr','stock_us','crypto'].includes(a.type)) {
      push(a.type, a.ticker, a.currency, a.institution);
    } else if (a.type === 'brokerage' && Array.isArray(a.holdings)) {
      for (const h of a.holdings) push(h.assetType, h.ticker, h.currency, a.institution);
    }
  }
  // 시장 지수 + 비트코인 은 자산 유무와 상관없이 항상 조회.
  for (const idx of MARKET_INDICES) tickers.push({ type: 'index', ticker: idx.key });
  tickers.push({ type: 'crypto', ticker: 'BTC-USD' });
  if (!tickers.length) {
    state.quotes = {};
    state.exchangeRate = null;
    renderTickerStrip();
    return;
  }
  try {
    const r = await apiPost(API.quotes, { tickers });
    // 내가 요청한 뒤 더 최신 refreshQuotes 가 시작됐다면 stale 응답 무시.
    if (mySeq !== _quoteSeq) return;
    state.quotes = r.quotes || {};
    state.exchangeRate = r.exchangeRate || null;
    state.quotesReady = true;
    // 시세를 못 구한 티커 — 예전에는 서버도 클라도 조용해서, 사용자는 자기 자산에
    // 값이 안 붙는 이유(오타·상장폐지·미지원 거래소)를 구분할 방법이 없었다.
    state.missingQuotes = Array.isArray(r.missing) ? r.missing : [];
    if (state.missingQuotes.length) {
      console.warn('[quotes] 시세를 못 구한 티커:',
        state.missingQuotes.map((m) => `${m.ticker}(${m.reason})`).join(', '));
    }
    renderTickerStrip(r.cacheUpdatedAt);
    renderAssets();
    renderTotals();
    if (state.tab === 'assets') renderDashboard();
  } catch (e) {
    console.warn('quotes fail', e);
  }
}

function renderTickerStrip(updatedAt) {
  $('#ts-date').textContent = nowKSTDisplay();
  const q = state.quotes;
  const parts = [];
  // 사용자가 입력한 티커 위주로 실시간 가격 표시
  const seenKeys = new Set();
  const ownTickers = [];
  const addTicker = (type, ticker, label, currency, institution) => {
    if (!ticker || !['stock_kr','stock_us','crypto'].includes(type)) return;
    const key = type === 'crypto' ? cryptoQuoteKey({ ticker, currency, institution }) : ticker;
    if (!key || seenKeys.has(type + ':' + key)) return;
    seenKeys.add(type + ':' + key);
    ownTickers.push({ key, type, label, ticker });
  };
  for (const a of state.accounts) {
    if (ownTickers.length >= 8) break;
    if (['stock_kr','stock_us','crypto'].includes(a.type)) {
      addTicker(a.type, a.ticker, a.label, a.currency, a.institution);
    } else if (a.type === 'brokerage' && Array.isArray(a.holdings)) {
      for (const h of a.holdings) {
        if (ownTickers.length >= 8) break;
        addTicker(h.assetType, h.ticker, h.label || h.ticker, h.currency, a.institution);
      }
    }
  }
  for (const t of ownTickers) {
    const entry = q[t.key];
    if (!entry) continue;
    const short = t.type === 'crypto'
      ? String(t.ticker).toUpperCase().replace(/^KRW-/, '').replace(/-USD$/, '')
      : (t.label && t.label.length <= 6 ? t.label : t.ticker);
    if (t.type === 'stock_us' && entry.price != null) {
      parts.push(`${esc(short)} $${entry.price.toFixed(2)}`);
    } else if (t.type === 'crypto' && t.key.endsWith('-USD') && entry.price != null) {
      parts.push(`${esc(short)} $${entry.price.toLocaleString('en-US', { maximumFractionDigits: 2 })}`);
    } else if (entry.priceKRW != null) {
      parts.push(`${esc(short)} ₩${Math.round(entry.priceKRW).toLocaleString('ko-KR')}`);
    }
  }

  // 시장 지수: 가격 + 전일비 %. 상승=cinnabar, 하락=steel 로 표시.
  const idxParts = [];
  for (const idx of MARKET_INDICES) {
    const entry = q[idx.key];
    if (!entry) continue;
    const price = entry.price != null ? entry.price : entry.rate;
    if (price == null) continue;
    let priceStr;
    if (idx.unit === 'krw') priceStr = '₩' + Math.round(price).toLocaleString('ko-KR');
    else if (idx.unit === 'usd') priceStr = '$' + price.toLocaleString('en-US', { maximumFractionDigits: 2 });
    else priceStr = price.toLocaleString('en-US', { maximumFractionDigits: 2 });
    const pct = entry.changePct;
    const pctHTML = pct != null
      ? ` <span class="ts-pct ${pct >= 0 ? 'up' : 'down'}">${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%</span>`
      : '';
    idxParts.push(`<span class="ts-idx"><b>${esc(idx.label)}</b> ${priceStr}${pctHTML}</span>`);
  }
  // 비트코인도 지수 줄에 함께.
  const btc = q['BTC-USD'];
  if (btc?.price != null) {
    const pctHTML = btc.previousClose
      ? (() => {
          const pct = ((btc.price - btc.previousClose) / btc.previousClose) * 100;
          return ` <span class="ts-pct ${pct >= 0 ? 'up' : 'down'}">${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%</span>`;
        })()
      : '';
    idxParts.push(`<span class="ts-idx"><b>비트코인</b> $${Math.round(btc.price).toLocaleString('en-US')}${pctHTML}</span>`);
  }

  const tsQuote = document.getElementById('ts-quote');
  const tsIndex = document.getElementById('ts-index');
  tsQuote.textContent = parts.length ? parts.join('  ·  ') : '수동 자산만 등록됨';
  if (tsIndex) tsIndex.innerHTML = idxParts.length ? idxParts.join('  ·  ') : '';
  if (updatedAt) $('#foot-sync').textContent = 'sync ' + updatedAt.replace('T', ' ').slice(0, 19);
}

// 한 종목(holding 또는 계좌) 시세 → 평가 계산 결과
// spec: { assetType, ticker, quantity, avgCost?, currency? }
function evalHoldingSpec(spec) {
  const out = { valueKRW: 0, priceKRW: null, priceUSD: null, cost: null, pl: null, plPct: null };
  const qty = Number(spec.quantity || 0);
  if (spec.assetType === 'stock_kr') {
    const q = state.quotes[spec.ticker];
    if (q?.priceKRW != null) {
      out.priceKRW = q.priceKRW;
      out.valueKRW = qty * q.priceKRW;
      if (spec.avgCost) {
        out.cost = qty * Number(spec.avgCost);
        out.pl = out.valueKRW - out.cost;
        out.plPct = out.cost > 0 ? (out.pl / out.cost) * 100 : null;
      }
    }
  } else if (spec.assetType === 'stock_us') {
    const q = state.quotes[spec.ticker];
    const fx = state.exchangeRate?.rate;
    if (q?.price != null && fx) {
      out.priceUSD = q.price;
      out.priceKRW = q.price * fx;
      out.valueKRW = qty * q.price * fx;
      if (spec.avgCost) {
        out.cost = qty * Number(spec.avgCost) * fx;
        out.pl = out.valueKRW - out.cost;
        out.plPct = out.cost > 0 ? (out.pl / out.cost) * 100 : null;
      }
    }
  } else if (spec.assetType === 'crypto') {
    const virt = { ticker: spec.ticker, currency: spec.currency, institution: spec.institution };
    const key = cryptoQuoteKey(virt);
    const q = key ? state.quotes[key] : null;
    const currency = cryptoCurrency(virt);
    const fx = state.exchangeRate?.rate;
    if (currency === 'USD') {
      // 1순위: 업비트 KRW 시세가 있으면 그것을 기준으로 사용 (Yahoo 티커 혼선 방지 — MNT/SUI/APT 등).
      const bare = String(spec.ticker || '').toUpperCase().replace(/^KRW-/, '').replace(/-USD$/, '');
      const krwQ = bare ? state.quotes[`KRW-${bare}`] : null;
      if (krwQ?.priceKRW != null && fx) {
        out.priceKRW = krwQ.priceKRW;
        out.priceUSD = krwQ.priceKRW / fx;
        out.valueKRW = qty * krwQ.priceKRW;
        if (spec.avgCost) {
          // USD 거래소이므로 avgCost 는 USD 단위 → 환율로 원화 환산.
          out.cost = qty * Number(spec.avgCost) * fx;
          out.pl = out.valueKRW - out.cost;
          out.plPct = out.cost > 0 ? (out.pl / out.cost) * 100 : null;
        }
      } else if (q?.price != null && fx) {
        // 2순위: Yahoo X-USD.
        out.priceUSD = q.price;
        out.priceKRW = q.price * fx;
        out.valueKRW = qty * q.price * fx;
        if (spec.avgCost) {
          out.cost = qty * Number(spec.avgCost) * fx;
          out.pl = out.valueKRW - out.cost;
          out.plPct = out.cost > 0 ? (out.pl / out.cost) * 100 : null;
        }
      }
    } else if (q?.priceKRW != null) {
      out.priceKRW = q.priceKRW;
      out.valueKRW = qty * q.priceKRW;
      if (spec.avgCost) {
        out.cost = qty * Number(spec.avgCost);
        out.pl = out.valueKRW - out.cost;
        out.plPct = out.cost > 0 ? (out.pl / out.cost) * 100 : null;
      }
    } else {
      // KRW 기준인데 업비트에 없는 마켓(USDT/USDC/MNT/AGI 등) → USD 시세로 fallback.
      const bare = String(spec.ticker || '').toUpperCase().replace(/^KRW-/, '').replace(/-USD$/, '');
      const usdQ = bare ? state.quotes[`${bare}-USD`] : null;
      if (usdQ?.price != null && fx) {
        out.avgInKRW = true;
        out.priceUSD = usdQ.price;
        out.priceKRW = usdQ.price * fx;
        out.valueKRW = qty * usdQ.price * fx;
        if (spec.avgCost) {
          // KRW 거래소면 avgCost 도 KRW 로 입력됐다고 가정.
          out.cost = qty * Number(spec.avgCost);
          out.pl = out.valueKRW - out.cost;
          out.plPct = out.cost > 0 ? (out.pl / out.cost) * 100 : null;
        }
      }
    }
  } else if (spec.assetType === 'fund' || spec.assetType === 'bond' || spec.assetType === 'custom') {
    // 비상장/수동가 종목 — manualPriceKRW 가 있으면 그것을 현재가로 사용.
    const manual = Number(spec.manualPriceKRW || 0);
    if (manual > 0) {
      out.priceKRW = manual;
      out.valueKRW = qty * manual;
      if (spec.avgCost) {
        out.cost = qty * Number(spec.avgCost);
        out.pl = out.valueKRW - out.cost;
        out.plPct = out.cost > 0 ? (out.pl / out.cost) * 100 : null;
      }
    } else if (spec.avgCost) {
      // 수동가 미입력 — avgCost 를 현재가로 간주 (손익 0).
      out.priceKRW = Number(spec.avgCost);
      out.valueKRW = qty * Number(spec.avgCost);
      out.cost = out.valueKRW;
    }
  }
  return out;
}

// ---------- 계좌 평가금액 계산 ----------
function evalAccount(a) {
  // KRW 단일 값 반환 (+ 보조 필드 { priceKRW, priceUSD, valueKRW, cost, pl })
  const out = { valueKRW: 0, priceKRW: null, priceUSD: null, cost: null, pl: null, plPct: null, stale: false };
  switch (a.type) {
    case 'cash':
    case 'savings':
      out.valueKRW = Number(a.amountKRW || 0);
      break;
    case 'deposit': {
      // 적금/예금: 시작일이 있으면 경과 개월수만큼 적립·이자 누적해서 평가
      const r = calcDepositAccrued(a);
      out.valueKRW = r.value;
      // 보조 정보 (UI 가 활용) — 원금/이자 분리, 손익 표시용
      out.depositAccrued = r;
      if (r.calculable && r.months > 0) {
        out.cost = r.principal;                // 현재까지의 누적 원금
        out.pl = r.interestAfterTax;           // 누적 세후 이자
        out.plPct = r.principal > 0 ? (r.interestAfterTax / r.principal) * 100 : null;
      }
      break;
    }
    case 'realestate':
      out.valueKRW = Number(a.amountKRW || 0);
      // 6개월 이상 묵은 부동산은 stale
      if (a.manualUpdatedAt) {
        const mu = new Date(a.manualUpdatedAt + 'T00:00:00+09:00');
        const days = (Date.now() - mu.getTime()) / 86400000;
        out.stale = days > 180;
      }
      break;
    case 'stock_kr':
    case 'stock_us':
    case 'crypto': {
      const r = evalHoldingSpec({
        assetType: a.type, ticker: a.ticker,
        quantity: a.quantity, avgCost: a.avgCost,
        currency: a.currency, institution: a.institution,
      });
      Object.assign(out, r);
      break;
    }
    case 'brokerage': {
      const cash = Number(a.cashKRW || 0);
      let val = cash, cost = 0, hasCost = false;
      const holdings = Array.isArray(a.holdings) ? a.holdings : [];
      for (const h of holdings) {
        const r = evalHoldingSpec({
          assetType: h.assetType, ticker: h.ticker,
          quantity: h.quantity, avgCost: h.avgCost,
          manualPriceKRW: h.manualPriceKRW,
          currency: h.currency, institution: a.institution,
        });
        val += r.valueKRW || 0;
        if (r.cost != null) { cost += r.cost; hasCost = true; }
      }
      out.valueKRW = val;
      if (hasCost) {
        out.cost = cost;
        out.pl = (val - cash) - cost;
        out.plPct = cost > 0 ? (out.pl / cost) * 100 : null;
      }
      break;
    }
    case 'custom': {
      // 연금·펀드 등 — 평가금액(amountKRW) + 선택적으로 원금(principalKRW).
      // 원금이 있으면 손익·수익률을 계산한다.
      out.valueKRW = Number(a.amountKRW || 0);
      const principal = Number(a.principalKRW || 0);
      if (principal > 0) {
        out.cost = principal;
        out.pl = out.valueKRW - principal;
        out.plPct = (out.pl / principal) * 100;
      }
      break;
    }
  }
  return out;
}

// ---------- 자산 렌더 ----------
function sortAccountsForCard(type, list) {
  // 예/적금: 만기일 오름차순 (가까운 순). 만기 없으면 뒤로.
  if (type === 'deposit') {
    return list.slice().sort((a, b) => {
      const ma = a.maturityDate || '9999-99-99';
      const mb = b.maturityDate || '9999-99-99';
      return ma < mb ? -1 : ma > mb ? 1 : 0;
    });
  }
  // 은행 (수시입출/파킹/대출 등): 금액 내림차순
  if (type === 'savings') {
    return list.slice().sort((a, b) => (b.amountKRW || 0) - (a.amountKRW || 0));
  }
  // 주식/코인: 평가금액 내림차순
  if (['stock_kr','stock_us','crypto'].includes(type)) {
    return list.slice().sort((a, b) => evalAccount(b).valueKRW - evalAccount(a).valueKRW);
  }
  return list;
}

function renderAssets() {
  const grid = $('#eq-grid');
  const byType = {};
  for (const t of TYPE_ORDER) byType[t] = [];
  for (const a of state.accounts) (byType[a.type] || (byType[a.type] = [])).push(a);

  state.totalsByType = {};
  state.totalKRW = 0;

  const blocks = [];
  for (const type of TYPE_ORDER) {
    // custom(연금·펀드)은 brokerage(증권 계좌) 카드에 합쳐서 렌더.
    if (type === 'custom') continue;
    let rawList = (byType[type] || []).slice();
    if (type === 'brokerage' && (byType.custom || []).length) {
      rawList = rawList.concat(byType.custom);
    }
    if (!rawList.length) continue;
    const list = sortAccountsForCard(type, rawList);
    let sum = 0, sumPl = 0, sumCost = 0, hasPl = false;
    const lines = list.map(a => {
      const ev = evalAccount(a);
      sum += ev.valueKRW;
      if (ev.pl != null) { sumPl += ev.pl; hasPl = true; }
      if (ev.cost != null) sumCost += ev.cost;
      return { a, ev };
    });
    state.totalsByType[type] = sum;
    state.totalKRW += sum;

    // 단일 계좌 → HTML 라인 (암호화폐 그룹의 child 는 indent 플래그로 들여쓰기).
    const renderAccLine = ({ a, ev }, indent = false) => {
      const subs = [];
      if (a.institution) subs.push(esc(a.institution));
      if (a.accountKind && a.accountKind !== '일반') subs.push(esc(a.accountKind));
      if (a.product && a.type !== 'deposit') subs.push(esc(a.product));
      if (a.type === 'brokerage') {
        const n = Array.isArray(a.holdings) ? a.holdings.length : 0;
        subs.push(`${n}개 종목`);
        if (a.cashKRW) subs.push(`예수금 ₩${Math.round(a.cashKRW).toLocaleString('ko-KR')}`);
      }
      if (a.type === 'custom' && a.principalKRW) {
        subs.push(`원금 ₩${Math.round(a.principalKRW).toLocaleString('ko-KR')}`);
      }
      // 암호화폐 그룹 child 는 라벨이 메인, 기관명·수량은 부정보(L1307의 push)에서 자연스럽게 노출.
      if (!indent && a.ticker) subs.push(`${esc(a.ticker)}${a.quantity ? ' · ' + fmtQty(a.quantity) : ''}`);
      if (indent && a.quantity) subs.push(`${fmtQty(a.quantity)}개`);
      if (a.type === 'deposit' && a.maturityDate) {
        const days = Math.ceil((new Date(a.maturityDate + 'T00:00:00+09:00').getTime() - Date.now()) / 86400000);
        const tag = days < 0 ? '만기경과' : days <= 30 ? `D-${days}` : `만기 ${a.maturityDate}`;
        subs.push(`${tag}${a.interestRate ? ' · ' + a.interestRate + '%' : ''}`);
        if (a.monthlyDeposit) subs.push(`월 ₩${Math.round(a.monthlyDeposit).toLocaleString('ko-KR')}`);
      }
      // 적금 누적 정보: 경과 개월수 + 누적 원금 (이자는 손익 영역에서 표시되므로 중복 회피)
      if (a.type === 'deposit' && ev.depositAccrued && ev.depositAccrued.months > 0) {
        const r = ev.depositAccrued;
        if (r.matured) {
          subs.push(`만기 도달 · ${r.months}개월 납입`);
        } else {
          subs.push(`${r.months}개월 경과 · 원금 ₩${Math.round(r.principal).toLocaleString('ko-KR')}`);
        }
      }
      if (ev.priceKRW && !a.maturityDate) {
        subs.push(`@ ₩${Math.round(ev.priceKRW).toLocaleString('ko-KR')}`);
      }
      const subHTML = subs.length ? `<span class="sub">${subs.join(' · ')}</span>` : '';

      const plStr = ev.pl != null
        ? `<span class="pl ${ev.pl >= 0 ? 'up' : 'down'}">${ev.pl >= 0 ? '+' : ''}${Math.round(ev.pl).toLocaleString('ko-KR')}${ev.plPct != null ? ' · ' + fmtPct(ev.plPct, 1) : ''}</span>`
        : `<span class="pl"></span>`;
      // 적금 계산 가능(시작일+만기일+월적립금)한 경우 "예상 ₩…" 배지 추가.
      let estBadge = '';
      if (a.type === 'deposit' && a.startDate && a.maturityDate && a.monthlyDeposit) {
        const est = calcDepositMaturity(a);
        if (est) {
          estBadge = `<button type="button" class="est-badge" data-estimate="${a.id}" title="만기 수령액 세부내역">예상 ${fmtKRWShort(est.maturity)}</button>`;
        }
      }
      // 크립토 child(indent=true)도 라벨이 우선. 라벨이 없을 때만 기관명으로 폴백.
      const labelText = indent ? esc(a.label || a.institution) : esc(a.label);
      // 편집 중인 라인은 .editing.selected 로 하이라이트를 재렌더 후에도 유지.
      const editingCls = state.editingAccountId === a.id ? ' editing selected' : '';
      return `
        <div class="acc-line${ev.stale ? ' stale' : ''}${indent ? ' acc-child' : ''}${editingCls}" data-id="${a.id}">
          <div class="lbl" title="${esc(a.label)}">
            ${labelText}
            ${subHTML}
            ${estBadge}
          </div>
          <div class="val">${fmtKRW(ev.valueKRW)}</div>
          ${plStr}
          <button class="del" data-del="${a.id}" title="삭제">×</button>
        </div>`;
    };

    // 암호화폐: 같은 티커끼리 그룹핑 (수량·평가·원가·손익 합산). 1개 거래소뿐이면 단독 라인으로.
    let linesHTML;
    if (type === 'crypto') {
      const groupsMap = new Map();
      for (const item of lines) {
        const key = String(item.a.ticker || '?').toUpperCase();
        if (!groupsMap.has(key)) groupsMap.set(key, []);
        groupsMap.get(key).push(item);
      }
      const groups = [...groupsMap.entries()].map(([ticker, items]) => {
        const t = { qty: 0, valueKRW: 0, cost: 0, hasCost: false, priceKRW: null, priceUSD: null };
        for (const { a, ev } of items) {
          t.qty += Number(a.quantity || 0);
          t.valueKRW += ev.valueKRW || 0;
          if (ev.cost != null) { t.cost += ev.cost; t.hasCost = true; }
          if (ev.priceKRW) t.priceKRW = ev.priceKRW;
          if (ev.priceUSD) t.priceUSD = ev.priceUSD;
        }
        if (t.hasCost) {
          t.pl = t.valueKRW - t.cost;
          t.plPct = t.cost > 0 ? (t.pl / t.cost) * 100 : null;
        }
        return { ticker, items, total: t };
      }).sort((x, y) => y.total.valueKRW - x.total.valueKRW);

      const parts = [];
      for (const g of groups) {
        if (g.items.length === 1) {
          parts.push(renderAccLine(g.items[0], false));
          continue;
        }
        // 그룹 헤더 라인
        const t = g.total;
        const exchangeList = g.items.map(({ a }) => `${esc(a.institution || '?')} ${fmtQty(a.quantity)}`).join(' · ');
        const avgKRW = t.hasCost && t.qty > 0 ? t.cost / t.qty : null;
        const headSubs = [`${g.items.length}개 거래소`, `합계 ${fmtQty(t.qty)}개`];
        if (t.priceKRW) headSubs.push(`@ ₩${Math.round(t.priceKRW).toLocaleString('ko-KR')}`);
        if (avgKRW) headSubs.push(`평단 ₩${Math.round(avgKRW).toLocaleString('ko-KR')}`);
        const headSub = `<span class="sub">${headSubs.join(' · ')}<br>${exchangeList}</span>`;
        const headPl = t.pl != null
          ? `<span class="pl ${t.pl >= 0 ? 'up' : 'down'}">${t.pl >= 0 ? '+' : ''}${Math.round(t.pl).toLocaleString('ko-KR')}${t.plPct != null ? ' · ' + fmtPct(t.plPct, 1) : ''}</span>`
          : `<span class="pl"></span>`;
        parts.push(`
          <div class="acc-line acc-group" data-ticker="${esc(g.ticker)}">
            <div class="lbl"><b>${esc(g.ticker)}</b>${headSub}</div>
            <div class="val">${fmtKRW(t.valueKRW)}</div>
            ${headPl}
            <span class="del-placeholder"></span>
          </div>`);
        for (const item of g.items) parts.push(renderAccLine(item, true));
      }
      linesHTML = parts.join('');
    } else {
      linesHTML = lines.map(item => renderAccLine(item, false)).join('');
    }

    // 카드 헤더 합계 손익: 하나라도 pl 이 계산되면 표시.
    const sumPlPct = hasPl && sumCost > 0 ? (sumPl / sumCost) * 100 : null;
    const sumPlHTML = hasPl
      ? `<span class="eq-pl ${sumPl >= 0 ? 'up' : 'down'}">${sumPl >= 0 ? '+' : ''}${fmtKRWShort(sumPl)}${sumPlPct != null ? ' · ' + fmtPct(sumPlPct, 1) : ''}</span>`
      : '';

    // 긴 카드는 기본 접힘 + "전체 보기" 토글. 사용자가 펼친 카드는 state.expandedCardTypes 에
    // 기억해 시세 폴링 등으로 인한 재렌더가 발생해도 펼침 상태를 유지한다.
    const lineCount = (linesHTML.match(/class="acc-line/g) || []).length;
    const collapseThreshold = type === 'crypto' ? 12 : 20;
    const canCollapse = lineCount > collapseThreshold;
    state.expandedCardTypes = state.expandedCardTypes || new Set();
    const isExpanded = state.expandedCardTypes.has(type);
    const needsCollapse = canCollapse && !isExpanded;
    const collapsedClass = needsCollapse ? ' eq-lines--collapsed' : '';
    const expandBtn = canCollapse
      ? `<button type="button" class="eq-expand-btn" data-toggle-expand data-card-type="${type}">${needsCollapse ? `＋ 전체 보기 (${lineCount})` : '− 접기'}</button>`
      : '';

    blocks.push(`
      <div class="eq-card" data-type="${type}">
        <h3>${TYPE_LABEL[type]}</h3>
        <div class="eq-sum">${fmtKRW(sum)}${sumPlHTML}<span class="eq-count">${list.length}건</span></div>
        <div class="eq-lines${collapsedClass}">${linesHTML}</div>
        ${expandBtn}
      </div>`);
  }
  grid.innerHTML = blocks.join('') || emptyAssets();
}

function emptyAssets() {
  return `<div class="eq-card" style="grid-column:1/-1; text-align:center; padding:60px;">
    <h3 style="color:var(--accent); text-transform:none; font-size:16px;">첫 계좌를 추가해보세요</h3>
    <p style="color:var(--ink-3); font-size:13px;">
      현금 · 은행 · 예적금 · 주식 · 코인 · 부동산 — 현금화 가능한 모든 자산.
    </p>
  </div>`;
}

// ---------- 적금 누적 평가 (현재 시점) ----------
// 시작일부터 오늘까지 경과 개월수만큼 매월 적립이 일어났다고 가정해
// 현재 시점의 (원금 + 누적 세후이자) 를 평가액으로 산출.
//
//   원금   = amountKRW + monthlyDeposit × N
//   이자   = (amountKRW × rate × N/12) + (monthlyDeposit × N(N+1)/2 × rate/12)
//   세후   = 이자 × (1 - taxRate)
//   평가액 = 원금 + 세후이자
//
// 만기 이후라면 calcDepositMaturity 의 만기 수령액을 그대로 사용.
// startDate 가 없으면 누적 계산 불가능 → amountKRW 그대로 반환.
function calcDepositAccrued(a) {
  const seed    = Number(a.amountKRW || 0);
  const monthly = Number(a.monthlyDeposit || 0);
  const rate    = Number(a.interestRate || 0) / 100;
  const tax     = Number(a.taxRate != null ? a.taxRate : 15.4) / 100;
  const start   = a.startDate;
  const mat     = a.maturityDate;

  if (!start) {
    return { value: seed, principal: seed, interestAfterTax: 0, months: 0, matured: false, calculable: false };
  }
  const sMs = new Date(start + 'T00:00:00+09:00').getTime();
  if (!isFinite(sMs)) {
    return { value: seed, principal: seed, interestAfterTax: 0, months: 0, matured: false, calculable: false };
  }

  // 만기 이후 → 만기 수령액 그대로
  if (mat) {
    const mMs = new Date(mat + 'T00:00:00+09:00').getTime();
    if (isFinite(mMs) && Date.now() >= mMs) {
      const r = calcDepositMaturity(a);
      if (r) return {
        value: r.maturity, principal: r.principal, interestAfterTax: r.afterTax,
        months: r.months, matured: true, calculable: true,
      };
    }
  }

  // 경과 개월수 (만기까지 캡)
  let n = Math.floor((Date.now() - sMs) / (30.4375 * 86400000));
  if (n < 0) n = 0;
  if (mat) {
    const mMs = new Date(mat + 'T00:00:00+09:00').getTime();
    if (isFinite(mMs) && mMs > sMs) {
      const totalMonths = Math.max(1, Math.round((mMs - sMs) / (30.4375 * 86400000)));
      if (n > totalMonths) n = totalMonths;
    }
  }

  if (n === 0) {
    // 시작일이 오늘이거나 미래 → 그냥 시드만
    return { value: seed, principal: seed, interestAfterTax: 0, months: 0, matured: false, calculable: true };
  }

  const principal       = seed + monthly * n;
  const interestSeed    = seed * rate * (n / 12);
  const interestRecur   = monthly * (n * (n + 1) / 2) * (rate / 12);
  const interestPre     = interestSeed + interestRecur;
  const interestAfterTax = interestPre * (1 - tax);
  return {
    value: principal + interestAfterTax,
    principal,
    interestAfterTax,
    months: n,
    matured: false,
    calculable: true,
  };
}

// ---------- 적금 만기 예상 계산 (단리 적금 공식) ----------
// 정기적금 단리: 총이자 = 월적립금 × N(N+1)/2 × (연리/12) + 시작원금 × 연리 × (N/12)
// 여기서 N 은 납입 개월수. 세후이자 = 이자 × (1 - 세율).
function calcDepositMaturity(a) {
  const start = a.startDate;
  const mat = a.maturityDate;
  if (!start || !mat) return null;
  const s = new Date(start + 'T00:00:00+09:00').getTime();
  const m = new Date(mat + 'T00:00:00+09:00').getTime();
  if (!isFinite(s) || !isFinite(m) || m <= s) return null;
  const months = Math.max(1, Math.round((m - s) / (30.4375 * 86400000)));
  const monthly = Number(a.monthlyDeposit || 0);
  const seed = Number(a.amountKRW || 0);
  const rate = Number(a.interestRate || 0) / 100;
  const tax = Number(a.taxRate != null ? a.taxRate : 15.4) / 100;
  const principal = seed + monthly * months;
  const interestRecurring = monthly * (months * (months + 1) / 2) * (rate / 12);
  const interestSeed = seed * rate * (months / 12);
  const interest = interestRecurring + interestSeed;
  const afterTax = interest * (1 - tax);
  return { months, principal, interest, afterTax, taxAmt: interest - afterTax, maturity: principal + afterTax };
}

// 카드 라인/모달에서 호출 — 계산 결과를 한국어로 예쁘게 표시.
window._showDepositEstimate = (id) => {
  const a = state.accounts.find(x => x.id === id);
  if (!a) return;
  const r = calcDepositMaturity(a);
  if (!r) {
    alert('시작일과 만기일이 모두 입력되어 있어야 예상금액을 계산할 수 있습니다.');
    return;
  }
  const fmt = (n) => '₩ ' + Math.round(n).toLocaleString('ko-KR');
  const msg = [
    `${a.label}`,
    `납입 기간: ${r.months}개월`,
    `원금 합계: ${fmt(r.principal)}`,
    `세전 이자: ${fmt(r.interest)}`,
    `세금(${(a.taxRate != null ? a.taxRate : 15.4)}%): −${fmt(r.taxAmt)}`,
    `세후 이자: ${fmt(r.afterTax)}`,
    `─────────────`,
    `만기 수령액: ${fmt(r.maturity)}`,
  ].join('\n');
  alert(msg);
};

function fmtQty(q) {
  const n = Number(q);
  if (!isFinite(n)) return '';
  if (Math.abs(n) < 1) return n.toFixed(6).replace(/\.?0+$/, '');
  if (n % 1 === 0) return n.toLocaleString('ko-KR');
  return n.toFixed(4).replace(/\.?0+$/, '');
}

function renderTotals() {
  $('#total-krw').textContent = fmtKRW(state.totalKRW);
  if (state.lastSnapshotTotal != null) {
    const delta = state.totalKRW - state.lastSnapshotTotal;
    const pct = state.lastSnapshotTotal ? (delta / state.lastSnapshotTotal) * 100 : 0;
    const el = $('#total-delta');
    el.textContent = (delta >= 0 ? '▲ ' : '▼ ') + fmtKRWShort(Math.abs(delta)) + '  ' + fmtPct(pct);
    el.classList.toggle('up', delta >= 0);
    el.classList.toggle('down', delta < 0);
  } else {
    $('#total-delta').innerHTML = '&nbsp;';
  }
}

// ---------- 대시보드 ----------
function renderDashboard() {
  const tt = state.totalsByType || {};
  const total = state.totalKRW || 0;
  const realestate = tt.realestate || 0;
  const financial = total - realestate;
  const invest = (tt.stock_kr || 0) + (tt.stock_us || 0) + (tt.crypto || 0) + (tt.brokerage || 0);

  // 평가 손익 합계
  let pl = 0, hasPL = false;
  for (const a of state.accounts) {
    const ev = evalAccount(a);
    if (ev.pl != null) { pl += ev.pl; hasPL = true; }
  }

  // 이번 달 지출 (저축 기여 제외)
  const mo = todayKST().slice(0, 7);
  const spend = state.transactions
    .filter(t => t.date.startsWith(mo) && t.type === 'expense')
    .reduce((s, t) => s + t.amountKRW, 0);

  $('#dk-financial').textContent = fmtKRW(financial);
  $('#dk-financial-sub').textContent = total ? `전체 ${(financial/total*100).toFixed(1)}%` : '부동산 제외';
  $('#dk-invest').textContent = fmtKRW(invest);
  $('#dk-invest-sub').textContent = total ? `전체 ${(invest/total*100).toFixed(1)}%` : '주식·코인';
  const plEl = $('#dk-pl');
  if (hasPL) {
    plEl.textContent = (pl >= 0 ? '+' : '') + fmtKRW(pl).replace('₩ ', '₩');
    plEl.classList.toggle('up', pl >= 0);
    plEl.classList.toggle('down', pl < 0);
  } else {
    plEl.textContent = '—';
  }
  $('#dk-pl-sub').textContent = '주식·코인 종합';
  $('#dk-spend').textContent = fmtKRW(spend);
  $('#dk-spend-sub').textContent = mo + ' 지출';

  renderAllocationDonut();
  renderPortfolioTable();
  renderMiniSpark();
  renderEvents();
}

function renderAllocationDonut() {
  const canvas = document.getElementById('alloc-donut');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const { W, H } = setupCanvasDPR(canvas, ctx, 200, 200);
  ctx.clearRect(0, 0, W, H);
  const cx = W / 2, cy = H / 2;
  const rOuter = Math.min(W, H) / 2 - 8;
  const rInner = rOuter - 22;

  const data = [];
  for (const type of TYPE_ORDER) {
    const v = state.totalsByType[type];
    if (v && v > 0) data.push({ type, v });
  }
  const total = data.reduce((s, d) => s + d.v, 0);
  if (!total) {
    ctx.fillStyle = '#B0B8C1';
    ctx.font = '11px Pretendard, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('데이터 없음', cx, cy);
    return;
  }
  let start = -Math.PI / 2;
  for (const d of data) {
    const ang = (d.v / total) * Math.PI * 2;
    ctx.beginPath();
    ctx.arc(cx, cy, rOuter, start, start + ang);
    ctx.arc(cx, cy, rInner, start + ang, start, true);
    ctx.closePath();
    ctx.fillStyle = TYPE_COLOR[d.type] || '#888';
    ctx.fill();
    start += ang;
  }
  // 중앙 총합
  ctx.fillStyle = '#1a1d22';
  ctx.font = '600 15px Pretendard, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(fmtKRWShort(total), cx, cy - 4);
  ctx.fillStyle = '#8B95A1';
  ctx.font = '11px Pretendard, system-ui, sans-serif';
  ctx.fillText('total', cx, cy + 12);

  // 레전드
  const leg = document.getElementById('alloc-legend');
  leg.innerHTML = data.map(d => `
    <div class="al-row">
      <span class="al-dot" style="background:${TYPE_COLOR[d.type]}"></span>
      <span class="al-lbl">${TYPE_LABEL[d.type]}</span>
      <span class="al-val">${(d.v/total*100).toFixed(1)}%</span>
    </div>`).join('');
}

function renderPortfolioTable() {
  const el = document.getElementById('pf-table');
  if (!el) return;
  const standalone = state.accounts.filter(a => ['stock_kr','stock_us','crypto'].includes(a.type));
  const brokerages = state.accounts.filter(a => a.type === 'brokerage');
  if (!standalone.length && !brokerages.length) {
    el.innerHTML = '<div class="pf-empty">주식/코인 계좌를 추가하면 실시간 시세가 여기 표시됩니다.</div>';
    return;
  }

  const standaloneRows = standalone.map(a => ({ a, ev: evalAccount(a) }));
  const brokerageEv = brokerages.map(a => ({ a, ev: evalAccount(a) }));
  const total = standaloneRows.reduce((s, r) => s + r.ev.valueKRW, 0)
              + brokerageEv.reduce((s, r) => s + r.ev.valueKRW, 0) || 1;

  const renderHoldingRow = (spec, label, valueKRW, ev, indent) => {
    const pct = (valueKRW / total * 100).toFixed(1);
    const isUsd = spec.assetType === 'stock_us' || (spec.assetType === 'crypto' && ev.priceUSD != null);
    const priceStr = isUsd
      ? (ev.priceUSD != null ? `$${ev.priceUSD.toFixed(2)}` : '—')
      : (ev.priceKRW != null ? '₩' + Math.round(ev.priceKRW).toLocaleString('ko-KR') : '—');
    const plCls = ev.pl == null ? '' : ev.pl >= 0 ? 'up' : 'down';
    const plText = ev.pl == null ? '—'
      : `${ev.pl >= 0 ? '+' : ''}${fmtKRWShort(ev.pl)}${ev.plPct != null ? ' · ' + fmtPct(ev.plPct, 1) : ''}`;
    const qtyStr = spec.quantity != null ? fmtQty(spec.quantity) : '';
    // USD 자산은 평단 $ · 현재가 $ 로 표기. 평가금액·손익은 KRW 환산 (pf-val / pf-pl 열).
    const avgStr = spec.avgCost && Number(spec.avgCost) > 0
      ? (isUsd && !ev.avgInKRW ? `평단 $${Number(spec.avgCost).toFixed(2)}` : `평단 ₩${Math.round(spec.avgCost).toLocaleString('ko-KR')}`)
      : '';
    // 비상장/custom 종목이고 avgCost=0 이면 "평단 입력 필요" 경고 배지 추가.
    const needsAvg = ['custom', 'fund', 'bond'].includes(spec.assetType)
                  && (!spec.avgCost || Number(spec.avgCost) === 0)
                  && (!spec.manualPriceKRW || Number(spec.manualPriceKRW) === 0);
    const warnBadge = needsAvg
      ? `<span class="pf-warn" title="평단 또는 현재가를 입력하면 수량×평단으로 합산됩니다">⚠ 평단 입력 필요</span>`
      : '';
    const subLeft = [esc(spec.ticker || ''), qtyStr && `${qtyStr}주`, priceStr, avgStr].filter(Boolean).join(' · ');
    // 시세 조회 가능한 종목은 클릭 시 차트 모달 오픈.
    const chartable = ['stock_kr', 'stock_us', 'crypto'].includes(spec.assetType) && spec.ticker;
    const rowAttrs = chartable
      ? ` class="pf-row${indent ? ' pf-sub-row' : ''} pf-clickable" data-chart-type="${esc(spec.assetType)}" data-chart-ticker="${esc(spec.ticker)}" data-chart-label="${esc(label)}"`
      : ` class="pf-row${indent ? ' pf-sub-row' : ''}"`;
    return `
      <div${rowAttrs}>
        <div class="pf-name">${esc(label)}${warnBadge}<span class="pf-sub">${subLeft}</span></div>
        <div class="pf-val">${fmtKRWShort(valueKRW)}</div>
        <div class="pf-pct">${pct}%</div>
        <div class="pf-pl ${plCls}">${plText}</div>
      </div>`;
  };

  const parts = [];

  // 증권 계좌: 그룹 헤더 + holdings 펼침
  brokerageEv.sort((x, y) => y.ev.valueKRW - x.ev.valueKRW).forEach(({ a, ev }) => {
    const pct = (ev.valueKRW / total * 100).toFixed(1);
    const plCls = ev.pl == null ? '' : ev.pl >= 0 ? 'up' : 'down';
    const plText = ev.pl == null ? '—'
      : `${ev.pl >= 0 ? '+' : ''}${fmtKRWShort(ev.pl)}${ev.plPct != null ? ' · ' + fmtPct(ev.plPct, 1) : ''}`;
    const accSub = [a.institution, a.accountKind && a.accountKind !== '일반' ? a.accountKind : null, `${(a.holdings||[]).length}개 종목`]
      .filter(Boolean).join(' · ');
    parts.push(`
      <div class="pf-row pf-group-row">
        <div class="pf-name">${esc(a.label)}<span class="pf-sub">${esc(accSub)}</span></div>
        <div class="pf-val">${fmtKRWShort(ev.valueKRW)}</div>
        <div class="pf-pct">${pct}%</div>
        <div class="pf-pl ${plCls}">${plText}</div>
      </div>`);
    const hs = (a.holdings || []).map(h => ({ h, ev: evalHoldingSpec({
      assetType: h.assetType, ticker: h.ticker, quantity: h.quantity,
      avgCost: h.avgCost, currency: h.currency, institution: a.institution,
      manualPriceKRW: h.manualPriceKRW,
    }) })).sort((x, y) => y.ev.valueKRW - x.ev.valueKRW);
    for (const { h, ev: hev } of hs) {
      parts.push(renderHoldingRow(h, h.label || h.ticker, hev.valueKRW, hev, true));
    }
    if (a.cashKRW) {
      parts.push(`
        <div class="pf-row pf-sub-row">
          <div class="pf-name">예수금<span class="pf-sub">현금성</span></div>
          <div class="pf-val">${fmtKRWShort(a.cashKRW)}</div>
          <div class="pf-pct">${(a.cashKRW / total * 100).toFixed(1)}%</div>
          <div class="pf-pl">—</div>
        </div>`);
    }
  });

  // 단독 종목 계좌 — 암호화폐는 같은 티커끼리 그룹핑.
  const cryptoRows = standaloneRows.filter(({ a }) => a.type === 'crypto');
  const otherRows  = standaloneRows.filter(({ a }) => a.type !== 'crypto');

  // 비-암호화폐는 기존 방식대로
  otherRows.sort((x, y) => y.ev.valueKRW - x.ev.valueKRW).forEach(({ a, ev }) => {
    parts.push(renderHoldingRow(
      { assetType: a.type, ticker: a.ticker, quantity: a.quantity, avgCost: a.avgCost },
      a.label, ev.valueKRW, ev, false
    ));
  });

  // 암호화폐: 티커별 그룹핑
  const cryptoMap = new Map();
  for (const item of cryptoRows) {
    const key = String(item.a.ticker || '?').toUpperCase();
    if (!cryptoMap.has(key)) cryptoMap.set(key, []);
    cryptoMap.get(key).push(item);
  }
  const cryptoGroups = [...cryptoMap.entries()].map(([ticker, items]) => {
    const t = { qty: 0, valueKRW: 0, cost: 0, hasCost: false, priceKRW: null, priceUSD: null };
    for (const { a, ev } of items) {
      t.qty += Number(a.quantity || 0);
      t.valueKRW += ev.valueKRW || 0;
      if (ev.cost != null) { t.cost += ev.cost; t.hasCost = true; }
      if (ev.priceKRW) t.priceKRW = ev.priceKRW;
      if (ev.priceUSD) t.priceUSD = ev.priceUSD;
    }
    if (t.hasCost) {
      t.pl = t.valueKRW - t.cost;
      t.plPct = t.cost > 0 ? (t.pl / t.cost) * 100 : null;
    }
    return { ticker, items, total: t };
  }).sort((x, y) => y.total.valueKRW - x.total.valueKRW);

  for (const g of cryptoGroups) {
    if (g.items.length === 1) {
      const { a, ev } = g.items[0];
      parts.push(renderHoldingRow(
        { assetType: a.type, ticker: a.ticker, quantity: a.quantity, avgCost: a.avgCost },
        a.label, ev.valueKRW, ev, false
      ));
      continue;
    }
    // 그룹 헤더: 티커 + 합계
    const t = g.total;
    const pct = (t.valueKRW / total * 100).toFixed(1);
    const plCls = t.pl == null ? '' : t.pl >= 0 ? 'up' : 'down';
    const plText = t.pl == null ? '—'
      : `${t.pl >= 0 ? '+' : ''}${fmtKRWShort(t.pl)}${t.plPct != null ? ' · ' + fmtPct(t.plPct, 1) : ''}`;
    const exList = g.items.map(({ a }) => `${esc(a.institution || '?')} ${fmtQty(a.quantity)}`).join(' · ');
    parts.push(`
      <div class="pf-row pf-group-row">
        <div class="pf-name">${esc(g.ticker)}<span class="pf-sub">${g.items.length}개 거래소 · 합계 ${fmtQty(t.qty)}개 · ${exList}</span></div>
        <div class="pf-val">${fmtKRWShort(t.valueKRW)}</div>
        <div class="pf-pct">${pct}%</div>
        <div class="pf-pl ${plCls}">${plText}</div>
      </div>`);
    for (const { a, ev } of g.items) {
      parts.push(renderHoldingRow(
        { assetType: a.type, ticker: a.ticker, quantity: a.quantity, avgCost: a.avgCost },
        a.institution || a.label, ev.valueKRW, ev, true
      ));
    }
  }

  el.innerHTML = parts.join('');
}

// ---------- 주요 이벤트 캘린더 ----------
const EV_IMPORTANCE_LABEL = { critical: '최상', high: '상', mid: '중', low: '하' };
const EV_IMPORTANCE_ORDER = { critical: 0, high: 1, mid: 2, low: 3 };


function renderEvents() {
  const list = document.getElementById('ev-list');
  if (!list) return;
  // 오늘 이후 14일 + 최근 2일 범위
  const today = todayKST();
  const endD = new Date(today + 'T00:00:00+09:00');
  endD.setDate(endD.getDate() + 14);
  const endStr = endD.toLocaleString('sv', { timeZone: 'Asia/Seoul' }).slice(0, 10);
  const fromD = new Date(today + 'T00:00:00+09:00');
  fromD.setDate(fromD.getDate() - 2);
  const fromStr = fromD.toLocaleString('sv', { timeZone: 'Asia/Seoul' }).slice(0, 10);

  const events = (state.events || [])
    .filter(e => e.date >= fromStr && e.date <= endStr)
    .sort((a, b) => a.date === b.date
      ? (EV_IMPORTANCE_ORDER[a.importance] ?? 9) - (EV_IMPORTANCE_ORDER[b.importance] ?? 9)
      : (a.date < b.date ? -1 : 1)
    );

  if (!events.length) {
    list.innerHTML = `<div class="ev-empty">등록된 이벤트가 없습니다. 우측 <b>＋ 추가</b> 버튼으로 추가하세요.</div>`;
    return;
  }

  const DOW = ['일', '월', '화', '수', '목', '금', '토'];
  const todayD = new Date(today + 'T00:00:00+09:00');
  const renderRow = (e) => {
    const d = new Date(e.date + 'T00:00:00+09:00');
    const dow = DOW[d.getDay()];
    const isPast = e.date < today;
    const isToday = e.date === today;
    const daysDiff = Math.round((d - todayD) / 86400000);
    let when = e.date.slice(5).replace('-', '/') + `(${dow})`;
    if (isToday) when = `오늘(${dow})`;
    else if (daysDiff === 1) when = `내일(${dow})`;
    else if (daysDiff === -1) when = `어제(${dow})`;
    else if (daysDiff > 0 && daysDiff <= 7) when += ` D-${daysDiff}`;
    return `
      <div class="ev-row ev-imp-${e.importance}${isPast ? ' ev-past' : ''}${isToday ? ' ev-today' : ''}" data-id="${e.id}">
        <span class="ev-date">${when}</span>
        ${e.tag ? `<span class="ev-tag">${esc(e.tag)}</span>` : '<span></span>'}
        <span class="ev-title">${esc(e.title)}</span>
        <span class="ev-imp ev-imp-badge-${e.importance}">${EV_IMPORTANCE_LABEL[e.importance] || e.importance}</span>
        <button class="ev-del" data-evdel="${e.id}" title="삭제">×</button>
      </div>`;
  };

  list.innerHTML = events.map(renderRow).join('');
}

function setupEvents() {
  // 개인 이벤트 저장은 개인 것만 돌려준다 — 서버 공유 이벤트는 남긴다.
  const withPersonalEvents = (mine) => [...state.events.filter(e => !e.personal), ...(mine || []).map(e => ({ ...e, personal: true }))];
  const addBtn = document.getElementById('ev-add-btn');
  const form = document.getElementById('ev-addform');
  const saveBtn = document.getElementById('ev-save-btn');
  const cancelBtn = document.getElementById('ev-cancel-btn');
  const dateIn = document.getElementById('ev-new-date');
  const titleIn = document.getElementById('ev-new-title');
  const catIn = document.getElementById('ev-new-category');
  const impIn = document.getElementById('ev-new-importance');
  const tagIn = document.getElementById('ev-new-tag');
  const list = document.getElementById('ev-list');
  if (!addBtn || !form) return;

  const resetForm = () => {
    form.classList.add('hidden');
    dateIn.value = todayKST();
    titleIn.value = '';
    if (catIn) catIn.value = 'economic';
    impIn.value = 'high';
    tagIn.value = '';
  };
  addBtn.addEventListener('click', () => {
    dateIn.value = dateIn.value || todayKST();
    form.classList.toggle('hidden');
    if (!form.classList.contains('hidden')) titleIn.focus();
  });
  cancelBtn.addEventListener('click', resetForm);

  saveBtn.addEventListener('click', async () => {
    const date = dateIn.value;
    const title = titleIn.value.trim();
    const category = (catIn && catIn.value) || 'economic';
    const importance = impIn.value;
    const tag = tagIn.value.trim();
    if (!date || !title) { alert('날짜와 제목을 입력하세요.'); return; }
    const ev = {
      id: 'ev-' + date.replace(/-/g, '') + '-' + Math.random().toString(36).slice(2, 8),
      date, title, category, importance, tag, note: '',
    };
    try {
      const r = await apiPost(API.events, { op: 'create', event: ev });
      state.events = withPersonalEvents(r.events);
      resetForm();
      renderEvents();
    } catch (e) { alert('이벤트 추가 실패: ' + e.message); }
  });

  list.addEventListener('click', async (e) => {
    const del = e.target.closest('[data-evdel]');
    if (!del) return;
    const id = del.getAttribute('data-evdel');
    const ev = state.events.find(x => x.id === id);
    if (!ev || !confirm(`'${ev.title}' 이벤트를 삭제할까요?`)) return;
    try {
      const r = await apiPost(API.events, { op: 'delete', id });
      state.events = withPersonalEvents(r.events);
      renderEvents();
    } catch (ex) { alert('삭제 실패: ' + ex.message); }
  });
}

// 스파크라인 hover/drag 상태 (대시보드 총자산 차트 전용).
const sparkState = {
  hoverIdx: -1,
  dragStart: -1,
  dragEnd: -1,
  recent: [],
};

function renderMiniSpark() {
  const c = document.getElementById('mini-spark');
  if (!c) return;
  const ctx = c.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const W = c.clientWidth || 280;
  const H = 110;
  c.style.width = W + 'px';
  c.style.height = H + 'px';
  if (c.width !== W * dpr || c.height !== H * dpr) {
    c.width = W * dpr;
    c.height = H * dpr;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.scale(dpr, dpr);
  }
  ctx.clearRect(0, 0, W, H);

  const all = state.snapshots.slice().sort((a, b) => a.date < b.date ? -1 : 1);
  const cutoff = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  const recent = all.filter(s => s.date >= cutoff);
  sparkState.recent = recent;
  const stat = document.getElementById('dt-stat');
  if (recent.length < 2) {
    ctx.fillStyle = '#B0B8C1';
    ctx.font = '11px Pretendard, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('스냅샷이 누적되면 표시됩니다', W / 2, H / 2);
    if (stat) stat.textContent = '—';
    return;
  }
  const vals = recent.map(s => s.totalKRW);
  const lo = Math.min(...vals), hi = Math.max(...vals);
  const rng = hi - lo || 1;
  const pad = 6;
  const xAt = (i) => pad + (i / (recent.length - 1)) * (W - pad * 2);
  const yAt = (v) => pad + (1 - (v - lo) / rng) * (H - pad * 2);

  // 드래그 영역 하이라이트
  if (sparkState.dragStart >= 0 && sparkState.dragEnd >= 0 && sparkState.dragStart !== sparkState.dragEnd) {
    const a = Math.min(sparkState.dragStart, sparkState.dragEnd);
    const b = Math.max(sparkState.dragStart, sparkState.dragEnd);
    ctx.fillStyle = 'rgba(49, 130, 246, 0.14)';
    ctx.fillRect(xAt(a), pad, xAt(b) - xAt(a), H - pad * 2);
  }

  ctx.strokeStyle = TYPE_COLOR.stock_kr;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  recent.forEach((s, i) => {
    const x = xAt(i), y = yAt(s.totalKRW);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();
  // 마지막 점
  const lastX = xAt(recent.length - 1), lastY = yAt(vals[vals.length - 1]);
  ctx.fillStyle = TYPE_COLOR.stock_kr;
  ctx.beginPath(); ctx.arc(lastX, lastY, 3, 0, Math.PI * 2); ctx.fill();

  // Hover crosshair + point
  if (sparkState.hoverIdx >= 0 && sparkState.hoverIdx < recent.length) {
    const s = recent[sparkState.hoverIdx];
    const x = xAt(sparkState.hoverIdx), y = yAt(s.totalKRW);
    ctx.strokeStyle = 'rgba(100, 116, 139, 0.5)';
    ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(x, pad); ctx.lineTo(x, H - pad); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = TYPE_COLOR.stock_kr;
    ctx.beginPath(); ctx.arc(x, y, 4, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 2;
    ctx.stroke();
  }

  const first = vals[0], last = vals[vals.length - 1];
  const delta = last - first;
  const pct = first ? (delta / first * 100) : 0;
  if (stat && sparkState.hoverIdx < 0) {
    const cls = delta >= 0 ? 'dt-up' : 'dt-down';
    stat.innerHTML = `<span class="${cls}">${delta >= 0 ? '▲' : '▼'} ${fmtKRWShort(Math.abs(delta))} · ${fmtPct(pct)}</span>`;
  }
}

// 스파크라인 마우스 핸들러 (hover + drag).
function setupMiniSpark() {
  const c = document.getElementById('mini-spark');
  const tip = document.getElementById('spark-tooltip');
  if (!c) return;

  const pickIdx = (e) => {
    const r = sparkState.recent;
    if (!r.length) return -1;
    const rect = c.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const pad = 6;
    const W = rect.width;
    const ratio = (x - pad) / Math.max(1, W - pad * 2);
    return Math.max(0, Math.min(r.length - 1, Math.round(ratio * (r.length - 1))));
  };

  c.addEventListener('mousemove', (e) => {
    const idx = pickIdx(e);
    if (idx < 0) return;
    sparkState.hoverIdx = idx;
    if (sparkState.dragStart >= 0) sparkState.dragEnd = idx;
    renderMiniSpark();

    // 툴팁 + 하단 stat 갱신
    const r = sparkState.recent;
    const s = r[idx];
    const rect = c.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const stat = document.getElementById('dt-stat');
    if (sparkState.dragStart >= 0 && sparkState.dragStart !== sparkState.dragEnd) {
      const a = Math.min(sparkState.dragStart, sparkState.dragEnd);
      const b = Math.max(sparkState.dragStart, sparkState.dragEnd);
      const vA = r[a].totalKRW, vB = r[b].totalKRW;
      const diff = vB - vA;
      const pct = vA ? (diff / vA * 100) : 0;
      const cls = diff >= 0 ? 'dt-up' : 'dt-down';
      if (stat) stat.innerHTML = `<span class="${cls}">${r[a].date} → ${r[b].date} · ${diff >= 0 ? '+' : ''}${fmtKRWShort(diff)} (${fmtPct(pct)})</span>`;
    } else {
      if (stat) stat.innerHTML = `<b>${s.date}</b> · ${fmtKRW(s.totalKRW)}`;
    }
    if (tip) {
      tip.innerHTML = `<b>${esc(s.date)}</b><br>${fmtKRW(s.totalKRW)}`;
      tip.style.left = (x + 12) + 'px';
      tip.style.top = '8px';
      tip.classList.remove('hidden');
    }
  });
  c.addEventListener('mousedown', () => {
    if (sparkState.hoverIdx < 0) return;
    sparkState.dragStart = sparkState.hoverIdx;
    sparkState.dragEnd = sparkState.hoverIdx;
  });
  c.addEventListener('mouseup', () => {
    if (sparkState.dragStart === sparkState.dragEnd) {
      sparkState.dragStart = -1;
      sparkState.dragEnd = -1;
      renderMiniSpark();
    }
  });
  c.addEventListener('mouseleave', () => {
    sparkState.hoverIdx = -1;
    if (tip) tip.classList.add('hidden');
    renderMiniSpark();
  });
}

// ---------- 자산 폼 ----------
function populateInstitutionOptions(type, current) {
  const sel = document.querySelector('#acc-form [name="institution"]');
  if (!sel) return;
  let list;
  if (type === 'savings' || type === 'deposit') list = BANKS;
  else if (type === 'stock_kr' || type === 'stock_us' || type === 'brokerage') list = BROKERS;
  else if (type === 'crypto') list = CRYPTO_EXCHANGES.map(e => e.name);
  else if (type === 'custom') list = [...BANKS, ...BROKERS]; // 연금·펀드는 은행/증권사 모두 발생 가능
  else list = [];
  const extras = current && !list.includes(current) ? [current] : [];
  sel.innerHTML = ['<option value="">선택하세요</option>', ...[...list, ...extras].map(n => `<option value="${esc(n)}">${esc(n)}</option>`)].join('');
  if (current) sel.value = current;
}

/**
 * 수정 폼에서 사용자가 비운 칸을 null(=삭제 신호, localAccountsOp 참고)로 돌려준다.
 * 칸에 값이 남아 있는데 저장 대상이 아닌 필드(예: 수시입출 계좌의 금리)는 건드리지 않는다.
 */
function clearedAccountFields(existing, account, formValue) {
  const cleared = {};
  for (const k of ['cashKRW', 'principalKRW', 'avgCost', 'interestRate', 'maturityDate',
    'startDate', 'monthlyDeposit', 'taxRate', 'institution']) {
    if (existing?.[k] == null || account[k] !== undefined) continue;
    if (String(formValue(k) ?? '').trim() === '') cleared[k] = null;
  }
  return cleared;
}

function setupAccForm() {
  const form = $('#acc-form');
  const typeSel = form.elements.type;
  const submitBtn = document.getElementById('acc-submit');
  const cancelBtn = document.getElementById('acc-cancel');
  const heRows = document.getElementById('he-rows');
  const heAddBtn = document.getElementById('he-add');
  state.editingAccountId = null;

  // --- holdings editor ---
  // 종목 유형에 따른 평단 입력 통화 힌트
  const avgHintFor = (at) => at === 'stock_us' ? '평단 $' : at === 'crypto' ? '평단' : '평단 ₩';
  const addHoldingRow = (h = {}) => {
    const row = document.createElement('div');
    row.className = 'he-row';
    const at = h.assetType || 'stock_kr';
    // 비상장(custom) 은 수동 현재가(manualPriceKRW) 를 별도 저장. UI 에서는 avgCost 옆에 작은 입력으로 보여줌.
    const isCustom = at === 'custom' || at === 'fund' || at === 'bond';
    row.innerHTML = `
      <select class="he-at">
        <option value="stock_kr"${at === 'stock_kr' ? ' selected' : ''}>국내주식</option>
        <option value="stock_us"${at === 'stock_us' ? ' selected' : ''}>해외주식</option>
        <option value="crypto"${at === 'crypto' ? ' selected' : ''}>코인</option>
        <option value="fund"${at === 'fund' ? ' selected' : ''}>펀드/ETF</option>
        <option value="bond"${at === 'bond' ? ' selected' : ''}>채권</option>
        <option value="custom"${at === 'custom' ? ' selected' : ''}>비상장/기타</option>
      </select>
      <input class="he-tk" placeholder="005930" value="${esc(h.ticker || '')}" maxlength="20" />
      <input class="he-nm" placeholder="종목명 (선택)" value="${esc(h.label || '')}" maxlength="60" />
      <input class="he-qt" type="number" step="any" min="0" placeholder="수량" value="${h.quantity != null ? h.quantity : ''}" />
      <div class="he-av-wrap">
        <input class="he-av" type="number" step="any" min="0" placeholder="${avgHintFor(at)}" value="${h.avgCost != null ? h.avgCost : ''}" />
        <input class="he-mp" type="number" step="any" min="0" placeholder="현재가 ₩" value="${h.manualPriceKRW != null ? h.manualPriceKRW : ''}" title="비상장 종목의 수동 현재가 (선택). 시세가 없을 때만 사용." ${isCustom ? '' : 'hidden'} />
      </div>
      <button type="button" class="he-del" title="삭제">×</button>
    `;
    heRows.appendChild(row);
  };
  const clearHoldings = () => { heRows.innerHTML = ''; };
  const collectHoldings = () => {
    const out = [];
    heRows.querySelectorAll('.he-row').forEach(row => {
      const assetType = row.querySelector('.he-at').value;
      let ticker = row.querySelector('.he-tk').value.trim();
      const label = row.querySelector('.he-nm').value.trim();
      const qty = Number(row.querySelector('.he-qt').value);
      const avg = row.querySelector('.he-av').value.trim();
      const manual = row.querySelector('.he-mp')?.value.trim() || '';
      if (!ticker || !isFinite(qty) || qty <= 0) return;
      if (assetType === 'stock_us') ticker = ticker.toUpperCase();
      if (assetType === 'crypto') ticker = ticker.toUpperCase().replace(/^KRW-/, '').replace(/-USD$/, '');
      const h = { assetType, ticker, quantity: qty };
      if (label) h.label = label.slice(0, 60);
      if (avg) { const a = Number(avg); if (isFinite(a) && a >= 0) h.avgCost = a; }
      if (manual) { const m = Number(manual); if (isFinite(m) && m > 0) h.manualPriceKRW = m; }
      if (assetType === 'stock_us') h.currency = 'USD';
      out.push(h);
    });
    return out;
  };
  heAddBtn.addEventListener('click', () => addHoldingRow());
  heRows.addEventListener('change', (e) => {
    const sel = e.target.closest('.he-at');
    if (!sel) return;
    // 종목 유형 바뀌면 평단 placeholder 통화 힌트 + 수동 현재가 필드 토글.
    const row = sel.closest('.he-row');
    const avgInput = row.querySelector('.he-av');
    const manualInput = row.querySelector('.he-mp');
    const isCustom = ['custom', 'fund', 'bond'].includes(sel.value);
    if (avgInput) avgInput.placeholder = avgHintFor(sel.value);
    if (manualInput) {
      if (isCustom) manualInput.removeAttribute('hidden');
      else { manualInput.setAttribute('hidden', ''); manualInput.value = ''; }
    }
  });
  heRows.addEventListener('click', (e) => {
    if (e.target.closest('.he-del')) e.target.closest('.he-row').remove();
  });

  // 단일 종목 유형(stock_us / stock_kr / crypto 해외거래소)의 평단 placeholder 갱신.
  const updateAvgPlaceholder = () => {
    const avgInput = form.elements.avgCost;
    if (!avgInput) return;
    const t = typeSel.value;
    if (t === 'stock_us') { avgInput.placeholder = '평균 단가 ($)'; return; }
    if (t === 'stock_kr') { avgInput.placeholder = '평균 단가 (₩)'; return; }
    if (t === 'crypto') {
      const instName = form.elements.institution?.value || '';
      const ex = CRYPTO_EXCHANGES.find(e => e.name === instName);
      avgInput.placeholder = ex?.currency === 'USD' ? '평균 단가 ($)' : '평균 단가 (₩)';
      return;
    }
    avgInput.placeholder = '0';
  };

  const applyTypeClass = (preserveInst) => {
    form.className = 'acc-form t-' + typeSel.value;
    populateInstitutionOptions(typeSel.value, preserveInst || '');
    updateAvgPlaceholder();
  };
  applyTypeClass();
  typeSel.addEventListener('change', () => {
    applyTypeClass();
    // brokerage 전환 시 기본 holdings 1줄 제공
    if (typeSel.value === 'brokerage' && !heRows.children.length) addHoldingRow();
  });
  // 암호화폐 거래소가 바뀌면 평단 단위 힌트도 함께 갱신.
  form.elements.institution?.addEventListener('change', updateAvgPlaceholder);

  const resetToCreate = () => {
    state.editingAccountId = null;
    form.reset();
    clearHoldings();
    applyTypeClass();
    submitBtn.textContent = '추가';
    cancelBtn.hidden = true;
    document.querySelectorAll('#eq-grid .acc-line.editing, #eq-grid .acc-line.selected')
      .forEach(el => el.classList.remove('editing', 'selected'));
    hideAssetActionBar();
  };

  cancelBtn.addEventListener('click', resetToCreate);

  // 편집 시작 — 기존 계좌 클릭 시 폼으로 값 채우고 수정 모드 전환
  window._startEditAccount = (id) => {
    const a = state.accounts.find(x => x.id === id);
    if (!a) return;
    state.editingAccountId = id;
    clearHoldings();
    // type 은 import 로 생성된 deposit 도 은행 폼을 재사용
    const formType = a.type === 'deposit' ? 'savings' : a.type;
    typeSel.value = formType;
    applyTypeClass(a.institution || '');
    form.elements.label.value = a.label || '';
    if (form.elements.product) form.elements.product.value = a.product || (a.type === 'deposit' ? '예금' : '수시입출');
    if (form.elements.accountKind) form.elements.accountKind.value = a.accountKind || '일반';
    form.elements.amountKRW.value = a.amountKRW != null ? a.amountKRW : '';
    if (form.elements.principalKRW) form.elements.principalKRW.value = a.principalKRW != null ? a.principalKRW : '';
    if (form.elements.cashKRW) form.elements.cashKRW.value = a.cashKRW != null ? a.cashKRW : '';
    form.elements.ticker.value = a.ticker || '';
    form.elements.quantity.value = a.quantity != null ? a.quantity : '';
    form.elements.avgCost.value = a.avgCost != null ? a.avgCost : '';
    form.elements.interestRate.value = a.interestRate != null ? a.interestRate : '';
    form.elements.maturityDate.value = a.maturityDate || '';
    if (form.elements.startDate) form.elements.startDate.value = a.startDate || '';
    if (form.elements.monthlyDeposit) form.elements.monthlyDeposit.value = a.monthlyDeposit != null ? a.monthlyDeposit : '';
    if (form.elements.taxRate) form.elements.taxRate.value = a.taxRate != null ? a.taxRate : '';
    if (a.type === 'brokerage' && Array.isArray(a.holdings)) {
      a.holdings.forEach(h => addHoldingRow(h));
      if (!a.holdings.length) addHoldingRow();
    }
    submitBtn.textContent = '수정 저장';
    cancelBtn.hidden = false;
    document.querySelectorAll('#eq-grid .acc-line.editing, #eq-grid .acc-line.selected')
      .forEach(el => el.classList.remove('editing', 'selected'));
    const lineEl = document.querySelector(`#eq-grid .acc-line[data-id="${id}"]`);
    lineEl?.classList.add('editing', 'selected');
    // 편집 라인이 접힘 카드(eq-lines--collapsed) 내부 스크롤 영역 밖이면 보이게 끌어올림.
    const scrollParent = lineEl?.closest('.eq-lines--collapsed');
    if (scrollParent && lineEl) {
      const lineRect = lineEl.getBoundingClientRect();
      const parentRect = scrollParent.getBoundingClientRect();
      if (lineRect.top < parentRect.top || lineRect.bottom > parentRect.bottom) {
        lineEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
    }
    showAssetActionBar(a);
    form.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const type = fd.get('type');
    const institution = String(fd.get('institution') || '').trim();
    const product = String(fd.get('product') || '').trim();
    const accountKind = String(fd.get('accountKind') || '').trim();
    let label = String(fd.get('label') || '').trim();

    const numOrNull = (v) => {
      const s = String(v || '').trim();
      if (!s) return null;
      const n = Number(s);
      return isFinite(n) ? n : null;
    };

    // 라벨 자동 생성
    if (!label) {
      if (type === 'savings')        label = [institution, product].filter(Boolean).join(' ') || '은행 계좌';
      else if (type === 'cash')      label = '현금';
      else if (type === 'realestate') label = '부동산';
      else if (type === 'crypto') {
        const base = String(fd.get('ticker') || '').trim().toUpperCase().replace(/^KRW-/, '').replace(/-USD$/, '') || '코인';
        label = [institution, base].filter(Boolean).join(' ');
      }
      else if (type === 'stock_kr' || type === 'stock_us') label = String(fd.get('ticker') || '주식');
      else if (type === 'brokerage') label = [institution, accountKind && accountKind !== '일반' ? accountKind : null].filter(Boolean).join(' ') || '증권 계좌';
      else if (type === 'custom')    label = [institution, accountKind && accountKind !== '일반' ? accountKind : null].filter(Boolean).join(' ') || '연금·기타';
    }

    // 최종 타입 결정 — 은행 폼에서 product 가 예금/적금 이면 type=deposit (만기 관리용 카드로 이동)
    let finalType = type;
    if (type === 'savings' && (product === '예금' || product === '적금')) finalType = 'deposit';

    const account = {
      id: genId('acc', finalType.replace('_','-')),
      type: finalType,
      label,
    };
    if (institution)  account.institution = institution;
    if (product && type === 'savings') account.product = product;
    if (accountKind && (type === 'stock_kr' || type === 'stock_us' || type === 'brokerage' || type === 'custom')) account.accountKind = accountKind;

    if (['cash','savings','deposit','realestate'].includes(finalType)) {
      const amt = numOrNull(fd.get('amountKRW'));
      if (amt == null) return alert('금액을 입력하세요.');
      account.amountKRW = amt;
    }
    if (finalType === 'custom') {
      const amt = numOrNull(fd.get('amountKRW'));
      if (amt == null) return alert('평가금액을 입력하세요.');
      account.amountKRW = amt;
      const principal = numOrNull(fd.get('principalKRW'));
      if (principal != null && principal >= 0) account.principalKRW = principal;
      if (accountKind) account.accountKind = accountKind;
    }
    if (finalType === 'deposit' || (finalType === 'savings' && product === '파킹통장')) {
      if (fd.get('maturityDate')) account.maturityDate = String(fd.get('maturityDate'));
      const rate = numOrNull(fd.get('interestRate'));
      if (rate != null) account.interestRate = rate;
    }
    // 적금·예금 전용: 시작일 / 월 적립금 / 세율
    if (finalType === 'deposit') {
      if (fd.get('startDate'))       account.startDate = String(fd.get('startDate'));
      const md = numOrNull(fd.get('monthlyDeposit'));
      if (md != null && md >= 0)     account.monthlyDeposit = md;
      const tr = numOrNull(fd.get('taxRate'));
      if (tr != null && tr >= 0)     account.taxRate = tr;
    }
    if (['stock_kr','stock_us','crypto'].includes(finalType)) {
      let tk = String(fd.get('ticker') || '').trim();
      const qty = numOrNull(fd.get('quantity'));
      const avg = numOrNull(fd.get('avgCost'));
      if (!tk) return alert('티커/종목코드를 입력하세요.');
      if (qty == null) return alert('수량을 입력하세요.');
      if (finalType === 'crypto') {
        // 거래소 기반으로 KRW/USD 판정 + 라벨에서 KRW-/-USD 접두/접미사 제거
        tk = tk.toUpperCase().replace(/^KRW-/, '').replace(/-USD$/, '');
        const ex = CRYPTO_EXCHANGES.find(e => e.name === institution);
        account.currency = ex?.currency || 'KRW';
      }
      account.ticker = tk;
      account.quantity = qty;
      if (avg != null) account.avgCost = avg;
      if (finalType === 'stock_us') account.currency = 'USD';
    }
    if (finalType === 'realestate') account.manualUpdatedAt = todayKST();
    if (finalType === 'brokerage') {
      const holdings = collectHoldings();
      if (!holdings.length) return alert('최소 1개 이상의 종목을 입력하세요.');
      account.holdings = holdings;
      const cash = numOrNull(fd.get('cashKRW'));
      if (cash != null && cash >= 0) account.cashKRW = cash;
    }

    try {
      let r;
      if (state.editingAccountId) {
        // 기존 id·dedupeKey·source 는 보존해서 update
        const existing = state.accounts.find(x => x.id === state.editingAccountId);
        account.id = state.editingAccountId;
        if (existing?.source) account.source = existing.source;
        if (existing?.dedupeKey) account.dedupeKey = existing.dedupeKey;
        Object.assign(account, clearedAccountFields(existing, account, (k) => fd.get(k)));
        r = await apiPost(API.accounts, { op: 'update', account });
      } else {
        r = await apiPost(API.accounts, { op: 'create', account });
      }
      state.accounts = r.accounts || [];
      // "계속 추가" 모드(편집 아닐 때만): 유형·기관·상품 유지하고 종목/금액 필드만 초기화.
      const keepMode = !state.editingAccountId && document.getElementById('acc-keep-mode')?.checked;
      if (keepMode) {
        for (const name of ['label', 'amountKRW', 'principalKRW', 'ticker', 'quantity', 'avgCost', 'interestRate', 'maturityDate']) {
          if (form.elements[name]) form.elements[name].value = '';
        }
        // brokerage 는 holdings 편집기가 있어 "계속 추가" 개념이 맞지 않음 → 일반 리셋.
        if (finalType === 'brokerage') resetToCreate();
        // 입력 포커스: 주식·코인은 티커, 나머지는 금액 필드
        const focusEl = ['stock_kr', 'stock_us', 'crypto'].includes(finalType)
          ? form.elements.ticker
          : form.elements.amountKRW;
        focusEl?.focus();
      } else {
        resetToCreate();
      }
      await refreshQuotes();
      await autoSnapshot();
      renderAll();
    } catch (e) {
      alert((state.editingAccountId ? '수정 실패: ' : '추가 실패: ') + e.message);
    }
  });

  // 위임: 예상 배지 / × 삭제 / 확장 / 라인 클릭 → 편집
  $('#eq-grid').addEventListener('click', async (e) => {
    const estBtn = e.target.closest('[data-estimate]');
    if (estBtn) {
      e.stopPropagation();
      window._showDepositEstimate(estBtn.getAttribute('data-estimate'));
      return;
    }
    const expandBtn = e.target.closest('[data-toggle-expand]');
    if (expandBtn) {
      const linesEl = expandBtn.previousElementSibling;
      if (linesEl && linesEl.classList.contains('eq-lines')) {
        const collapsed = linesEl.classList.toggle('eq-lines--collapsed');
        const n = linesEl.querySelectorAll('.acc-line').length;
        expandBtn.textContent = collapsed ? `＋ 전체 보기 (${n})` : '− 접기';
        // 펼침 상태를 모듈 변수에 보존 — 시세 폴링 후 재렌더에도 유지.
        const cardType = expandBtn.getAttribute('data-card-type');
        if (cardType) {
          state.expandedCardTypes = state.expandedCardTypes || new Set();
          if (collapsed) state.expandedCardTypes.delete(cardType);
          else state.expandedCardTypes.add(cardType);
        }
      }
      return;
    }
    const delBtn = e.target.closest('[data-del]');
    if (delBtn) {
      const id = delBtn.getAttribute('data-del');
      const a = state.accounts.find(x => x.id === id);
      if (!a) return;
      if (!confirm(`'${a.label}' 계좌를 삭제할까요?`)) return;
      try {
        const r = await apiPost(API.accounts, { op: 'delete', id });
        state.accounts = r.accounts || [];
        if (state.editingAccountId === id) resetToCreate();
        await refreshQuotes();
        await autoSnapshot();
        renderAll();
      } catch (ex) {
        alert('삭제 실패: ' + ex.message);
      }
      return;
    }
    const line = e.target.closest('.acc-line');
    if (line && !e.target.closest('button')) {
      const id = line.getAttribute('data-id');
      if (id) window._startEditAccount(id);
    }
  });
}

const UNPRICED_KEY = 'seed:unpricedSince';          // { [종목]: 시세를 못 받기 시작한 시각 } — 백업 대상 아님
const UNPRICED_GIVEUP_MS = 24 * 60 * 60 * 1000;

/**
 * 시세나 환율이 없어 0원으로 계산된 보유 종목이 있는가. 있으면 합계가 실제보다 작다.
 * 상장폐지·오타처럼 영영 시세가 없는 종목이 그래프를 멈추지 않도록, 하루가 지나면 더 기다리지 않는다.
 */
function hasUnpricedHolding(now = Date.now()) {
  const prev = lsReadJSON(UNPRICED_KEY, {});
  const next = {};
  const check = (assetType, h, institution) => {
    if (!['stock_kr', 'stock_us', 'crypto'].includes(assetType) || !(Number(h.quantity) > 0)) return;
    const ev = evalHoldingSpec({ assetType, ticker: h.ticker, quantity: h.quantity, currency: h.currency, institution });
    if (ev.priceKRW == null) next[`${assetType}:${h.ticker}`] = prev[`${assetType}:${h.ticker}`] || now;
  };
  for (const a of state.accounts) {
    if (a.type === 'brokerage') (a.holdings || []).forEach((h) => check(h.assetType, h, a.institution));
    else check(a.type, a, a.institution);
  }
  if (JSON.stringify(prev) !== JSON.stringify(next)) {
    try { lsWriteJSON(UNPRICED_KEY, next); } catch { /* 기록을 못 해도 이번 판정은 유효하다 */ }
  }
  return Object.values(next).some((since) => now - since < UNPRICED_GIVEUP_MS);
}

// 자산 변동 시 오늘 스냅샷 자동 갱신 (같은 날짜는 덮어씀). 시세가 빠져 저장하지 않았으면 false.
async function autoSnapshot() {
  renderAssets();   // 시세 요청이 실패하면 합계가 계좌 변경 전 값이다 — 저장 직전에 다시 계산한다
  if (hasUnpricedHolding()) return false;
  if (!state.totalKRW || !isFinite(state.totalKRW)) return;
  const breakdown = state.totalsByType || {};
  const quotesUsed = {};
  for (const a of state.accounts) {
    if (!a.ticker) continue;
    const q = state.quotes[a.ticker];
    if (q) quotesUsed[a.ticker] = q.priceKRW ?? q.price ?? null;
  }
  if (state.exchangeRate?.rate) quotesUsed['USDKRW'] = state.exchangeRate.rate;
  try {
    await apiPost(API.snapshot, {
      date: todayKST(),
      totalKRW: state.totalKRW,
      breakdown,
      quotesUsed,
    });
    const snaps = await apiGet(API.snapshots).catch(() => ({ snapshots: [] }));
    state.snapshots = snaps.snapshots || [];
    const sorted = state.snapshots.slice().sort((a, b) => a.date < b.date ? -1 : 1);
    state.lastSnapshotTotal = sorted.length >= 2 ? sorted[sorted.length - 2].totalKRW : null;
  } catch (e) {
    // 용량 초과로 저장이 막히면 **자산 추이 그래프가 조용히 멈춘다.**
    // 사용자는 며칠 뒤에야 눈치채고, 그때는 이미 그 기간 기록이 없다. 한 번은 알려야 한다.
    console.warn('autoSnapshot fail', e);
    if (!autoSnapshotWarned) {
      autoSnapshotWarned = true;
      setTimeout(() => alert(
        '오늘 자산 스냅샷을 저장하지 못했습니다. 자산 변동 그래프가 오늘부터 비게 됩니다.\n\n'
        + (e && e.message ? e.message : String(e))
      ), 0);
    }
  }
}

/** 스냅샷 저장 실패 알림은 세션당 한 번만 — 자동 저장이라 자주 재시도된다. */
let autoSnapshotWarned = false;

/**
 * 앱을 열어 두기만 해도 하루 1건 자본 기록이 쌓이게 한다.
 * 예전에는 자산을 고칠 때만 스냅샷이 남아서, 손대지 않은 날은 그래프에 빈칸이 생겼다.
 * 오늘 기록이 없거나 1시간 넘게 지났으면 최신 시세로 오늘 기록을 덮어쓴다(같은 날은 1건).
 */
const DAILY_SNAPSHOT_REFRESH_MS = 60 * 60 * 1000;
let lastDailySnapshotTry = 0;
async function maybeDailySnapshot() {
  if (!state.quotesReady) return;                 // 시세를 못 받은 상태의 합계는 믿을 수 없다
  if (!(Number(state.totalKRW) > 0)) return;
  const now = Date.now();
  if (now - lastDailySnapshotTry < DAILY_SNAPSHOT_REFRESH_MS) return;
  lastDailySnapshotTry = now;
  const today = todayKST();
  const snap = (state.snapshots || []).find((s) => s.date === today);
  const at = snap?.capturedAt ? Date.parse(snap.capturedAt) : NaN;
  if (Number.isFinite(at) && now - at < DAILY_SNAPSHOT_REFRESH_MS) return;
  if (await autoSnapshot() === false) { lastDailySnapshotTry = 0; return; }   // 다음 폴링에서 다시 시도
  if (state.tab === 'graph') renderGraph();
}

// 모든 영역 재렌더 (CRUD 후 단일 호출)
function renderAll() {
  renderAssets();
  renderTotals();
  renderDashboard();
  renderSpend();
  if (state.tab === 'graph') renderGraph();
}

// ---------- 소비 렌더 ----------
function monthKey(d) { return d.slice(0, 7); }

function renderSpend() {
  try { if (window.SeedLedger) window.SeedLedger.render(); } catch (e) { console.warn('[ledger]', e); }
  const today = todayKST();
  const thisMonth = today.slice(0, 7);
  const thisYear = today.slice(0, 4);
  if (!state.calMonth) state.calMonth = thisMonth;

  const all = state.transactions;
  const isExp = t => t.type === 'expense';
  const isFixed = t => t.recurring && t.recurring.interval === 'monthly';
  const sum = (arr) => arr.reduce((s, t) => s + t.amountKRW, 0);

  // ---------- 기간별 KPI ----------
  const thisMonthTxs = all.filter(t => monthKey(t.date) === thisMonth);
  // "최근 7일" — 오늘 포함 뒤로 6일. 월요일 시작 기준은 사용자가 월요일이면 0원 나오는 함정.
  const weekStartD = new Date(today + 'T00:00:00+09:00');
  weekStartD.setDate(weekStartD.getDate() - 6);
  const thisWeekStart = weekStartD.toLocaleString('sv', { timeZone: 'Asia/Seoul' }).slice(0, 10);
  const todayTxs    = all.filter(t => t.date === today);
  const weekTxs     = all.filter(t => t.date >= thisWeekStart && t.date <= today);
  const yearTxs     = all.filter(t => t.date.startsWith(thisYear));
  // 전월
  const prev = new Date(thisMonth + '-01T00:00:00+09:00');
  prev.setMonth(prev.getMonth() - 1);
  const prevMonth = prev.toLocaleString('sv', { timeZone: 'Asia/Seoul' }).slice(0, 7);
  const prevMonthTxs = all.filter(t => monthKey(t.date) === prevMonth);

  const spTotal   = sum(thisMonthTxs.filter(isExp));
  const spPrev    = sum(prevMonthTxs.filter(isExp));
  const spToday   = sum(todayTxs.filter(isExp));
  const spWeek    = sum(weekTxs.filter(isExp));
  const spYear    = sum(yearTxs.filter(isExp));
  const spFixed   = sum(thisMonthTxs.filter(t => isExp(t) && isFixed(t)));
  const spVar     = spTotal - spFixed;
  const spSave    = sum(thisMonthTxs.filter(t => t.type === 'savings_contribution'));
  const spIncome  = sum(thisMonthTxs.filter(t => t.type === 'income'));

  $('#sp-today').textContent = fmtKRW(spToday);
  $('#sp-week').textContent  = fmtKRW(spWeek);
  $('#sp-total').textContent = fmtKRW(spTotal);
  $('#sp-year').textContent  = fmtKRW(spYear);
  $('#sp-fixed').textContent = fmtKRW(spFixed);
  $('#sp-var').textContent   = fmtKRW(spVar);
  $('#sp-save').textContent  = fmtKRW(spSave);
  $('#sp-income').textContent = fmtKRW(spIncome);

  // 전월·일평균 등 서브
  $('#sp-today-sub').textContent = `${todayTxs.filter(isExp).length}건`;
  $('#sp-week-sub').textContent = `일 평균 ${fmtKRWShort(spWeek / 7)}`;
  const deltaPct = spPrev > 0 ? ((spTotal - spPrev) / spPrev) * 100 : null;
  $('#sp-total-sub').innerHTML = spPrev > 0
    ? `전월 ${fmtKRWShort(spPrev)} <span class="${(spTotal - spPrev) >= 0 ? 'delta-up' : 'delta-down'}">${(spTotal - spPrev) >= 0 ? '+' : ''}${deltaPct.toFixed(0)}%</span>`
    : '';
  const monthsElapsed = new Date().getMonth() + 1;
  $('#sp-year-sub').textContent = monthsElapsed > 0 ? `월 평균 ${fmtKRWShort(spYear / monthsElapsed)}` : '';

  // ---------- 필터 칩 재구성 (동적 카테고리) ----------
  const filterBar = document.getElementById('tx-filters');
  if (filterBar) {
    const cats = allCategories();
    const active = state.txFilter;
    filterBar.innerHTML = [
      `<button class="chip${active === 'all' ? ' active' : ''}" data-cat="all">전체</button>`,
      ...cats.map(c => `<button class="chip${active === c ? ' active' : ''}" data-cat="${esc(c)}">${esc(catLabel(c))}</button>`),
    ].join('');
  }

  // ---------- 달력 ----------
  renderCalendar();

  // ---------- 일별 추이 그래프 ----------
  renderTrendChart();

  // ---------- 도넛 (이번 달 카테고리별 지출) ----------
  const byCat = {};
  for (const t of thisMonthTxs.filter(isExp)) byCat[t.category] = (byCat[t.category] || 0) + t.amountKRW;
  drawDonut(byCat);

  // ---------- 리스트 ----------
  const filter = state.txFilter;
  const search = (state.txSearch || '').trim().toLowerCase();
  const rows = state.transactions
    .slice()
    .sort((a, b) => a.date < b.date ? 1 : (a.date > b.date ? -1 : 0))
    .filter(t => filter === 'all' || t.category === filter)
    .filter(t => !state.txSelectedDate || t.date === state.txSelectedDate)
    .filter(t => {
      if (!search) return true;
      return (t.label || '').toLowerCase().includes(search)
          || (t.category || '').toLowerCase().includes(search)
          || (CAT_LABEL[t.category] || '').toLowerCase().includes(search)
          || String(t.amountKRW).includes(search);
    });

  // 현재 보고 있는 범위 표시
  const scopeBits = [];
  if (state.txSelectedDate) scopeBits.push(`📅 ${state.txSelectedDate} 선택`);
  if (filter !== 'all') scopeBits.push(`카테고리: ${CAT_LABEL[filter] || filter}`);
  if (search) scopeBits.push(`검색: "${esc(search)}"`);
  if (scopeBits.length) scopeBits.push(`<button type="button" class="btn-ghost btn-xs" id="tx-scope-clear">필터 초기화</button>`);
  const scopeEl = $('#tx-scope');
  if (scopeEl) scopeEl.innerHTML = scopeBits.join(' · ');

  const list = $('#tx-list');
  // 선택 가능한 ID 집합 - 화면에 없는 선택은 제거.
  const visibleIds = new Set(rows.map(t => t.id));
  for (const id of state.txSelected) if (!visibleIds.has(id)) state.txSelected.delete(id);

  // 페이지네이션 — txPageShown 까지만 렌더, 초과분은 "더보기" 버튼으로.
  const pageSize = 30;
  const totalRows = rows.length;
  // 필터 바뀌어서 기존 shown 이 지나치게 크면 축소.
  if (state.txPageShown < pageSize) state.txPageShown = pageSize;
  const shown = Math.min(state.txPageShown, totalRows);
  const visibleRows = rows.slice(0, shown);

  const bulkBar = `
    <div class="tx-bulk-bar">
      <label class="tx-checkall">
        <input type="checkbox" id="tx-check-all" ${state.txSelected.size && state.txSelected.size === visibleRows.length ? 'checked' : ''}/>
        <span>전체 선택</span>
      </label>
      <span class="tx-bulk-count">${state.txSelected.size ? `${state.txSelected.size}건 선택됨` : `${totalRows}건 중 ${shown}건 표시`}</span>
      <button type="button" class="btn-danger" id="tx-bulk-del" ${state.txSelected.size ? '' : 'disabled'}>선택 삭제</button>
    </div>`;
  const moreBar = shown < totalRows
    ? `<button type="button" class="tx-more" id="tx-more">＋ ${Math.min(pageSize, totalRows - shown)}건 더보기 (${totalRows - shown}건 남음)</button>`
    : '';
  if (!rows.length) {
    list.innerHTML = bulkBar + `<div class="tx-empty">거래가 없습니다.</div>`;
  } else {
    list.innerHTML = bulkBar + visibleRows.map(t => {
      const editing = state.editingTxId === t.id ? ' editing' : '';
      const checked = state.txSelected.has(t.id) ? 'checked' : '';
      return `
      <div class="tx-row ${t.type === 'income' ? 'income' : ''}${t.type === 'transfer' ? ' transfer' : ''}${editing}" data-id="${t.id}">
        <label class="tx-check" title="선택">
          <input type="checkbox" data-txcheck="${t.id}" ${checked} />
        </label>
        <span class="tx-date">${t.date}</span>
        <span class="tx-cat cat-${t.category}" style="${CAT_COLOR[t.category] ? '' : `background:${catColor(t.category)}20;color:${catColor(t.category)}`}">${esc(catLabel(t.category))}</span>
        <span class="tx-lbl">${esc(t.label)}${t.recurring ? ' <span class="recur-mark">↻</span>' : ''}</span>
        <span class="tx-amt">${t.amountKRW.toLocaleString('ko-KR')} 원</span>
        <button class="tx-edit" data-txedit="${t.id}" title="편집">✎</button>
        <button class="del" data-txdel="${t.id}" title="삭제">×</button>
      </div>
    `;
    }).join('') + moreBar;
  }
}

// ---------- 달력 ----------
function renderCalendar() {
  const grid = document.getElementById('cal-grid');
  const title = document.getElementById('cal-title');
  if (!grid || !title) return;

  const monthKeyStr = state.calMonth || todayKST().slice(0, 7);
  const [y, m] = monthKeyStr.split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1, 1));
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  // 해당 월 1일의 요일 (일요일=0)
  const startDow = first.getUTCDay();

  // 월 지출 집계 (일자별)
  const byDay = {};
  for (const t of state.transactions) {
    if (!t.date.startsWith(monthKeyStr)) continue;
    if (t.type !== 'expense') continue;
    byDay[t.date] = (byDay[t.date] || 0) + t.amountKRW;
  }
  const monthTotal = Object.values(byDay).reduce((s, v) => s + v, 0);
  title.innerHTML = `${y}년 ${m}월 <span class="cal-month-sum">${fmtKRWShort(monthTotal)}</span>`;

  const today = todayKST();
  const selected = state.txSelectedDate;
  const cells = [];
  // 앞 공백 (저번 달 날짜는 빈 셀로 표시)
  for (let i = 0; i < startDow; i++) cells.push(`<div class="cal-cell cal-empty"></div>`);
  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = `${y}-${String(m).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
    const amt = byDay[dateStr] || 0;
    const classes = ['cal-cell'];
    if (dateStr === today) classes.push('cal-today');
    if (dateStr === selected) classes.push('cal-selected');
    // 지출 강도 (heatmap 3단계)
    if (amt > 0 && monthTotal > 0) {
      const ratio = amt / (monthTotal / daysInMonth); // 일평균 대비
      if (ratio >= 2) classes.push('cal-heat-3');
      else if (ratio >= 1) classes.push('cal-heat-2');
      else classes.push('cal-heat-1');
    }
    cells.push(`
      <div class="${classes.join(' ')}" data-date="${dateStr}">
        <span class="cal-dnum">${d}</span>
        ${amt > 0 ? `<span class="cal-dsum">${fmtKRWShort(amt)}</span>` : ''}
      </div>`);
  }
  grid.innerHTML = cells.join('');
}

// ---------- 일별 지출 추이 그래프 (이번 달 막대차트) ----------
function renderTrendChart() {
  const canvas = document.getElementById('trend-chart');
  const monthLabel = document.getElementById('trend-month');
  if (!canvas) return;
  const parent = canvas.parentElement;
  // DPR 대응 + 폭 맞춤
  const w = parent.clientWidth - 40; // padding
  const h = 180;
  const dpr = window.devicePixelRatio || 1;
  canvas.style.width = w + 'px';
  canvas.style.height = h + 'px';
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);

  const mo = state.calMonth || todayKST().slice(0, 7);
  const [y, m] = mo.split('-').map(Number);
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();

  const byDay = new Array(daysInMonth).fill(0);
  const byDayInc = new Array(daysInMonth).fill(0);
  for (const t of state.transactions) {
    if (!t.date.startsWith(mo)) continue;
    const dayIdx = parseInt(t.date.slice(8, 10), 10) - 1;
    if (dayIdx < 0 || dayIdx >= daysInMonth) continue;
    if (t.type === 'expense') byDay[dayIdx] += t.amountKRW;
    else if (t.type === 'income') byDayInc[dayIdx] += t.amountKRW;
  }
  const maxVal = Math.max(1, ...byDay, ...byDayInc);
  const total = byDay.reduce((s, v) => s + v, 0);
  const totalInc = byDayInc.reduce((s, v) => s + v, 0);
  if (monthLabel) {
    monthLabel.innerHTML = `${y}년 ${m}월 · 지출 <b>${fmtKRWShort(total)}</b>${totalInc > 0 ? ` · 수입 <b class="delta-down">${fmtKRWShort(totalInc)}</b>` : ''}`;
  }

  // 축/그리드
  const padL = 40, padR = 10, padT = 10, padB = 26;
  const chartW = w - padL - padR;
  const chartH = h - padT - padB;
  const barW = chartW / daysInMonth;

  // Y 그리드 (4단계)
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.25)';
  ctx.fillStyle = '#94a3b8';
  ctx.font = '10px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'right';
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const gy = padT + chartH - (chartH * i / 4);
    ctx.beginPath();
    ctx.moveTo(padL, gy);
    ctx.lineTo(padL + chartW, gy);
    ctx.stroke();
    const val = (maxVal * i / 4);
    ctx.fillText(fmtKRWShort(val), padL - 5, gy + 3);
  }

  // 오늘 세로선
  const today = todayKST();
  if (today.startsWith(mo)) {
    const todayIdx = parseInt(today.slice(8, 10), 10) - 1;
    const tx = padL + todayIdx * barW + barW / 2;
    ctx.strokeStyle = 'rgba(49, 130, 246, 0.25)';
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(tx, padT);
    ctx.lineTo(tx, padT + chartH);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // 지출 막대
  for (let i = 0; i < daysInMonth; i++) {
    const v = byDay[i];
    if (v <= 0) continue;
    const bh = (v / maxVal) * chartH;
    const bx = padL + i * barW + 1;
    const by = padT + chartH - bh;
    ctx.fillStyle = '#F04452';
    ctx.fillRect(bx, by, Math.max(2, barW - 2), bh);
  }
  // 수입 막대 (겹치기 — 반투명 파랑)
  for (let i = 0; i < daysInMonth; i++) {
    const v = byDayInc[i];
    if (v <= 0) continue;
    const bh = (v / maxVal) * chartH;
    const bx = padL + i * barW + 1;
    const by = padT + chartH - bh;
    ctx.fillStyle = 'rgba(37, 99, 235, 0.55)';
    ctx.fillRect(bx, by, Math.max(2, barW - 2), bh);
  }

  // X축 라벨 (5, 10, 15, 20, 25, 말일)
  ctx.fillStyle = '#94a3b8';
  ctx.textAlign = 'center';
  const ticks = [1, 5, 10, 15, 20, 25, daysInMonth];
  for (const d of ticks) {
    const dx = padL + (d - 1) * barW + barW / 2;
    ctx.fillText(String(d), dx, h - padB + 14);
  }
}

function drawDonut(byCat) {
  const canvas = $('#donut');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const { W, H } = setupCanvasDPR(canvas, ctx, 240, 240);
  ctx.clearRect(0, 0, W, H);

  const entries = Object.entries(byCat).filter(([, v]) => v > 0);
  const total = entries.reduce((s, [, v]) => s + v, 0);
  const cx = W / 2, cy = H / 2;
  const rO = Math.min(W, H) / 2 - 8;
  const rI = rO - 32;

  if (!total) {
    ctx.strokeStyle = '#E5E8EB';
    ctx.lineWidth = 22;
    ctx.beginPath(); ctx.arc(cx, cy, (rO + rI) / 2, 0, Math.PI * 2); ctx.stroke();
    ctx.fillStyle = '#B0B8C1';
    ctx.font = '14px Pretendard, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('이번 달 지출 없음', cx, cy + 4);
    return;
  }

  let a = -Math.PI / 2;
  for (const [cat, v] of entries) {
    const frac = v / total;
    const a2 = a + frac * Math.PI * 2;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.arc(cx, cy, rO, a, a2);
    ctx.closePath();
    ctx.fillStyle = catColor(cat);
    ctx.fill();
    a = a2;
  }
  // 도넛 홀
  ctx.globalCompositeOperation = 'destination-out';
  ctx.beginPath(); ctx.arc(cx, cy, rI, 0, Math.PI * 2); ctx.fill();
  ctx.globalCompositeOperation = 'source-over';

  // 중앙 라벨
  ctx.fillStyle = '#111418';
  ctx.font = '600 18px Pretendard, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(fmtKRWShort(total), cx, cy - 2);
  ctx.font = '11px Pretendard, system-ui, sans-serif';
  ctx.fillStyle = '#8B95A1';
  ctx.fillText('총 지출', cx, cy + 16);

  const legend = $('#donut-legend');
  legend.innerHTML = entries
    .sort((a, b) => b[1] - a[1])
    .map(([cat, v]) => `
      <div class="row">
        <span class="dot" style="background:${catColor(cat)}"></span>
        <span>${esc(catLabel(cat))}</span>
        <span>${v.toLocaleString('ko-KR')} 원 · ${(v / total * 100).toFixed(1)}%</span>
      </div>`).join('');
}

function setupTxForm() {
  const form = $('#tx-form');
  const submitBtn = form.querySelector('button[type="submit"]');
  const origSubmitText = submitBtn ? submitBtn.textContent : '추가';
  form.elements.date.value = todayKST();

  // 카테고리 드롭다운을 type 별 목록으로 동적 교체. + 새 카테고리 추가 옵션.
  // 유형이 바뀌면 적합한 카테고리만 표시 (예: 수입 → 월급/아르바이트/코인 등).
  const catSel = form.elements.category;
  const typeSel = form.elements.type;
  const refreshCatOptions = (selected) => {
    const type = typeSel.value || 'expense';
    const baseCats = TYPE_CATS[type] || TYPE_CATS.expense;
    const customCats = getCustomCats();
    // 거래 내역에서 발견된 카테고리 중 표준에도 커스텀에도 없는 것 (이전 버전 데이터 호환)
    const legacy = [];
    for (const t of state.transactions) {
      if (t.type !== type) continue;
      const c = t.category;
      if (c && !baseCats.includes(c) && !customCats.includes(c) && !legacy.includes(c)) legacy.push(c);
    }
    const cats = [...baseCats, ...customCats, ...legacy];
    const cur = selected || catSel.value;
    catSel.innerHTML = [
      ...cats.map(c => `<option value="${esc(c)}">${esc(catLabel(c))}</option>`),
      `<option value="__new__" style="font-style:italic">＋ 새 카테고리 추가...</option>`,
    ].join('');
    // 현재 값 보존 — 새 type 의 목록에 있으면 유지, 없으면 첫 옵션
    catSel.value = cats.includes(cur) ? cur : (cats[0] || '');
  };
  refreshCatOptions();
  typeSel.addEventListener('change', () => refreshCatOptions());
  catSel.addEventListener('change', () => {
    if (catSel.value !== '__new__') return;
    const name = prompt('새 카테고리 이름 (한글/영문/숫자/공백, 최대 30자):');
    if (name && addCustomCat(name)) {
      refreshCatOptions(name.trim());
      // 필터 칩에도 즉시 반영
      renderSpend();
    } else {
      refreshCatOptions();
      if (name) alert('카테고리 형식이 올바르지 않습니다.');
    }
  });

  const resetFormToCreate = () => {
    state.editingTxId = null;
    form.reset();
    form.elements.date.value = todayKST();
    if (submitBtn) submitBtn.textContent = origSubmitText;
  };

  window._startEditTx = (id) => {
    const t = state.transactions.find(x => x.id === id);
    if (!t) return;
    state.editingTxId = id;
    form.elements.date.value = t.date;
    // type 을 먼저 설정하고 카테고리 옵션을 그 type 에 맞게 갱신한 뒤, 저장된 카테고리 값을 적용
    form.elements.type.value = t.type;
    refreshCatOptions(t.category);
    form.elements.amountKRW.value = t.amountKRW;
    form.elements.label.value = t.label || '';
    if (form.elements.recurring) form.elements.recurring.checked = !!t.recurring;
    if (submitBtn) submitBtn.textContent = '수정 저장';
    form.scrollIntoView({ behavior: 'smooth', block: 'center' });
    renderSpend();
  };

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const dateStr = String(fd.get('date'));
    const tx = {
      date: dateStr,
      type: String(fd.get('type')),
      category: String(fd.get('category')),
      amountKRW: Number(fd.get('amountKRW')),
      label: String(fd.get('label') || '').trim(),
      recurring: fd.get('recurring') ? { interval: 'monthly', dayOfMonth: Number(dateStr.slice(8, 10)) } : null,
    };
    try {
      let r;
      if (state.editingTxId) {
        const existing = state.transactions.find(x => x.id === state.editingTxId);
        tx.id = state.editingTxId;
        if (existing?.source) tx.source = existing.source;
        if (existing?.dedupeKey) tx.dedupeKey = existing.dedupeKey;
        r = await apiPost(API.tx, { op: 'update', transaction: tx });
      } else {
        tx.id = genId('tx', dateStr.replace(/-/g, ''));
        r = await apiPost(API.tx, { op: 'create', transaction: tx });
      }
      state.transactions = r.transactions || [];
      resetFormToCreate();
      renderSpend();
    } catch (e) {
      alert((state.editingTxId ? '수정' : '추가') + ' 실패: ' + e.message);
    }
  });

  $('#tx-filters').addEventListener('click', (e) => {
    const b = e.target.closest('[data-cat]');
    if (!b) return;
    $$('#tx-filters .chip').forEach(c => c.classList.remove('active'));
    b.classList.add('active');
    state.txFilter = b.getAttribute('data-cat');
    state.txPageShown = 30;
    renderSpend();
  });

  // 일괄 재분류 버튼 — 기존 거래를 현재 규칙(isLikelyTransfer + isBrokerageTransfer)으로 다시 분류.
  const reclassifyBtn = document.getElementById('tx-reclassify');
  if (reclassifyBtn) {
    reclassifyBtn.addEventListener('click', async () => {
      // 재분류 대상 수집
      const toUpdate = [];
      for (const t of state.transactions) {
        const desc = t.label || '';
        let newType = t.type, newCat = t.category;
        if (isLikelyTransfer(desc)) {
          newType = 'transfer';
          newCat = isBrokerageTransfer(desc) ? 'cash' : 'transfer';
        }
        if (newType !== t.type || newCat !== t.category) {
          toUpdate.push({ ...t, type: newType, category: newCat });
        }
      }
      if (!toUpdate.length) return alert('재분류할 항목이 없습니다. (이미 최신 규칙으로 분류됨)');
      if (!confirm(`${toUpdate.length}건을 재분류합니다.\n(증권사·거래소 이체는 "현금"으로, 나머지 내 계좌 이체는 "자금 이동"으로)\n\n계속하시겠어요?`)) return;

      reclassifyBtn.disabled = true;
      reclassifyBtn.textContent = '재분류 중...';
      try {
        // 병렬 update. 너무 많으면 10건씩 청크.
        const chunkSize = 20;
        for (let i = 0; i < toUpdate.length; i += chunkSize) {
          const chunk = toUpdate.slice(i, i + chunkSize);
          await Promise.allSettled(chunk.map(t => apiPost(API.tx, { op: 'update', transaction: t })));
          reclassifyBtn.textContent = `재분류 중... ${Math.min(i + chunkSize, toUpdate.length)}/${toUpdate.length}`;
        }
        const fresh = await apiGet(API.tx);
        state.transactions = fresh.transactions || [];
        renderSpend();
        alert(`${toUpdate.length}건 재분류 완료.`);
      } catch (ex) {
        alert('재분류 중 오류: ' + ex.message);
      } finally {
        reclassifyBtn.disabled = false;
        reclassifyBtn.textContent = '🔄 자금이동 재분류';
      }
    });
  }

  // 검색창 (debounce)
  const searchEl = document.getElementById('tx-search');
  if (searchEl) {
    let sDeb;
    searchEl.addEventListener('input', () => {
      clearTimeout(sDeb);
      sDeb = setTimeout(() => {
        state.txSearch = searchEl.value;
        state.txPageShown = 30;
        renderSpend();
      }, 200);
    });
  }

  // 달력: 월 이동 / 날짜 선택 / 오늘 버튼
  const calGrid = document.getElementById('cal-grid');
  if (calGrid) {
    calGrid.addEventListener('click', (e) => {
      const cell = e.target.closest('[data-date]');
      if (!cell) return;
      const d = cell.getAttribute('data-date');
      state.txSelectedDate = state.txSelectedDate === d ? null : d;
      state.txPageShown = 30;
      renderSpend();
    });
  }
  const calPrev = document.getElementById('cal-prev');
  const calNext = document.getElementById('cal-next');
  const calToday = document.getElementById('cal-today');
  const shiftMonth = (delta) => {
    const [y, m] = (state.calMonth || todayKST().slice(0, 7)).split('-').map(Number);
    const d = new Date(Date.UTC(y, m - 1 + delta, 1));
    state.calMonth = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    state.txSelectedDate = null;
    renderSpend();
  };
  if (calPrev) calPrev.addEventListener('click', () => shiftMonth(-1));
  if (calNext) calNext.addEventListener('click', () => shiftMonth(1));
  if (calToday) calToday.addEventListener('click', () => {
    const now = todayKST();
    state.calMonth = now.slice(0, 7);
    state.txSelectedDate = now;
    renderSpend();
  });

  // 필터 초기화
  document.addEventListener('click', (e) => {
    if (e.target.id === 'tx-scope-clear') {
      state.txSelectedDate = null;
      state.txSearch = '';
      state.txFilter = 'all';
      if (searchEl) searchEl.value = '';
      $$('#tx-filters .chip').forEach(c => c.classList.toggle('active', c.getAttribute('data-cat') === 'all'));
      renderSpend();
    }
  });

  $('#tx-list').addEventListener('change', (e) => {
    // 개별 체크박스
    const single = e.target.closest('[data-txcheck]');
    if (single) {
      const id = single.getAttribute('data-txcheck');
      if (single.checked) state.txSelected.add(id);
      else state.txSelected.delete(id);
      // 헤더 카운트·버튼 상태만 갱신 (재렌더는 비효율적이지만 코드 단순성 우선)
      renderSpend();
      return;
    }
    // 전체 선택
    if (e.target.id === 'tx-check-all') {
      const rows = $$('#tx-list [data-txcheck]');
      if (e.target.checked) {
        for (const c of rows) state.txSelected.add(c.getAttribute('data-txcheck'));
      } else {
        state.txSelected.clear();
      }
      renderSpend();
    }
  });

  $('#tx-list').addEventListener('click', async (e) => {
    // 더보기
    if (e.target.id === 'tx-more') {
      state.txPageShown += 30;
      renderSpend();
      return;
    }
    // 일괄 삭제
    if (e.target.id === 'tx-bulk-del') {
      const ids = [...state.txSelected];
      if (!ids.length) return;
      if (!confirm(`${ids.length}건을 삭제할까요? 되돌릴 수 없습니다.`)) return;
      e.target.disabled = true;
      e.target.textContent = '삭제 중...';
      try {
        // 서버 bulk_delete 엔드포인트가 없으므로 개별 호출 (속도 위해 병렬).
        // 병렬 응답 순서는 DB 반영 순서를 보장하지 않으므로, 전부 끝난 뒤 서버에서 재조회해
        // 상태 불일치를 원천 차단한다.
        await Promise.allSettled(
          ids.map(id => apiPost(API.tx, { op: 'delete', id }))
        );
        const fresh = await apiGet(API.tx);
        state.transactions = fresh.transactions || [];
        state.txSelected.clear();
        renderSpend();
      } catch (ex) {
        alert('일괄 삭제 실패: ' + ex.message);
      }
      return;
    }
    // 편집 버튼
    const editBtn = e.target.closest('[data-txedit]');
    if (editBtn) {
      window._startEditTx(editBtn.getAttribute('data-txedit'));
      return;
    }
    // 개별 삭제
    const delBtn = e.target.closest('[data-txdel]');
    if (delBtn) {
      const id = delBtn.getAttribute('data-txdel');
      const t = state.transactions.find(x => x.id === id);
      if (!t) return;
      if (!confirm(`'${t.label}' 거래를 삭제할까요?`)) return;
      try {
        const r = await apiPost(API.tx, { op: 'delete', id });
        state.transactions = r.transactions || [];
        if (state.editingTxId === id) resetFormToCreate();
        state.txSelected.delete(id);
        renderSpend();
      } catch (ex) {
        alert('삭제 실패: ' + ex.message);
      }
    }
  });
}

// ---------- 그래프 ----------
/** 단위별 기간 칩. day 는 일수, month 는 개월 수. */
const GRAPH_RANGES = {
  day:   [[7, '1주일'], [30, '30일'], [90, '90일'], [180, '180일'], [365, '1년'], ['all', '전체']],
  month: [[6, '6개월'], [12, '1년'], [36, '3년'], ['all', '전체']],
};

function setupGraph() {
  $('#range-chips').addEventListener('click', (e) => {
    const b = e.target.closest('[data-range]');
    if (!b) return;
    const r = b.getAttribute('data-range');
    state.graphRange = r === 'all' ? 'all' : Number(r);
    state.graphRangeByUnit[state.graphUnit] = state.graphRange;
    renderRangeChips();
    renderGraph();
  });
  $('#unit-toggle').addEventListener('click', (e) => {
    const b = e.target.closest('[data-unit]');
    if (!b) return;
    const unit = b.getAttribute('data-unit') === 'month' ? 'month' : 'day';
    if (unit === state.graphUnit) return;
    state.graphUnit = unit;
    state.graphRange = state.graphRangeByUnit[unit];
    $$('#unit-toggle .ut-btn').forEach((x) => {
      const on = x.getAttribute('data-unit') === unit;
      x.classList.toggle('active', on);
      x.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    renderRangeChips();
    renderGraph();
  });
  $('#graph-snap-now').addEventListener('click', takeSnapshot);
  // 대시보드 "최근 30일 총자산" 카드에서 그래프 탭으로 바로 이동.
  const more = document.getElementById('dt-more');
  if (more) more.addEventListener('click', () => {
    const tab = document.querySelector('.tab[data-tab="graph"]');
    if (tab) tab.click();
  });
  renderRangeChips();
}

function renderRangeChips() {
  const wrap = $('#range-chips');
  if (!wrap) return;
  const cur = String(state.graphRange);
  wrap.innerHTML = GRAPH_RANGES[state.graphUnit].map(([v, label]) =>
    `<button class="chip${String(v) === cur ? ' active' : ''}" data-range="${v}">${label}</button>`
  ).join('');
}

/**
 * 스냅샷을 그래프 단위에 맞게 정리한다.
 *  - day: 날짜순 그대로 (하루 1건 — 같은 날은 저장 시 덮어쓴다)
 *  - month: 달마다 **그 달의 마지막 기록 1건** = 월말 잔고. 이번 달은 가장 최근 기록.
 * 각 항목에 key 를 붙인다 (day: YYYY-MM-DD, month: YYYY-MM).
 */
function aggregateSnapshots(snaps, unit) {
  const sorted = (snaps || [])
    .filter((s) => s && typeof s.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s.date) && Number.isFinite(s.totalKRW))
    .slice()
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  if (unit !== 'month') return sorted.map((s) => ({ ...s, key: s.date }));
  const byMonth = new Map();
  for (const s of sorted) byMonth.set(s.date.slice(0, 7), s);
  return [...byMonth.entries()].map(([m, s]) => ({ ...s, key: m }));
}

/**
 * 기간 칩으로 자르기. today 는 'YYYY-MM-DD' (KST).
 *  - day: 오늘 포함 range 일 (7 → 오늘과 앞의 6일)
 *  - month: 이번 달 포함 range 개월 (6 → 이번 달과 앞의 5개월)
 */
function filterSnapshotsByRange(points, unit, range, today) {
  if (range === 'all' || !Number.isFinite(range) || range <= 0) return points.slice();
  if (unit === 'month') {
    const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7));
    const idx = y * 12 + (m - 1) - (range - 1);
    const cutoff = `${Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, '0')}`;
    return points.filter((p) => p.key >= cutoff);
  }
  const t = new Date(`${today}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() - (range - 1));
  const cutoff = t.toISOString().slice(0, 10);
  return points.filter((p) => p.key >= cutoff);
}

/** 그래프 축 라벨: day → 12/14, month → 26.12 */
function fmtGraphAxisLabel(key, unit) {
  if (!key) return '';
  if (unit === 'month') return `${key.slice(2, 4)}.${key.slice(5, 7)}`;
  return `${Number(key.slice(5, 7))}/${Number(key.slice(8, 10))}`;
}

/** 툴팁·표 제목: day → 2026년 12월 14일 (월), month → 2026년 12월 */
function fmtGraphLongLabel(key, unit) {
  if (!key) return '';
  const y = key.slice(0, 4), mo = Number(key.slice(5, 7));
  if (unit === 'month') return `${y}년 ${mo}월`;
  const d = Number(key.slice(8, 10));
  const dow = '일월화수목금토'[new Date(`${key}T00:00:00Z`).getUTCDay()];
  return `${y}년 ${mo}월 ${d}일 (${dow})`;
}

/** 부호 붙인 짧은 금액: +₩ 120만 / −₩ 3.5만 */
function fmtSignedKRWShort(n) {
  if (n == null || !isFinite(n)) return '—';
  if (n === 0) return fmtKRWShort(0);
  return (n > 0 ? '+' : '−') + fmtKRWShort(Math.abs(n));
}

/** 직전 점과 비교한 문구. month 는 전월, day 는 바로 전날이면 전일, 아니면 그 날짜. */
function graphPrevLabel(prevKey, curKey, unit) {
  if (unit === 'month') return '전월 대비';
  const a = new Date(`${prevKey}T00:00:00Z`), b = new Date(`${curKey}T00:00:00Z`);
  if ((b - a) / 86400000 === 1) return '전일 대비';
  return `${fmtGraphAxisLabel(prevKey, 'day')} 대비`;
}

/** 내 자본 요약 (그래프 탭 맨 위) — 지금 값 + 선택한 기간 첫 점 대비 변화. */
function renderCapitalSummary(points) {
  const valEl = document.getElementById('cap-val');
  const deltaEl = document.getElementById('cap-delta');
  if (!valEl || !deltaEl) return;
  const last = points.length ? points[points.length - 1].totalKRW : null;
  const current = Number(state.totalKRW) > 0 ? state.totalKRW : last;
  valEl.textContent = current != null ? fmtKRW(current) : '—';
  deltaEl.className = 'cap-delta flat';
  if (current == null || points.length < 1 || !points[0].totalKRW || (points.length < 2 && current === points[0].totalKRW)) {
    deltaEl.textContent = '기록이 더 쌓이면 변화가 표시됩니다';
    return;
  }
  const first = points[0];
  const diff = current - first.totalKRW;
  const pct = (diff / first.totalKRW) * 100;
  const cls = diff > 0 ? 'up' : diff < 0 ? 'down' : 'flat';
  const arrow = diff > 0 ? '▲ ' : diff < 0 ? '▼ ' : '';
  deltaEl.className = 'cap-delta ' + cls;
  // 기준점: 1일 단위는 그날 기록, 1달 단위는 그 달 마지막 기록(월말).
  const base = state.graphUnit === 'month'
    ? `${fmtGraphLongLabel(first.key, 'month')} 말 대비`
    : `${fmtGraphLongLabel(first.key, 'day')} 대비`;
  deltaEl.innerHTML = `${arrow}${esc(fmtKRWShort(Math.abs(diff)))} (${esc(fmtPct(pct, 2))})`
    + `<span class="cap-period">${esc(base)}</span>`;
}

function renderGraph() {
  const unit = state.graphUnit === 'month' ? 'month' : 'day';
  const points = aggregateSnapshots(state.snapshots, unit);
  const empty = $('#graph-empty');
  const tableWrap = $('#graph-table-wrap');
  const caption = document.getElementById('chart-caption');
  const note = document.getElementById('chart-note');
  if (caption) caption.textContent = unit === 'month' ? '월별 총자산 (그 달 마지막 기록 기준)' : '일별 총자산';
  if (note) note.classList.add('hidden');

  // 선이 되려면 최소 2일치 기록이 필요하다. 월 단위는 1개월치라도 점으로 보여준다.
  const dayCount = aggregateSnapshots(state.snapshots, 'day').length;
  if (dayCount < 2) {
    empty.classList.remove('hidden');
    if (state.charts.total) { state.charts.total.destroy(); state.charts.total = null; }
    if (state.charts.stack) { state.charts.stack.destroy(); state.charts.stack = null; }
    $('#graph-stats').innerHTML = '';
    if (tableWrap) tableWrap.classList.add('hidden');
    renderCapitalSummary(points);
    return;
  }
  empty.classList.add('hidden');
  if (tableWrap) tableWrap.classList.remove('hidden');

  // 기간 필터 — 고른 기간에 점이 2개 미만이면 최근 기록으로 채워 선이 끊기지 않게.
  let filtered = filterSnapshotsByRange(points, unit, state.graphRange, todayKST());
  if (filtered.length < 2) filtered = points.slice(-Math.max(2, Math.min(points.length, 3)));
  if (note && unit === 'month' && filtered.length < 2) {
    note.textContent = '아직 한 달치 기록뿐이에요. 다음 달부터 월별 선이 이어집니다.';
    note.classList.remove('hidden');
  }
  renderCapitalSummary(filtered);
  const labels = filtered.map(s => s.key);
  const totals = filtered.map(s => s.totalKRW);

  // 라인 차트 — 포인트마다 잔고 수치 라벨을 직접 표시 (포인트 수가 많으면 간격을 두어 가독성 유지).
  const ctx1 = $('#chart-total').getContext('2d');
  if (state.charts.total) state.charts.total.destroy();

  // 라벨 간격: 포인트가 많을수록 듬성하게. 최소 첫·마지막·최고·최저는 항상 표시.
  const maxVal = Math.max(...totals);
  const minVal = Math.min(...totals);
  const maxIdx = totals.indexOf(maxVal);
  const minIdx = totals.indexOf(minVal);
  const lastIdx = totals.length - 1;
  const labelStride = totals.length <= 12 ? 1
                     : totals.length <= 30 ? 3
                     : totals.length <= 90 ? 7
                     : Math.ceil(totals.length / 12);
  const showLabelAt = (i) => i === 0 || i === lastIdx || i === maxIdx || i === minIdx || (i % labelStride === 0);

  // 캔버스 위에 SVG 오버레이로 라벨을 그리는 플러그인 — Chart.js datalabels 없이 의존성 0.
  const overlayPlugin = {
    id: 'point-value-overlay',
    afterDatasetsDraw(chart) {
      const { ctx } = chart;
      const meta = chart.getDatasetMeta(0);
      if (!meta || !meta.data) return;
      ctx.save();
      ctx.font = '600 10px ui-sans-serif, -apple-system, "Segoe UI", sans-serif';
      ctx.fillStyle = '#3182F6';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      meta.data.forEach((pt, i) => {
        if (!showLabelAt(i)) return;
        const v = totals[i];
        const text = fmtKRWShort(v);
        // 배경(가독성)
        const m = ctx.measureText(text);
        const pad = 3;
        const w = m.width + pad * 2;
        const h = 14;
        const x = pt.x;
        const y = pt.y - 6;
        ctx.fillStyle = 'rgba(255,255,255,0.92)';
        ctx.fillRect(x - w / 2, y - h, w, h);
        ctx.strokeStyle = 'rgba(31,58,95,0.18)';
        ctx.lineWidth = 0.5;
        ctx.strokeRect(x - w / 2, y - h, w, h);
        ctx.fillStyle = '#3182F6';
        ctx.fillText(text, x, y - 2);
      });
      ctx.restore();
    },
  };

  state.charts.total = new Chart(ctx1, {
    type: 'line',
    data: {
      labels,
      datasets: [{
        label: '총자산 (₩)',
        data: totals,
        borderColor: '#3182F6',
        backgroundColor: 'rgba(31,58,95,0.08)',
        borderWidth: 1.5,
        fill: true,
        tension: 0.25,
        pointRadius: (c) => showLabelAt(c.dataIndex) ? 3 : 0,
        pointBackgroundColor: '#3182F6',
        pointHoverRadius: 5,
      }],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      layout: { padding: { top: 22 } }, // 라벨 잘림 방지
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            // 날짜(또는 월)를 헤더로
            title: (items) => {
              const i = items[0]?.dataIndex;
              if (i == null) return '';
              const head = fmtGraphLongLabel(labels[i], unit);
              // 월 단위는 어느 날 기록인지 함께 (월말 잔고 = 그 달 마지막 기록).
              return unit === 'month' ? `${head} · ${fmtGraphAxisLabel(filtered[i].date, 'day')} 기록` : head;
            },
            // 잔고 + 직전 점 대비 + 시작 대비
            label: (c) => {
              const i = c.dataIndex;
              const v = c.parsed.y;
              const lines = [`총자산: ${fmtKRW(v)}`];
              if (i > 0 && totals[i - 1]) {
                const dPct = ((v - totals[i - 1]) / totals[i - 1]) * 100;
                lines.push(`${graphPrevLabel(labels[i - 1], labels[i], unit)}: ${fmtPct(dPct, 2)} (${fmtSignedKRWShort(v - totals[i - 1])})`);
              }
              if (i > 0 && totals[0]) {
                const sPct = ((v - totals[0]) / totals[0]) * 100;
                lines.push(`기간 시작 대비: ${fmtPct(sPct, 2)} (${fmtSignedKRWShort(v - totals[0])})`);
              }
              return lines;
            },
          },
        },
      },
      scales: {
        x: {
          grid: { color: '#E5E8EB' },
          ticks: {
            color: '#8B95A1', font: { size: 11 },
            // 14개 이하면 모든 날짜/월 표시. 그 이상은 Chart.js 자동 간격.
            autoSkip: labels.length > 14,
            maxTicksLimit: 8,
            maxRotation: 0,
            minRotation: 0,
            callback: (v) => fmtGraphAxisLabel(labels[v], unit),
          },
        },
        y: {
          grid: { color: '#E5E8EB' },
          ticks: {
            color: '#8B95A1', font: { size: 11 },
            maxTicksLimit: 6,
            callback: (v) => fmtKRWShort(v),
          },
        },
      },
    },
    plugins: [overlayPlugin],
  });

  // 스택 영역
  const ctx2 = $('#chart-stack').getContext('2d');
  if (state.charts.stack) state.charts.stack.destroy();
  // 색은 TYPE_COLOR 하나만 쓴다. 예전에는 여기만 구 팔레트(네이비·베이지)를 따로 들고 있어서
  // 같은 자산 유형이 대시보드 도넛과 이 스택 차트에서 서로 다른 색으로 보였다.
  const stackDatasets = TYPE_ORDER
    .filter(t => filtered.some(s => (s.breakdown?.[t] || 0) > 0))
    .map(t => ({
      label: TYPE_LABEL[t],
      data: filtered.map(s => s.breakdown?.[t] || 0),
      backgroundColor: TYPE_COLOR[t] || TYPE_COLOR.custom,
      borderWidth: 0,
      fill: true,
    }));
  // 스택 차트는 각 날짜의 자산별 비중을 툴팁으로 보여줌.
  // dataIndex 가 같은 모든 dataset 의 합을 분모로 % 계산.
  const dayTotal = (i) => stackDatasets.reduce((s, d) => s + (Number(d.data[i]) || 0), 0);
  state.charts.stack = new Chart(ctx2, {
    type: 'line',
    data: { labels, datasets: stackDatasets },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      interaction: { mode: 'index', intersect: false }, // 한 날짜의 모든 자산을 한 번에
      plugins: {
        legend: { position: 'bottom', labels: { font: { size: 11 }, boxWidth: 10 } },
        tooltip: {
          callbacks: {
            title: (items) => fmtGraphLongLabel(labels[items[0]?.dataIndex], unit),
            label: (c) => {
              const v = Number(c.parsed.y) || 0;
              if (v <= 0) return null; // 0인 자산은 라인 숨김
              const tot = dayTotal(c.dataIndex);
              const pct = tot > 0 ? (v / tot) * 100 : 0;
              return `${c.dataset.label}: ${fmtKRW(v)} (${pct.toFixed(1)}%)`;
            },
            footer: (items) => {
              if (!items.length) return '';
              const tot = dayTotal(items[0].dataIndex);
              return `합계: ${fmtKRW(tot)}`;
            },
          },
        },
      },
      scales: {
        x: {
          stacked: true, grid: { color: '#E5E8EB' },
          ticks: {
            color: '#8B95A1', font: { size: 11 },
            autoSkip: labels.length > 14, maxTicksLimit: 8, maxRotation: 0, minRotation: 0,
            callback: (v) => fmtGraphAxisLabel(labels[v], unit),
          },
        },
        y: {
          stacked: true,
          grid: { color: '#E5E8EB' },
          ticks: { color: '#8B95A1', font: { size: 10 }, callback: (v) => fmtKRWShort(v) },
        },
      },
      elements: { line: { tension: 0.2, borderWidth: 0 }, point: { radius: 0, hoverRadius: 4 } },
    },
  });

  // 통계
  const max = Math.max(...totals);
  const min = Math.min(...totals);
  const avg = totals.reduce((s, v) => s + v, 0) / totals.length;
  const variance = totals.reduce((s, v) => s + (v - avg) ** 2, 0) / totals.length;
  const stdev = Math.sqrt(variance);

  // 연환산 수익률(CAGR)은 기록이 1년 가까이(330일+) 있을 때만 의미가 있다.
  let cagrStr = '—';
  const spanDays = (new Date(filtered[filtered.length - 1].date) - new Date(filtered[0].date)) / 86400000;
  const showCagr = spanDays >= 330 && totals[0] > 0;
  if (showCagr) {
    const years = spanDays / 365;
    const cagr = (Math.pow(totals[totals.length - 1] / totals[0], 1 / years) - 1) * 100;
    cagrStr = fmtPct(cagr, 2);
  }

  $('#graph-stats').innerHTML = `
    <div class="gs"><span class="lab">최고</span><span class="v">${fmtKRWShort(max)}</span></div>
    <div class="gs"><span class="lab">최저</span><span class="v">${fmtKRWShort(min)}</span></div>
    <div class="gs"><span class="lab">평균</span><span class="v">${fmtKRWShort(avg)}</span></div>
    <div class="gs"><span class="lab">${showCagr ? '연환산(CAGR)' : '변동성(σ)'}</span><span class="v">${showCagr ? cagrStr : fmtKRWShort(stdev)}</span></div>
  `;

  renderGraphTable(filtered);
}

// 그래프 하단 일자별 잔고 표 — 주식 종가표 분위기. 최신이 맨 위.
function renderGraphTable(filtered) {
  const tbody = $('#graph-table tbody');
  const sub = $('#graph-table-sub');
  if (!tbody || !filtered || !filtered.length) return;
  const unit = state.graphUnit === 'month' ? 'month' : 'day';
  const titleEl = document.getElementById('graph-table-title');
  const deltaH = document.getElementById('graph-table-delta-h');
  if (titleEl) titleEl.textContent = unit === 'month' ? '월별 잔고 변화' : '일자별 잔고 변화';
  if (deltaH) deltaH.textContent = unit === 'month' ? '월간 변화' : '일간 변화';

  const first = filtered[0]?.totalKRW || 0;
  // 최신 → 과거 순으로 표시 (위쪽 = 최신, 종가표 관례).
  const reversed = filtered.slice().reverse();

  const rowsHTML = reversed.map((s, i) => {
    const date = unit === 'month' ? fmtGraphLongLabel(s.key || s.date.slice(0, 7), 'month') : s.date;
    const total = s.totalKRW || 0;
    // i=0 이 최신. 이전 일자(reversed[i+1])와의 차이가 일간 변화.
    const prev = reversed[i + 1];
    const dayDelta = prev ? total - (prev.totalKRW || 0) : null;
    const cumDelta = total - first; // 기간 시작 대비 누적 변화.

    const deltaCls = (n) => n == null ? 'flat' : (n > 0 ? 'up' : (n < 0 ? 'down' : 'flat'));
    const deltaSign = (n) => n == null ? '—' : (n > 0 ? '+' : '');
    const fmtDelta = (n) => n == null ? '—' : `${deltaSign(n)}${fmtKRWShort(n)}`;

    // 시세 메모: 그날 큰 영향 줬을 법한 자산 1개를 간단히 표기.
    let memo = '';
    if (s.breakdown) {
      const entries = Object.entries(s.breakdown).filter(([, v]) => v > 0);
      const topType = entries.sort((a, b) => b[1] - a[1])[0];
      if (topType) memo = `${TYPE_LABEL[topType[0]] || topType[0]} ${fmtKRWShort(topType[1])}`;
    }

    const latestCls = i === 0 ? ' gt-latest' : '';
    return `<tr class="${latestCls.trim()}">
      <td>${esc(date)}</td>
      <td class="tnum">${fmtKRW(total)}</td>
      <td class="tnum ${deltaCls(dayDelta)}">${fmtDelta(dayDelta)}</td>
      <td class="tnum ${deltaCls(cumDelta)}">${fmtDelta(cumDelta)}</td>
      <td class="gt-memo">${esc(memo)}</td>
    </tr>`;
  }).join('');

  tbody.innerHTML = rowsHTML;
  if (sub) sub.textContent = unit === 'month'
    ? `${filtered.length}개월 · ${fmtGraphLongLabel(filtered[0].key, 'month')} ~ ${fmtGraphLongLabel(filtered[filtered.length - 1].key, 'month')}`
    : `${filtered.length}건 · ${filtered[0].date} ~ ${filtered[filtered.length - 1].date}`;
}

// ---------- 스냅샷 ----------
async function takeSnapshot() {
  const breakdown = state.totalsByType || {};
  const total = state.totalKRW;
  if (!total) { alert('자산이 비어있습니다.'); return; }
  if (hasUnpricedHolding() && !confirm('시세를 받지 못한 종목이 0원으로 계산돼 총액이 실제보다 작습니다. 그래도 저장할까요?')) return;
  const quotesUsed = {};
  for (const a of state.accounts) {
    if (!a.ticker) continue;
    const q = state.quotes[a.ticker];
    if (q) quotesUsed[a.ticker] = q.priceKRW ?? q.price ?? null;
  }
  if (state.exchangeRate?.rate) quotesUsed['USDKRW'] = state.exchangeRate.rate;

  try {
    const r = await apiPost(API.snapshot, {
      date: todayKST(),
      totalKRW: total,
      breakdown,
      quotesUsed,
    });
    // 스냅샷 목록 갱신
    const snaps = await apiGet(API.snapshots).catch(() => ({ snapshots: [] }));
    state.snapshots = snaps.snapshots || [];
    const sorted = state.snapshots.slice().sort((a, b) => a.date < b.date ? -1 : 1);
    state.lastSnapshotTotal = sorted.length >= 2 ? sorted[sorted.length - 2].totalKRW : null;
    renderTotals();
    if (state.tab === 'graph') renderGraph();
    alert(`오늘 스냅샷 저장됨: ${fmtKRW(r.snapshot.totalKRW)}`);
  } catch (e) {
    alert('스냅샷 실패: ' + e.message);
  }
}

// ---------- 탭 ----------
function setupTabs() {
  $$('.tab').forEach(t => {
    t.addEventListener('click', () => {
      const name = t.getAttribute('data-tab');
      state.tab = name;
      // 사이드바 탭과 모바일 하단 탭바에 같은 data-tab 버튼이 둘 있으므로
      // 클릭한 엘리먼트가 아니라 data-tab 값으로 활성 표시를 맞춘다.
      $$('.tab').forEach(x => x.classList.toggle('active', x.getAttribute('data-tab') === name));
      $$('.panel').forEach(p => p.classList.add('hidden'));
      $('#panel-' + name).classList.remove('hidden');
      if (name === 'assets') renderDashboard();
      if (name === 'spend') renderSpend();
      if (name === 'graph') renderGraph();
      if (name === 'calendar') renderMarketCalendar();
      if (name === 'stock') {
        renderStock();
        if (window.SeedMarket) window.SeedMarket.show(undefined);
      } else {
        stopStockRefresh();
        if (window.SeedMarket) window.SeedMarket.pause();
      }
    });
  });
  $('#snap-btn').addEventListener('click', takeSnapshot);
  setupStockSearch();
  setupInlineStockChart();
  setupMarketToggle();
  setupSubTabs();
}

// 소비 탭(가계부/거래 내역)·주식 탭(주도주/주도섹터/…/대시보드) 하위 메뉴.
function setupSubTabs() {
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-subtab]');
    if (!b) return;
    const group = b.getAttribute('data-subgroup');
    const name = b.getAttribute('data-subtab');
    $$(`[data-subgroup="${group}"]`).forEach(x => {
      const on = x === b;
      x.classList.toggle('active', on);
      x.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    if (group === 'spend') {
      $('#spend-sub-ledger').classList.toggle('hidden', name !== 'ledger');
      $('#spend-sub-tx').classList.toggle('hidden', name !== 'tx');
      renderSpend();
    } else if (group === 'stock') {
      const dash = name === 'dashboard';
      $('#stock-sub-dashboard').classList.toggle('hidden', !dash);
      $('#stock-sub-market').classList.toggle('hidden', dash);
      if (window.SeedMarket) window.SeedMarket.show(dash ? null : name);
    }
  });
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (ch) => ({
    '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
  }[ch]));
}

// ---------- 공지 (admin 작성 / 누구나 읽기) ----------
const noticeState = { notices: [], admin: false, adminEnabled: false, persistent: false, editingId: null };

function getAdminToken() { try { return localStorage.getItem('seedAdminToken') || ''; } catch { return ''; } }
function setAdminToken(t) {
  try { if (t) localStorage.setItem('seedAdminToken', t); else localStorage.removeItem('seedAdminToken'); } catch {}
}

async function loadNotices() {
  try {
    const headers = {};
    const tok = getAdminToken();
    if (tok) headers['Authorization'] = 'Bearer ' + tok;
    const r = await fetch(API.notices, { headers });
    const j = await r.json();
    if (!j.ok) throw new Error(j.error || 'load');
    noticeState.notices = Array.isArray(j.notices) ? j.notices : [];
    noticeState.admin = !!j.admin;
    noticeState.adminEnabled = !!j.adminEnabled;
    noticeState.persistent = !!j.persistent;
  } catch {
    noticeState.notices = [];
  }
  renderNotices();
}

function fmtNoticeDate(ts) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(ts || ''));
  return m ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}` : String(ts || '').slice(0, 16);
}

function renderNotices() {
  const list = document.getElementById('notice-list');
  if (!list) return;
  const writeBtn = document.getElementById('notice-write-btn');
  if (writeBtn) writeBtn.classList.toggle('hidden', !noticeState.admin);
  const bcBtn = document.getElementById('notice-broadcast-btn');
  if (bcBtn) bcBtn.classList.toggle('hidden', !noticeState.admin);
  if (!noticeState.admin) { const bp = document.getElementById('notice-broadcast'); if (bp) bp.classList.add('hidden'); }

  const items = noticeState.notices;
  if (!items.length) {
    list.innerHTML = '';
    const empty = document.createElement('div');
    empty.className = 'notice-empty';
    empty.textContent = '등록된 공지가 없습니다.';
    list.appendChild(empty);
    return;
  }
  list.innerHTML = '';
  const cards = [];
  for (const n of items) {
    const card = document.createElement('div');
    card.className = 'notice-item';

    const head = document.createElement('div');
    head.className = 'notice-item-head';
    const title = document.createElement('div');
    title.className = 'notice-item-title';
    title.textContent = n.title || '(제목 없음)';
    const date = document.createElement('div');
    date.className = 'notice-item-date';
    date.textContent = fmtNoticeDate(n.ts);
    head.appendChild(title);
    head.appendChild(date);

    if (n.body) {
      // 본문 있는 항목은 접기/펼치기 가능. 기본 접힘.
      card.className = 'notice-item is-collapsible is-collapsed';
      const toggle = document.createElement('span');
      toggle.className = 'notice-toggle';
      toggle.textContent = '▾';
      toggle.setAttribute('aria-hidden', 'true');
      head.appendChild(toggle);
      head.addEventListener('click', () => card.classList.toggle('is-collapsed'));
    }
    card.appendChild(head);

    if (n.body) {
      const body = document.createElement('div');
      body.className = 'notice-item-body';
      body.textContent = n.body;   // textContent 로 XSS 차단, 줄바꿈은 CSS 처리
      card.appendChild(body);
    }

    if (noticeState.admin) {
      const actions = document.createElement('div');
      actions.className = 'notice-item-actions';
      const edit = document.createElement('button');
      edit.type = 'button'; edit.className = 'btn-ghost btn-xs'; edit.textContent = '수정';
      edit.addEventListener('click', () => startEditNotice(n.id));
      const del = document.createElement('button');
      del.type = 'button'; del.className = 'btn-ghost btn-xs'; del.textContent = '삭제';
      del.addEventListener('click', () => deleteNotice(n.id));
      actions.appendChild(edit);
      actions.appendChild(del);
      card.appendChild(actions);
    }
    cards.push(card);
  }

  // 첫 공지는 항상 표시. 2개 이상이면 나머지는 'view all' 로 접는다.
  list.appendChild(cards[0]);
  if (cards.length >= 2) {
    const more = document.createElement('div');
    more.className = 'notice-more';
    for (let i = 1; i < cards.length; i++) more.appendChild(cards[i]);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'notice-viewall-btn';
    const rest = cards.length - 1;
    const sync = () => {
      const open = more.classList.contains('is-open');
      btn.textContent = open ? '공지 접기 ▴' : `전체 공지 보기 (${rest}개 더) ▾`;
    };
    sync();
    btn.addEventListener('click', () => { more.classList.toggle('is-open'); sync(); });
    list.appendChild(more);
    list.appendChild(btn);
  }
}

function startEditNotice(id) {
  const n = noticeState.notices.find(x => x.id === id);
  if (!n) return;
  noticeState.editingId = id;
  document.getElementById('notice-f-title').value = n.title || '';
  document.getElementById('notice-f-body').value = n.body || '';
  document.getElementById('notice-form').classList.remove('hidden');
  document.getElementById('notice-save-btn').textContent = '수정';
  document.getElementById('notice-f-title').focus();
}

async function deleteNotice(id) {
  if (!confirm('이 공지를 삭제할까요?')) return;
  try {
    const r = await fetch(API.notices + '?id=' + encodeURIComponent(id), {
      method: 'DELETE',
      headers: { 'Authorization': 'Bearer ' + getAdminToken() },
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || r.status);
    await loadNotices();
  } catch (e) {
    alert('삭제 실패: ' + e.message);
  }
}

async function saveNotice() {
  const title = document.getElementById('notice-f-title').value.trim();
  const body = document.getElementById('notice-f-body').value.trim();
  const msg = document.getElementById('notice-form-msg');
  if (!title && !body) { msg.textContent = '제목 또는 내용을 입력하세요.'; return; }
  const editing = noticeState.editingId;
  try {
    const r = await fetch(API.notices, {
      method: editing ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + getAdminToken() },
      body: JSON.stringify(editing ? { id: editing, title, body } : { title, body }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || r.status);
    cancelNoticeForm();
    await loadNotices();
  } catch (e) {
    msg.textContent = '저장 실패: ' + e.message;
  }
}

function cancelNoticeForm() {
  noticeState.editingId = null;
  document.getElementById('notice-f-title').value = '';
  document.getElementById('notice-f-body').value = '';
  document.getElementById('notice-form-msg').textContent = '';
  document.getElementById('notice-save-btn').textContent = '등록';
  document.getElementById('notice-form').classList.add('hidden');
}

function setupNotices() {
  const adminBtn = document.getElementById('notice-admin-btn');
  if (!adminBtn) return;
  const login = document.getElementById('notice-login');
  const tokenInput = document.getElementById('notice-token');
  const loginMsg = document.getElementById('notice-login-msg');

  adminBtn.addEventListener('click', () => login.classList.toggle('hidden'));
  document.getElementById('notice-login-btn').addEventListener('click', async () => {
    const t = tokenInput.value.trim();
    if (!t) return;
    setAdminToken(t);
    tokenInput.value = '';
    loginMsg.textContent = '확인 중…';
    await loadNotices();
    if (noticeState.admin) { loginMsg.textContent = '관리자 로그인됨'; login.classList.add('hidden'); }
    else { loginMsg.textContent = '토큰이 올바르지 않습니다.'; setAdminToken(''); }
  });
  document.getElementById('notice-logout-btn').addEventListener('click', async () => {
    setAdminToken('');
    loginMsg.textContent = '로그아웃됨';
    await loadNotices();
  });
  document.getElementById('notice-write-btn').addEventListener('click', () => {
    cancelNoticeForm();
    document.getElementById('notice-form').classList.remove('hidden');
    document.getElementById('notice-f-title').focus();
  });
  document.getElementById('notice-save-btn').addEventListener('click', saveNotice);
  document.getElementById('notice-cancel-btn').addEventListener('click', cancelNoticeForm);

  // 채널 발송 (admin 전용)
  const bcBtn = document.getElementById('notice-broadcast-btn');
  const bcPanel = document.getElementById('notice-broadcast');
  if (bcBtn && bcPanel) {
    bcBtn.addEventListener('click', () => bcPanel.classList.toggle('hidden'));
    const fillBtn = document.getElementById('broadcast-fill-btn');
    if (fillBtn) fillBtn.addEventListener('click', () => {
      const ta = document.getElementById('broadcast-text');
      if (ta) ta.value = PORTFOLIO_POST;
    });
    const sendBtn = document.getElementById('broadcast-send-btn');
    if (sendBtn) sendBtn.addEventListener('click', sendBroadcast);
  }
}

// 채널 발송용 포트폴리오 소개글 (텔레그램 plain text — 이모지/구분선/줄바꿈 그대로 렌더).
const PORTFOLIO_POST = `🌱 종잣돈 — 내 자산 포트폴리오를 한눈에
"흩어진 현금·예적금·주식·코인·부동산을 한 화면에서"
━━━━━━━━━━━━━━

💰 자산 대시보드
"입력만 하면 실시간 시세로 자동 평가"
보유 주식·코인을 업비트·네이버·야후 시세로 자동 계산해 총자산·평가손익을 실시간 표시.
✅ 주요 기능
· 자산 구성 도넛 + 투자 포트폴리오 비중·손익
· 최근 30일 총자산 추이 그래프
· 소비 추적 & 월 지출 자동 집계

📊 주식 탭 — 시장을 한 페이지에
"경제지표부터 수급·사이드카까지"
✅ 주요 기능
· 8대 경제지표 · 공포·탐욕 지수 · 김치프리미엄
· 연기금·외국인 순매수/순매도 상위 종목
· 코스피·코스닥 사이드카 발동 실시간 배지
· 삼성·SK하이닉스 야간선물(Hyperliquid)

🔒 프라이버시 우선
"데이터는 내 브라우저에만"
회원가입 없이 바로 사용. 자산 데이터는 서버에 저장하지 않고 브라우저(localStorage)에만 보관. 텔레그램 2단계 인증으로 기기 간 동기화는 선택.

👉 지금 바로: https://seed-ledger-six.vercel.app

#종잣돈 #자산관리 #포트폴리오 #주식 #코인 #핀테크 #무료`;

async function sendBroadcast() {
  const ta = document.getElementById('broadcast-text');
  const msg = document.getElementById('broadcast-msg');
  const text = ((ta && ta.value) || '').trim();
  if (!text) { if (msg) msg.textContent = '내용을 입력하세요.'; return; }
  if (!confirm('이 메시지를 텔레그램 채널로 발송할까요?')) return;
  if (msg) msg.textContent = '발송 중…';
  try {
    const r = await fetch(API.broadcast, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + getAdminToken() },
      body: JSON.stringify({ text, disable_web_page_preview: false }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || ('HTTP ' + r.status));
    if (msg) msg.textContent = '발송 완료 (message #' + (j.message_id || '?') + ')';
  } catch (e) {
    if (msg) msg.textContent = '발송 실패: ' + e.message;
  }
}

// ---------- CSV 가져오기 ----------
const csvState = {
  rows: [],          // parseCSV 결과
  headers: [],       // rows[0]
  dataStart: 1,      // 데이터 시작 행 인덱스
  mapping: null,     // { date, desc, amount, out, in }
  preset: null,      // CSV_PRESETS[key]
  presetKey: '',
};

function setupCsvImport() {
  const openBtn = document.getElementById('csv-open');
  const modal = document.getElementById('csv-modal');
  const closeBtn = document.getElementById('csv-close');
  const presetSel = document.getElementById('csv-preset');
  const fileInput = document.getElementById('csv-file');
  const passwordInput = document.getElementById('csv-password');
  const importBtn = document.getElementById('csv-import');
  const stage1 = document.getElementById('csv-stage-file');
  const stage2 = document.getElementById('csv-stage-preview');
  const err = document.getElementById('csv-err');

  // 프리셋 드롭다운 주입 — 마이데이터 통합 앱 그룹을 최상단에 배치.
  const aggOpts  = Object.entries(CSV_PRESETS).filter(([, v]) => v.kind === 'aggregator');
  const bankOpts = Object.entries(CSV_PRESETS).filter(([, v]) => v.kind === 'bank');
  const cardOpts = Object.entries(CSV_PRESETS).filter(([, v]) => v.kind === 'card');
  const optHtml = (opts) => opts.map(([k, v]) => `<option value="${k}">${v.label}</option>`).join('');
  presetSel.innerHTML = [
    '<option value="">기관을 선택하세요</option>',
    '<optgroup label="마이데이터 통합 (여러 카드·은행 일괄)">' + optHtml(aggOpts) + '</optgroup>',
    '<optgroup label="은행">' + optHtml(bankOpts) + '</optgroup>',
    '<optgroup label="카드">' + optHtml(cardOpts) + '</optgroup>',
  ].join('');

  const resetModal = () => {
    csvState.rows = [];
    csvState.headers = [];
    csvState.mapping = null;
    csvState.preset = null;
    csvState.presetKey = '';
    fileInput.value = '';
    presetSel.value = '';
    if (passwordInput) passwordInput.value = '';
    stage1.classList.remove('hidden');
    stage2.classList.add('hidden');
    err.textContent = '';
  };

  openBtn.addEventListener('click', () => {
    resetModal();
    modal.classList.remove('hidden');
  });
  closeBtn.addEventListener('click', () => modal.classList.add('hidden'));
  modal.addEventListener('click', (e) => { if (e.target === modal) modal.classList.add('hidden'); });

  // 파일 선택 처리 — 비밀번호 지원. 암호 파일이면 에러 후 비밀번호 입력 시 "비밀번호 변경" 이벤트로 자동 재시도.
  const doParseFile = async (file, preset, presetKey) => {
    const password = passwordInput?.value || '';
    try {
      // CSV/XLS/XLSX/PDF 공통 로더. preset.encoding 은 CSV 일 때만 의미.
      const rows = await readSheetFile(file, preset.encoding, password);
      if (rows.length < 2) throw new Error('빈 파일 또는 데이터 부족');

      // 헤더 자동 탐지 — 행 중에서 HEADER_HINTS 스코어 합이 가장 높은 행
      let bestRow = 0, bestScore = -1;
      for (let i = 0; i < Math.min(rows.length, 15); i++) {
        const r = rows[i];
        let s = 0;
        for (const cell of r) {
          for (const kind of Object.keys(HEADER_HINTS)) s += scoreHeader(cell, kind);
        }
        if (s > bestScore) { bestScore = s; bestRow = i; }
      }
      csvState.rows = rows;
      csvState.headers = rows[bestRow];
      csvState.dataStart = bestRow + 1;
      csvState.mapping = autoMapColumns(csvState.headers);
      // 은행·카드의 '구분' 열은 '타행이체'·'일시불'처럼 지출/수입 구분이 아니다. 자동 매핑은 마이데이터만.
      if (preset.kind !== 'aggregator') csvState.mapping.txType = -1;
      csvState.preset = preset;
      csvState.presetKey = presetKey;

      renderCsvPreview();
      stage1.classList.add('hidden');
      stage2.classList.remove('hidden');
      return true;
    } catch (ex) {
      err.textContent = ex.message;
      if (ex.needsPassword && passwordInput) {
        passwordInput.focus();
      } else {
        fileInput.value = '';
      }
      return false;
    }
  };

  fileInput.addEventListener('change', async (e) => {
    err.textContent = '';
    const file = e.target.files[0];
    if (!file) return;
    const presetKey = presetSel.value;
    if (!presetKey) { err.textContent = '먼저 기관을 선택하세요.'; fileInput.value = ''; return; }
    const preset = CSV_PRESETS[presetKey];
    await doParseFile(file, preset, presetKey);
  });

  // 비밀번호 입력/수정 시 자동 재시도 (파일이 이미 선택된 경우).
  if (passwordInput) {
    let debounce;
    passwordInput.addEventListener('input', () => {
      clearTimeout(debounce);
      debounce = setTimeout(async () => {
        const file = fileInput.files[0];
        if (!file) return;
        const presetKey = presetSel.value;
        if (!presetKey) return;
        err.textContent = '';
        await doParseFile(file, CSV_PRESETS[presetKey], presetKey);
      }, 400);
    });
  }

  // 매핑 재지정 — 셀렉트 변경 시
  stage2.addEventListener('change', (e) => {
    const sel = e.target.closest('[data-map]');
    if (!sel) return;
    const field = sel.getAttribute('data-map');
    const idx = Number(sel.value);
    csvState.mapping[field] = isFinite(idx) ? idx : -1;
    renderCsvPreview();
  });

  importBtn.addEventListener('click', async () => {
    const countEl = document.getElementById('csv-count');
    try {
      const txs = buildTransactionsFromCsv();
      if (!txs.length) throw new Error('불러올 거래가 없습니다.');
      importBtn.disabled = true;
      importBtn.textContent = '불러오는 중…';
      const r = await apiPost(API.tx, { op: 'bulk_create', transactions: txs });
      state.transactions = r.transactions || [];
      modal.classList.add('hidden');
      alert(`${r.added}건 추가 · ${r.skipped}건 중복 스킵.`);
      renderSpend();
    } catch (ex) {
      if (countEl) countEl.innerHTML = `<span style="color:var(--cinnabar)">오류: ${esc(ex.message)}</span>`;
    } finally {
      importBtn.disabled = false;
      importBtn.textContent = '이 내용으로 불러오기';
    }
  });
}

function renderCsvPreview() {
  const headers = csvState.headers;
  const dataRows = csvState.rows.slice(csvState.dataStart, csvState.dataStart + 10);
  const m = csvState.mapping;

  // 매핑 셀렉트
  //   파일의 어떤 컬럼을 거래의 어떤 필드로 쓸지 선택.
  //   보통 자동 감지가 정확하므로 아래 안내 + 기본값만 확인하면 됨.
  const mapBox = document.getElementById('csv-mapping');
  const options = ['<option value="-1">— 없음 —</option>']
    .concat(headers.map((h, i) => `<option value="${i}">${i + 1}. ${esc(String(h || '').slice(0, 30))}</option>`));
  const withSelected = (key) => options
    .map(o => o.replace(`value="${m[key]}"`, `value="${m[key]}" selected`))
    .join('');
  mapBox.innerHTML = `
    <div class="cmap-help">
      📌 <b>파일의 어떤 열을 거래의 어떤 정보로 사용할지 지정합니다.</b>
      자동으로 잘 맞춰졌다면 그대로 두고, 잘못 잡혔을 때만 바꾸세요.
      금액이 <em>한 열</em>(음수=지출, 양수=수입)이면 <b>"금액"</b>만, <em>두 열</em>(출금/입금 분리)이면 <b>"출금"·"입금"</b>만 선택.
    </div>
    <div class="cmap" title="거래 발생일 컬럼">
      <label>📅 날짜</label>
      <select data-map="date">${withSelected('date')}</select>
    </div>
    <div class="cmap" title="가맹점명 / 거래 적요 컬럼">
      <label>📝 내용 (가맹점·적요)</label>
      <select data-map="desc">${withSelected('desc')}</select>
    </div>
    <div class="cmap" title="한 열에 +/- 로 지출·수입이 모두 들어있을 때 선택">
      <label>💰 금액 <span class="cmap-sub">(한 열에 +/- 표기)</span></label>
      <select data-map="amount">${withSelected('amount')}</select>
    </div>
    <div class="cmap" title="출금 전용 컬럼 (은행 거래내역처럼 출금·입금이 분리된 경우)">
      <label>➖ 출금 <span class="cmap-sub">(분리된 경우)</span></label>
      <select data-map="out">${withSelected('out')}</select>
    </div>
    <div class="cmap" title="입금 전용 컬럼">
      <label>➕ 입금 <span class="cmap-sub">(분리된 경우)</span></label>
      <select data-map="in">${withSelected('in')}</select>
    </div>
    <div class="cmap" title="거래 유형(지출/수입/이체)이 기록된 컬럼 — 마이데이터 앱 대부분 제공">
      <label>🏷️ 타입 <span class="cmap-sub">(지출/수입/이체)</span></label>
      <select data-map="txType">${withSelected('txType')}</select>
    </div>
    <div class="cmap" title="대분류(식사/교통/카페간식 등) 컬럼 — 있으면 자동 카테고리 분류">
      <label>🗂️ 대분류 <span class="cmap-sub">(자동 카테고리)</span></label>
      <select data-map="category">${withSelected('category')}</select>
    </div>
  `;

  // 미리보기 테이블
  const table = document.getElementById('csv-preview');
  const hdrRow = headers.map((h, i) => {
    const tags = [];
    if (i === m.date) tags.push('<span class="ctag ct-date">날짜</span>');
    if (i === m.desc) tags.push('<span class="ctag ct-desc">내용</span>');
    if (i === m.amount) tags.push('<span class="ctag ct-amt">금액</span>');
    if (i === m.out) tags.push('<span class="ctag ct-out">출금</span>');
    if (i === m.in) tags.push('<span class="ctag ct-in">입금</span>');
    return `<th>${esc(String(h || ''))}${tags.join(' ')}</th>`;
  }).join('');
  const bodyRows = dataRows.map(r =>
    '<tr>' + headers.map((_, i) => `<td>${esc(String(r[i] ?? '').slice(0, 60))}</td>`).join('') + '</tr>'
  ).join('');
  table.innerHTML = `<thead><tr>${hdrRow}</tr></thead><tbody>${bodyRows}</tbody>`;

  // 요약
  try {
    const preview = buildTransactionsFromCsv();
    document.getElementById('csv-count').textContent =
      `${preview.length}건 준비 · 기관: ${csvState.preset.label} · 기본 카테고리: ${CAT_LABEL[csvState.preset.defaultCat]}`;
  } catch (ex) {
    document.getElementById('csv-count').textContent = '매핑 확인 중: ' + ex.message;
  }
}

function buildTransactionsFromCsv() {
  const m = csvState.mapping;
  if (!m) throw new Error('파일을 먼저 선택하세요.');
  if (m.date < 0) throw new Error('날짜 열을 선택해 주세요.');
  if (m.amount < 0 && m.out < 0 && m.in < 0) throw new Error('금액 열(또는 출금/입금)을 선택해 주세요.');

  const preset = csvState.preset;
  const out = [];
  const seenKeys = new Map();   // 기본 키 → 이 파일에서 나온 횟수
  const rawRows = csvState.rows.slice(csvState.dataStart);
  for (let i = 0; i < rawRows.length; i++) {
    const r = rawRows[i];
    const dateStr = parseDateString(r[m.date]);
    if (!dateStr) continue;

    // 금액 및 유형 판정
    let amt, type;
    if (m.out >= 0 || m.in >= 0) {
      const outAmt = parseAmountString(r[m.out]) || 0;
      const inAmt  = parseAmountString(r[m.in])  || 0;
      if (outAmt > 0 && inAmt === 0) { amt = outAmt; type = 'expense'; }
      else if (inAmt > 0 && outAmt === 0) { amt = inAmt; type = 'income'; }
      else if (outAmt > 0) { amt = outAmt; type = 'expense'; }
      else if (inAmt > 0) { amt = inAmt; type = 'income'; }
      else continue;
    } else {
      const raw = parseAmountString(r[m.amount]);
      if (!isFinite(raw) || raw === 0) continue;
      amt = Math.abs(raw);
      // 카드 CSV / 마이데이터 통합 앱: 이용금액이 부호 없이 양수로 오므로 지출로 판정.
      //   다만 수입 키워드(급여/환불/이자/입금 등)가 descr 에 있으면 수입으로 재분류.
      // 은행 단일 금액 열이면 음수=출금, 양수=입금.
      const rawDesc = m.desc >= 0 ? String(r[m.desc] || '') : '';
      if (preset.kind === 'card' || preset.kind === 'aggregator') {
        type = 'expense';
        if (preset.kind === 'aggregator' && /급여|환불|이자|배당|입금|수입|이체\s*(받|입)|refund|salary/i.test(rawDesc)) {
          type = 'income';
        }
        if (raw < 0) type = 'income'; // 마이데이터 일부 앱은 지출은 양수 저장이지만 수입을 음수로 표기
      } else {
        type = raw < 0 ? 'expense' : 'income';
      }
    }

    const desc = m.desc >= 0 ? String(r[m.desc] || '').trim() : '';
    const label = (desc || preset.label).slice(0, 100) || preset.label;

    // "타입" 컬럼이 있으면 그 값을 우선 적용 (지출/이체/수입 등).
    if (m.txType >= 0) {
      const t = normalizeTxTypeCell(r[m.txType]);
      if (t) type = t;
    }

    // "대분류(카테고리)" 컬럼이 있으면 그 값으로 카테고리 자동 분류.
    let category;
    if (m.category >= 0) {
      const cat = normalizeCategoryCell(r[m.category]);
      if (cat) category = cat;
    }

    // 내 계좌 간 이체면 수입·지출이 아닌 'transfer' 로 재분류.
    if (isLikelyTransfer(desc)) type = 'transfer';

    // 카테고리 최종 결정: 대분류 매핑 > 타입별 기본값.
    if (!category) {
      category = type === 'transfer'
        ? 'transfer'
        : (type === 'expense' ? preset.defaultCat : 'other');
    }
    // 이체 카테고리 분기:
    //   - 증권사·거래소로 가는 이체 → 'cash' (투자용 현금 이동)
    //   - 그 외 내 계좌 간 이체 → 'transfer'
    if (type === 'transfer') {
      category = isBrokerageTransfer(desc) ? 'cash' : 'transfer';
    }

    // 가계부용 소비 카테고리 (여행·숙박 / 쇼핑 / 식비·카페 …). 원본 대분류 셀과 가맹점명으로 추정.
    const rawCategory = m.category >= 0 ? String(r[m.category] || '').trim().slice(0, 30) : '';
    const spendCat = (type === 'expense' && window.SeedLedgerCore)
      ? window.SeedLedgerCore.classifySpend(rawCategory, desc) : undefined;

    const baseKey = `${preset.kind}:${csvState.presetKey}:${dateStr}:${amt}:${desc.slice(0, 60)}`;
    // 같은 날 같은 곳에서 같은 금액을 두 번 쓴 것은 별개 거래다. 첫 건의 키는 그대로 둬야 재가져오기가 중복되지 않는다.
    const nth = (seenKeys.get(baseKey) || 0) + 1;
    seenKeys.set(baseKey, nth);
    const dedupeKey = nth === 1 ? baseKey : `${baseKey}:${nth}`;
    const id = 'tx-' + dateStr.replace(/-/g, '') + '-' + shortHash(dedupeKey);

    out.push({
      id,
      date: dateStr,
      type,
      category,
      amountKRW: Math.round(amt),
      label,
      recurring: null,
      source: csvState.presetKey,
      dedupeKey,
      ...(rawCategory ? { rawCategory } : {}),
      ...(spendCat ? { spendCat } : {}),
    });
  }
  return out;
}

// 내 계좌끼리의 이체 감지용 키워드 목록.
//   - 사용자가 등록한 state.accounts 의 institution / label / product
//   - 하드코딩된 은행·증권사·페이 단어 (별도 등록 전에도 보편적으로 잡히도록)
//   - 선택적으로 사용자 실명 (PII — 별도 필드에 등록된 경우만)
function myTransferKeywords() {
  const set = new Set();
  const add = (s) => {
    if (!s) return;
    const clean = String(s).trim();
    if (clean.length >= 2 && clean.length <= 20) set.add(clean);
  };
  for (const a of state.accounts || []) {
    add(a.institution);
    add(a.label);
    add(a.product);
    if (a.ticker && ['stock_kr','stock_us','crypto'].includes(a.type)) add(a.institution);
  }
  // 보편적인 은행·카드·페이 이름 — 등록 전이어도 이체로 잡히도록.
  const builtins = [
    '카카오뱅크','토스뱅크','신한','국민','KB','하나','우리','농협','NH','SC','씨티','IBK','기업',
    '새마을','신협','우체국','수협','부산','대구','광주','전북','경남','제주','웰컴','OK저축','SBI',
    '토스증권','삼성증권','신한투자','미래에셋','한국투자','KB증권','NH투자','키움',
    '카카오페이','토스페이','네이버페이','페이코','삼성페이',
    '업비트','빗썸','코인원','코빗','바이낸스',
  ];
  for (const b of builtins) set.add(b);
  return [...set];
}

// 거래 설명(적요)이 내 계좌 간 이체로 보이는지 판정.
function isLikelyTransfer(desc) {
  const s = String(desc || '').trim();
  if (!s) return false;
  // 증권·거래소 키워드가 있으면 '이체' 단어 없어도 이체로 판정 (예: "토스증권홍길동").
  if (isBrokerageTransfer(s)) return true;
  // 일반 은행 이체는 "이체/송금/transfer" 단어 + 내 계좌 키워드 모두 필요.
  if (!/이체|송금|transfer/i.test(s)) return false;
  const keywords = myTransferKeywords();
  for (const k of keywords) {
    if (s.includes(k)) return true;
  }
  return false;
}

// 증권사/암호화폐 거래소로 들어가는 이체 판정 (→ 카테고리를 'cash' 로 분류).
const BROKERAGE_KEYWORDS = [
  '토스증권','삼성증권','신한투자','미래에셋','한국투자','KB증권','NH투자','키움증권','한투',
  '업비트','빗썸','코인원','코빗','바이낸스','코인베이스','크라켄','OKX','바이비트',
];
function isBrokerageTransfer(desc) {
  const s = String(desc || '');
  for (const k of BROKERAGE_KEYWORDS) {
    if (s.includes(k)) return true;
  }
  return false;
}

// 짧은 해시 (djb2 변형) — 서버 id 정규식에 맞는 영숫자만 생성
function shortHash(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = (h * 33) ^ s.charCodeAt(i);
  return (h >>> 0).toString(36).slice(0, 10);
}

// ---------- 자산 카드 선택 액션 바 (PDF로 잔고 갱신) ----------
// 사용자가 카드를 클릭하면 편집 폼이 열리는 동시에 상단 액션 바가 나타나고,
// "PDF로 잔고 갱신" 버튼으로 같은 기관·유형의 PDF를 올려 holdings/cashKRW 만 갈아끼울 수 있다.

function showAssetActionBar(account) {
  const bar = document.getElementById('asset-action-bar');
  if (!bar) return;
  const accountEl = document.getElementById('aab-account');
  const replaceBtn = document.getElementById('aab-replace-pdf');
  const typeLabel = TYPE_LABEL[account.type] || account.type;
  const instLabel = account.institution ? `${account.institution} · ` : '';
  if (accountEl) accountEl.textContent = `${typeLabel} · ${instLabel}${account.label}`;
  // PDF 갱신은 brokerage 타입(잔고증명서·주식잔고)에만 의미. 외 유형은 버튼 비활성.
  if (replaceBtn) {
    const supported = account.type === 'brokerage';
    replaceBtn.disabled = !supported;
    replaceBtn.title = supported
      ? '같은 기관·유형의 PDF 잔고증명서를 올리면 현재 보유 종목/예수금을 갈아끼웁니다.'
      : 'PDF 갱신은 증권 계좌(잔고증명서·주식잔고)에서만 지원합니다.';
  }
  bar.classList.remove('hidden');
}

function hideAssetActionBar() {
  const bar = document.getElementById('asset-action-bar');
  if (bar) bar.classList.add('hidden');
  const fileInput = document.getElementById('aab-pdf-file');
  if (fileInput) fileInput.value = '';
}

function setupAssetActionBar() {
  const replaceBtn = document.getElementById('aab-replace-pdf');
  const cancelBtn = document.getElementById('aab-cancel');
  const fileInput = document.getElementById('aab-pdf-file');
  if (!replaceBtn || !cancelBtn || !fileInput) return;

  replaceBtn.addEventListener('click', () => {
    if (replaceBtn.disabled) return;
    fileInput.value = ''; // 같은 파일 재선택 허용
    fileInput.click();
  });

  cancelBtn.addEventListener('click', () => {
    // 편집 폼의 취소 버튼(#acc-cancel) 과 같은 경로 — editingAccountId 해제 + 폼 리셋.
    const formCancel = document.getElementById('acc-cancel');
    if (formCancel && state.editingAccountId && !formCancel.hidden) formCancel.click();
    else hideAssetActionBar();
  });

  fileInput.addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const id = state.editingAccountId;
    if (!id) { alert('먼저 갱신할 계좌를 선택하세요.'); return; }
    await replaceAccountFromPdf(id, file);
    fileInput.value = '';
  });
}

// 선택된 계좌의 holdings/cashKRW 를 PDF 파싱 결과로 교체.
// 매칭 규칙: PDF 에서 추출된 계좌 중 institution 이 동일하고 (type 도 brokerage 인) 것 우선.
async function replaceAccountFromPdf(accountId, file) {
  const existing = state.accounts.find(x => x.id === accountId);
  if (!existing) { alert('대상 계좌를 찾을 수 없습니다.'); return; }
  if (existing.type !== 'brokerage') {
    alert('PDF 갱신은 증권 계좌(잔고증명서·주식잔고)에만 지원됩니다.');
    return;
  }

  const replaceBtn = document.getElementById('aab-replace-pdf');
  const prevText = replaceBtn?.textContent;
  if (replaceBtn) { replaceBtn.disabled = true; replaceBtn.textContent = '파싱 중…'; }

  try {
    const buf = await file.arrayBuffer();
    const r = await fetch('/api/import-pdf', {
      method: 'POST',
      headers: { 'Content-Type': 'application/pdf' },
      body: buf,
    });
    const j = await r.json().catch(() => ({}));
    if (!j.ok) throw new Error(j.error || 'PDF 파싱 실패');

    const parsed = Array.isArray(j.accounts) ? j.accounts : [];
    if (!parsed.length) throw new Error('PDF 에서 계좌 정보를 추출하지 못했습니다.');

    // 1순위: institution + (계좌번호 일부 일치) 매칭. 2순위: institution 동일.
    const sameInst = parsed.filter(a => a.institution && existing.institution
      && a.institution.trim() === existing.institution.trim());
    if (!sameInst.length) {
      throw new Error(
        `PDF 기관이 다릅니다. PDF: "${parsed.map(a => a.institution).filter(Boolean).join(', ') || '미상'}" / 선택된 계좌: "${existing.institution || '미상'}". 같은 기관 PDF 를 올려주세요.`
      );
    }
    // brokerage 끼리만
    const sameKind = sameInst.filter(a => a.type === 'brokerage');
    if (!sameKind.length) throw new Error('PDF 의 계좌 유형이 증권 계좌가 아닙니다.');

    // 가장 비슷한 1건 선택 — accountNo 텍스트가 라벨에 포함되면 우선.
    const target = sameKind.find(a => {
      const newNo = String(a.label || '').match(/\d{3}-\d{2}-\d{6}/)?.[0];
      const oldNo = String(existing.label || '').match(/\d{3}-\d{2}-\d{6}/)?.[0];
      return newNo && oldNo && newNo === oldNo;
    }) || sameKind[0];

    // 사용자 확인 — 종목 수가 크게 줄어드는 경우 등 실수 방지.
    const oldN = Array.isArray(existing.holdings) ? existing.holdings.length : 0;
    const newN = Array.isArray(target.holdings) ? target.holdings.length : 0;
    const oldCash = existing.cashKRW || 0;
    const newCash = target.cashKRW || 0;
    const ok = confirm(
      `다음 PDF 내용으로 "${existing.label}" 계좌의 보유 종목/예수금을 갈아끼웁니다.\n\n`
      + `종목 수: ${oldN} → ${newN}\n`
      + `예수금: ₩${oldCash.toLocaleString('ko-KR')} → ₩${newCash.toLocaleString('ko-KR')}\n\n`
      + `진행할까요?`
    );
    if (!ok) return;

    // 기존 id/dedupeKey/label/institution 은 유지하고 holdings·cashKRW·manualUpdatedAt 만 교체.
    const updated = {
      ...existing,
      holdings: target.holdings || [],
      manualUpdatedAt: target.manualUpdatedAt || todayKST(),
      source: existing.source || target.source,
    };
    if (target.cashKRW != null) updated.cashKRW = target.cashKRW;
    else updated.cashKRW = null;  // null = 삭제 신호 (localAccountsOp 참고). delete 는 병합에서 무시된다
    if (target.accountKind && target.accountKind !== '일반') updated.accountKind = target.accountKind;

    const resp = await apiPost(API.accounts, { op: 'update', account: updated });
    state.accounts = resp.accounts || [];
    await refreshQuotes();
    await autoSnapshot();
    renderAll();
    alert(`✅ "${existing.label}" 갱신 완료 — 종목 ${newN}건${newCash ? ` · 예수금 ₩${newCash.toLocaleString('ko-KR')}` : ''}`);
  } catch (ex) {
    alert('갱신 실패: ' + (ex.message || ex));
  } finally {
    if (replaceBtn) { replaceBtn.disabled = false; replaceBtn.textContent = prevText || '📄 PDF로 잔고 갱신'; }
  }
}

// ---------- 증권사 API 연동 (토스증권 · 한국투자증권) ----------
// 앱키/시크릿은 이 브라우저 localStorage(seed:brokerLinks)에만 저장한다.
// 보안상 LS_KEYS 에는 넣지 않으므로 텔레그램 기기 동기화 백업에도 포함되지 않는다
// (시크릿은 이 기기를 절대 떠나지 않고, 동기화 시에만 서버 프록시로 1회성 전송).
const BROKER_LINKS_KEY = 'seed:brokerLinks';

function loadBrokerLinks() {
  try { const a = JSON.parse(localStorage.getItem(BROKER_LINKS_KEY) || '[]'); return Array.isArray(a) ? a : []; }
  catch { return []; }
}
function saveBrokerLinks(list) {
  try { localStorage.setItem(BROKER_LINKS_KEY, JSON.stringify(list)); }
  catch (e) { alert('연동 정보 저장 실패: ' + (e.message || e)); }
}
function brokerNowKST() {
  return new Date().toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}
function brokerLinkKey(l) {
  return `${l.broker}:${l.env || 'real'}:${String(l.accountNo || '').replace(/\D/g, '')}:${l.appKey}`;
}

const BROKER_META = {
  toss: {
    label: '토스증권', needsAccount: false, needsEnv: false,
    appkeyLabel: 'Client ID (App Key)', secretLabel: 'Client Secret (App Secret)',
    guide: '토스증권 Open API(developers.tossinvest.com)에서 앱 등록 후 Client ID/Secret 발급 → 계좌·보유종목·예수금이 자동 조회됩니다. 토스증권 계좌 보유자만 사용 가능. ⚠ 실전 연동은 토스 "허용 IP 관리"에 아래 서버 IP 등록이 필수입니다.',
  },
  kis: {
    label: '한국투자증권', needsAccount: true, needsEnv: true,
    appkeyLabel: 'App Key', secretLabel: 'App Secret',
    guide: 'apiportal.koreainvestment.com → KIS Developers 신청·계좌 인증 후 App Key/Secret 발급. 계좌번호는 12345678-01 형식(숫자 10자리). 모의투자는 별도 키·신청이 필요합니다.',
  },
};

// 재동기화 결과로 기존 계좌를 갱신할 값. 조회에 실패한 구분(a.failed: stock_kr·stock_us·cash)은
// "없다"가 아니라 "모른다"이므로 기존 값을 그대로 둔다.
function brokerAccountUpdate(existing, a) {
  const failed = a.failed || [];
  const kept = (existing.holdings || []).filter((h) => failed.includes(h.assetType));
  const upd = {
    ...existing,
    holdings: [...(a.holdings || []).filter((h) => !failed.includes(h.assetType)), ...kept],
    manualUpdatedAt: a.manualUpdatedAt,
    source: a.source || existing.source,
  };
  // PDF 갱신과 동일: 새 결과에 예수금이 없으면 null(삭제 신호)로 옛 예수금을 지운다(과대표시 방지).
  if (a.cashKRW != null) upd.cashKRW = a.cashKRW;
  else if (!failed.includes('cash')) upd.cashKRW = null;
  return upd;
}

// 증권사 API 로 받아온 계좌를 store 에 병합.
// dedupeKey 로 기존 항목이 있으면 holdings/cashKRW 만 갱신(재동기화), 없으면 새 계좌로 생성.
async function mergeBrokerAccounts(accounts) {
  let created = 0, updated = 0, holdings = 0;
  const cur = (await apiGet(API.accounts)).accounts || [];
  for (const a of accounts) {
    holdings += Array.isArray(a.holdings) ? a.holdings.length : 0;
    const existing = cur.find(x => (a.dedupeKey && x.dedupeKey === a.dedupeKey) || x.id === a.id);
    if (existing) {
      const upd = brokerAccountUpdate(existing, a);
      await apiPost(API.accounts, { op: 'update', account: upd });
      updated++;
    } else {
      const { failed, ...account } = a;   // failed 는 이번 조회 결과일 뿐 저장할 값이 아니다
      await apiPost(API.accounts, { op: 'create', account });
      created++;
    }
  }
  const resp = await apiGet(API.accounts);
  state.accounts = resp.accounts || [];
  return { created, updated, holdings };
}

function setupBrokerLink() {
  const openBtn = document.getElementById('broker-link-open');
  const modal = document.getElementById('broker-modal');
  if (!openBtn || !modal) return;
  const closeBtn = document.getElementById('broker-close');
  const kindSel = document.getElementById('broker-kind');
  const envField = document.getElementById('broker-env-field');
  const envSel = document.getElementById('broker-env');
  const acctField = document.getElementById('broker-account-field');
  const appkeyEl = document.getElementById('broker-appkey');
  const appkeyLabel = document.getElementById('broker-appkey-label');
  const secretEl = document.getElementById('broker-appsecret');
  const secretLabel = document.getElementById('broker-appsecret-label');
  const acctEl = document.getElementById('broker-account');
  const errEl = document.getElementById('broker-err');
  const guideEl = document.getElementById('broker-guide');
  const ipNoteEl = document.getElementById('broker-ip-note');
  const saveBtn = document.getElementById('broker-save');
  const syncBtn = document.getElementById('broker-sync-now');
  const listEl = document.getElementById('broker-links');

  const setErr = (m) => { if (errEl) errEl.textContent = m || ''; };

  // 서버가 토스로 나갈 때의 공인 IP — 토스 "허용 IP 관리" 등록 안내용. 1회 조회 후 캐시.
  let egressIpCache = null;
  let egressDynamicMsg = '';   // 서버가 고정 IP 가 없다고 답했을 때(Vercel) 그 안내문
  async function loadEgressIp() {
    if (egressIpCache) return egressIpCache;
    try {
      const r = await fetch('/api/broker-egress-ip').then(x => x.json()).catch(() => null);
      if (r && r.ok && r.ip) { egressIpCache = r.ip; return r.ip; }
      if (r && r.dynamic && r.error) egressDynamicMsg = String(r.error);
    } catch { /* noop */ }
    return null;
  }
  async function refreshIpNote() {
    if (!ipNoteEl) return;
    if (kindSel.value !== 'toss') { ipNoteEl.classList.add('hidden'); return; }
    ipNoteEl.classList.remove('hidden');
    ipNoteEl.innerHTML = '토스 실전 연동은 <b>허용 IP 등록</b>이 필수예요. 서버 IP 확인 중…';
    const ip = await loadEgressIp();
    if (ip) {
      ipNoteEl.innerHTML = `이 서버가 토스에 접속하는 IP: <code>${esc(ip)}</code><br>` +
        `토스증권 앱/WTS <b>설정 › Open API › 허용 IP 관리</b>에 이 IP를 등록해야 실전 연동이 됩니다.` +
        `<br><span class="muted small">Render 배포 시 Render 대시보드의 Outbound IP 목록도 함께 등록하세요.</span>`;
    } else if (egressDynamicMsg) {
      ipNoteEl.innerHTML = `토스 실전 연동은 <b>허용 IP 등록</b>이 필수예요. ${esc(egressDynamicMsg)}`;
    } else {
      ipNoteEl.innerHTML = '토스 실전 연동은 <b>허용 IP 등록</b>이 필수예요. 서버 IP는 호스팅 대시보드(Render 등)의 <b>Outbound IP</b> 목록을 확인해 토스 허용 IP 관리에 등록하세요.';
    }
  }

  function applyKind() {
    const meta = BROKER_META[kindSel.value] || BROKER_META.toss;
    // hidden 속성 대신 .hidden 클래스(display:none !important) 사용 —
    // .field{display:flex} 저자 스타일이 UA 의 [hidden]{display:none} 을 덮어쓰기 때문.
    if (envField) envField.classList.toggle('hidden', !meta.needsEnv);
    if (acctField) acctField.classList.toggle('hidden', !meta.needsAccount);
    if (appkeyLabel) appkeyLabel.textContent = meta.appkeyLabel;
    if (secretLabel) secretLabel.textContent = meta.secretLabel;
    if (guideEl) guideEl.textContent = meta.guide;
    refreshIpNote(); // 토스면 서버 IP 안내 표시, 그 외엔 숨김 (fire-and-forget)
  }

  function formToLink() {
    const meta = BROKER_META[kindSel.value] || BROKER_META.toss;
    return {
      broker: kindSel.value,
      env: meta.needsEnv ? envSel.value : 'real',
      appKey: appkeyEl.value.trim(),
      appSecret: secretEl.value.trim(),
      accountNo: meta.needsAccount ? acctEl.value.trim() : '',
      lastSyncAt: '',
    };
  }
  function validate(link) {
    const meta = BROKER_META[link.broker];
    if (!link.appKey || !link.appSecret) return 'App Key / App Secret 을 입력하세요.';
    if (meta.needsAccount && String(link.accountNo).replace(/\D/g, '').length < 10)
      return '계좌번호를 숫자 10자리로 입력하세요 (예: 12345678-01).';
    return '';
  }
  function upsertLink(link, keepLastSync) {
    const links = loadBrokerLinks();
    const key = brokerLinkKey(link);
    const idx = links.findIndex(x => brokerLinkKey(x) === key);
    if (idx >= 0) links[idx] = { ...links[idx], ...link, lastSyncAt: keepLastSync ? links[idx].lastSyncAt : link.lastSyncAt };
    else links.push(link);
    saveBrokerLinks(links);
  }
  function clearForm() { appkeyEl.value = ''; secretEl.value = ''; acctEl.value = ''; }

  async function runSync(link, btnEl) {
    setErr('');
    const prev = btnEl ? btnEl.textContent : '';
    if (btnEl) { btnEl.disabled = true; btnEl.textContent = '동기화 중…'; }
    try {
      const r = await fetch('/api/broker-sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          broker: link.broker, appKey: link.appKey, appSecret: link.appSecret,
          accountNo: link.accountNo || '', env: link.env || 'real',
        }),
      });
      const j = await r.json().catch(() => ({}));
      if (!j.ok) { const e = new Error(j.error || `동기화 실패 (HTTP ${r.status})`); e.hint = j.hint; throw e; }
      const accounts = Array.isArray(j.accounts) ? j.accounts : [];
      if (!accounts.length) throw new Error('조회된 계좌가 없습니다.');

      const merged = await mergeBrokerAccounts(accounts);

      // 마지막 동기화 시각 기록
      const links = loadBrokerLinks();
      const idx = links.findIndex(x => brokerLinkKey(x) === brokerLinkKey(link));
      if (idx >= 0) { links[idx].lastSyncAt = brokerNowKST(); saveBrokerLinks(links); }

      await refreshQuotes();
      await autoSnapshot();
      renderAll();
      renderList();
      const warnMsg = ((j.warnings && j.warnings.length) ? `\n\n⚠ ${j.warnings.join('\n')}` : '')
        + (accounts.some((a) => a.failed?.length) ? '\n조회하지 못한 항목은 기존 값을 그대로 두었습니다.' : '');
      alert(`✅ ${BROKER_META[link.broker]?.label || link.broker} 동기화 완료 — 계좌 ${merged.created + merged.updated}건 · 종목 ${merged.holdings}건${warnMsg}`);
    } catch (ex) {
      if (ex.hint === 'ip_not_allowed') {
        const ip = await loadEgressIp();
        if (!ip && egressDynamicMsg) setErr(`동기화 실패: 토스가 서버 IP를 차단했습니다(403). ${egressDynamicMsg}`);
        else setErr(`동기화 실패: 토스가 서버 IP를 차단했습니다(403). 서버 IP ${ip ? `(${ip}) ` : ''}를 토스증권 설정 › Open API › 허용 IP 관리에 등록한 뒤 다시 시도하세요.`);
        refreshIpNote();
      } else if (ex.hint === 'auth') {
        setErr('동기화 실패: ' + (ex.message || ex) + ' — Client ID/Secret을 확인하거나 재발급하세요.');
      } else {
        setErr('동기화 실패: ' + (ex.message || ex));
      }
    } finally {
      if (btnEl) { btnEl.disabled = false; btnEl.textContent = prev || '동기화'; }
    }
  }

  function renderList() {
    const links = loadBrokerLinks();
    if (!links.length) { listEl.innerHTML = ''; return; }
    listEl.innerHTML = '<div class="broker-links-title">저장된 연동 (이 브라우저에만 보관)</div>' + links.map((l, i) => {
      const meta = BROKER_META[l.broker] || {};
      const bits = [meta.label || l.broker];
      if (l.env === 'demo') bits.push('모의');
      if (l.accountNo) bits.push(l.accountNo); // esc 는 아래 join 전체에 1회만 적용(이중 이스케이프 방지)
      const last = l.lastSyncAt ? `최근 동기화 ${esc(l.lastSyncAt)}` : '아직 동기화 안 함';
      return `<div class="broker-link-row">
        <div class="broker-link-info"><b>${esc(bits.join(' · '))}</b><span>${last}</span></div>
        <div class="broker-link-btns">
          <button type="button" class="btn-ghost btn-xs" data-act="sync" data-i="${i}">동기화</button>
          <button type="button" class="btn-ghost btn-xs" data-act="del" data-i="${i}">삭제</button>
        </div>
      </div>`;
    }).join('');
    listEl.querySelectorAll('button[data-act]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const links = loadBrokerLinks();
        const l = links[Number(btn.dataset.i)];
        if (!l) return;
        if (btn.dataset.act === 'del') {
          if (!confirm('이 연동 정보를 이 브라우저에서 삭제할까요?\n(증권사 계좌와 이미 불러온 자산 카드는 그대로 유지됩니다)')) return;
          links.splice(Number(btn.dataset.i), 1); saveBrokerLinks(links); renderList(); return;
        }
        if (btn.dataset.act === 'sync') await runSync(l, btn);
      });
    });
  }

  saveBtn.addEventListener('click', () => {
    setErr('');
    const link = formToLink();
    const v = validate(link); if (v) { setErr(v); return; }
    upsertLink(link, true);
    clearForm();
    renderList();
    setErr('저장했습니다. 아래 목록에서 "동기화" 를 눌러 자산을 불러오세요.');
  });

  syncBtn.addEventListener('click', async () => {
    setErr('');
    const link = formToLink();
    const v = validate(link); if (v) { setErr(v); return; }
    upsertLink(link, true);
    clearForm();
    renderList();
    await runSync(link, syncBtn);
  });

  kindSel.addEventListener('change', () => { applyKind(); setErr(''); });
  openBtn.addEventListener('click', () => { applyKind(); renderList(); setErr(''); modal.classList.remove('hidden'); });
  closeBtn.addEventListener('click', () => modal.classList.add('hidden'));
  modal.addEventListener('click', (e) => { if (e.target === modal) modal.classList.add('hidden'); });
}

// ---------- 자산 CSV/XLS/PDF 가져오기 ----------
const assetState = {
  rows: [],
  headers: [],
  dataStart: 1,
  mapping: null,     // kind 별 필드맵
  preset: null,
  presetKey: '',
  fileName: '',
  pdfAccounts: null, // PDF 모드 시 서버가 파싱해 돌려준 계좌 배열
  pdfMeta: null,
};

function setupAssetImport() {
  const openBtn = document.getElementById('asset-import-open');
  const modal = document.getElementById('asset-modal');
  const closeBtn = document.getElementById('asset-close');
  const presetSel = document.getElementById('asset-preset');
  const fileInput = document.getElementById('asset-file');
  const passwordInput = document.getElementById('asset-password');
  const importBtn = document.getElementById('asset-import');
  const stage1 = document.getElementById('asset-stage-file');
  const stage2 = document.getElementById('asset-stage-preview');
  const err = document.getElementById('asset-err');

  // 프리셋 드롭다운 주입 — 4개 그룹
  const groups = [
    ['국내 주식 (증권사)', 'stocks_kr'],
    ['해외 주식 (증권사)', 'stocks_us'],
    ['암호화폐 (거래소)',  'crypto'],
    ['은행 계좌 잔액',      'bank'],
  ];
  presetSel.innerHTML = [
    '<option value="">기관을 선택하세요</option>',
    ...groups.map(([title, kind]) => {
      const opts = Object.entries(ASSET_PRESETS)
        .filter(([, v]) => v.kind === kind)
        .map(([k, v]) => `<option value="${k}">${v.label}</option>`)
        .join('');
      return `<optgroup label="${title}">${opts}</optgroup>`;
    }),
  ].join('');

  const resetModal = () => {
    assetState.rows = [];
    assetState.headers = [];
    assetState.mapping = null;
    assetState.preset = null;
    assetState.presetKey = '';
    assetState.fileName = '';
    assetState.pdfAccounts = null;
    assetState.pdfMeta = null;
    fileInput.value = '';
    presetSel.value = '';
    if (passwordInput) passwordInput.value = '';
    stage1.classList.remove('hidden');
    stage2.classList.add('hidden');
    err.textContent = '';
  };

  openBtn.addEventListener('click', () => { resetModal(); modal.classList.remove('hidden'); });
  closeBtn.addEventListener('click', () => modal.classList.add('hidden'));
  modal.addEventListener('click', (e) => { if (e.target === modal) modal.classList.add('hidden'); });

  // 시트 파일 파싱 (비밀번호 지원). 성공 시 true.
  const doParseAsset = async (file, preset) => {
    const password = passwordInput?.value || '';
    try {
      const rows = await readSheetFile(file, preset.encoding, password);
      if (rows.length < 2) throw new Error('빈 시트 또는 데이터 부족');
      return rows;
    } catch (ex) {
      err.textContent = ex.message;
      if (ex.needsPassword && passwordInput) passwordInput.focus();
      else fileInput.value = '';
      return null;
    }
  };

  fileInput.addEventListener('change', async (e) => {
    err.textContent = '';
    const file = e.target.files[0];
    if (!file) return;
    const isPdf = /\.pdf$/i.test(file.name) || file.type === 'application/pdf';

    // PDF: 서버가 포맷 자동 감지·파싱. 기관 선택 불필요.
    if (isPdf) {
      try {
        await loadPdfImport(file, passwordInput?.value || '');
        stage1.classList.add('hidden');
        stage2.classList.remove('hidden');
      } catch (ex) {
        err.textContent = ex.message;
        if (ex.needsPassword && passwordInput) passwordInput.focus();
        else fileInput.value = '';
      }
      return;
    }

    const presetKey = presetSel.value;
    if (!presetKey) { err.textContent = '먼저 기관을 선택하세요 (PDF 는 선택 불필요).'; fileInput.value = ''; return; }
    const preset = ASSET_PRESETS[presetKey];
    try {
      const rows = await doParseAsset(file, preset);
      if (!rows) return;

      // 헤더 자동 탐지 — kind 힌트 기준 최고점 행
      const hintKind = preset.kind === 'stocks_kr' || preset.kind === 'stocks_us' ? 'stocks' : preset.kind;
      const fields = Object.keys(ASSET_HEADER_HINTS[hintKind] || {});
      let bestRow = 0, bestScore = -1;
      for (let i = 0; i < Math.min(rows.length, 20); i++) {
        let s = 0;
        for (const cell of rows[i]) {
          for (const f of fields) s += scoreAssetHeader(cell, hintKind, f);
        }
        if (s > bestScore) { bestScore = s; bestRow = i; }
      }
      assetState.rows = rows;
      assetState.headers = rows[bestRow];
      assetState.dataStart = bestRow + 1;
      assetState.mapping = autoMapAssetColumns(assetState.headers, preset.kind);
      assetState.preset = preset;
      assetState.presetKey = presetKey;
      assetState.fileName = file.name;

      renderAssetPreview();
      stage1.classList.add('hidden');
      stage2.classList.remove('hidden');
    } catch (ex) {
      err.textContent = '파일을 읽는 중 오류: ' + ex.message;
      fileInput.value = '';
    }
  });

  // 비밀번호 입력/수정 시 자동 재시도 (파일이 이미 선택된 경우).
  if (passwordInput) {
    // 글자마다가 아니라 다 쓴 뒤(Enter·포커스 이동)에만 — 시도마다 PDF 전체를 다시 올린다.
    passwordInput.addEventListener('change', async () => {
      const file = fileInput.files[0];
      if (!file) return;
      err.textContent = '';
      const isPdf = /\.pdf$/i.test(file.name) || file.type === 'application/pdf';
      if (isPdf) {
        try {
          await loadPdfImport(file, passwordInput.value || '');
          stage1.classList.add('hidden');
          stage2.classList.remove('hidden');
        } catch (ex) {
          err.textContent = ex.message;
        }
        return;
      }
      const presetKey = presetSel.value;
      if (!presetKey) return;
      const preset = ASSET_PRESETS[presetKey];
      // 파일 change 이벤트와 동일 경로를 타도록 input change 한번 발화시키는 대신 직접 호출.
      fileInput.dispatchEvent(new Event('change'));
    });
  }

  stage2.addEventListener('change', (e) => {
    const sel = e.target.closest('[data-amap]');
    if (!sel) return;
    const field = sel.getAttribute('data-amap');
    const idx = Number(sel.value);
    assetState.mapping[field] = isFinite(idx) ? idx : -1;
    renderAssetPreview();
  });

  importBtn.addEventListener('click', async () => {
    const countEl = document.getElementById('asset-count');
    try {
      const accounts = assetState.pdfAccounts
        ? assetState.pdfAccounts
        : buildAccountsFromCsv();
      if (!accounts.length) throw new Error('불러올 계좌가 없습니다.');
      importBtn.disabled = true;
      importBtn.textContent = '불러오는 중…';
      const r = await apiPost(API.accounts, { op: 'bulk_create', accounts });
      state.accounts = r.accounts || [];
      modal.classList.add('hidden');
      alert(`${r.added}건 추가 · ${r.skipped}건 중복 스킵.`);
      renderAssets();
      renderTotals();
      renderDashboard();
      refreshQuotes();
    } catch (ex) {
      if (countEl) countEl.innerHTML = `<span style="color:var(--cinnabar)">오류: ${esc(ex.message)}</span>`;
    } finally {
      importBtn.disabled = false;
      importBtn.textContent = '이 내용으로 불러오기';
    }
  });
}

// PDF 를 서버로 업로드해 파싱. password 가 필요한 PDF 면 헤더로 전달.
// 성공 시 assetState.pdfAccounts 채우고 미리보기 렌더.
async function loadPdfImport(file, password) {
  const buf = await file.arrayBuffer();
  const headers = { 'Content-Type': 'application/pdf' };
  if (password) headers['X-Pdf-Password'] = password;
  const r = await fetch('/api/import-pdf', {
    method: 'POST',
    headers,
    body: buf,
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) {
    const msg = j.error || 'PDF 파싱 실패';
    const err = new Error(msg);
    if (j.hint === 'password_required' || /password|비밀번호/i.test(msg)) err.needsPassword = true;
    throw err;
  }
  assetState.pdfAccounts = j.accounts || [];
  assetState.pdfMeta = { format: j.format, meta: j.meta || {}, warnings: j.warnings || [] };
  assetState.fileName = file.name;
  renderPdfPreview();
}

function renderPdfPreview() {
  const accs = assetState.pdfAccounts || [];
  const meta = assetState.pdfMeta || {};
  const mapBox = document.getElementById('asset-mapping');
  const table = document.getElementById('asset-preview');
  const countEl = document.getElementById('asset-count');

  const fmtLabel = {
    toss_balance_cert: '토스증권 잔고증명서',
    shinhan_stock_balance: '신한투자증권 주식잔고',
    shinhan_financial_product: '신한투자증권 금융상품',
  }[meta.format] || meta.format || 'PDF';

  const metaBits = [];
  if (meta.meta?.accountNo)  metaBits.push(`계좌 ${esc(meta.meta.accountNo)}`);
  if (meta.meta?.baseDate)   metaBits.push(`기준일 ${esc(meta.meta.baseDate)}`);
  if (meta.meta?.fxRate)     metaBits.push(`환율 $1 = ₩${meta.meta.fxRate.toLocaleString('ko-KR')}`);
  if (meta.meta?.cashKRW)    metaBits.push(`현금 ₩${meta.meta.cashKRW.toLocaleString('ko-KR')}`);

  mapBox.innerHTML = `
    <div style="padding:8px 0">
      <strong>${esc(fmtLabel)}</strong>
      <span style="color:var(--muted);margin-left:8px">${metaBits.join(' · ')}</span>
      ${(meta.warnings || []).length ? `<div style="color:var(--cinnabar);margin-top:4px">⚠ ${meta.warnings.map(esc).join(' · ')}</div>` : ''}
    </div>
  `;

  // 각 계좌의 보유종목을 하나의 테이블로 펼쳐 보여줌.
  const rows = [];
  for (const a of accs) {
    if (a.cashKRW) {
      rows.push(`<tr><td>${esc(a.label)}</td><td>현금</td><td>—</td><td>—</td><td>₩${a.cashKRW.toLocaleString('ko-KR')}</td></tr>`);
    }
    for (const h of a.holdings || []) {
      const q = Number(h.quantity).toLocaleString('ko-KR', { maximumFractionDigits: 8 });
      rows.push(`<tr><td>${esc(a.label)}</td><td>${esc(h.assetType)}</td><td>${esc(h.ticker)}</td><td>${esc(h.label || '')}</td><td>${q}</td></tr>`);
    }
    if (a.amountKRW) {
      rows.push(`<tr><td>${esc(a.label)}</td><td>${esc(a.type)}</td><td>—</td><td>—</td><td>₩${a.amountKRW.toLocaleString('ko-KR')}</td></tr>`);
    }
  }
  table.innerHTML = `
    <thead><tr>
      <th>계좌</th><th>자산유형</th><th>티커</th><th>이름</th><th>수량/금액</th>
    </tr></thead>
    <tbody>${rows.join('') || '<tr><td colspan="5" style="color:var(--muted)">보유 종목이 없습니다.</td></tr>'}</tbody>
  `;

  const totalHoldings = accs.reduce((s, a) => s + (a.holdings?.length || 0), 0);
  countEl.textContent = `${accs.length}개 계좌 · ${totalHoldings}개 종목 준비 · ${esc(assetState.fileName || '')}`;
}

function renderAssetPreview() {
  const headers = assetState.headers;
  const dataRows = assetState.rows.slice(assetState.dataStart, assetState.dataStart + 10);
  const m = assetState.mapping;
  const kind = assetState.preset.kind;

  // kind 별 필드 라벨
  const fieldLabels = {
    stocks_kr: { ticker:'종목코드', name:'종목명', quantity:'수량', avgCost:'평균단가' },
    stocks_us: { ticker:'티커', name:'종목명', quantity:'수량', avgCost:'평균단가(USD)' },
    crypto:    { ticker:'코인심볼', quantity:'보유수량', avgCost:'매수평균가' },
    bank:      { label:'상품/계좌명', balance:'잔액', rate:'금리(%)', maturity:'만기일', product:'상품종류' },
  };
  const labels = fieldLabels[kind] || {};
  const fields = Object.keys(labels);

  const options = ['<option value="-1">— 없음 —</option>']
    .concat(headers.map((h, i) => `<option value="${i}">${i + 1}. ${esc(String(h || '').slice(0, 30))}</option>`));

  const mapBox = document.getElementById('asset-mapping');
  mapBox.innerHTML = fields.map((f) => `
    <div class="cmap">
      <label>${labels[f]}</label>
      <select data-amap="${f}">${options.map(o => o.replace(`value="${m[f]}"`, `value="${m[f]}" selected`)).join('')}</select>
    </div>
  `).join('');

  const tagMap = {
    ticker:'ct-desc', name:'ct-desc', quantity:'ct-amt', avgCost:'ct-amt',
    label:'ct-desc', balance:'ct-amt', rate:'ct-date', maturity:'ct-date', product:'ct-out',
  };
  const table = document.getElementById('asset-preview');
  const hdrRow = headers.map((h, i) => {
    const tags = [];
    for (const f of fields) {
      if (i === m[f]) tags.push(`<span class="ctag ${tagMap[f] || 'ct-desc'}">${labels[f]}</span>`);
    }
    return `<th>${esc(String(h || ''))}${tags.join(' ')}</th>`;
  }).join('');
  const bodyRows = dataRows.map(r =>
    '<tr>' + headers.map((_, i) => `<td>${esc(String(r[i] ?? '').slice(0, 60))}</td>`).join('') + '</tr>'
  ).join('');
  table.innerHTML = `<thead><tr>${hdrRow}</tr></thead><tbody>${bodyRows}</tbody>`;

  try {
    const preview = buildAccountsFromCsv();
    document.getElementById('asset-count').textContent =
      `${preview.length}건 준비 · 기관: ${assetState.preset.label}`;
  } catch (ex) {
    document.getElementById('asset-count').textContent = '매핑 확인 중: ' + ex.message;
  }
}

const ASSET_KIND_TO_TYPE = {
  stocks_kr: 'stock_kr',
  stocks_us: 'stock_us',
  crypto:    'crypto',
  bank:      'savings', // 상품 문자열로 deposit 승격 가능
};

function buildAccountsFromCsv() {
  const m = assetState.mapping;
  const preset = assetState.preset;
  if (!m || !preset) throw new Error('파일을 먼저 선택하세요.');

  const rawRows = assetState.rows.slice(assetState.dataStart);
  const out = [];
  const seenKeys = new Map();   // dedupeKey → 이 파일에서 먼저 나온 계좌

  // 같은 종목이 여러 줄이면(신용·현금 구분 등) 수량을 합치고 평단을 가중평균한다.
  const addToSeen = (key, qty, avg) => {
    const first = seenKeys.get(key);
    if (!first) return false;
    const total = first.quantity + qty;
    // 한쪽이라도 평단을 모르면 평균도 모른다 — 0(미입력)으로 둔다.
    first.avgCost = first.avgCost > 0 && avg > 0 ? (first.avgCost * first.quantity + avg * qty) / total : 0;
    first.quantity = total;
    return true;
  };

  if (preset.kind === 'stocks_kr' || preset.kind === 'stocks_us') {
    if (m.quantity < 0) throw new Error('수량 열을 선택해 주세요.');
    if (m.ticker < 0 && m.name < 0) throw new Error('종목코드 또는 종목명 열을 선택해 주세요.');
  } else if (preset.kind === 'crypto') {
    if (m.ticker < 0) throw new Error('코인심볼 열을 선택해 주세요.');
    if (m.quantity < 0) throw new Error('보유수량 열을 선택해 주세요.');
  } else if (preset.kind === 'bank') {
    if (m.label < 0) throw new Error('상품/계좌명 열을 선택해 주세요.');
    if (m.balance < 0) throw new Error('잔액 열을 선택해 주세요.');
  }

  for (let i = 0; i < rawRows.length; i++) {
    const r = rawRows[i];
    let acc = null;

    if (preset.kind === 'stocks_kr' || preset.kind === 'stocks_us') {
      let ticker = m.ticker >= 0 ? String(r[m.ticker] ?? '').trim() : '';
      const name = m.name >= 0 ? String(r[m.name] ?? '').trim() : '';
      const qty = parseAmountString(m.quantity >= 0 ? r[m.quantity] : '');
      const avg = parseAmountString(m.avgCost >= 0 ? r[m.avgCost] : '');

      if (preset.kind === 'stocks_kr') {
        // 6자리 숫자 코드 추출
        const rawPool = `${ticker} ${name}`;
        const hit = rawPool.match(/\b\d{6}\b/);
        ticker = hit ? hit[0] : ticker.replace(/\D/g, '');
        if (!/^\d{6}$/.test(ticker)) continue;
      } else {
        ticker = ticker.toUpperCase().replace(/[^A-Z.\-]/g, '');
        if (!ticker || ticker.length > 10) continue;
      }
      if (!isFinite(qty) || qty <= 0) continue;

      const type = ASSET_KIND_TO_TYPE[preset.kind];
      const label = (name || ticker).slice(0, 80);
      const dedupeKey = `asset:${type}:${ticker}:${preset.institution}`;
      if (addToSeen(dedupeKey, qty, avg)) continue;
      acc = {
        id: `acc-${type}-${shortHash(dedupeKey)}`,
        type, label, ticker,
        quantity: qty,
        avgCost: isFinite(avg) && avg > 0 ? avg : 0,
        institution: preset.institution,
        currency: preset.kind === 'stocks_us' ? 'USD' : 'KRW',
        source: assetState.presetKey,
        dedupeKey,
      };
    } else if (preset.kind === 'crypto') {
      let sym = String(r[m.ticker] ?? '').trim().toUpperCase();
      // KRW-BTC, BTC/KRW, BTC-USD 같은 표기 정규화
      sym = sym.replace(/^(KRW|USDT|USD)[-_/ ]+/, '').replace(/[-_/ ]+(KRW|USDT|USD)$/, '');
      sym = sym.replace(/[^A-Z0-9]/g, '');
      if (!sym || ['KRW','USD','USDT','TOTAL','합계','원화'].includes(sym)) continue;

      const qty = parseAmountString(r[m.quantity]);
      const avg = m.avgCost >= 0 ? parseAmountString(r[m.avgCost]) : NaN;
      if (!isFinite(qty) || qty <= 0) continue;

      const ticker = preset.currency === 'USD' ? `${sym}-USD` : `KRW-${sym}`;
      const dedupeKey = `asset:crypto:${ticker}:${preset.institution}`;
      if (addToSeen(dedupeKey, qty, avg)) continue;
      acc = {
        id: `acc-crypto-${shortHash(dedupeKey)}`,
        type: 'crypto',
        label: sym.slice(0, 20),
        ticker,
        quantity: qty,
        avgCost: isFinite(avg) && avg > 0 ? avg : 0,
        institution: preset.institution,
        currency: preset.currency,
        source: assetState.presetKey,
        dedupeKey,
      };
    } else if (preset.kind === 'bank') {
      const label = String(r[m.label] ?? '').trim();
      const bal = parseAmountString(r[m.balance]);
      if (!label || !isFinite(bal)) continue;

      const rate = m.rate >= 0 ? parseAmountString(r[m.rate]) : NaN;
      const mat = m.maturity >= 0 ? parseDateString(r[m.maturity]) : null;
      const prodText = m.product >= 0 ? String(r[m.product] ?? '') : '';
      const pool = `${prodText} ${label}`;

      let type = 'savings', product = '수시입출';
      const isLoan = /대출|loan/i.test(pool);   // '예금담보대출'이 예금으로 잡히지 않게 먼저 본다
      if (isLoan)                      { product = '대출'; }
      else if (/정기예금|예금/i.test(pool)) { type = 'deposit'; product = '예금'; }
      else if (/적금/i.test(pool))      { type = 'deposit'; product = '적금'; }
      else if (/파킹|세이프박스|모으기/i.test(pool)) { product = '파킹통장'; }
      else if (/CMA/i.test(pool))       { product = 'CMA'; }

      // 이름이 같은 다른 계좌가 있을 수 있다. 첫 줄의 키는 그대로 둬야 재가져오기가 중복되지 않는다.
      const baseKey = `asset:bank:${preset.institution}:${label}`;
      let dedupeKey = baseKey;
      for (let n = 2; seenKeys.has(dedupeKey); n++) dedupeKey = `${baseKey}:${n}`;
      acc = {
        id: `acc-${type}-${shortHash(dedupeKey)}`,
        type,
        label: label.slice(0, 80),
        amountKRW: isLoan ? -Math.abs(Math.round(bal)) : Math.round(bal),   // 대출은 빚이라 총자산에서 뺀다
        institution: preset.institution,
        product,
        source: assetState.presetKey,
        dedupeKey,
      };
      if (isFinite(rate) && rate > 0 && rate < 100) acc.interestRate = rate;
      if (mat) acc.maturityDate = mat;
    }

    if (acc) { out.push(acc); seenKeys.set(acc.dedupeKey, acc); }
  }
  return out;
}

// ---------- 폴링 스케줄 ----------
function schedulePolling() {
  const tick = async () => {
    // 백그라운드 탭에서는 시세를 받아도 볼 사람이 없다.
    // 예전에는 숨은 탭에서도 15초마다 요청 + 전체 렌더를 계속 돌렸다.
    if (document.hidden) return;
    await refreshQuotes();
    await maybeDailySnapshot();
  };
  tick();
  setInterval(tick, 15_000);
  // 탭으로 돌아오면 그동안 멈춰 있던 만큼 즉시 한 번 따라잡는다.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    tick();
    resumeStockRefresh();
  });
}

// ---------- 진입 ----------
// ============================================================================
// 기기 간 동기화 (Telegram 봇 기반)
// ----------------------------------------------------------------------------
// 1) 페어링: 사용자가 텔레그램에서 봇 시작 → 서버가 chatId 확인 → cred 발급 → localStorage
// 2) 백업: localStorage 전체 → POST /api/sync/push (Bearer cred) → 서버가 텔레그램 채팅에 JSON 핀
// 3) 복원: POST /api/sync/pull → 서버가 핀된 메시지 다운로드 → 클라가 localStorage 덮어쓰기
// ============================================================================

const SYNC_LS_CRED = 'seed:sync:cred';
const SYNC_LS_META = 'seed:sync:meta';   // { chatId, userName, lastPushAt, lastPushBytes }
const SYNC_DEBOUNCE_MS = 6000;

const syncState = {
  enabled: false,
  bot: null,
  pairCode: null,
  pairExpiresAt: 0,
  pairTimer: null,
  pairCheckTimer: null,
  confirmTimer: null,
  pushDebounce: null,
  pushing: false,
  pulling: false,
};

function syncReadCred() {
  try { return localStorage.getItem(SYNC_LS_CRED) || null; } catch { return null; }
}
function syncWriteCred(cred) {
  try { if (cred) localStorage.setItem(SYNC_LS_CRED, cred); else localStorage.removeItem(SYNC_LS_CRED); } catch {}
}
function syncReadMeta() {
  try { return JSON.parse(localStorage.getItem(SYNC_LS_META) || '{}'); } catch { return {}; }
}
function syncWriteMeta(m) {
  try { localStorage.setItem(SYNC_LS_META, JSON.stringify(m || {})); } catch {}
}

function snapshotForSync() {
  // 사용자별 데이터 전체 (localStorage 의 seed:* 키들). 시세/봇 cred 는 제외.
  const out = {};
  for (const k of Object.keys(LS_KEYS)) {
    const lsKey = LS_KEYS[k];
    try {
      const raw = localStorage.getItem(lsKey);
      if (raw != null) out[lsKey] = JSON.parse(raw);
    } catch {}
  }
  return out;
}

function restoreFromSyncPayload(payload) {
  if (!payload || typeof payload !== 'object') throw new Error('invalid payload');
  const known = new Set(Object.values(LS_KEYS));
  const entries = Object.entries(payload).filter(([key]) => known.has(key));   // 알 수 없는 키는 무시 (보안)
  const before = entries.map(([key]) => [key, localStorage.getItem(key)]);
  try {
    for (const [key, value] of entries) localStorage.setItem(key, JSON.stringify(value));
  } catch (e) {
    // 일부만 복원된 장부가 다음 자동 백업으로 정상 백업을 덮는다 — 전부 되돌리고 실패로 알린다.
    for (const [key] of before) localStorage.removeItem(key);   // 먼저 비워야 되돌릴 자리가 난다
    for (const [key, raw] of before) if (raw != null) localStorage.setItem(key, raw);
    throw new Error('이 기기의 저장 공간이 부족해 복원하지 못했습니다. 기존 데이터는 그대로입니다.');
  }
  return entries.length;
}

async function syncFetchStatus() {
  try {
    const r = await fetch('/api/sync/status');
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}

async function syncInitPair() {
  const r = await fetch('/api/sync/init', { method: 'POST' });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ok) throw new Error(j.error || `init failed (${r.status})`);
  return j;
}

async function syncCheckPair(code) {
  const r = await fetch('/api/sync/check?code=' + encodeURIComponent(code));
  const j = await r.json().catch(() => ({}));
  if (!r.ok && r.status !== 404) throw new Error(j.error || `check failed (${r.status})`);
  return { status: r.status, ...j };
}

async function syncConfirmPair(code, confirm) {
  const r = await fetch('/api/sync/confirm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, confirm }),
  });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, ...j };
}

async function syncPushNow() {
  const cred = syncReadCred();
  if (!cred) throw new Error('not paired');
  if (syncState.pushing) return null;
  syncState.pushing = true;
  updateSyncBtn();
  try {
    const snap = snapshotForSync();
    const r = await fetch('/api/sync/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + cred },
      body: JSON.stringify(snap),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) {
      if (r.status === 401) syncWriteCred(null);
      throw new Error(j.error || `push failed (${r.status})`);
    }
    const meta = syncReadMeta();
    meta.lastPushAt = j.savedAt;
    meta.lastPushBytes = j.bytes;
    meta.pinWarning = j.pinWarning || null;
    syncWriteMeta(meta);
    return j;
  } finally {
    syncState.pushing = false;
    updateSyncBtn();
  }
}

/**
 * 텔레그램에 핀된 백업을 받아온다.
 *
 * 🔴 `apply: false` 는 **받아만 오고 localStorage 를 건드리지 않는다.**
 *    첫 페어링 때 "덮어쓸까요?"를 묻기 전에 쓰라고 만든 것이다 — 예전에는 이 함수가
 *    무조건 복원까지 해 버려서, 묻는 시점에는 **이미 로컬 장부가 사라진 뒤**였고
 *    "취소"를 누르면 그 덮어써진 데이터를 다시 백업해 되돌릴 수단조차 없앴다.
 */
async function syncPullNow({ apply = true } = {}) {
  const cred = syncReadCred();
  if (!cred) throw new Error('not paired');
  if (syncState.pulling) return null;
  syncState.pulling = true;
  updateSyncBtn();
  try {
    const r = await fetch('/api/sync/pull', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + cred },
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) {
      if (r.status === 401) syncWriteCred(null);
      throw new Error(j.error || `pull failed (${r.status})`);
    }
    const n = apply ? restoreFromSyncPayload(j.payload) : 0;
    return { ...j, restoredKeys: n, applied: apply };
  } finally {
    syncState.pulling = false;
    updateSyncBtn();
  }
}

/**
 * 이 기기의 동기화 자격을 폐기한다.
 *
 * 🔴 **서버 응답을 봐야 한다.** 서버는 폐기 기록에 실패하면 일부러 502 를 주는데
 *    (`server.js` 의 `sync.revoke.fail` — "끊었다고 믿는데 cred 는 살아 있다"),
 *    예전에는 그 응답을 통째로 버리고 무조건 "해제됨"으로 처리했다. 그러면 라운드 32 가
 *    만든 폐기 기능이 실사용 경로에서 무력화되고, 새어 나간 cred 가 만료일까지 살아남는다.
 *
 * 로컬 자격은 어느 쪽이든 지운다(이 기기에서 쓰지 못하게 하는 것은 확실히 해 둔다).
 * 서버 폐기가 실패했을 때는 그 사실을 **호출부가 사용자에게 알릴 수 있도록** 돌려준다.
 *
 * @returns {Promise<{revoked: boolean, error: string}>}
 */
async function syncDisconnectNow() {
  const cred = syncReadCred();
  let revoked = true;
  let error = '';

  if (cred) {
    try {
      const r = await fetch('/api/sync/disconnect', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + cred },
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.ok) {
        revoked = false;
        error = j.hint || j.error || `서버 응답 ${r.status}`;
      }
    } catch (e) {
      revoked = false;
      error = e.message || String(e);
    }
  }

  syncWriteCred(null);
  syncWriteMeta({});
  updateSyncBtn();
  return { revoked, error };
}

function schedulePushDebounced() {
  if (!syncReadCred()) return;
  if (syncState.pushDebounce) clearTimeout(syncState.pushDebounce);
  syncState.pushDebounce = setTimeout(() => {
    syncPushNow().catch((e) => {
      console.warn('[sync] auto-push failed', e);
    });
  }, SYNC_DEBOUNCE_MS);
}

// localStorage 변경 후 호출. apiPost wrapping 으로 자동 트리거.
function notifyDataChanged() {
  schedulePushDebounced();
}

function updateSyncBtn() {
  const btn = document.getElementById('sync-btn');
  const ico = document.getElementById('sync-ico');
  const lab = document.getElementById('sync-lab');
  if (!btn) return;
  btn.classList.remove('is-on', 'is-syncing');
  if (!syncState.enabled) {
    lab.textContent = '동기화 비활성';
    ico.textContent = '☁';
    return;
  }
  const cred = syncReadCred();
  if (cred) {
    btn.classList.add('is-on');
    if (syncState.pushing || syncState.pulling) {
      btn.classList.add('is-syncing');
      lab.textContent = syncState.pushing ? '백업 중…' : '복원 중…';
      ico.textContent = '↻';
    } else {
      const meta = syncReadMeta();
      lab.textContent = '동기화됨';
      if (meta.lastPushAt) {
        const t = String(meta.lastPushAt).slice(11, 16);
        lab.textContent = '동기화 ' + t;
      }
      ico.textContent = '✓';
    }
  } else {
    lab.textContent = '기기 동기화';
    ico.textContent = '☁';
  }
}

function showSyncStage(name) {
  for (const id of ['disabled', 'idle', 'pairing', 'confirming', 'active']) {
    const el = document.getElementById('sync-stage-' + id);
    if (el) el.classList.toggle('hidden', id !== name);
  }
}

// 페어링 2단계: 4자리 확인 코드 입력 화면으로 전환 + 5분 카운트다운 시작
function enterConfirmStage(expiresInSec) {
  showSyncStage('confirming');
  const input = document.getElementById('sync-confirm-input');
  const errEl = document.getElementById('sync-confirm-error');
  const expEl = document.getElementById('sync-confirm-expires');
  if (input) { input.value = ''; setTimeout(() => input.focus(), 50); }
  if (errEl) errEl.textContent = '';

  if (syncState.confirmTimer) clearInterval(syncState.confirmTimer);
  let remaining = Math.max(60, expiresInSec || 300);
  const tick = () => {
    if (remaining <= 0) {
      clearInterval(syncState.confirmTimer);
      syncState.confirmTimer = null;
      // idle 로 복귀
      if (errEl) errEl.textContent = '';
      showSyncStage('idle');
      return;
    }
    const m = Math.floor(remaining / 60);
    const s = remaining % 60;
    if (expEl) expEl.textContent = `${m}분 ${String(s).padStart(2, '0')}초 안에 완료해주세요`;
    remaining--;
  };
  tick();
  syncState.confirmTimer = setInterval(tick, 1000);
}

async function submitConfirmCode() {
  const input = document.getElementById('sync-confirm-input');
  const errEl = document.getElementById('sync-confirm-error');
  const submitBtn = document.getElementById('sync-confirm-submit');
  if (submitBtn?.disabled) return;   // 4자리 자동 제출과 Enter 가 겹쳐 두 번 나가지 않게
  const v = (input?.value || '').trim();
  if (!/^\d{4}$/.test(v)) {
    if (errEl) errEl.textContent = '4자리 숫자를 입력해주세요';
    return;
  }
  if (!syncState.pairCode) {
    if (errEl) errEl.textContent = '페어링 세션이 만료됐습니다. 처음부터 다시 시작해주세요.';
    return;
  }
  if (submitBtn) submitBtn.disabled = true;
  try {
    const r = await syncConfirmPair(syncState.pairCode, v);
    if (r.ok && r.cred) {
      // 성공 → 활성 단계
      if (syncState.confirmTimer) clearInterval(syncState.confirmTimer);
      syncState.confirmTimer = null;
      syncState.pairCode = null;
      syncWriteCred(r.cred);
      syncWriteMeta({ chatId: r.chatId, userName: r.userName, pairedAt: new Date().toISOString() });
      showSyncStage('active');
      renderSyncActiveStage();
      updateSyncBtn();
      await tryFirstSyncAction();
      return;
    }
    // 실패 분기
    if (r.error === 'wrong-code') {
      if (errEl) errEl.textContent = `잘못된 코드. 남은 시도 ${r.remainingAttempts ?? '?'}회`;
      if (input) { input.value = ''; input.focus(); }
    } else if (r.error === 'too-many-attempts' || r.status === 429) {
      if (syncState.confirmTimer) clearInterval(syncState.confirmTimer);
      syncState.confirmTimer = null;
      syncState.pairCode = null;
      if (errEl) errEl.textContent = '시도 3회 초과로 폐기됐습니다. 처음부터 다시 시작해주세요.';
      setTimeout(() => showSyncStage('idle'), 2000);
    } else if (r.error === 'confirm-expired' || r.status === 410 || r.status === 404) {
      if (syncState.confirmTimer) clearInterval(syncState.confirmTimer);
      syncState.confirmTimer = null;
      syncState.pairCode = null;
      if (errEl) errEl.textContent = '확인 단계 만료. 처음부터 다시 시작해주세요.';
      setTimeout(() => showSyncStage('idle'), 2000);
    } else {
      if (errEl) errEl.textContent = `오류: ${r.error || r.status}`;
    }
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
}

function openSyncModal() {
  const modal = document.getElementById('sync-modal');
  if (!modal) return;
  modal.classList.remove('hidden');
  if (!syncState.enabled) { showSyncStage('disabled'); return; }
  if (syncReadCred()) {
    renderSyncActiveStage();
    // 자동 백업은 결과를 띄울 자리가 없으므로 고정 실패는 여기서 보여 준다.
    const warn = syncReadMeta().pinWarning;
    const status = document.getElementById('sync-action-status');
    status.textContent = warn ? `⚠ ${warn}` : '';
    status.className = 'sync-action-status' + (warn ? ' err' : '');
  } else showSyncStage('idle');
}
function closeSyncModal() {
  const modal = document.getElementById('sync-modal');
  if (modal) modal.classList.add('hidden');
  // 페어링 진행 중이었다면 정리 (confirm 단계 포함)
  if (syncState.pairTimer) { clearInterval(syncState.pairTimer); syncState.pairTimer = null; }
  if (syncState.pairCheckTimer) { clearInterval(syncState.pairCheckTimer); syncState.pairCheckTimer = null; }
  if (syncState.confirmTimer) { clearInterval(syncState.confirmTimer); syncState.confirmTimer = null; }
  syncState.pairCode = null;
}

function renderSyncActiveStage() {
  showSyncStage('active');
  const meta = syncReadMeta();
  const nameEl = document.getElementById('sync-active-name');
  const metaEl = document.getElementById('sync-active-meta');
  nameEl.textContent = meta.userName ? `${meta.userName}님 — 텔레그램 연동됨` : '텔레그램 연동됨';
  let metaText = '';
  if (meta.chatId) metaText += `chat: ${meta.chatId}`;
  if (meta.lastPushAt) metaText += `${metaText ? ' · ' : ''}마지막 백업 ${meta.lastPushAt}`;
  if (meta.lastPushBytes) metaText += `${metaText ? ' · ' : ''}${meta.lastPushBytes.toLocaleString('en-US')} bytes`;
  metaEl.textContent = metaText || '아직 백업 없음';
}

// 파일은 올라갔는데 고정만 실패하면 다른 기기가 옛 백업을 받는다 — 성공처럼 보이지 않게 알린다.
function showPushStatus(status, j, okText) {
  status.textContent = j.pinWarning ? `⚠ ${j.pinWarning}` : okText;
  status.className = 'sync-action-status ' + (j.pinWarning ? 'err' : 'ok');
}

async function startPairingFlow() {
  showSyncStage('pairing');
  document.getElementById('sync-pair-status').textContent = '⏳ 코드 발급 중…';
  document.getElementById('sync-pair-status').className = 'sync-pair-status';
  try {
    const init = await syncInitPair();
    syncState.pairCode = init.code;
    syncState.pairExpiresAt = Date.now() + (init.expiresInSec * 1000);
    document.getElementById('sync-pair-code').textContent = init.code;
    const link = document.getElementById('sync-deeplink');
    link.href = init.deepLink;
    link.textContent = `텔레그램에서 @${init.bot} 열기 →`;
    document.getElementById('sync-pair-status').textContent = '⏳ 텔레그램에서 봇이 시작되기를 기다리는 중…';

    if (syncState.pairTimer) clearInterval(syncState.pairTimer);
    syncState.pairTimer = setInterval(() => {
      const left = Math.max(0, syncState.pairExpiresAt - Date.now());
      const m = Math.floor(left / 60000);
      const s = Math.floor((left % 60000) / 1000);
      document.getElementById('sync-pair-expires').textContent =
        left > 0 ? `${m}분 ${String(s).padStart(2, '0')}초 안에 완료` : '⏰ 만료됨 — 다시 시작해주세요';
      if (left <= 0) {
        clearInterval(syncState.pairTimer);
        syncState.pairTimer = null;
        if (syncState.pairCheckTimer) clearInterval(syncState.pairCheckTimer);
        syncState.pairCheckTimer = null;
      }
    }, 1000);

    if (syncState.pairCheckTimer) clearInterval(syncState.pairCheckTimer);
    syncState.pairCheckTimer = setInterval(async () => {
      if (!syncState.pairCode) return;
      try {
        const r = await syncCheckPair(syncState.pairCode);
        if (r.awaitingConfirm) {
          // 텔레그램에서 /start 가 수신됐고, 봇이 이미 4자리 코드를 그 채팅에 보냄.
          // 이제 사용자가 4자리 코드를 입력하길 기다림 → 폴링은 정지하고 확인 단계로 전환.
          clearInterval(syncState.pairCheckTimer);
          syncState.pairCheckTimer = null;
          if (syncState.pairTimer) clearInterval(syncState.pairTimer);
          syncState.pairTimer = null;
          enterConfirmStage(r.confirmExpiresInSec || 300);
        } else if (r.status === 409) {
          // 서버가 앞뒤 안 맞는 페어를 폐기한 경우. 4자리 확인을 건너뛰고 연동되는 경로는
          // 서버에서 없앴으므로(확인 우회가 되면 6자리만 맞히면 계정이 넘어간다) 여기서도 받지 않는다.
          clearInterval(syncState.pairCheckTimer);
          syncState.pairCheckTimer = null;
          if (syncState.pairTimer) clearInterval(syncState.pairTimer);
          syncState.pairTimer = null;
          document.getElementById('sync-pair-status').textContent = '연동 상태가 어긋나 취소됐습니다. 다시 시도해주세요.';
          document.getElementById('sync-pair-status').className = 'sync-pair-status err';
        } else if (r.status === 429) {
          // 속도 제한 — 폴링을 멈추지 않고 다음 주기를 기다린다.
          document.getElementById('sync-pair-status').textContent = '요청이 잦아 잠시 기다리는 중…';
        } else if (r.status === 404) {
          // 만료
          clearInterval(syncState.pairCheckTimer);
          syncState.pairCheckTimer = null;
          document.getElementById('sync-pair-status').textContent = '⏰ 코드 만료. 다시 시도해주세요.';
          document.getElementById('sync-pair-status').className = 'sync-pair-status err';
        }
      } catch (e) { /* swallow */ }
    }, 2500);
  } catch (e) {
    document.getElementById('sync-pair-status').textContent = '오류: ' + (e.message || e);
    document.getElementById('sync-pair-status').className = 'sync-pair-status err';
  }
}

async function tryFirstSyncAction() {
  // 새로 페어링했을 때 자동 결정:
  //  - 텔레그램에 핀된 백업이 있으면, 사용자에게 "복원할까?" 묻기
  //  - 없으면 자동으로 첫 백업 시도
  const status = document.getElementById('sync-action-status');
  status.textContent = '☁ 텔레그램 채팅 확인 중…';
  status.className = 'sync-action-status';
  try {
    // 🔴 **로컬은 받아오기 전에 센다.** 예전에는 pull 이 복원까지 해 버린 뒤에 셌기 때문에
    //    이 숫자가 사실은 "원격 백업의 건수"였고, 사용자는 자기 데이터가 아닌 것을 보고
    //    판단했다. 그리고 "취소"를 눌러도 로컬은 이미 날아간 상태였다.
    const localCount = (() => {
      const a = lsGetAccounts(); const t = lsGetTx(); const s = lsGetSnapshots();
      return (a.accounts?.length || 0) + (t.transactions?.length || 0) + Object.keys(s).length;
    })();

    // 물어보기 전에는 덮어쓰지 않는다 (apply: false).
    const result = await syncPullNow({ apply: false });
    if (result && result.payload) {
      const ok = localCount === 0
        || confirm(`텔레그램에 백업이 있습니다 (${result.savedAt || ''}). 이 기기의 현재 데이터를 그 백업으로 덮어쓸까요?\n\n로컬 데이터: ${localCount}건\n취소하시면 로컬 데이터를 유지하고 다음 백업 때 텔레그램이 갱신됩니다.`);
      if (ok) {
        // 여기서야 실제로 덮어쓴다.
        restoreFromSyncPayload(result.payload);
        await loadAll();
        renderAssets(); renderSpend(); renderTotals(); renderDashboard();
        status.textContent = `✓ ${result.savedAt || ''} 백업 복원됨 (${result.bytes.toLocaleString('en-US')} bytes)`;
        status.className = 'sync-action-status ok';
      } else {
        // 사용자가 거절 → 로컬 그대로 두고, 즉시 push 로 텔레그램 백업 갱신
        showPushStatus(status, await syncPushNow(), '✓ 로컬 데이터를 텔레그램에 새로 백업했습니다');
      }
    }
  } catch (e) {
    if (String(e).includes('no-backup') || String(e).includes('no-document')) {
      // 첫 페어링이고 백업 없음 → 즉시 push
      try {
        const j = await syncPushNow();
        showPushStatus(status, j, `✓ 첫 백업 완료 (${j.bytes.toLocaleString('en-US')} bytes)`);
      } catch (e2) {
        status.textContent = '백업 실패: ' + (e2.message || e2);
        status.className = 'sync-action-status err';
      }
    } else {
      status.textContent = '복원 실패: ' + (e.message || e);
      status.className = 'sync-action-status err';
    }
  }
  renderSyncActiveStage();
  updateSyncBtn();
}

// ============================================================================
// 프라이버시 안내 모달 + 첫 방문 환영 배너
// ============================================================================
const WELCOME_DISMISSED_KEY = 'seed:welcome:dismissed';

function openPrivacyModal() {
  const modal = document.getElementById('privacy-modal');
  if (modal) modal.classList.remove('hidden');
}
function closePrivacyModal() {
  const modal = document.getElementById('privacy-modal');
  if (modal) modal.classList.add('hidden');
}

function setupPrivacyModal() {
  document.getElementById('open-privacy')?.addEventListener('click', openPrivacyModal);
  document.getElementById('privacy-close')?.addEventListener('click', closePrivacyModal);
  document.getElementById('privacy-modal')?.addEventListener('click', (e) => {
    if (e.target.id === 'privacy-modal') closePrivacyModal();
  });
  // ESC 로도 닫기
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const m = document.getElementById('privacy-modal');
      if (m && !m.classList.contains('hidden')) closePrivacyModal();
    }
  });
}

function setupWelcomeBanner() {
  const banner = document.getElementById('welcome-banner');
  if (!banner) return;
  const dismissed = (() => { try { return !!localStorage.getItem(WELCOME_DISMISSED_KEY); } catch { return false; } })();
  const accountsEmpty = (lsGetAccounts().accounts || []).length === 0;
  const txEmpty = (lsGetTx().transactions || []).length === 0;
  // 첫 방문 = dismiss 안 함 + 계좌/거래 모두 0건
  const showBanner = !dismissed && accountsEmpty && txEmpty;
  banner.classList.toggle('hidden', !showBanner);

  document.getElementById('welcome-open-privacy')?.addEventListener('click', openPrivacyModal);
  document.getElementById('welcome-dismiss')?.addEventListener('click', () => {
    try { localStorage.setItem(WELCOME_DISMISSED_KEY, '1'); } catch {}
    banner.classList.add('hidden');
  });
}

async function setupSync() {
  // 서버 동기화 활성 여부 조회
  const status = await syncFetchStatus();
  syncState.enabled = !!(status && status.enabled);
  syncState.bot = status?.bot || null;
  updateSyncBtn();

  document.getElementById('sync-btn')?.addEventListener('click', openSyncModal);
  document.getElementById('sync-close')?.addEventListener('click', closeSyncModal);
  document.getElementById('sync-modal')?.addEventListener('click', (e) => {
    if (e.target.id === 'sync-modal') closeSyncModal();
  });
  document.getElementById('sync-pair-start')?.addEventListener('click', startPairingFlow);
  document.getElementById('sync-pair-cancel')?.addEventListener('click', () => {
    if (syncState.pairCheckTimer) clearInterval(syncState.pairCheckTimer);
    syncState.pairCheckTimer = null;
    if (syncState.pairTimer) clearInterval(syncState.pairTimer);
    syncState.pairTimer = null;
    syncState.pairCode = null;
    showSyncStage('idle');
  });
  // 4자리 확인 단계 버튼
  document.getElementById('sync-confirm-submit')?.addEventListener('click', submitConfirmCode);
  document.getElementById('sync-confirm-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); submitConfirmCode(); }
  });
  document.getElementById('sync-confirm-input')?.addEventListener('input', (e) => {
    // 숫자만 허용 + 4자리에 도달하면 자동 제출
    const v = e.target.value.replace(/\D/g, '').slice(0, 4);
    if (v !== e.target.value) e.target.value = v;
    if (v.length === 4) submitConfirmCode();
  });
  document.getElementById('sync-confirm-cancel')?.addEventListener('click', () => {
    if (syncState.confirmTimer) clearInterval(syncState.confirmTimer);
    syncState.confirmTimer = null;
    syncState.pairCode = null;
    showSyncStage('idle');
  });
  document.getElementById('sync-push-now')?.addEventListener('click', async () => {
    const status = document.getElementById('sync-action-status');
    status.textContent = '백업 중…'; status.className = 'sync-action-status';
    try {
      const j = await syncPushNow();
      showPushStatus(status, j, `✓ 백업 완료 (${j.bytes.toLocaleString('en-US')} bytes, ${j.savedAt})`);
      renderSyncActiveStage();
    } catch (e) {
      status.textContent = '실패: ' + (e.message || e);
      status.className = 'sync-action-status err';
    }
  });
  document.getElementById('sync-pull-now')?.addEventListener('click', async () => {
    const status = document.getElementById('sync-action-status');
    if (!confirm('텔레그램에 핀된 최신 백업으로 이 기기 데이터를 덮어씁니다. 진행할까요?')) return;
    status.textContent = '복원 중…'; status.className = 'sync-action-status';
    try {
      const j = await syncPullNow();
      await loadAll();
      renderAssets(); renderSpend(); renderTotals(); renderDashboard();
      status.textContent = `✓ ${j.savedAt} 복원 (${j.bytes.toLocaleString('en-US')} bytes)`;
      status.className = 'sync-action-status ok';
    } catch (e) {
      status.textContent = '실패: ' + (e.message || e);
      status.className = 'sync-action-status err';
    }
  });
  document.getElementById('sync-disconnect')?.addEventListener('click', async () => {
    if (!confirm('이 기기의 동기화 자격을 폐기할까요? (텔레그램 채팅의 백업 파일은 그대로 남습니다)')) return;
    const { revoked, error } = await syncDisconnectNow();
    closeSyncModal();
    // 🔴 서버가 폐기를 기록하지 못했으면 조용히 넘기지 않는다 — 이 기기에서는 끊겼지만
    //    자격 자체는 아직 살아 있으므로, 사용자가 다시 시도할 수 있게 알린다.
    if (!revoked) {
      alert(
        '이 기기에서는 연동을 끊었지만, 서버에 폐기를 기록하지 못했습니다'
        + (error ? ` (${error})` : '')
        + '.\n\n기존 자격이 아직 유효할 수 있으니 잠시 후 다시 페어링해서 한 번 더 해제해 주세요.'
      );
    }
  });
}

// .field 안의 라벨을 해당 입력과 연결한다.
// 마크업에 id/for 가 하나도 없어서 라벨을 눌러도 포커스가 가지 않고,
// 스크린리더가 "유형", "금액" 같은 필드 이름을 읽어주지 못했다.
// (라벨이 입력을 감싸는 .field.cb 형태는 이미 연결돼 있으므로 건너뛴다)
function wireFieldLabels(root = document) {
  let seq = 0;
  for (const field of root.querySelectorAll('.field')) {
    const label = field.querySelector(':scope > label');
    const input = field.querySelector('input, select, textarea');
    if (!label || !input) continue;
    if (label.hasAttribute('for') || label.contains(input)) continue;
    if (!input.id) input.id = `fld-${input.name || 'x'}-${++seq}`;
    label.setAttribute('for', input.id);
  }
}

async function boot() {
  wireFieldLabels();
  setupTabs();
  setupAccForm();
  setupTxForm();
  setupCsvImport();
  setupAssetImport();
  setupAssetActionBar();
  setupBrokerLink();
  setupGraph();
  setupEvents();
  setupHistoryChart();
  setupMiniSpark();
  // 대시보드 포트폴리오 행 클릭 → 차트 모달 오픈 (크립토는 업비트 KRW 우선, 없으면 Yahoo X-USD).
  document.addEventListener('click', (e) => {
    const row = e.target.closest('[data-chart-ticker]');
    if (!row) return;
    let type = row.getAttribute('data-chart-type');
    let ticker = row.getAttribute('data-chart-ticker');
    const label = row.getAttribute('data-chart-label') || ticker;
    // 크립토는 거래소 currency 기반으로 ticker 보정 → KRW-BTC or BTC-USD
    if (type === 'crypto' && !/^KRW-|-USD$/.test(ticker)) {
      // 기본 KRW 거래소로 시도 (가장 흔함)
      ticker = `KRW-${ticker.toUpperCase()}`;
    }
    window._openHistoryChart(type, ticker, label);
  });
  await loadAll();
  renderAssets();
  renderSpend();
  renderTotals();
  renderDashboard();
  renderTickerStrip();
  schedulePolling();
  setupSync();
  setupBottomNav();
  setupPrivacyModal();
  setupWelcomeBanner();
  setupNotices();
  loadNotices();
}

// 모바일 하단 탭바 — 중앙 텔레그램 FAB 는 자산 스냅샷 + 동기화 모달 한 번에.
// .tab 클래스를 공유하므로 좌/우 탭 버튼들은 setupTabs() 의 기존 핸들러가 자동 처리.
function setupBottomNav() {
  const fab = document.getElementById('bn-fab');
  if (!fab || fab.dataset.wired === '1') return;
  fab.dataset.wired = '1';
  fab.addEventListener('click', async () => {
    if (fab.classList.contains('bn-fab-busy')) return;
    fab.classList.add('bn-fab-busy');
    try {
      // 자산이 비어있을 땐 takeSnapshot 의 alert 을 띄우지 않고 조용히 건너뛴다.
      // (FAB UX 가 두 단계 → 자산 없음 alert 만 떠 버리면 sync 모달이 뒤따라 와 혼란).
      if (Number(state.totalKRW) > 0) {
        try { await takeSnapshot(); } catch (e) { console.warn('[bottom-nav] snapshot failed', e); }
      }
    } finally {
      fab.classList.remove('bn-fab-busy');
      openSyncModal();
    }
  });
}

// ---------- 종목 Historical 차트 모달 ----------
const chartState = {
  type: null,
  ticker: null,
  label: null,
  range: '1mo',
  points: [],       // [{ t, c }, ...]  t=ms, c=close
  currency: 'KRW',
  hoverIdx: -1,
  dragStart: -1,
  dragEnd: -1,
};

function setupHistoryChart() {
  const modal = document.getElementById('chart-modal');
  const closeBtn = document.getElementById('chart-close');
  const ranges = document.getElementById('chart-ranges');
  const canvas = document.getElementById('history-chart');
  if (!modal || !canvas) return;

  closeBtn.addEventListener('click', () => modal.classList.add('hidden'));
  modal.addEventListener('click', (e) => { if (e.target === modal) modal.classList.add('hidden'); });

  ranges.addEventListener('click', (e) => {
    const b = e.target.closest('[data-range]');
    if (!b) return;
    $$('#chart-ranges .chip').forEach(c => c.classList.remove('active'));
    b.classList.add('active');
    chartState.range = b.getAttribute('data-range');
    loadAndRenderHistory();
  });

  // 마우스 이벤트 (hover + 드래그 범위 선택)
  canvas.addEventListener('mousemove', onChartMove);
  canvas.addEventListener('mousedown', onChartDown);
  canvas.addEventListener('mouseup', onChartUp);
  canvas.addEventListener('mouseleave', () => {
    chartState.hoverIdx = -1;
    document.getElementById('chart-tooltip').classList.add('hidden');
    drawHistoryChart();
  });
}

window._openHistoryChart = async (type, ticker, label) => {
  // 지수/티커 유효성 체크
  if (!type || !ticker) return;
  chartState.type = type;
  chartState.ticker = ticker;
  chartState.label = label || ticker;
  chartState.range = '1mo';
  chartState.points = [];
  chartState.hoverIdx = -1;
  chartState.dragStart = -1;
  chartState.dragEnd = -1;

  // range 칩 초기화
  $$('#chart-ranges .chip').forEach(c => c.classList.toggle('active', c.getAttribute('data-range') === '1mo'));

  document.getElementById('chart-title').textContent = `${label || ticker} · ${ticker}`;
  document.getElementById('chart-meta').textContent = '로딩중…';
  document.getElementById('chart-modal').classList.remove('hidden');
  await loadAndRenderHistory();
};

async function loadAndRenderHistory() {
  const { type, ticker, range } = chartState;
  // 기다리는 동안 다른 종목·기간을 골랐으면 늦게 온 응답은 버린다.
  const outdated = () => chartState.type !== type || chartState.ticker !== ticker || chartState.range !== range;
  try {
    const r = await apiGet(`${API.history}?type=${encodeURIComponent(type)}&ticker=${encodeURIComponent(ticker)}&range=${range}`);
    if (outdated()) return;
    if (!r.ok) {
      document.getElementById('chart-meta').textContent = '데이터 없음: ' + (r.error || '알 수 없음');
      chartState.points = [];
      drawHistoryChart();
      return;
    }
    chartState.points = r.points || [];
    chartState.currency = r.currency || 'USD';
    updateChartMeta();
    drawHistoryChart();
  } catch (e) {
    if (outdated()) return;
    document.getElementById('chart-meta').textContent = '오류: ' + e.message;
  }
}

function updateChartMeta() {
  const p = chartState.points;
  const metaEl = document.getElementById('chart-meta');
  if (!p.length) { metaEl.textContent = '—'; return; }
  const first = p[0].c, last = p[p.length - 1].c;
  const change = last - first;
  const pct = first !== 0 ? (change / first) * 100 : 0;
  const isUSD = chartState.currency === 'USD';
  const fmtPrice = (v) => isUSD ? '$' + v.toFixed(2) : '₩' + Math.round(v).toLocaleString('ko-KR');
  const cls = change >= 0 ? 'delta-up' : 'delta-down';
  metaEl.innerHTML = `현재 ${fmtPrice(last)} · 기간 시작 ${fmtPrice(first)} · <span class="${cls}">${change >= 0 ? '+' : ''}${fmtPrice(change)} (${change >= 0 ? '+' : ''}${pct.toFixed(2)}%)</span> · ${p.length}개 포인트`;
}

// 공용 선형 가격 차트 렌더러 — 모달(hover/drag)과 종목검색 인라인 패널이 공유한다.
// opts: { currency, range, height, hoverIdx, dragStart, dragEnd }
function drawPriceChart(canvas, points, opts = {}) {
  if (!canvas) return;
  const {
    currency = 'USD', range = '1mo', height = 340,
    hoverIdx = -1, dragStart = -1, dragEnd = -1,
  } = opts;
  const wrap = canvas.parentElement;
  const W = ((wrap && wrap.clientWidth) || canvas.clientWidth || 600) - 4;
  const H = height;
  const dpr = window.devicePixelRatio || 1;
  canvas.style.width = W + 'px';
  canvas.style.height = H + 'px';
  canvas.width = W * dpr;
  canvas.height = H * dpr;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);

  const pts = points || [];
  if (!pts.length) {
    ctx.fillStyle = '#94a3b8';
    ctx.font = '13px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('이 범위에 데이터가 없습니다.', W / 2, H / 2);
    return;
  }

  const padL = 54, padR = 10, padT = 16, padB = 26;
  const chartW = W - padL - padR;
  const chartH = H - padT - padB;

  const prices = pts.map(p => p.c);
  const minP = Math.min(...prices);
  const maxP = Math.max(...prices);
  const padP = (maxP - minP) * 0.06 || maxP * 0.01 || 1;
  const lo = minP - padP;
  const hi = maxP + padP;
  const ts = pts.map(p => p.t);
  const tMin = ts[0];
  const tMax = ts[ts.length - 1];
  const tSpan = Math.max(1, tMax - tMin);

  const xAt = (t) => padL + ((t - tMin) / tSpan) * chartW;
  const yAt = (v) => padT + (1 - (v - lo) / (hi - lo)) * chartH;

  // Y 그리드
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.2)';
  ctx.fillStyle = '#94a3b8';
  ctx.font = '10px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'right';
  ctx.lineWidth = 1;
  const isUSD = currency === 'USD';
  for (let i = 0; i <= 4; i++) {
    const v = lo + ((hi - lo) * i / 4);
    const y = yAt(v);
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(padL + chartW, y);
    ctx.stroke();
    const label = isUSD ? '$' + v.toFixed(2) : '₩' + Math.round(v).toLocaleString('ko-KR');
    ctx.fillText(label, padL - 6, y + 3);
  }

  // 드래그 선택 영역 (파란 반투명)
  if (dragStart >= 0 && dragEnd >= 0 && dragStart !== dragEnd) {
    const a = Math.min(dragStart, dragEnd);
    const b = Math.max(dragStart, dragEnd);
    ctx.fillStyle = 'rgba(49, 130, 246, 0.14)';
    ctx.fillRect(xAt(pts[a].t), padT, xAt(pts[b].t) - xAt(pts[a].t), chartH);
  }

  // 라인
  const first = pts[0].c, last = pts[pts.length - 1].c;
  const up = last >= first;
  const lineColor = up ? '#F04452' : '#2563eb';
  // Area fill
  const grad = ctx.createLinearGradient(0, padT, 0, padT + chartH);
  grad.addColorStop(0, up ? 'rgba(240, 68, 82, 0.22)' : 'rgba(37, 99, 235, 0.22)');
  grad.addColorStop(1, up ? 'rgba(240, 68, 82, 0.02)' : 'rgba(37, 99, 235, 0.02)');
  ctx.beginPath();
  ctx.moveTo(xAt(pts[0].t), padT + chartH);
  for (const p of pts) ctx.lineTo(xAt(p.t), yAt(p.c));
  ctx.lineTo(xAt(pts[pts.length - 1].t), padT + chartH);
  ctx.closePath();
  ctx.fillStyle = grad;
  ctx.fill();

  ctx.strokeStyle = lineColor;
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  for (let i = 0; i < pts.length; i++) {
    const x = xAt(pts[i].t), y = yAt(pts[i].c);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.stroke();

  // X축 라벨 (4~5개) — 범위에 따라 포맷 다르게
  ctx.textAlign = 'center';
  ctx.fillStyle = '#94a3b8';
  const numLabels = 5;
  const shortRange = range === '1d' || range === '1w';
  for (let i = 0; i < numLabels; i++) {
    const t = tMin + (tSpan * i / (numLabels - 1));
    const d = new Date(t);
    let label;
    if (range === '1d') {
      label = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    } else if (shortRange) {
      label = `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}시`;
    } else {
      label = `${d.getMonth() + 1}/${d.getDate()}`;
    }
    ctx.fillText(label, padL + chartW * i / (numLabels - 1), padT + chartH + 16);
  }

  // Hover crosshair + point
  if (hoverIdx >= 0 && hoverIdx < pts.length) {
    const p = pts[hoverIdx];
    const x = xAt(p.t), y = yAt(p.c);
    ctx.strokeStyle = 'rgba(100, 116, 139, 0.5)';
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(x, padT);
    ctx.lineTo(x, padT + chartH);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = lineColor;
    ctx.beginPath();
    ctx.arc(x, y, 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 2;
    ctx.stroke();
  }
}

// 모달 차트 = 공용 렌더러 + chartState (hover/drag 유지).
function drawHistoryChart() {
  drawPriceChart(document.getElementById('history-chart'), chartState.points, {
    currency: chartState.currency,
    range: chartState.range,
    height: 340,
    hoverIdx: chartState.hoverIdx,
    dragStart: chartState.dragStart,
    dragEnd: chartState.dragEnd,
  });
}

function onChartMove(e) {
  const pts = chartState.points;
  if (!pts.length) return;
  const canvas = e.currentTarget;
  const rect = canvas.getBoundingClientRect();
  const x = e.clientX - rect.left;
  const padL = 54, padR = 10;
  const chartW = rect.width - padL - padR;
  if (x < padL || x > padL + chartW) return;
  const ratio = (x - padL) / chartW;
  const idx = Math.max(0, Math.min(pts.length - 1, Math.round(ratio * (pts.length - 1))));
  chartState.hoverIdx = idx;
  if (chartState.dragStart >= 0) chartState.dragEnd = idx;

  // 툴팁 갱신
  const tip = document.getElementById('chart-tooltip');
  const p = pts[idx];
  const d = new Date(p.t);
  const isUSD = chartState.currency === 'USD';
  const priceStr = isUSD ? '$' + p.c.toFixed(2) : '₩' + Math.round(p.c).toLocaleString('ko-KR');
  const datePart = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const timePart = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const shortRange = chartState.range === '1d' || chartState.range === '1w';
  const dateStr = shortRange ? `${datePart} ${timePart}` : datePart;
  let dragInfo = '';
  if (chartState.dragStart >= 0 && chartState.dragStart !== chartState.dragEnd) {
    const a = Math.min(chartState.dragStart, chartState.dragEnd);
    const b = Math.max(chartState.dragStart, chartState.dragEnd);
    const pA = pts[a].c, pB = pts[b].c;
    const diff = pB - pA;
    const pct = pA !== 0 ? (diff / pA) * 100 : 0;
    const cls = diff >= 0 ? 'delta-up' : 'delta-down';
    dragInfo = `<br><span class="${cls}">범위 ${diff >= 0 ? '+' : ''}${pct.toFixed(2)}% · ${b - a + 1}개 포인트</span>`;
  }
  tip.innerHTML = `<b>${esc(dateStr)}</b><br>${priceStr}${dragInfo}`;
  tip.style.left = (x + 12) + 'px';
  tip.style.top = (e.clientY - rect.top - 10) + 'px';
  tip.classList.remove('hidden');

  drawHistoryChart();
}
function onChartDown(e) {
  if (chartState.hoverIdx < 0) return;
  chartState.dragStart = chartState.hoverIdx;
  chartState.dragEnd = chartState.hoverIdx;
}
function onChartUp() {
  // 드래그 끝난 후에도 선택은 유지 (다시 눌러야 해제). 클릭만 한 경우 해제.
  if (chartState.dragStart === chartState.dragEnd) {
    chartState.dragStart = -1;
    chartState.dragEnd = -1;
    drawHistoryChart();
  }
}

// ============================================================
// STOCK TAB
// ============================================================

const STOCK_INDEX_ORDER = ['SPX', 'NDX', 'KOSPI', 'KOSDAQ', 'VIX', 'USDKRW', 'WTI', 'GOLD'];

function stockApiGet(url) {
  return fetch(url, { credentials: 'same-origin' })
    .then(r => r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)));
}

function formatIndexPrice(value, currency, key) {
  if (value == null || !isFinite(value)) return '—';
  if (key === 'USDKRW') return value.toLocaleString('ko-KR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (currency === 'KRW') return Math.round(value).toLocaleString('ko-KR');
  // S&P / NASDAQ / VIX / WTI / GOLD 등은 소수점 2자리
  if (Math.abs(value) >= 1000) return value.toLocaleString('en-US', { maximumFractionDigits: 2 });
  return value.toFixed(2);
}
function formatIndexChange(change, currency, key) {
  if (change == null || !isFinite(change)) return '';
  const sign = change >= 0 ? '+' : '';
  if (key === 'USDKRW') return sign + change.toFixed(2);
  if (currency === 'KRW') return sign + Math.round(change).toLocaleString('ko-KR');
  return sign + change.toFixed(2);
}
function stockTimeAgo(iso) {
  if (!iso) return '';
  let d;
  try {
    // 'YYYY.MM.DD HH:MM' 같은 한국 포맷 처리
    if (/^\d{4}\.\d{2}\.\d{2}/.test(iso)) {
      d = new Date(iso.replace(/\./g, '-').replace(' ', 'T') + ':00+09:00');
    } else {
      d = new Date(iso);
    }
  } catch { return ''; }
  if (!d || isNaN(d.getTime())) return '';
  const diff = (Date.now() - d.getTime()) / 1000;
  if (diff < 60) return '방금 전';
  if (diff < 3600) return `${Math.floor(diff / 60)}분 전`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}시간 전`;
  if (diff < 86400 * 2) return '어제';
  if (diff < 86400 * 7) return `${Math.floor(diff / 86400)}일 전`;
  return d.toLocaleDateString('ko-KR', { month: 'long', day: 'numeric' });
}

// 주식 탭을 마지막으로 불러온 시각. 탭 왕복 때마다 10개 API 를 다시 때리면
// 화면이 매번 '불러오는 중…' 으로 되돌아가며 깜빡인다.
let _stockLoadedAt = 0;
const STOCK_RELOAD_MIN_GAP = 60 * 1000;
const STOCK_REFRESH_MS = 5 * 60 * 1000;

function renderStock() {
  setupKimpToggle();
  // 방금 불러온 직후 재진입이면 화면에 이미 있는 내용을 그대로 두고 타이머만 다시 건다.
  const justLoaded = Date.now() - _stockLoadedAt < STOCK_RELOAD_MIN_GAP;
  if (!justLoaded) {
    _stockLoadedAt = Date.now();
    // API 병렬 호출
    loadIndices();
    loadSidecar();
    loadCryptoIndicators();
    loadNightFutures();
    loadMovers();
    loadNews();
    loadNpsPortfolio();
    loadKrxInvestorFlows();
    loadKrxPensionTrading();
    loadPensionFlows();
    const el = $('#stock-updated-at');
    if (el) el.textContent = `${nowKSTDisplay()} 갱신`;
  }
  setupFlowsRange();
  setupKrxPensionRange();
  setupPensionRange();
  stopStockRefresh();
  startStockRefresh();
  if (justLoaded) ensureFlowsTicker();   // 위에서 함께 멈춘 수급 자동 갱신을 되살린다(새로 부른 경우엔 응답 뒤에 켜진다)
}
function startStockRefresh() {
  // 5분 폴링 (연기금은 24h TTL, hyperliquid 는 30s TTL — 같이 호출해도 캐시가 흡수)
  // 사이드카 전용 60초 틱 (발동 시각 빠른 반영)
  state.sidecarTimer = setInterval(() => { if (state.tab === 'stock' && !document.hidden) loadSidecar(); }, 60 * 1000);
  state.stockRefreshTimer = setInterval(() => {
    if (state.tab === 'stock' && !document.hidden) refreshStock();
  }, STOCK_REFRESH_MS);
}
function refreshStock() {
  _stockLoadedAt = Date.now();
  loadIndices();
  loadSidecar();
  loadCryptoIndicators();
  loadNightFutures();
  loadMovers();
  loadNews();
  const el = $('#stock-updated-at');
  if (el) el.textContent = `${nowKSTDisplay()} 갱신`;
}
// 숨어 있던 탭으로 돌아왔을 때: 사이드카는 바로, 나머지는 주기를 넘긴 것만 한 번 읽는다.
function resumeStockRefresh() {
  if (!state.stockRefreshTimer) return; // 주식 탭이 아니거나 아직 첫 로드 전
  if (Date.now() - _stockLoadedAt >= STOCK_REFRESH_MS) {
    refreshStock();
    // 타이머도 지금부터 다시 센다. 안 그러면 곧바로 또 부를 수 있다.
    clearInterval(state.stockRefreshTimer);
    clearInterval(state.sidecarTimer);
    startStockRefresh();
  } else {
    loadSidecar();
  }
  if (state.flowsTicker) tickFlows();
}
function stopStockRefresh() {
  if (state.stockRefreshTimer) {
    clearInterval(state.stockRefreshTimer);
    state.stockRefreshTimer = null;
  }
  if (state.sidecarTimer) {
    clearInterval(state.sidecarTimer);
    state.sidecarTimer = null;
  }
  stopFlowsTicker();
}

async function loadIndices() {
  const grid = $('#indices-grid');
  if (!grid) return;
  try {
    const r = await stockApiGet('/api/indices');
    if (r && r.ok && Array.isArray(r.indices)) {
      fillIndicesGrid(r.indices);
    }
  } catch (e) {
    console.warn('[stock] indices fetch failed', e);
    // 그대로 placeholder 유지
  }
}

function fillIndicesGrid(indices) {
  const grid = $('#indices-grid');
  if (!grid) return;
  const byKey = Object.fromEntries(indices.map(i => [i.key, i]));
  const html = STOCK_INDEX_ORDER.map(key => {
    const it = byKey[key];
    if (!it || it.price == null) {
      return `
        <div class="index-card loading">
          <div class="idx-label">${esc(it ? it.label : key)}</div>
          <div class="idx-price tnum">—</div>
          <div class="idx-change">데이터 없음</div>
        </div>`;
    }
    const dir = it.changePct == null ? null : (it.changePct >= 0 ? 'up' : 'down');
    const arrow = dir === 'up' ? '▲' : dir === 'down' ? '▼' : '–';
    const pct = it.changePct != null ? fmtPct(it.changePct) : '';
    const ch = formatIndexChange(it.change, it.currency, it.key);
    return `
      <div class="index-card">
        <div class="idx-label">${esc(it.label)}</div>
        <div class="idx-price tnum">${esc(formatIndexPrice(it.price, it.currency, it.key))}</div>
        <div class="idx-change ${dir || ''}">${arrow} ${esc(pct)}${ch ? ` <span class="muted">(${esc(ch)})</span>` : ''}</div>
      </div>`;
  }).join('');
  grid.innerHTML = html;
}

// ============ 사이드카 발동 배지 (코스피·코스닥) ============

async function loadSidecar() {
  try { const r = await stockApiGet('/api/sidecar'); if (r && r.ok) renderSidecar(r); else renderSidecar({ status: 'unknown' }); }
  catch (e) { console.warn('[stock] sidecar fetch failed', e); renderSidecar({ status: 'unknown' }); }
}
function renderSidecar(p) {
  const badge = document.getElementById('sidecar-badge');
  const txt = document.getElementById('sidecar-text');
  if (!badge || !txt) return;
  const status = (p && p.status) || 'unknown';
  badge.classList.remove('sidecar-normal','sidecar-buy','sidecar-sell','sidecar-closed','sidecar-unknown');
  const t = p && p.time ? ` (${p.time})` : '';
  // 사용자 스펙: 사이드카 발동 중이 아니면 무조건 초록 "정상".
  // (normal/closed/unknown 모두 '정상' 으로 통일 — 장마감/확인불가 회색 표시 안 함)
  let cls, label;
  if (status === 'buy')       { cls='sidecar-buy';  label='매수 사이드카 발동' + t; }
  else if (status === 'sell') { cls='sidecar-sell'; label='매도 사이드카 발동' + t; }
  else                        { cls='sidecar-normal'; label='정상'; }
  badge.classList.add(cls);
  txt.textContent = label;

  // 오늘 발동 이력 — 현재는 해제됐지만 오늘 발동했던 경우 작은 글씨로 표기.
  const sub = document.getElementById('sidecar-sub');
  if (sub) {
    const ev = p && p.today;
    if (ev && ev.fired && ev.released && status !== 'buy' && status !== 'sell') {
      const dirTxt = ev.direction === 'buy' ? '매수' : ev.direction === 'sell' ? '매도' : '';
      const mkt = ev.market === 'kosdaq' ? '코스닥 ' : ev.market === 'kospi' ? '코스피 ' : '';
      sub.textContent = `· 오늘 ${ev.time} ${mkt}${dirTxt} 사이드카 발동(해제)`;
      sub.classList.add('is-on');
    } else {
      sub.textContent = '';
      sub.classList.remove('is-on');
    }
  }

  // 툴팁: 실시간 등락률 + 출처
  const k = p && p.kospi && p.kospi.changePct!=null ? p.kospi.changePct.toFixed(2)+'%' : '—';
  const q = p && p.kosdaq && p.kosdaq.changePct!=null ? p.kosdaq.changePct.toFixed(2)+'%' : '—';
  badge.title = `KOSPI ${k} · KOSDAQ ${q} — 네이버 속보 기반 코스피·코스닥 사이드카 발동/해제 실시간 판정`;
}

// ============ 야간선물 (Hyperliquid HIP-3 RWA perp) ============

async function loadNightFutures() {
  try {
    const r = await stockApiGet('/api/night-futures');
    if (r && r.ok) fillNightFutures(r.symbols || {}, r.sources || {}, r.units || {}, r.usdKrwRate || null, r.diagnostics);
    else fillNightFutures({}, {}, {}, null, null);
  } catch (e) {
    console.warn('[stock] night-futures fetch failed', e);
    fillNightFutures({}, {}, {}, null, null);
  }
}

function fillNightFutures(symbols, sources, units, usdKrwRate, diagnostics) {
  // 토글 재렌더용으로 마지막 payload 보관.
  state.lastNightFutures = { symbols, sources, units, usdKrwRate, diagnostics };
  // 김프 보정 ON + 유효한 김프값이면 원화 환산가에 (1 + 김프%) 를 곱한다.
  const kimp = (state.kimpApplied && Number.isFinite(state.kimchiPremiumPct)) ? state.kimchiPremiumPct : 0;
  const kimpFactor = 1 + kimp / 100;
  for (const sym of ['SAMSUNG', 'SKHYNIX']) {
    const card = document.getElementById(`night-card-${sym}`);
    if (!card) continue;
    const data = symbols[sym];
    const priceEl = card.querySelector('.night-price');
    const changeEl = card.querySelector('.night-change');
    const footEl = card.querySelector('.night-foot');
    const src = sources[sym];
    if (src) card.setAttribute('href', src);
    if (!data || data.markPx == null) {
      card.classList.add('loading');
      if (priceEl) priceEl.textContent = '—';
      if (changeEl) { changeEl.textContent = '데이터 없음'; changeEl.classList.remove('up', 'down'); }
      if (footEl && diagnostics) {
        const errs = Array.isArray(diagnostics.errors) ? diagnostics.errors : [];
        const notFound = errs.find(e => e && e.key === sym && e.err === 'not-found-in-universe');
        const httpErr  = errs.find(e => e && e.status);
        if (notFound) {
          footEl.textContent = `Hyperliquid universe 에서 ${notFound.universeName} 미발견 — 자산명 변경 가능성`;
        } else if (httpErr) {
          footEl.textContent = `Hyperliquid 응답 실패 (HTTP ${httpErr.status}) — 잠시 후 새로고침`;
        } else {
          footEl.textContent = 'Hyperliquid 응답 없음 — 잠시 후 새로고침';
        }
      }
      continue;
    }
    const uname = data.universeName || '';
    const fxNote = usdKrwRate
      ? ` · 환율 ${formatKrwInt(usdKrwRate)}원`
      : '';
    const kimpNote = kimp ? ` · 김프 ${kimp >= 0 ? '+' : ''}${kimp.toFixed(2)}% 보정` : '';
    if (footEl) footEl.textContent = `Hyperliquid ${uname} · ADR 환산${fxNote}${kimpNote} →`;
    card.classList.remove('loading');
    if (priceEl) {
      while (priceEl.firstChild) priceEl.removeChild(priceEl.firstChild);
      // 메인: KRW 환산 가격, 서브: 원 USD 가격
      if (usdKrwRate && Number.isFinite(usdKrwRate)) {
        const krw = data.markPx * usdKrwRate * kimpFactor;
        priceEl.appendChild(document.createTextNode(formatKrwInt(krw) + '원'));
        const sub = document.createElement('span');
        sub.className = 'night-price-sub';
        sub.textContent = ' · ' + formatHlPrice(data.markPx);
        priceEl.appendChild(sub);
      } else {
        priceEl.textContent = formatHlPrice(data.markPx);
      }
    }
    if (changeEl) {
      changeEl.classList.remove('up', 'down');
      while (changeEl.firstChild) changeEl.removeChild(changeEl.firstChild);
      if (data.prevDayPx != null && data.prevDayPx > 0) {
        const pct = ((data.markPx - data.prevDayPx) / data.prevDayPx) * 100;
        const dir = pct >= 0 ? 'up' : 'down';
        const arrow = pct >= 0 ? '▲' : '▼';
        const sign = pct >= 0 ? '+' : '';
        changeEl.classList.add(dir);
        changeEl.appendChild(document.createTextNode(`${arrow} ${sign}${pct.toFixed(2)}% `));
        const sub = document.createElement('span');
        sub.className = 'muted';
        const prevTxt = usdKrwRate
          ? formatKrwInt(data.prevDayPx * usdKrwRate * kimpFactor) + '원'
          : formatHlPrice(data.prevDayPx);
        sub.textContent = `(전일 ${prevTxt})`;
        changeEl.appendChild(sub);
      } else {
        changeEl.textContent = '전일 대비 데이터 없음';
      }
    }
  }
}

function formatHlPrice(n) {
  if (n == null || !isFinite(n)) return '—';
  // Hyperliquid xyz: 자산은 USD ADR 가격 — '$' prefix + 소수점 2자리.
  if (n >= 1000)  return '$' + n.toLocaleString('en-US', { maximumFractionDigits: 1 });
  if (n >= 1)     return '$' + n.toLocaleString('en-US', { maximumFractionDigits: 2 });
  return '$' + n.toLocaleString('en-US', { maximumFractionDigits: 4 });
}

function formatKrwInt(n) {
  if (n == null || !isFinite(n)) return '—';
  return Math.round(n).toLocaleString('ko-KR');
}

// ============ 암호화폐 심리지표 (공포·탐욕 + 김치프리미엄) ============

async function loadCryptoIndicators() {
  try {
    const r = await stockApiGet('/api/crypto-indicators');
    if (r && r.ok) fillCryptoIndicators(r.fearGreed, r.kimchiPremium);
    else fillCryptoIndicators(null, null);
  } catch (e) {
    console.warn('[stock] crypto-indicators fetch failed', e);
    fillCryptoIndicators(null, null);
  }
}

const FG_CLASS_KR = {
  'Extreme Fear': '극단적 공포', 'Fear': '공포', 'Neutral': '중립',
  'Greed': '탐욕', 'Extreme Greed': '극단적 탐욕',
};
function fgColorClass(v) {
  if (v == null) return '';
  if (v <= 24) return 'fg-extreme-fear';
  if (v <= 44) return 'fg-fear';
  if (v <= 55) return 'fg-neutral';
  if (v <= 74) return 'fg-greed';
  return 'fg-extreme-greed';
}

function fillCryptoIndicators(fearGreed, kimchiPremium) {
  // 공포·탐욕 지수
  const fgV = document.getElementById('ci-fg-value');
  const fgS = document.getElementById('ci-fg-sub');
  const fgCard = document.getElementById('ci-feargreed');
  if (fgCard) fgCard.classList.remove('fg-extreme-fear', 'fg-fear', 'fg-neutral', 'fg-greed', 'fg-extreme-greed');
  if (fearGreed && Number.isFinite(fearGreed.value)) {
    if (fgV) fgV.textContent = String(fearGreed.value);
    const kr = FG_CLASS_KR[fearGreed.classification] || fearGreed.classification || '';
    if (fgS) fgS.textContent = kr ? `${kr} · 암호화폐 시장` : '암호화폐 시장';
    if (fgCard) fgCard.classList.add(fgColorClass(fearGreed.value));
  } else {
    if (fgV) fgV.textContent = '—';
    if (fgS) fgS.textContent = '데이터 없음';
  }

  // 김치 프리미엄
  state.kimchiPremiumPct = (kimchiPremium && Number.isFinite(kimchiPremium.pct)) ? kimchiPremium.pct : null;
  const kV = document.getElementById('ci-kimp-value');
  const kS = document.getElementById('ci-kimp-sub');
  const kCard = document.getElementById('ci-kimp');
  if (kCard) kCard.classList.remove('up', 'down');
  if (state.kimchiPremiumPct != null) {
    const p = state.kimchiPremiumPct;
    if (kV) kV.textContent = `${p >= 0 ? '+' : ''}${p.toFixed(2)}%`;
    if (kCard) kCard.classList.add(p >= 0 ? 'up' : 'down');
    if (kS && kimchiPremium) kS.textContent = `업비트 ${formatKrwInt(kimchiPremium.upbitKRW)}원 · 환율 ${formatKrwInt(kimchiPremium.usdKrw)}`;
  } else {
    if (kV) kV.textContent = '—';
    if (kS) kS.textContent = '데이터 없음';
  }

  // 토글 라벨에 현재 김프% 표기 + 야간선물 재렌더(보정 반영)
  updateKimpToggleLabel();
  if (state.lastNightFutures) {
    const n = state.lastNightFutures;
    fillNightFutures(n.symbols, n.sources, n.units, n.usdKrwRate, n.diagnostics);
  }
}

function updateKimpToggleLabel() {
  const el = document.getElementById('kimp-toggle-pct');
  if (!el) return;
  el.textContent = state.kimchiPremiumPct != null
    ? `(${state.kimchiPremiumPct >= 0 ? '+' : ''}${state.kimchiPremiumPct.toFixed(2)}%)`
    : '';
}

function setupKimpToggle() {
  const cb = document.getElementById('kimp-toggle');
  if (!cb || cb.dataset.bound) return;
  cb.dataset.bound = '1';
  cb.addEventListener('change', () => {
    state.kimpApplied = cb.checked;
    if (state.lastNightFutures) {
      const n = state.lastNightFutures;
      fillNightFutures(n.symbols, n.sources, n.units, n.usdKrwRate, n.diagnostics);
    }
  });
}

async function loadMovers() {
  const market = state.stockMarket || 'kr';
  try {
    const r = await stockApiGet(`/api/stock-movers?market=${market}`);
    if (market !== (state.stockMarket || 'kr')) return;   // 그 사이 국내/해외를 바꿨다
    if (r && r.ok) {
      fillMovers(r.gainers || [], r.losers || [], r.note || '');
    }
  } catch (e) {
    if (market !== (state.stockMarket || 'kr')) return;
    console.warn('[stock] movers fetch failed', e);
    fillMovers([], [], '데이터 없음');
  }
}

function fillMovers(gainers, losers, note) {
  fillMoverList($('#movers-gainers'), gainers, 'up', note);
  fillMoverList($('#movers-losers'), losers, 'down', note);
}
function fillMoverList(el, items, dir, note) {
  if (!el) return;
  if (!items.length) {
    el.innerHTML = `<div class="movers-empty muted small">${esc(note || '데이터 없음')}</div>`;
    return;
  }
  el.innerHTML = items.map((it, idx) => {
    const cls = (it.changePct != null && it.changePct >= 0) ? 'up' : 'down';
    const arrow = (it.changePct != null && it.changePct >= 0) ? '▲' : '▼';
    const pct = it.changePct != null ? fmtPct(it.changePct) : '—';
    // mover-row 의 type 추정: 6자리 숫자 = 국내, 그 외 = 해외.
    const type = /^\d{6}$/.test(it.code || '') ? 'stock_kr' : 'stock_us';
    const price = it.price == null ? '—'
      : type === 'stock_us' ? '$' + it.price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      : Math.round(it.price).toLocaleString('ko-KR');
    const href = safeHttpUrl(buildNaverStockUrl({ code: it.code, name: it.name, market: it.market, type }));
    return `
      <a class="mover-row" data-code="${esc(it.code || '')}" data-name="${esc(it.name || '')}"
         href="${esc(href)}" target="_blank" rel="noopener noreferrer">
        <div class="mv-rank">${idx + 1}</div>
        <div class="mv-name">
          <span class="mv-label">${esc(it.name || '—')}</span>
          <span class="mv-code">${esc(it.code || '')}</span>
        </div>
        <div class="mv-price tnum">${esc(price)}</div>
        <div class="mv-change ${cls} tnum">${arrow} ${esc(pct)}</div>
      </a>`;
  }).join('');
}

// 검색 결과 / mover 클릭 시 이동할 네이버 증권 URL 생성.
// 국내 종목: finance.naver.com/item/main.naver — 우선주·ETF 포함 거의 모든 종목 등록
//          (stock.naver.com 의 도메스틱 페이지는 일부 종목에서 "없는 종목" 표시).
// 해외 NASDAQ: .O / NYSE: .K / AMEX: .A 접미사 (stock.naver.com).
// 알 수 없으면 finance.naver.com 통합 검색으로.
function buildNaverStockUrl(item) {
  if (!item) return 'https://finance.naver.com/';
  const code = String(item.code || '').trim();
  const name = String(item.name || '').trim();
  const market = String(item.market || '').toUpperCase();
  const type = item.type || (/^\d{6}$/.test(code) ? 'stock_kr' : 'stock_us');
  if (type === 'stock_kr' && /^[0-9A-Z]{6}$/i.test(code)) {
    // 숫자 6자리는 finance.naver 가 우선주·ETF 까지 연다.
    // 영숫자가 섞인 신규 코드(0162Z0 등)는 finance 가 stock.naver 국내 페이지로 보낸다.
    if (/^\d{6}$/.test(code)) return `https://finance.naver.com/item/main.naver?code=${code}`;
    return `https://stock.naver.com/domestic/stock/${encodeURIComponent(code)}/total`;
  }
  if (type === 'stock_us' && code) {
    if (market === 'NASDAQ') return `https://stock.naver.com/worldstock/stock/${code}.O/total`;
    if (market === 'NYSE')   return `https://stock.naver.com/worldstock/stock/${code}.K/total`;
    if (market === 'AMEX')   return `https://stock.naver.com/worldstock/stock/${code}.A/total`;
    // 거래소 모르면 NASDAQ 우선 시도 (대부분 .O 로 redirect 됨)
    return `https://stock.naver.com/worldstock/stock/${code}.O/total`;
  }
  // 알 수 없는 경우 — finance.naver.com 통합검색으로.
  return `https://finance.naver.com/search/searchList.naver?query=${encodeURIComponent(name || code)}`;
}

function setupMarketToggle() {
  const wrap = $('#market-toggle');
  if (!wrap) return;
  wrap.addEventListener('click', (ev) => {
    const btn = ev.target.closest('.mt-btn');
    if (!btn) return;
    const market = btn.getAttribute('data-market');
    if (!market || market === state.stockMarket) return;
    state.stockMarket = market;
    $$('.mt-btn', wrap).forEach(b => b.classList.toggle('active', b === btn));
    // 로딩 표시
    const g = $('#movers-gainers'); const l = $('#movers-losers');
    if (g) g.innerHTML = '<div class="movers-empty muted small">불러오는 중…</div>';
    if (l) l.innerHTML = '<div class="movers-empty muted small">불러오는 중…</div>';
    loadMovers();
  });
}

function setupStockSearch() {
  const input = $('#stock-search-input');
  const out = $('#stock-search-results');
  if (!input || !out) return;
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-controls', 'stock-search-results');
  input.setAttribute('aria-expanded', 'false');
  const setOpen = (open) => {
    out.hidden = !open;
    input.setAttribute('aria-expanded', open ? 'true' : 'false');
  };
  input.addEventListener('input', () => {
    const q = input.value.trim();
    if (state.stockSearchDebounce) clearTimeout(state.stockSearchDebounce);
    state.stockSearchSeq += 1;
    if (!q) {
      setOpen(false);
      out.innerHTML = '';
      return;
    }
    const seq = state.stockSearchSeq;
    // 한 글자마다 서버를 치지 않는다. 한글 조합 중에도 초성으로 찾을 수 있게 input 을 막지 않는다.
    state.stockSearchDebounce = setTimeout(() => runStockSearch(q, seq), 250);
  });
  input.addEventListener('focus', () => {
    if (out.innerHTML) setOpen(true);
  });
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') setOpen(false);
  });
  // 외부 클릭 시 닫힘. 이미 떠난 검색의 응답이 다시 열지 않게 순번을 넘긴다.
  document.addEventListener('click', (ev) => {
    if (!ev.target.closest('.stock-search')) {
      state.stockSearchSeq += 1;
      setOpen(false);
    }
  });
  // 결과 클릭 → 사이트 내 인라인 차트로 표시 (외부 이탈 없음. 네이버는 패널 헤더 링크로 opt-in).
  out.addEventListener('click', (ev) => {
    const item = ev.target.closest('.search-result-item');
    if (!item) return;
    ev.preventDefault();
    const code = item.getAttribute('data-code');
    const name = item.getAttribute('data-name');
    const market = item.getAttribute('data-market');
    const type = item.getAttribute('data-type');
    renderInlineStockChart({ type, code, name, market });
    setOpen(false);
    if (name) input.value = name;
  });
}

async function runStockSearch(q, seq) {
  const out = $('#stock-search-results');
  const input = $('#stock-search-input');
  if (!out) return;
  const stillCurrent = () => seq === state.stockSearchSeq;
  // 디바운스 사이에 입력을 지웠거나 바깥을 눌러 닫았으면 패널을 다시 열지 않는다.
  if (!stillCurrent()) return;
  out.innerHTML = '<div class="search-empty" role="status">검색 중…</div>';
  out.hidden = false;
  if (input) input.setAttribute('aria-expanded', 'true');
  try {
    const r = await stockApiGet(`/api/stock-search?q=${encodeURIComponent(q)}`);
    if (!stillCurrent()) return;
    if (!r || !r.ok || !Array.isArray(r.results) || !r.results.length) {
      out.innerHTML = `<div class="search-empty" role="status">‘${esc(q)}’에 맞는 종목이 없습니다. 이름, 코드, 초성으로 다시 검색해 보세요.</div>`;
      out.hidden = false;
      return;
    }
    out.innerHTML = r.results.map(it => {
      const href = safeHttpUrl(buildNaverStockUrl(it));
      return `
      <a class="search-result-item"
         href="${esc(href)}" target="_blank" rel="noopener noreferrer"
         data-code="${esc(it.code || '')}"
         data-name="${esc(it.name || '')}"
         data-market="${esc(it.market || '')}"
         data-type="${esc(it.type || '')}">
        <div class="sri-name">${esc(it.name || '')}</div>
        <div class="sri-code">${esc(it.code || '')}</div>
        <div class="sri-price tnum" data-price-code="${esc(it.code || '')}">—</div>
        <div class="sri-market">${esc(it.market || '')}</div>
      </a>`;
    }).join('');
    out.hidden = false;
    if (input) input.setAttribute('aria-expanded', 'true');
    // 결과 도착 즉시 가격 batch 조회 → 각 row 의 가격 영역 채움.
    fillSearchPrices(r.results);
  } catch (e) {
    console.warn('[stock] search failed', e);
    if (!stillCurrent()) return;
    out.innerHTML = '<div class="search-empty" role="status">검색에 실패했습니다. 잠시 후 다시 시도해 주세요.</div>';
    out.hidden = false;
  }
}

async function fillSearchPrices(results) {
  // 검색 결과 도착 후 가격을 한 번에 batch 조회해 dropdown 에 채움.
  if (!Array.isArray(results) || !results.length) return;
  const tickers = results
    .filter(it => it.code && it.type)
    .map(it => ({ type: it.type, ticker: it.code }));
  if (!tickers.length) return;
  try {
    const r = await fetch('/api/quotes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ tickers }),
    });
    if (!r.ok) return;
    const j = await r.json();
    const quotes = j?.quotes || {};
    const out = $('#stock-search-results');
    if (!out) return;
    for (const it of results) {
      const q = quotes[it.code];
      if (!q) continue;
      const slot = out.querySelector(`[data-price-code="${cssEsc(it.code)}"]`);
      if (!slot) continue;
      let priceText = '—';
      let cls = '';
      if (q.priceKRW != null) {
        priceText = Math.round(q.priceKRW).toLocaleString('ko-KR');
      } else if (q.price != null) {
        const cur = q.currency || (it.type === 'stock_us' ? '$' : '');
        const sym = cur === 'USD' ? '$' : (cur ? cur + ' ' : '');
        priceText = sym + q.price.toLocaleString('en-US', { maximumFractionDigits: 2 });
      }
      if (q.changePct != null) {
        cls = q.changePct >= 0 ? 'up' : 'down';
        const arrow = q.changePct >= 0 ? '▲' : '▼';
        priceText += ` <span class="sri-chg ${cls}">${arrow} ${fmtPct(q.changePct)}</span>`;
      }
      slot.innerHTML = priceText;
    }
  } catch (e) {
    console.warn('[stock] search prices fetch failed', e);
  }
}

function cssEsc(s) {
  // querySelector data-attribute 값 escape.
  return String(s ?? '').replace(/["\\]/g, '\\$&');
}

// ---------- 종목 검색 인라인 차트 ----------
// 검색 결과를 고르면 검색창 아래에 그 종목의 가격 차트를 즉시 렌더한다.
// /api/history + 공용 drawPriceChart 를 재사용(모달과 동일 데이터 경로). 모달 chartState 와는 분리.
const inlineChart = { type: null, code: null, name: null, market: null, range: '1mo', points: [], currency: 'KRW' };

function setupInlineStockChart() {
  const ranges = document.getElementById('scp-ranges');
  if (!ranges) return;
  ranges.addEventListener('click', (e) => {
    const b = e.target.closest('[data-range]');
    if (!b) return;
    $$('#scp-ranges .chip').forEach(c => c.classList.remove('active'));
    b.classList.add('active');
    inlineChart.range = b.getAttribute('data-range');
    loadInlineHistory();
  });
  // 뷰포트 폭 변화 시 현재 종목 차트만 재렌더(반응형).
  window.addEventListener('resize', () => {
    const panel = document.getElementById('stock-chart-panel');
    if (panel && !panel.classList.contains('hidden') && inlineChart.points.length) {
      drawPriceChart(document.getElementById('inline-chart'), inlineChart.points, {
        currency: inlineChart.currency, range: inlineChart.range, height: 260,
      });
    }
  });
}

function renderInlineStockChart({ type, code, name, market }) {
  if (!type || !code) return;
  inlineChart.type = type;
  inlineChart.code = code;
  inlineChart.name = name || code;
  inlineChart.market = market || '';
  inlineChart.range = '1mo';
  inlineChart.points = [];
  const panel = document.getElementById('stock-chart-panel');
  const titleEl = document.getElementById('scp-title');
  const naverEl = document.getElementById('scp-naver');
  if (titleEl) titleEl.textContent = `${inlineChart.name} · ${code}`;
  if (naverEl) {
    const url = safeHttpUrl(buildNaverStockUrl({ code, name, market, type }));
    if (url) { naverEl.href = url; naverEl.style.display = ''; }
    else naverEl.style.display = 'none';
  }
  $$('#scp-ranges .chip').forEach(c => c.classList.toggle('active', c.getAttribute('data-range') === '1mo'));
  if (panel) panel.classList.remove('hidden');
  loadInlineHistory();
  loadStockDetail(code, type);
}

// ── 종목 한눈에 보기 ────────────────────────────────────────────────
// /api/stock-detail 로 투자지표·재무제표·동종업계를 받아 차트 아래에 붙인다.
// 차트와 따로 부르는 이유: 하나가 늦거나 실패해도 나머지는 보이게 하려고.
async function loadStockDetail(code, type) {
  const box = document.getElementById('scp-detail');
  if (!box) return;

  // 국내 종목 전용이다. 해외 티커는 이 소스가 재무·업종비교를 안 준다 —
  // 빈 표를 보여 주느니 아예 감춘다.
  if (type && type !== 'stock_kr') { box.hidden = true; box.innerHTML = ''; return; }

  box.hidden = false;
  box.innerHTML = '<div class="scd-loading muted small">불러오는 중…</div>';
  try {
    // 상세와 뉴스를 동시에. 뉴스가 늦거나 실패해도 상세는 그대로 보여 준다.
    // 뉴스 검색어는 종목명이다 — 코드(005930)로 찾으면 기사가 거의 안 걸린다.
    const name = (typeof inlineChart === 'object' && inlineChart) ? inlineChart.name : '';
    const [r, nr] = await Promise.all([
      stockApiGet(`/api/stock-detail?code=${encodeURIComponent(code)}`),
      name
        ? stockApiGet(`/api/stock-news?q=${encodeURIComponent(name)}&limit=5`).catch(() => null)
        : Promise.resolve(null),
    ]);
    if (inlineChart.code !== code) return;   // 그 사이 다른 종목을 골랐다
    if (!r || !r.ok) {
      box.innerHTML = '<div class="scd-loading muted small">상세 정보를 불러오지 못했습니다.</div>';
      return;
    }
    renderStockDetail(box, r, (nr && nr.ok && Array.isArray(nr.news)) ? nr.news : []);
  } catch (e) {
    if (inlineChart.code !== code) return;
    console.warn('[stock] detail failed', e);
    box.innerHTML = '<div class="scd-loading muted small">상세 정보를 불러오지 못했습니다.</div>';
  }
}

/**
 * 이 재무제표 행이 **억원 단위 금액**인가.
 *
 * 네이버 financeInfo 는 행마다 단위가 다른데 단위를 따로 주지 않는다.
 * 그래서 이름으로 알아본다. 목록에 없으면 축약하지 않는다(모르면 건드리지 않는다).
 * ⚠️ 새 행을 여기 추가할 때는 그 행이 정말 억원인지 먼저 확인할 것 —
 *    EPS·BPS·주당배당금은 '원', ROE·부채비율·유보율은 '%', PER·PBR 은 '배'다.
 */
function isEokRow(label) {
  return /^(매출액|영업이익|당기순이익|지배주주순이익|비지배주주순이익|자산총계|부채총계|자본총계|영업활동현금흐름|투자활동현금흐름|재무활동현금흐름)$/
    .test(String(label || '').trim());
}

/**
 * 억 단위 숫자를 사람이 읽는 단위로.
 *
 * 🔴 그냥 `toLocaleString() + '억'` 을 붙이면 "1,350,680,382억" 같은 게 나온다.
 *    자릿수가 열 자리라 큰지 작은지 가늠조차 안 된다 — 비교표에서는 치명적이다.
 *    조 단위부터는 조로 끊어 준다.
 */
function formatEokWon(eok) {
  if (eok == null || !Number.isFinite(eok)) return '—';
  // ⚠️ 먼저 정수로 반올림한 뒤에 조/억을 가른다. 순서를 바꾸면(나눈 뒤 반올림)
  //    나머지가 10000 으로 올라가면서도 조 자리로 못 넘어가 "1조 10,000억" 이 나온다.
  const abs = Math.round(Math.abs(eok));
  if (abs >= 10000) {
    const jo = Math.floor(abs / 10000);
    const rest = abs % 10000;
    const sign = eok < 0 ? '-' : '';
    return rest
      ? `${sign}${jo.toLocaleString('ko-KR')}조 ${rest.toLocaleString('ko-KR')}억`
      : `${sign}${jo.toLocaleString('ko-KR')}조`;
  }
  return `${Math.round(eok).toLocaleString('ko-KR')}억`;
}

/**
 * 전년 대비 증감률. 한국 관행대로 오르면 빨강(▲), 내리면 파랑(▼).
 * ⚠️ 기준이 0 이거나 부호가 바뀌면 퍼센트가 의미를 잃는다(-10 → +5 가 "+150%").
 *    그럴 때는 숫자를 만들어 내지 말고 '—' 로 둔다.
 */
function deltaPercent(prev, cur) {
  if (prev == null || cur == null || prev === 0) return { text: '—', cls: '' };
  if ((prev < 0) !== (cur < 0)) return { text: '—', cls: '' };
  const pct = ((cur - prev) / Math.abs(prev)) * 100;
  if (!Number.isFinite(pct)) return { text: '—', cls: '' };
  const up = pct > 0;
  const sign = up ? '▲' : (pct < 0 ? '▼' : '');
  return {
    text: `${sign}${Math.abs(pct).toFixed(1)}%`,
    cls: up ? 'up' : (pct < 0 ? 'down' : ''),
  };
}

function renderStockDetail(box, d, news) {
  const parts = [];

  // 로고 + 요약. 로고가 없을 수도 있으므로 있을 때만 그린다.
  const p = d.profile || {};
  if (p.logo || d.summary) {
    parts.push(`<div class="scd-top">
      ${p.logo ? `<img class="scd-logo" src="${esc(p.logo)}" alt="" loading="lazy">` : ''}
      ${d.summary ? `<div class="scd-summary">${esc(d.summary)}</div>` : ''}
    </div>`);
  }

  // 투자지표 — 이름/값 쌍을 격자로.
  if (Array.isArray(d.metrics) && d.metrics.length) {
    parts.push(`<div class="scd-block">
      <div class="scd-h">투자지표</div>
      <div class="scd-metrics">${d.metrics.map(m => `
        <div class="scd-metric"><span class="scd-k">${esc(m.label)}</span><span class="scd-v tnum">${esc(m.value ?? '—')}</span></div>
      `).join('')}</div>
    </div>`);
  }

  // 재무제표 — 기간이 가로. 추정치 기간은 따로 표시한다.
  // 🔴 확정 실적과 추정치를 구분 없이 보여 주면 "이미 난 실적"으로 오해한다.
  const fin = d.financials || {};
  if (Array.isArray(fin.rows) && fin.rows.length && Array.isArray(fin.periods) && fin.periods.length) {
    parts.push(`<div class="scd-block">
      <div class="scd-h">재무제표 <span class="muted small">(${esc(fin.unit || '')})</span></div>
      <div class="scd-table-wrap"><table class="scd-table">
        <thead><tr><th></th>${fin.periods.map(t =>
          `<th>${esc(t.label)}${t.estimate ? '<em class="scd-est">추정</em>' : ''}</th>`).join('')}<th>전년 대비</th></tr></thead>
        <tbody>${fin.rows.map(row => {
          // 🔴 전년 대비는 **확정 실적끼리만** 비교한다. 추정치를 섞으면
          //    아직 나오지도 않은 실적을 "전년 대비 +1240%" 로 보여 주게 된다.
          //
          // 🔴 그리고 **정말 1년 차이일 때만** 그렇게 부른다.
          //    값이 빈 기간(미공시 등)을 걸러내고 나면 남은 둘이 2~3년 떨어져 있을 수 있는데,
          //    그래도 화면에는 "전년 대비" 라고 적혀 조용히 거짓말이 된다.
          //    기간 키(202312)의 연도를 비교해 1년이 아니면 아예 표시하지 않는다.
          const confirmed = fin.periods
            .map((t, i) => ({ key: t.key, est: t.estimate, v: row.values[i] }))
            .filter(x => !x.est && x.v != null);
          let yoy = { text: '—', cls: '' };
          if (confirmed.length >= 2) {
            const cur = confirmed[confirmed.length - 1];
            const prev = confirmed[confirmed.length - 2];
            const yCur = parseInt(String(cur.key).slice(0, 4), 10);
            const yPrev = parseInt(String(prev.key).slice(0, 4), 10);
            if (Number.isFinite(yCur) && Number.isFinite(yPrev) && yCur - yPrev === 1) {
              yoy = deltaPercent(prev.v, cur.v);
            }
          }
          return `<tr>
            <th>${esc(row.label)}</th>
            ${row.valueTexts.map((v, i) => {
              // 조 단위가 넘는 금액은 축약한다 — "2,589,355" 보다 "258조 9,355억" 이 빨리 읽힌다.
              //
              // 🔴 "숫자가 크면 축약" 으로 하면 안 된다. 재무제표 행은 단위가 제각각이다:
              //    억원(매출액·영업이익) · 원(EPS·BPS·주당배당금) · %(ROE·부채비율·유보율) · 배(PER).
              //    크기만 보고 걸면 **EPS 47,949원이 "4조 7,949억"** 으로 찍힌다(실제로 그랬다).
              //    그래서 **억원인 줄을 이름으로 알아본 것만** 축약한다. 모르면 그대로 둔다 —
              //    안 줄여서 읽기 불편한 것이 틀린 금액을 보여 주는 것보다 낫다.
              const n = row.values[i];
              const big = isEokRow(row.label) && n != null && Math.abs(n) >= 10000;
              return `<td class="tnum" ${big ? `title="${esc(v ?? '')}"` : ''}>${esc(big ? formatEokWon(n) : (v ?? '—'))}</td>`;
            }).join('')}
            <td class="tnum ${yoy.cls}">${esc(yoy.text)}</td>
          </tr>`;
        }).join('')}</tbody>
      </table></div>
    </div>`);
  }

  // 동종업계 비교 — 같은 업종 종목을 나란히.
  // 🔴 기준 종목(지금 보고 있는 것)을 맨 위에 넣는다. 네이버 응답에는 자기 자신이
  //    빠져 있어서, 그대로 두면 "무엇과 비교하는지"가 없는 비교표가 된다.
  if (Array.isArray(d.peers) && d.peers.length) {
    const rows = [];
    if (p.code) {
      rows.push({
        code: p.code, name: p.name, priceText: p.priceText,
        changeRate: p.changeRate, direction: p.direction,
        capText: d.selfMarketCapText, self: true,
      });
    }
    for (const x of d.peers) {
      rows.push({ ...x, capText: formatEokWon(x.marketCapEok), self: false });
    }
    parts.push(`<div class="scd-block">
      <div class="scd-h">같은 업종 비교</div>
      <div class="scd-table-wrap"><table class="scd-table">
        <thead><tr><th>종목</th><th>현재가</th><th>등락률</th><th>시가총액</th></tr></thead>
        <tbody>${rows.map(x => {
          const up = x.direction === 'RISING';
          const dn = x.direction === 'FALLING';
          const cls = up ? 'up' : (dn ? 'down' : '');
          const rate = x.changeRate == null ? '—'
            : `${up ? '+' : (dn ? '-' : '')}${Math.abs(x.changeRate).toFixed(2)}%`;
          return `<tr class="${x.self ? 'scd-self' : ''}">
            <th>${esc(x.name)}<span class="muted small"> ${esc(x.code)}</span>${x.self ? '<em class="scd-selftag">보는 중</em>' : ''}</th>
            <td class="tnum">${esc(x.priceText ?? '—')}</td>
            <td class="tnum ${cls}">${esc(rate)}</td>
            <td class="tnum">${esc(x.capText ?? '—')}</td>
          </tr>`;
        }).join('')}</tbody>
      </table></div>
    </div>`);
  }

  // 이 종목 뉴스. 없으면 블록 자체를 안 그린다 — 빈 제목줄만 있으면 고장처럼 보인다.
  if (Array.isArray(news) && news.length) {
    parts.push(`<div class="scd-block">
      <div class="scd-h">이 종목 뉴스</div>
      <div class="scd-news">${news.map(n => {
        const href = safeHttpUrl(n.url || '');
        if (!href) return '';
        return `<a class="scd-news-item" href="${esc(href)}" target="_blank" rel="noopener noreferrer">
          <span class="scd-news-title">${esc(n.title || '')}</span>
          <span class="scd-news-meta muted small">${esc(n.source || '')}</span>
        </a>`;
      }).join('')}</div>
    </div>`);
  }

  // 🔴 못 가져온 것이 있으면 숨기지 말고 밝힌다. 빈 화면을 "원래 없는 것"으로
  //    오해하면 사용자가 잘못된 판단을 한다.
  if (Array.isArray(d.failed) && d.failed.length) {
    parts.push(`<div class="scd-warn small">일부 정보를 불러오지 못했습니다 (${esc(d.failed.join(', '))}). 잠시 뒤 다시 열어 보세요.</div>`);
  }
  if (d.stale) {
    parts.push('<div class="scd-warn small">최신 조회에 실패해 이전에 받아 둔 정보를 보여 주고 있습니다.</div>');
  }

  box.innerHTML = parts.join('') || '<div class="scd-loading muted small">표시할 상세 정보가 없습니다.</div>';
}

async function loadInlineHistory() {
  const metaEl = document.getElementById('scp-meta');
  const canvas = document.getElementById('inline-chart');
  const { type, code, range } = inlineChart;
  if (!type || !code) return;
  if (metaEl) metaEl.textContent = '로딩중…';
  const outdated = () => inlineChart.type !== type || inlineChart.code !== code || inlineChart.range !== range;
  try {
    const r = await apiGet(`${API.history}?type=${encodeURIComponent(type)}&ticker=${encodeURIComponent(code)}&range=${range}`);
    if (outdated()) return;
    if (!r.ok) {
      inlineChart.points = [];
      if (metaEl) metaEl.textContent = '데이터 없음: ' + (r.error || '알 수 없음');
      drawPriceChart(canvas, [], { currency: 'KRW', range, height: 260 });
      return;
    }
    inlineChart.points = r.points || [];
    inlineChart.currency = r.currency || 'KRW';
    updateInlineMeta();
    drawPriceChart(canvas, inlineChart.points, { currency: inlineChart.currency, range, height: 260 });
  } catch (e) {
    if (outdated()) return;
    if (metaEl) metaEl.textContent = '오류: ' + e.message;
  }
}

function updateInlineMeta() {
  const p = inlineChart.points;
  const metaEl = document.getElementById('scp-meta');
  if (!metaEl) return;
  if (!p.length) { metaEl.textContent = '—'; return; }
  const first = p[0].c, last = p[p.length - 1].c;
  const change = last - first;
  const pct = first !== 0 ? (change / first) * 100 : 0;
  const isUSD = inlineChart.currency === 'USD';
  const fmtPrice = (v) => isUSD ? '$' + v.toFixed(2) : '₩' + Math.round(v).toLocaleString('ko-KR');
  const cls = change >= 0 ? 'delta-up' : 'delta-down';
  metaEl.innerHTML = `현재 ${fmtPrice(last)} · 기간 시작 ${fmtPrice(first)} · <span class="${cls}">${change >= 0 ? '+' : ''}${fmtPrice(change)} (${change >= 0 ? '+' : ''}${pct.toFixed(2)}%)</span>`;
}

async function loadNews() {
  const el = $('#news-list');
  if (!el) return;
  try {
    const r = await stockApiGet('/api/stock-news?limit=10');
    if (r && r.ok && Array.isArray(r.news)) {
      fillNews(r.news);
    } else {
      fillNews([]);
    }
  } catch (e) {
    console.warn('[stock] news fetch failed', e);
    fillNews([]);
  }
}

function safeHttpUrl(u) {
  // href 에 들어가는 URL 은 javascript: / data: 스킴 차단.
  if (typeof u !== 'string') return '';
  const s = u.trim();
  if (!/^https?:\/\//i.test(s)) return '';
  return s;
}

function fillNews(news) {
  const el = $('#news-list');
  if (!el) return;
  if (!news.length) {
    el.innerHTML = '<div class="news-empty muted small">뉴스를 불러올 수 없습니다.</div>';
    return;
  }
  // 최신순 안전망 — 서버 폴백 경로(EUC-KR HTML / RSS) 가 정렬을 보장하지 않을 수 있어
  // publishedAt 을 파싱 가능한 항목은 desc 로 다시 정렬한다. 파싱 실패한 항목은
  // 같은 원본 순서를 유지하도록 인덱스 tiebreaker 사용 (Array.sort 는 stable 하지만
  // 동률 처리 명시).
  const sorted = news
    .map((it, idx) => {
      const t = it && it.publishedAt ? Date.parse(it.publishedAt) : NaN;
      return { it, idx, t: Number.isFinite(t) ? t : -Infinity };
    })
    .sort((a, b) => (b.t - a.t) || (a.idx - b.idx))
    .map(x => x.it);
  // 제목 + 매체명 + 시간만. 요약은 표시하지 않는다.
  el.innerHTML = sorted.map(it => {
    const href = safeHttpUrl(it.url);
    if (!href) return '';
    const ago = stockTimeAgo(it.publishedAt);
    return `
      <a class="news-item news-item--compact" href="${esc(href)}" target="_blank" rel="noopener noreferrer">
        <div class="news-title">${esc(it.title)}</div>
        <div class="news-meta">
          ${it.source ? `<span class="news-source">${esc(it.source)}</span>` : ''}
          ${(it.source && ago) ? '<span class="news-dot">·</span>' : ''}
          ${ago ? `<span>${esc(ago)}</span>` : ''}
        </div>
      </a>`;
  }).join('');
}

// ============ 국민연금 기금 포트폴리오 (data.go.kr) ============

async function loadNpsPortfolio() {
  const out = $('#nps-wrap');
  if (!out) return;
  try {
    const r = await fetch('/api/nps-portfolio?perPage=50', { credentials: 'same-origin' });
    if (!r.ok) {
      out.innerHTML = `<div class="pension-empty muted small">data.go.kr 응답 실패 (${r.status})</div>`;
      return;
    }
    const j = await r.json();
    if (!j.ok) {
      const hint = j.hint ? `<br><span class="muted">${esc(j.hint)}</span>` : '';
      const snippet = j.snippet ? `<br><code class="nps-snippet">${esc(j.snippet)}</code>` : '';
      out.innerHTML = `<div class="pension-empty muted small">${esc(j.error || 'data.go.kr 응답 없음')}${hint}${snippet}</div>`;
      return;
    }
    fillNpsPortfolio(j);
  } catch (e) {
    console.warn('[stock] nps fetch failed', e);
    out.innerHTML = '<div class="pension-empty muted small">네트워크 오류</div>';
  }
}

function fillNpsPortfolio(payload) {
  const out = $('#nps-wrap');
  if (!out) return;
  const rows = Array.isArray(payload.data) ? payload.data : [];
  if (!rows.length) {
    out.innerHTML = '<div class="pension-empty muted small">데이터 없음</div>';
    return;
  }
  // 컬럼 — 첫 행의 키 순서 보존.
  const cols = Object.keys(rows[0]);
  const sourceHtml = `<div class="pension-source muted small">데이터 출처: <a href="${esc(payload.sourceUrl || 'https://www.data.go.kr/data/15106894/fileData.do')}" target="_blank" rel="noopener noreferrer">data.go.kr · 국민연금공단_기금 포트폴리오 현황</a> · 전체 ${esc(String(payload.totalCount ?? rows.length))}건</div>`;
  const tableHtml = `
    <div class="nps-table-wrap">
      <table class="pension-table nps-table">
        <thead><tr>${cols.map(c => `<th>${esc(c)}</th>`).join('')}</tr></thead>
        <tbody>
          ${rows.slice(0, 50).map(r => `<tr>${
            cols.map(c => {
              const v = r[c];
              const isNum = typeof v === 'number';
              const formatted = v == null ? '—'
                : isNum ? v.toLocaleString('ko-KR')
                : String(v);
              return `<td class="${isNum ? 'num' : ''}">${esc(formatted)}</td>`;
            }).join('')
          }</tr>`).join('')}
        </tbody>
      </table>
      ${Number(payload.totalCount ?? rows.length) > 50 ? `<div class="muted small" style="padding:8px 4px;">상위 50건 표시 · 전체 ${esc(String(payload.totalCount ?? rows.length))}건</div>` : ''}
    </div>`;
  out.innerHTML = sourceHtml + tableHtml;
}

// ============ 연기금·외국인 순매수/순매도 상위 종목 (KRX) ============

function setupFlowsRange() {
  const wrap = $('#flows-range');
  if (!wrap || wrap.dataset.wired === '1') return;
  wrap.dataset.wired = '1';
  wrap.addEventListener('click', (ev) => {
    const btn = ev.target.closest('.pr-btn');
    if (!btn) return;
    const days = parseInt(btn.getAttribute('data-days'), 10);
    if (!days || days === state.flowsDays) return;
    state.flowsDays = days;
    $$('.pr-btn', wrap).forEach(b => b.classList.toggle('active', b === btn));
    const out = $('#flows-wrap');
    if (out) out.innerHTML = '<div class="pension-empty muted small">불러오는 중…</div>';
    loadKrxInvestorFlows();
  });
}

const FLOWS_REFRESH_MS = 10 * 60 * 1000; // 10분마다 자동 갱신 (서버 캐시 TTL 과 동일)

async function loadKrxInvestorFlows() {
  const out = $('#flows-wrap');
  if (!out) return;
  const days = state.flowsDays || 30;
  try {
    // 연기금·외국인 동시 호출 (각 1회로 매수·매도 모두 얻음)
    const [pensionRes, foreignRes] = await Promise.all([
      fetch(`/api/krx-investor-flows?investor=pension&days=${days}&market=ALL&limit=10`, { credentials: 'same-origin' }).then(r => r.json()).catch(() => null),
      fetch(`/api/krx-investor-flows?investor=foreign&days=${days}&market=ALL&limit=10`, { credentials: 'same-origin' }).then(r => r.json()).catch(() => null),
    ]);
    fillKrxInvestorFlows(pensionRes, foreignRes);
  } catch (e) {
    console.warn('[stock] investor-flows fetch failed', e);
    out.innerHTML = '<div class="pension-empty muted small">네트워크 오류</div>';
  } finally {
    // 성공/실패 무관하게 다음 갱신 예약 (실패해도 10분 뒤 재시도).
    state.flowsNextRefreshAt = Date.now() + FLOWS_REFRESH_MS;
    updateFlowsRefreshNote();
    ensureFlowsTicker();
  }
}

// 표 위 안내 문구 갱신 — "10분마다 자동 갱신 · 다음 갱신 N분 후".
function updateFlowsRefreshNote() {
  const note = $('#flows-refresh-note');
  if (!note) return;
  const ms = (state.flowsNextRefreshAt || 0) - Date.now();
  if (ms <= 0) {
    note.textContent = '🕒 갱신 중…';
    return;
  }
  const mins = Math.max(0, Math.ceil(ms / 60000));
  note.textContent = `🕒 10분마다 자동 갱신 · 다음 갱신 ${mins}분 후`;
}

// 1분 간격 틱 — 카운트다운 표시 + 시간 지나면 자동 갱신.
function ensureFlowsTicker() {
  if (state.flowsTicker) return;
  state.flowsTicker = setInterval(tickFlows, 60 * 1000);
}
function tickFlows() {
  if (state.tab !== 'stock' || document.hidden) return; // 다른 탭·숨은 탭이면 쉬었다가, 돌아오면 재개
  if (Date.now() >= (state.flowsNextRefreshAt || 0)) {
    state.flowsNextRefreshAt = Date.now() + FLOWS_REFRESH_MS; // 응답 전에 탭을 또 오가도 겹쳐 부르지 않게
    loadKrxInvestorFlows(); // 내부에서 다음 예약 + 노트 갱신
  } else {
    updateFlowsRefreshNote();
  }
}
function stopFlowsTicker() {
  if (state.flowsTicker) {
    clearInterval(state.flowsTicker);
    state.flowsTicker = null;
  }
}

// 순매수/순매도 한 컬럼 렌더 (rank · 종목명 · 금액).
function flowListHtml(title, rows, dir) {
  // dir: 'buy'(빨강) | 'sell'(파랑). 금액 필드는 buy=netBuyVal, sell=netSellVal.
  const cls = dir === 'buy' ? 'up' : 'down';
  if (!rows || !rows.length) {
    return `<div class="flow-col">
      <div class="flow-col-title ${cls}">${esc(title)}</div>
      <div class="pension-empty muted small">데이터 없음</div>
    </div>`;
  }
  const items = rows.map((s, i) => {
    const amt = dir === 'buy' ? s.netBuyVal : s.netSellVal;
    const href = buildNaverStockUrl({ code: String(s.code || '').trim(), name: String(s.name || '').trim(), type: 'stock_kr' });
    const amtTxt = fmtKrwTrillion(Math.abs(amt || 0)).replace(/^\+/, '');
    return `<a class="flow-row" href="${esc(href)}" target="_blank" rel="noopener noreferrer">
      <span class="flow-rank">${i + 1}</span>
      <span class="flow-name">${esc(s.name || s.code || '—')}</span>
      <span class="flow-amt ${cls}">${esc(amtTxt)}</span>
    </a>`;
  }).join('');
  return `<div class="flow-col">
    <div class="flow-col-title ${cls}">${esc(title)}</div>
    <div class="flow-list">${items}</div>
  </div>`;
}

function flowBlockHtml(label, payload) {
  if (!payload || !payload.ok) {
    const msg = (payload && (payload.error)) || 'KRX 응답 없음';
    return `<div class="flow-block">
      <div class="flow-block-title">${esc(label)}</div>
      <div class="pension-empty muted small">${esc(msg)}
        <br><span class="muted">KRX 로그인/응답 문제일 수 있습니다 (/api/krx-auth-check 확인).</span>
      </div>
    </div>`;
  }
  return `<div class="flow-block">
    <div class="flow-block-title">${esc(label)} <span class="muted small">최근 ${esc(String(payload.daysBack || ''))}일</span></div>
    <div class="flow-cols">
      ${flowListHtml('순매수 상위', payload.buy, 'buy')}
      ${flowListHtml('순매도 상위', payload.sell, 'sell')}
    </div>
  </div>`;
}

function fillKrxInvestorFlows(pensionRes, foreignRes) {
  const out = $('#flows-wrap');
  if (!out) return;
  out.innerHTML = flowBlockHtml('연기금', pensionRes) + flowBlockHtml('외국인', foreignRes);
}

// ============ 연기금 일별 순매수 거래대금 (KRX 정보데이터시스템) ============

function setupKrxPensionRange() {
  const wrap = $('#krx-pension-range');
  if (!wrap || wrap.dataset.wired === '1') return;
  wrap.dataset.wired = '1';
  wrap.addEventListener('click', (ev) => {
    const btn = ev.target.closest('.pr-btn');
    if (!btn) return;
    const days = parseInt(btn.getAttribute('data-days'), 10);
    if (!days || days === state.krxPensionDays) return;
    state.krxPensionDays = days;
    $$('.pr-btn', wrap).forEach(b => b.classList.toggle('active', b === btn));
    const out = $('#krx-pension-wrap');
    if (out) out.innerHTML = '<div class="pension-empty muted small">불러오는 중…</div>';
    loadKrxPensionTrading();
  });
}

async function loadKrxPensionTrading() {
  const out = $('#krx-pension-wrap');
  if (!out) return;
  const days = state.krxPensionDays || 30;
  try {
    const r = await fetch(`/api/krx-pension-trading?days=${days}&market=ALL`, { credentials: 'same-origin' });
    if (!r.ok) {
      out.innerHTML = `<div class="pension-empty muted small">KRX 데이터를 불러올 수 없습니다 (${r.status})</div>`;
      return;
    }
    const j = await r.json();
    if (!j.ok) {
      out.innerHTML = `<div class="pension-empty muted small">
        ${esc(j.error || 'KRX 응답 없음')}
        <br><span class="muted">KRX 정보데이터시스템 (data.krx.co.kr) 이 일시적으로 응답하지 않거나 endpoint 가 변경됐을 수 있습니다.</span>
      </div>`;
      return;
    }
    fillKrxPensionTrading(j);
  } catch (e) {
    console.warn('[stock] krx-pension fetch failed', e);
    out.innerHTML = '<div class="pension-empty muted small">네트워크 오류</div>';
  }
}

function fmtKrwTrillion(n) {
  // 원 단위 입력 → 자동 단위 (조/억).
  if (n == null || !isFinite(n)) return '—';
  const sign = n < 0 ? '-' : (n > 0 ? '+' : '');
  const abs = Math.abs(n);
  if (abs >= 1e12) return `${sign}${(abs / 1e12).toFixed(2)}조원`;
  if (abs >= 1e8)  return `${sign}${(abs / 1e8).toFixed(1)}억원`;
  return `${sign}${Math.round(abs).toLocaleString('ko-KR')}원`;
}

function fillKrxPensionTrading(payload) {
  const out = $('#krx-pension-wrap');
  if (!out) return;
  const rows = Array.isArray(payload.rows) ? payload.rows : [];
  if (!rows.length) {
    out.innerHTML = '<div class="pension-empty muted small">최근 거래일 데이터 없음</div>';
    return;
  }
  const s = payload.summary || { buyDays: 0, sellDays: 0, netSum: 0 };
  const netSumCls = s.netSum > 0 ? 'up' : s.netSum < 0 ? 'down' : '';
  const summaryHtml = `
    <div class="pension-summary krx-pension-summary">
      <div class="pension-summary-cell">
        <div class="ps-label">매수 우세 일수</div>
        <div class="ps-value up">${s.buyDays}일</div>
      </div>
      <div class="pension-summary-cell">
        <div class="ps-label">매도 우세 일수</div>
        <div class="ps-value down">${s.sellDays}일</div>
      </div>
      <div class="pension-summary-cell">
        <div class="ps-label">누적 순매수</div>
        <div class="ps-value ${netSumCls}">${esc(fmtKrwTrillion(s.netSum))}</div>
      </div>
    </div>`;
  // 차트용 그래프 (Chart.js 막대) + 최근 5일 텍스트 요약.
  const sourceHtml = `<div class="pension-source muted small">데이터 출처: <a href="${esc(payload.sourceUrl || '')}" target="_blank" rel="noopener noreferrer">KRX 정보데이터시스템</a></div>`;
  const chartHtml = `
    <div class="krx-pension-chart-wrap">
      <canvas id="krx-pension-chart" height="180"></canvas>
    </div>`;
  // 최근 5일 표.
  const recent = rows.slice(0, 5);
  const tableHtml = `
    <table class="pension-table krx-pension-table">
      <thead><tr><th>거래일</th><th class="num">순매수 거래대금</th><th>방향</th></tr></thead>
      <tbody>
        ${recent.map(r => {
          const cls = r.netBuyValue > 0 ? 'up' : r.netBuyValue < 0 ? 'down' : '';
          const dir = r.netBuyValue > 0 ? '매수 우세' : r.netBuyValue < 0 ? '매도 우세' : '관망';
          return `<tr>
            <td class="muted">${esc(r.date)}</td>
            <td class="num ${cls}">${esc(fmtKrwTrillion(r.netBuyValue))}</td>
            <td class="${cls}">${esc(dir)}</td>
          </tr>`;
        }).join('')}
      </tbody>
    </table>`;
  out.innerHTML = sourceHtml + summaryHtml + chartHtml + tableHtml;
  renderKrxPensionChart(rows);
}

function renderKrxPensionChart(rows) {
  const canvas = document.getElementById('krx-pension-chart');
  if (!canvas || typeof Chart === 'undefined') return;
  // 차트는 오래된 → 최근 순.
  const sorted = [...rows].sort((a, b) => (a.date || '').localeCompare(b.date || ''));
  const labels = sorted.map(r => r.date.slice(5)); // MM-DD
  const values = sorted.map(r => r.netBuyValue / 1e8); // 억원 단위
  const colors = values.map(v => v >= 0 ? '#F04452' : '#3182F6');
  if (state.charts && state.charts.krxPension) {
    try { state.charts.krxPension.destroy(); } catch {}
  }
  state.charts = state.charts || {};
  state.charts.krxPension = new Chart(canvas, {
    type: 'bar',
    data: {
      labels,
      datasets: [{
        data: values,
        backgroundColor: colors,
        borderWidth: 0,
        borderRadius: 3,
      }],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: (ctx) => `${(ctx.parsed.y >= 0 ? '+' : '')}${ctx.parsed.y.toFixed(1)}억원`,
          },
        },
      },
      scales: {
        x: { grid: { display: false }, ticks: { font: { size: 10 } } },
        y: { grid: { color: 'rgba(0,0,0,0.05)' }, ticks: { font: { size: 10 }, callback: (v) => v + '억' } },
      },
    },
  });
}

// ============ 국민연금 매수/매도 (DART 대량보유 공시 기반) ============

function setupPensionRange() {
  const wrap = $('#pension-range');
  if (!wrap || wrap.dataset.wired === '1') return;
  wrap.dataset.wired = '1';
  wrap.addEventListener('click', (ev) => {
    const btn = ev.target.closest('.pr-btn');
    if (!btn) return;
    const days = parseInt(btn.getAttribute('data-days'), 10);
    if (!days || days === state.pensionDays) return;
    state.pensionDays = days;
    $$('.pr-btn', wrap).forEach(b => b.classList.toggle('active', b === btn));
    const out = $('#pension-wrap');
    if (out) out.innerHTML = '<div class="pension-empty muted small">불러오는 중…</div>';
    loadPensionFlows();
  });
}

async function loadPensionFlows() {
  const out = $('#pension-wrap');
  if (!out) return;
  const days = state.pensionDays || 30;
  try {
    const r = await fetch(`/api/pension-flows?days=${days}`, { credentials: 'same-origin' });
    if (!r.ok) {
      out.innerHTML = `<div class="pension-empty muted small">데이터를 불러올 수 없습니다 (${r.status})</div>`;
      return;
    }
    const j = await r.json();
    if (!j.ok) {
      const trace = j.sourceTrace || {};
      const dartLine = trace.dart
        ? `• <strong>DART</strong>: ${trace.dart.tried === false
            ? esc(trace.dart.reason || '미시도')
            : trace.dart.ok
              ? `정상 (rows ${trace.dart.rows}, totalReports ${trace.dart.totalReports})`
              : `status ${esc(String(trace.dart.status || '-'))} · ${esc(trace.dart.message || '응답 이상')}`
          }`
        : '';
      const giLine = trace.goinsider
        ? `• <strong>goinsider</strong>: ${trace.goinsider.ok
            ? `rows ${trace.goinsider.rows}`
            : `${esc(trace.goinsider.reason || '응답 이상')}${
                trace.goinsider.debug
                  ? ` (HTML ${trace.goinsider.debug.bodyLength}B, &lt;tr&gt; ${trace.goinsider.debug.trCount}개, 6자리 코드 ${trace.goinsider.debug.code6Count}개${trace.goinsider.debug.hasCloudflare ? ', Cloudflare 차단' : ''})`
                  : ''
              }`
          }`
        : '';
      const traceHtml = [dartLine, giLine].filter(Boolean).join('<br>');
      out.innerHTML = `<div class="pension-empty muted small">
        ${esc(j.error || '데이터 없음')}
        ${traceHtml ? `<div class="pension-trace">${traceHtml}</div>` : ''}
      </div>`;
      return;
    }
    fillPensionTable(j);
  } catch (e) {
    console.warn('[stock] pension fetch failed', e);
    out.innerHTML = '<div class="pension-empty muted small">네트워크 오류</div>';
  }
}

function pensionTypeBadge(type) {
  const map = {
    buy:     { label: '매수',  cls: 'pension-badge--buy' },
    sell:    { label: '매도',  cls: 'pension-badge--sell' },
    new:     { label: '신규',  cls: 'pension-badge--new' },
    hold:    { label: '유지',  cls: 'pension-badge--hold' },
    unknown: { label: '—',    cls: 'pension-badge--unknown' },
  };
  return map[type] || map.unknown;
}

function fmtPensionQty(n) {
  if (n == null || !isFinite(n)) return '—';
  const abs = Math.abs(n);
  if (abs >= 1e8) return (n / 1e8).toFixed(2) + '억주';
  if (abs >= 1e4) return (n / 1e4).toFixed(1) + '만주';
  return Math.round(n).toLocaleString('ko-KR') + '주';
}
function fmtPensionRate(n) {
  if (n == null || !isFinite(n)) return '—';
  return (n >= 0 ? '+' : '') + n.toFixed(2) + '%';
}

function buildNaverStockUrlFromCode(stockCode, corpName) {
  if (stockCode && /^\d{6}$/.test(stockCode)) {
    return `https://stock.naver.com/domestic/stock/${stockCode}/total`;
  }
  return `https://stock.naver.com/search?query=${encodeURIComponent(corpName || stockCode || '')}`;
}

// 도넛 차트용 색상 — Liquid Ledger 톤(파스텔 한국 빨/파/그린/옐로) + 보조 색.
const PENSION_DONUT_COLORS = [
  '#3182F6', '#F04452', '#5BE0B8', '#FFC93C', '#9B7CE5',
  '#F08E5B', '#5BB7F0', '#E07CB5', '#7CE0A0', '#E0CB7C',
  '#A0A0A0', '#506B85', '#8FA8C8', '#C8728F', '#6FB89E',
];

function fillPensionTable(payload) {
  const out = $('#pension-wrap');
  if (!out) return;
  const rows = Array.isArray(payload.rows) ? payload.rows : [];
  const source = payload.source || null;
  const sourceLabel = source === 'dart'
    ? 'DART 전자공시'
    : source === 'goinsider'
      ? 'goinsider.kr (DART 공시 가공)'
      : '';
  const sourceLink = source === 'goinsider' ? (payload.sourceUrl || 'https://goinsider.kr/entity/national-pension') : '';
  if (!rows.length) {
    const dm = payload.dartMeta || {};
    const status = dm.lastStatus;
    const days = esc(String(payload.daysBack || state.pensionDays));
    let body = '';
    if (status === '010' || status === '011') {
      body = `
        <strong>DART 인증키가 인증되지 않았습니다.</strong> (status ${esc(status)})<br>
        ${esc(dm.lastMessage || '')}
        <br><br>발급 직후라면 DART 측 인증 처리에 1-2시간 걸릴 수 있습니다.
        Render 환경변수 <code>DART_API_KEY</code> 가 정확히 입력됐는지, 서비스 재배포 되었는지 확인해주세요.`;
    } else if (status === '020' || status === '021') {
      body = `<strong>DART 호출 한도 초과</strong> (${esc(status)}) — ${esc(dm.lastMessage || '')}<br>일일 1만 호출 제한. 자정(KST) 이후 재시도.`;
    } else if (status === '012') {
      body = `<strong>DART 가 이 IP 의 접근을 차단</strong> (012). Render 데이터센터 IP 가 일부 차단되었을 수 있습니다.`;
    } else if (status === '013') {
      body = `지난 ${days}일간 DART 공시는 ${esc(String(payload.totalReports || 0))}건이지만, 그 중 국민연금공단 보고는 0건입니다. 기간을 늘려보세요 (90일 권장).`;
    } else if (status === '000' || !status) {
      body = `지난 ${days}일간 국민연금공단의 대량보유 공시가 없습니다.${payload.totalReports ? ` (전체 ${esc(String(payload.totalReports))}건 중 0건 매칭)` : ''}`;
    } else {
      body = `<strong>DART status ${esc(status)}:</strong> ${esc(dm.lastMessage || '응답 이상')}`;
    }
    out.innerHTML = `<div class="pension-empty muted small">${body}</div>`;
    return;
  }
  // 요약 카운트
  const counts = { buy: 0, sell: 0, new: 0, hold: 0, unknown: 0 };
  for (const r of rows) counts[r.type] = (counts[r.type] || 0) + 1;
  const summaryHtml = `
    <div class="pension-summary">
      <div class="pension-summary-cell">
        <div class="ps-label">매수·신규</div>
        <div class="ps-value up">${counts.buy + counts.new}건</div>
      </div>
      <div class="pension-summary-cell">
        <div class="ps-label">매도</div>
        <div class="ps-value down">${counts.sell}건</div>
      </div>
      <div class="pension-summary-cell">
        <div class="ps-label">전체 공시</div>
        <div class="ps-value">${rows.length}건</div>
      </div>
    </div>`;
  const tableHtml = `
    <table class="pension-table">
      <thead>
        <tr>
          <th>접수일</th>
          <th>종목</th>
          <th>구분</th>
          <th class="num">변동 수량</th>
          <th class="num">변동 비율</th>
          <th class="num hide-sm">보유 비율</th>
          <th class="hide-sm">DART</th>
        </tr>
      </thead>
      <tbody>
        ${rows.map(r => {
          const badge = pensionTypeBadge(r.type);
          const stockHref = safeHttpUrl(buildNaverStockUrlFromCode(r.stockCode, r.corpName));
          const dartHref = safeHttpUrl(r.dartUrl);
          const qtyCls = (r.changeQty == null) ? '' : (r.changeQty >= 0 ? 'up' : 'down');
          const rateCls = (r.changeRate == null) ? '' : (r.changeRate >= 0 ? 'up' : 'down');
          return `
          <tr>
            <td class="muted">${esc(r.rceptDt || '—')}</td>
            <td>
              <a class="pension-corp" href="${esc(stockHref)}" target="_blank" rel="noopener noreferrer" style="text-decoration:none; color:inherit;">
                <span class="pension-corp-name">${esc(r.corpName || '—')}</span>
                <span class="pension-corp-code">${esc(r.stockCode || '')}</span>
              </a>
            </td>
            <td><span class="pension-badge ${badge.cls}">${esc(badge.label)}</span></td>
            <td class="num ${qtyCls}">${esc(fmtPensionQty(r.changeQty))}</td>
            <td class="num ${rateCls}">${esc(fmtPensionRate(r.changeRate))}</td>
            <td class="num hide-sm">${esc(r.holdingRate != null ? r.holdingRate.toFixed(2) + '%' : '—')}</td>
            <td class="hide-sm">${dartHref ? `<a class="pension-dart-link" href="${esc(dartHref)}" target="_blank" rel="noopener noreferrer">공시 보기 →</a>` : '<span class="muted">—</span>'}</td>
          </tr>`;
        }).join('')}
      </tbody>
    </table>`;
  // 도넛: 종목별 holdingQty 비중 (상위 12개 + '기타').
  const holdings = Array.isArray(payload.holdings) ? payload.holdings : [];
  const donutHtml = holdings.length ? buildPensionDonutHtml(holdings) : '';
  const sourceHtml = sourceLabel
    ? `<div class="pension-source muted small">데이터 출처: ${
        sourceLink
          ? `<a href="${esc(sourceLink)}" target="_blank" rel="noopener noreferrer">${esc(sourceLabel)}</a>`
          : esc(sourceLabel)
      }</div>`
    : '';
  out.innerHTML = sourceHtml + summaryHtml + donutHtml + tableHtml;
  if (donutHtml) renderPensionDonut(holdings);
}

function buildPensionDonutHtml(holdings) {
  const total = holdings.length;
  return `
    <div class="pension-holdings">
      <div class="pension-holdings-title">국민연금 보유 종목 (5% 이상)</div>
      <div class="pension-holdings-sub">최근 공시 기준 종목별 보유 주식수 비중 · 총 ${esc(String(total))}개 종목</div>
      <div class="pension-holdings-body">
        <div class="pension-doughnut-wrap">
          <canvas id="pension-donut-canvas"></canvas>
          <div class="pension-doughnut-center">
            <div class="pdc-lab">종목수</div>
            <div class="pdc-val">${esc(String(total))}</div>
            <div class="pdc-sub">5% 이상 보유</div>
          </div>
        </div>
        <div class="pension-legend" id="pension-donut-legend"></div>
      </div>
    </div>`;
}

function renderPensionDonut(holdings) {
  const canvas = document.getElementById('pension-donut-canvas');
  const legend = document.getElementById('pension-donut-legend');
  if (!canvas || typeof Chart === 'undefined') return;

  // holdingQty 가 없는 항목은 holdingRate × 임의값으로 대체 (시각화용)
  const withQty = holdings.map(h => ({
    ...h,
    weight: (h.holdingQty != null && h.holdingQty > 0)
      ? h.holdingQty
      : (h.holdingRate != null ? h.holdingRate * 1e6 : 0),
  })).filter(h => h.weight > 0);

  if (!withQty.length) return;

  // 상위 12개 + 그 외 '기타' 합산
  const TOP_N = 12;
  let labels, values, codes, rates;
  if (withQty.length > TOP_N) {
    const top = withQty.slice(0, TOP_N);
    const rest = withQty.slice(TOP_N);
    const restSum = rest.reduce((s, h) => s + h.weight, 0);
    labels = top.map(h => h.corpName).concat(['기타']);
    values = top.map(h => h.weight).concat([restSum]);
    codes  = top.map(h => h.stockCode || '').concat(['']);
    rates  = top.map(h => h.holdingRate).concat([null]);
  } else {
    labels = withQty.map(h => h.corpName);
    values = withQty.map(h => h.weight);
    codes  = withQty.map(h => h.stockCode || '');
    rates  = withQty.map(h => h.holdingRate);
  }
  const colors = labels.map((_, i) => PENSION_DONUT_COLORS[i % PENSION_DONUT_COLORS.length]);
  const totalW = values.reduce((s, v) => s + v, 0);

  // 기존 차트 파괴 (탭 재진입/기간 변경 시 누수 방지)
  if (state.charts && state.charts.pensionDonut) {
    try { state.charts.pensionDonut.destroy(); } catch {}
  }
  state.charts = state.charts || {};

  state.charts.pensionDonut = new Chart(canvas.getContext('2d'), {
    type: 'doughnut',
    data: {
      labels,
      datasets: [{
        data: values,
        backgroundColor: colors,
        borderColor: '#fff',
        borderWidth: 2,
        hoverOffset: 6,
      }],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      cutout: '65%',
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: (ctx) => {
              const v = ctx.parsed;
              const pct = totalW > 0 ? (v / totalW) * 100 : 0;
              const rate = rates[ctx.dataIndex];
              const rateStr = rate != null ? ` · 지분율 ${rate.toFixed(2)}%` : '';
              return `${ctx.label}: ${pct.toFixed(1)}%${rateStr}`;
            },
          },
        },
      },
    },
  });

  // 범례 — DOM 노드로 안전하게 구성 (XSS 방지)
  if (legend) {
    while (legend.firstChild) legend.removeChild(legend.firstChild);
    labels.forEach((label, i) => {
      const code = codes[i];
      const rate = rates[i];
      const pct = totalW > 0 ? (values[i] / totalW) * 100 : 0;
      const row = document.createElement('a');
      row.className = 'pension-legend-row';
      const href = safeHttpUrl(buildNaverStockUrlFromCode(code, label));
      if (href && label !== '기타') {
        row.href = href;
        row.target = '_blank';
        row.rel = 'noopener noreferrer';
      }
      const sw = document.createElement('span');
      sw.className = 'pl-swatch';
      sw.style.background = colors[i];
      const nm = document.createElement('span');
      nm.className = 'pl-name';
      nm.textContent = label;
      const rt = document.createElement('span');
      rt.className = 'pl-rate';
      rt.textContent = rate != null ? `${rate.toFixed(2)}% · ${pct.toFixed(1)}%` : `${pct.toFixed(1)}%`;
      row.appendChild(sw);
      row.appendChild(nm);
      row.appendChild(rt);
      legend.appendChild(row);
    });
  }
}

// ============================================================
// 주식 캘린더 (market calendar · mc-)
// 서버의 /api/market-calendar 큐레이션 일정을 월간 달력으로 표시.
// 모든 날짜·시각은 한국시간(KST) 기준으로 저장·표시한다.
// ============================================================
const mcState = {
  loaded: false,
  loading: false,
  bound: false,
  events: [],       // curated + mine 을 합친 최종 표시 목록
  curated: [],      // [{ id, date, time, title, cat, imp, impact, desc, usNote, est }]
  mine: [],         // 보유 종목 실적 (mine:true). curated 와 별도로 들고 있어야 재조회 시 중복되지 않는다.
  mineLoaded: false,
  mineLoading: false,
  mineSig: '',      // 보유 종목 목록의 서명 — 종목이 바뀌면 다시 조회한다
  guides: [],
  months: [],       // 데이터에 존재하는 'YYYY-MM' 오름차순
  monthIdx: 0,      // months 배열 내 현재 위치
  selected: null,   // 'YYYY-MM-DD'
  renderedDate: null,  // 마지막 렌더 시점의 todayKST() — 자정 경과 감지용
  meta: null,       // { updatedAt, disclaimer } — dstEndDate·marketHours 는 읽는 곳이 없어 뺐다(2026-09-24)
};

const MC_WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];
// 카테고리별 점 색상 — 라이트 테마 대비 확보용 고정값
const MC_CAT_COLOR = {
  '연준':     '#7E5BEF',
  '경제지표': '#FF8A3D',
  '실적':     '#3182F6',
  '휴장':     '#B0B8C1',
  '기타':     '#0AC17B',
};

function mcPad(n) { return String(n).padStart(2, '0'); }
function mcParseYMD(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}
function mcKoreanDate(ymd) {
  const d = mcParseYMD(ymd);
  if (!d) return String(ymd || '');
  return `${d.getMonth() + 1}월 ${d.getDate()}일(${MC_WEEKDAYS[d.getDay()]})`;
}
function mcEventsOn(ymd) {
  return mcState.events.filter(e => e.date === ymd).sort((a, b) => b.imp - a.imp);
}
// 해당 연도의 n번째 특정 요일 날짜를 YYYY-MM-DD 로 돌려준다 (일요일 기준).
function mcNthSundayYMD(year, monthIdx, nth) {
  const first = new Date(Date.UTC(year, monthIdx, 1));
  const day = 1 + ((7 - first.getUTCDay()) % 7) + 7 * (nth - 1);
  return `${year}-${mcPad(monthIdx + 1)}-${mcPad(day)}`;
}
// 미국 서머타임은 3월 둘째 일요일에 시작해 11월 첫째 일요일에 끝난다
// (Energy Policy Act of 2005). 서머타임 기간에는 한국시간 기준 개장/마감이
// 1시간씩 이르다. 연도별로 산출하므로 해가 바뀌어도 계속 맞는다.
function mcMarketHours(ymd) {
  const year = Number(String(ymd).slice(0, 4));
  const dstStart = mcNthSundayYMD(year, 2, 2);   // 3월 둘째 일요일
  const dstEnd = mcNthSundayYMD(year, 10, 1);    // 11월 첫째 일요일
  // 시작일은 새벽 2시에 DST 진입이라 당일부터 적용, 종료일은 새벽 2시에 해제라 당일 제외.
  return (ymd >= dstStart && ymd < dstEnd)
    ? { open: '밤 10:30', close: '새벽 5:00', dst: true }
    : { open: '밤 11:30', close: '새벽 6:00', dst: false };
}

// ---------- 보유 종목 실적 일정 ----------

// 계좌·증권계좌 holdings 에서 주식만 추린다 (크립토·현금은 실적 개념이 없다).
function mcCollectOwnedStocks() {
  const out = [];
  const seen = new Set();
  const push = (type, ticker, label) => {
    if (!['stock_kr', 'stock_us'].includes(type)) return;
    const tk = String(ticker || '').trim();
    if (!tk) return;
    const key = type + ':' + tk.toUpperCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ type, ticker: tk, label: String(label || '').trim() || tk });
  };
  for (const a of state.accounts || []) {
    if (['stock_kr', 'stock_us'].includes(a.type)) {
      push(a.type, a.ticker, a.label);
    } else if (a.type === 'brokerage' && Array.isArray(a.holdings)) {
      for (const h of a.holdings) push(h.assetType, h.ticker, h.label);
    }
  }
  return out;
}

function mcFmtBig(n, currency) {
  if (n == null || !isFinite(n)) return '';
  if (currency === 'KRW') {
    if (Math.abs(n) >= 1e12) return `${(n / 1e12).toFixed(1)}조원`;
    if (Math.abs(n) >= 1e8) return `${Math.round(n / 1e8).toLocaleString('ko-KR')}억원`;
    return `${Math.round(n).toLocaleString('ko-KR')}원`;
  }
  if (Math.abs(n) >= 1e9) return `$${(n / 1e9).toFixed(1)}B`;
  if (Math.abs(n) >= 1e6) return `$${(n / 1e6).toFixed(0)}M`;
  return `$${Math.round(n).toLocaleString('en-US')}`;
}

// 서버가 준 실적일을 캘린더 이벤트 형태로 바꾼다.
// 중요도는 ★★ 고정 — 보유 종목이 많아도 '이달의 핵심'(★★★ 전용)이 실적으로 도배되지 않게.
function mcEarningsToEvent(it) {
  const isUS = it.type === 'stock_us';
  const label = it.label && it.label !== it.ticker ? it.label : (it.name || it.ticker);
  const title = `${label}(${it.ticker}) 실적 발표`;
  const parts = [];
  if (it.epsAvg != null && isFinite(it.epsAvg)) {
    parts.push(`컨센서스 EPS ${it.currency === 'KRW'
      ? Math.round(it.epsAvg).toLocaleString('ko-KR') + '원'
      : it.epsAvg.toFixed(2)}`);
  }
  const rev = mcFmtBig(it.revAvg, it.currency);
  if (rev) parts.push(`예상 매출 ${rev}`);
  const isDart = it.source === 'dart';
  const desc = '보유 중인 종목입니다.' + (parts.length ? ' ' + parts.join(' · ') + '.' : '')
    + (isDart ? ' 기업이 DART 에 신고한 결산실적 공시예정일입니다.' : '')
    + (it.dateEnd ? ` 발표일이 ${mcKoreanDate(it.date)}~${mcKoreanDate(it.dateEnd)} 구간으로만 공시돼 시작일 기준으로 표시합니다.` : '');
  // 출처에 따라 신뢰도 안내를 다르게 — DART 는 기업이 직접 신고한 예정일, Yahoo 는 추정치다.
  const usNote = isUS
    ? '미국 장 마감 후 발표라 한국시간으로는 다음 날 새벽입니다. 확정 전이면 하루 이틀 움직일 수 있습니다.'
    : isDart
      ? '기업이 예정일을 변경 공시하면 바뀔 수 있습니다.'
      : '해외 데이터 기준 추정일입니다. 이 종목은 공시예정일을 신고하지 않아 실제 발표일과 다를 수 있습니다.';
  return {
    id: `mine-${it.type}-${it.ticker}`,
    date: it.date,
    time: isUS ? '새벽 (미국 장 마감 후)' : '장중~마감 후',
    title,
    cat: '실적',
    imp: 2,
    impact: '중간',
    desc,
    usNote,
    est: !!it.est,
    mine: true,
    source: it.source || '',
  };
}

// 큐레이션 일정과 겹치면 큐레이션 쪽을 남긴다 (설명이 더 자세하다).
// 같은 날 + 실적 카테고리 + 제목에 내 종목의 티커나 이름이 들어 있으면 중복으로 본다.
function mcIsDuplicateOfCurated(ev, it) {
  return mcState.curated.some(c => {
    if (c.date !== ev.date || c.cat !== '실적') return false;
    const t = c.title.toUpperCase();
    if (t.includes(String(it.ticker).toUpperCase())) return true;
    const label = String(it.label || '').trim();
    return label.length >= 2 && c.title.includes(label);
  });
}

function mcMergeEvents() {
  const mine = mcState.mine.filter(e => !mcState.curated.some(c => c.date === e.date && c.title === e.title));
  mcState.events = mcState.curated.concat(mine);
  // 데이터에 실제로 존재하는 달만 탐색 대상으로 삼는다 (하드코딩된 연/월 범위 제거).
  mcState.months = Array.from(new Set(mcState.events.map(e => e.date.slice(0, 7)))).sort();
}

async function loadMyEarnings() {
  const owned = mcCollectOwnedStocks();
  const sig = owned.map(o => `${o.type}:${o.ticker}`).sort().join(',');
  // 보유 종목이 그대로면 다시 부르지 않는다. 종목을 추가·삭제하면 서명이 바뀌어 재조회된다.
  if (mcState.mineLoaded && mcState.mineSig === sig) return;
  if (mcState.mineLoading) return;
  if (!owned.length) {
    mcState.mine = [];
    mcState.mineSig = sig;
    mcState.mineLoaded = true;
    mcMergeEvents();
    return;
  }
  mcState.mineLoading = true;
  try {
    const j = await apiPost(API.earningsCalendar, {
      tickers: owned.map(o => ({ type: o.type, ticker: o.ticker })),
    });
    const items = Array.isArray(j && j.items) ? j.items : [];
    const byKey = new Map(owned.map(o => [`${o.type}:${o.ticker.toUpperCase()}`, o]));
    const evs = [];
    for (const it of items) {
      if (!it || !/^\d{4}-\d{2}-\d{2}$/.test(it.date)) continue;
      const own = byKey.get(`${it.type}:${String(it.ticker).toUpperCase()}`);
      const merged = { ...it, label: own ? own.label : it.ticker };
      const ev = mcEarningsToEvent(merged);
      if (mcIsDuplicateOfCurated(ev, merged)) continue;
      evs.push(ev);
    }
    mcState.mine = evs;
    mcState.mineSig = sig;
    mcState.mineLoaded = true;
    mcMergeEvents();
  } catch (e) {
    // 실적 조회 실패는 캘린더 전체를 막지 않는다 — 큐레이션 일정은 그대로 보여준다.
    console.warn('my earnings fail', e);
    mcState.mineLoaded = false;
  } finally {
    mcState.mineLoading = false;
  }
}

async function loadMarketCalendar() {
  if (mcState.loading) return;
  mcState.loading = true;
  try {
    const r = await fetch(API.marketCalendar);
    const j = await r.json();
    if (!j || !j.ok) throw new Error((j && j.error) || 'load failed');

    const evs = Array.isArray(j.events) ? j.events : [];
    mcState.curated = evs
      .filter(e => e && /^\d{4}-\d{2}-\d{2}$/.test(e.date) && e.title)
      .map(e => ({
        id: String(e.id || ''),
        date: e.date,
        time: String(e.time || ''),
        title: String(e.title),
        cat: MC_CAT_COLOR[e.cat] ? e.cat : '기타',
        imp: Math.min(3, Math.max(1, Number(e.imp) || 1)),
        impact: String(e.impact || ''),
        desc: String(e.desc || ''),
        usNote: String(e.usNote || ''),
        est: !!e.est,
      }));
    mcState.guides = Array.isArray(j.guides) ? j.guides : [];
    mcState.meta = {
      updatedAt: j.updatedAt || '',
      disclaimer: j.disclaimer || '',
    };

    mcMergeEvents();
    mcState.loaded = true;
  } catch (e) {
    mcState.loaded = false;
    const grid = $('#mc-grid');
    if (grid) grid.innerHTML = '';
    const day = $('#mc-daypanel');
    if (day) day.innerHTML = `<div class="mc-empty">일정을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.<br><span class="muted small">${esc(e.message)}</span></div>`;
  } finally {
    mcState.loading = false;
  }
}

function renderMarketCalendar() {
  mcBindOnce();
  // 이미 그려둔 상태면 통째로 다시 그리지 않는다 — 보던 달·선택 날짜·아코디언 펼침이 초기화되므로.
  if (mcState.loaded) {
    const today = todayKST();
    // 자정을 넘겼으면 스트립뿐 아니라 그리드의 오늘 표시·상세 패널의 '오늘' 배지까지 함께 갱신한다.
    // (스트립만 갱신하면 한 화면에서 '오늘' 이 서로 다른 두 날짜를 가리킨다.)
    if (mcState.renderedDate !== today) {
      // 사용자가 직접 고른 날짜는 건드리지 않고, "어제의 오늘" 이 선택돼 있을 때만 옮긴다.
      if (mcState.selected === mcState.renderedDate) {
        mcState.selected = mcState.months[mcState.monthIdx] === today.slice(0, 7) ? today : null;
      }
      mcState.renderedDate = today;
      mcRenderHours();
      mcRenderGrid();
      mcRenderDay();
      mcSyncMyEarnings();
      return;
    }
    mcRenderHours();
    mcSyncMyEarnings();
    return;
  }
  const grid = $('#mc-grid');
  if (grid) grid.innerHTML = '<div class="mc-empty" style="grid-column:1/-1;border:none">일정을 불러오는 중…</div>';
  loadMarketCalendar().then(() => {
    if (!mcState.loaded) return;
    mcRenderAll();
    mcSyncMyEarnings();
  });
}

// 보유 종목 실적은 외부 조회라 느릴 수 있다. 큐레이션 일정을 먼저 그려두고,
// 도착하면 보던 달을 유지한 채 달력·상세만 다시 그린다.
function mcSyncMyEarnings() {
  const beforeMonths = mcState.months.slice();
  const curYm = mcState.months[mcState.monthIdx] || null;
  const beforeIds = mcState.mine.map(e => e.id + '@' + e.date).join(',');
  loadMyEarnings().then(() => {
    if (!mcState.loaded) return;
    if (mcState.mine.map(e => e.id + '@' + e.date).join(',') === beforeIds
      && mcState.months.join(',') === beforeMonths.join(',')) return;   // 달라진 게 없으면 재렌더 생략
    // 실적일이 기존에 없던 달에 있으면 months 가 늘어난다 — 보던 달의 인덱스를 다시 찾는다.
    const idx = curYm ? mcState.months.indexOf(curYm) : -1;
    mcState.monthIdx = idx >= 0 ? idx : mcPickInitialMonth();
    mcRenderHours();
    mcRenderMonth();
    // 아코디언(★★★ 전용)에는 ★★ 인 보유 종목 실적이 들어가지 않지만,
    // 달 범위가 바뀌면 "N월 ~ M월 한눈에" 제목이 달라지므로 그때만 다시 그린다.
    if (mcState.months.join(',') !== beforeMonths.join(',')) mcRenderMonths();
  });
}

// 오늘이 포함된 달을 기본으로 열되, 데이터 범위를 벗어나면 가장 가까운 달로.
function mcPickInitialMonth() {
  if (!mcState.months.length) return 0;
  const todayMonth = todayKST().slice(0, 7);
  const exact = mcState.months.indexOf(todayMonth);
  if (exact >= 0) return exact;
  const after = mcState.months.findIndex(m => m > todayMonth);
  return after >= 0 ? after : mcState.months.length - 1;
}

function mcRenderAll() {
  const today = todayKST();
  // 일정이 하나도 없어도 로딩 플레이스홀더는 반드시 걷어내고 가이드·출처는 보여준다.
  // (그냥 return 하면 loaded=true 라 재진입해도 영구히 "불러오는 중" 으로 남는다.)
  if (!mcState.months.length) {
    mcState.renderedDate = today;
    const grid = $('#mc-grid');
    if (grid) grid.innerHTML = '<div class="mc-empty" style="grid-column:1/-1;border:none">표시할 일정이 없습니다.</div>';
    const day = $('#mc-daypanel');
    if (day) day.innerHTML = '';
    mcRenderHours();
    mcRenderMonths();
    mcRenderGuides();
    mcRenderMeta();
    return;
  }
  mcState.monthIdx = mcPickInitialMonth();
  mcState.renderedDate = today;
  mcState.selected = mcState.months[mcState.monthIdx] === today.slice(0, 7) ? today : null;
  mcRenderHours();
  mcRenderMonth();
  mcRenderMonths();
  mcRenderGuides();
  mcRenderMeta();
}

// 달 이동/날짜 선택 후 부분 갱신
function mcRenderMonth() {
  mcRenderGrid();
  mcRenderDay();
  mcRenderKey();
}

function mcRenderHours() {
  const el = $('#mc-hours');
  if (!el) return;
  const today = todayKST();
  const d = mcParseYMD(today);
  const h = mcMarketHours(today);
  const cnt = mcEventsOn(today).length;
  el.innerHTML =
    `<span><b class="tnum">${d ? `${d.getMonth() + 1}월 ${d.getDate()}일 (${MC_WEEKDAYS[d.getDay()]})` : today}</b></span>`
    + `<span>미국 정규장 <b class="tnum">${h.open} ~ ${h.close}</b> ${h.dst ? '(서머타임)' : '(서머타임 해제)'}</span>`
    + `<span>오늘 일정 <b class="mc-hl tnum">${cnt}건</b></span>`;
}

function mcStarsHtml(n) {
  return `<span class="mc-stars tnum" aria-label="중요도 ${n}/3"><span class="on">${'★'.repeat(n)}</span><span class="off">${'★'.repeat(3 - n)}</span></span>`;
}
function mcImpactHtml(im) {
  if (!im) return '';
  const cls = im === '높음' ? 'mc-b-high' : im === '중간' ? 'mc-b-mid' : 'mc-b-low';
  return `<span class="mc-badge ${cls}">영향도 ${esc(im)}</span>`;
}
function mcEvCard(e, hl) {
  return `<div class="mc-ev${hl ? ' is-hl' : ''}">`
    + `<div class="mc-when"><div class="mc-dt">${esc(mcKoreanDate(e.date))}</div>`
    + (e.time ? `<div class="mc-tm">${esc(e.time)}</div>` : '')
    + `</div>`
    + `<div class="mc-body"><div class="mc-name">${esc(e.title)}`
    + (e.mine ? ' <span class="mc-badge mc-b-mine">보유</span>' : '')
    + (e.est ? ' <span class="mc-badge mc-b-est">예상</span>' : '')
    + `</div>`
    + `<div class="mc-badges">${mcStarsHtml(e.imp)}${mcImpactHtml(e.impact)}<span class="mc-badge mc-b-cat">${esc(e.cat)}</span></div>`
    + (e.desc ? `<p class="mc-desc">${esc(e.desc)}</p>` : '')
    + (e.usNote ? `<p class="mc-us">${esc(e.usNote)}</p>` : '')
    + `</div></div>`;
}

function mcRenderGrid() {
  const grid = $('#mc-grid');
  const titleEl = $('#mc-title');
  if (!grid || !mcState.months.length) return;

  const ym = mcState.months[mcState.monthIdx];
  const [y, m] = ym.split('-').map(Number);
  if (titleEl) titleEl.textContent = `${y}년 ${m}월`;
  const prev = $('#mc-prev'); if (prev) prev.disabled = mcState.monthIdx <= 0;
  const next = $('#mc-next'); if (next) next.disabled = mcState.monthIdx >= mcState.months.length - 1;

  const today = todayKST();
  const offset = new Date(y, m - 1, 1).getDay();
  const days = new Date(y, m, 0).getDate();

  let html = '';
  for (let i = 0; i < offset; i++) html += '<div class="mc-cell is-empty"></div>';
  for (let d = 1; d <= days; d++) {
    const ymd = `${y}-${mcPad(m)}-${mcPad(d)}`;
    const evs = mcEventsOn(ymd);
    const isKey = evs.some(e => e.imp === 3);
    const cls = 'mc-cell' + (evs.length ? ' has-ev' : '') + (mcState.selected === ymd ? ' is-sel' : '');
    const dcls = 'mc-d' + (today === ymd ? ' is-today' : isKey ? ' is-key' : '');
    const dots = evs.slice(0, 4).map(e => `<i style="background:${MC_CAT_COLOR[e.cat]}"></i>`).join('');
    let peek = '';
    if (evs.length) {
      const t = evs[0].title;
      const short = t.length > 13 ? t.slice(0, 12) + '…' : t;
      peek = `<span class="mc-peek">${esc(short)}${evs.length > 1 ? ` +${evs.length - 1}` : ''}</span>`;
    }
    html += `<button type="button" class="${cls}" data-mc-ymd="${ymd}">`
      + `<span class="${dcls}">${d}</span>`
      + (dots ? `<span class="mc-dots">${dots}</span>` : '')
      + peek + '</button>';
  }
  grid.innerHTML = html;

  const legend = $('#mc-legend');
  if (legend) {
    legend.innerHTML = Object.entries(MC_CAT_COLOR)
      .map(([c, col]) => `<span><i style="background:${col}"></i>${esc(c)}</span>`).join('')
      + '<span class="mc-hint">날짜를 누르면 아래에 상세 일정이 표시됩니다</span>';
  }
}

function mcRenderDay() {
  const panel = $('#mc-daypanel');
  if (!panel) return;
  if (!mcState.selected) { panel.innerHTML = ''; return; }
  const evs = mcEventsOn(mcState.selected);
  const isToday = todayKST() === mcState.selected;
  let html = `<p class="mc-daytitle">${esc(mcKoreanDate(mcState.selected))} 일정 <span class="mc-cnt tnum">(${evs.length}건)</span>`
    + (isToday ? '<span class="mc-todaybadge">오늘</span>' : '') + '</p>';
  html += evs.length
    ? evs.map(e => mcEvCard(e, e.imp === 3)).join('')
    : '<div class="mc-empty">이날은 등록된 주요 일정이 없습니다.</div>';
  panel.innerHTML = html;
}

function mcRenderKey() {
  const box = $('#mc-keylist');
  const title = $('#mc-key-title');
  if (!box || !mcState.months.length) return;
  const ym = mcState.months[mcState.monthIdx];
  const m = Number(ym.split('-')[1]);
  if (title) title.textContent = `${m}월의 핵심 일정`;
  const evs = mcState.events
    .filter(e => e.date.slice(0, 7) === ym && e.imp === 3)
    .sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
  box.innerHTML = evs.length
    ? evs.map(e => mcEvCard(e, true)).join('')
    : '<div class="mc-empty">이 달에는 ★★★ 일정이 없습니다.</div>';
}

function mcRenderMonths() {
  const box = $('#mc-months');
  if (!box) return;
  const byMonth = new Map();
  mcState.events
    .filter(e => e.imp === 3)
    .sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0)
    .forEach(e => {
      const ym = e.date.slice(0, 7);
      if (!byMonth.has(ym)) byMonth.set(ym, []);
      byMonth.get(ym).push(e);
    });

  const title = $('#mc-months-title');
  if (title && mcState.months.length) {
    const first = mcState.months[0].split('-');
    const last = mcState.months[mcState.months.length - 1].split('-');
    // 데이터가 해를 넘기면 끝 연도도 함께 적는다 ("7월 ~ 1월" 처럼 역행해 보이는 표기 방지).
    const lastLabel = first[0] === last[0]
      ? `${Number(last[1])}월`
      : `${last[0]}년 ${Number(last[1])}월`;
    title.textContent = `${first[0]}년 ${Number(first[1])}월 ~ ${lastLabel} 한눈에`;
  }

  // 여러 해에 걸친 데이터면 아코디언 헤더에도 연도를 붙인다 (마지막 "1월" 이 올해 1월로 오해되지 않도록).
  const multiYear = mcState.months.length
    && mcState.months[0].slice(0, 4) !== mcState.months[mcState.months.length - 1].slice(0, 4);
  box.innerHTML = Array.from(byMonth.entries()).map(([ym, evs]) => {
    const [ay, am] = ym.split('-');
    const mLabel = multiYear ? `${ay}년 ${Number(am)}월` : `${Number(am)}월`;
    const items = evs.map(e =>
      `<li><span class="mc-ld">${esc(mcKoreanDate(e.date))}</span>`
      + `<span class="mc-lt">${esc(e.time)}</span>`
      + `<span class="mc-ln">${esc(e.title)}</span>`
      + (e.est ? ' <span class="mc-badge mc-b-est">예상</span>' : '') + '</li>'
    ).join('');
    return `<div class="mc-acc" data-mc-acc="${ym}">`
      + `<button type="button"><span><span class="mc-mn">${mLabel}</span>`
      + `<span class="mc-mc">핵심 일정 ${evs.length}건</span></span>`
      + `<span class="mc-plus">＋</span></button><ul>${items}</ul></div>`;
  }).join('') || '<div class="mc-empty">표시할 일정이 없습니다.</div>';
}

function mcRenderGuides() {
  const box = $('#mc-guides');
  if (!box) return;
  box.innerHTML = mcState.guides.map(g =>
    '<div class="mc-gcard">'
    + `<h4>${esc(g.title || '')}</h4>`
    + (g.what ? `<p class="mc-lbl">뭐야?</p><p class="mc-t">${esc(g.what)}</p>` : '')
    + (g.why ? `<p class="mc-lbl">왜 중요해?</p><p class="mc-t">${esc(g.why)}</p>` : '')
    + (Array.isArray(g.read) && g.read.length
        ? `<p class="mc-lbl">이렇게 읽어요</p><ul>${g.read.map(r => `<li>${esc(r)}</li>`).join('')}</ul>`
        : '')
    + '</div>'
  ).join('') || '';
}

function mcRenderMeta() {
  const up = $('#mc-updated-at');
  if (up && mcState.meta) {
    up.textContent = mcState.meta.updatedAt ? `${mcState.meta.updatedAt.slice(0, 10)} 기준` : '—';
  }
  const dis = $('#mc-disclaimer');
  if (dis) dis.textContent = (mcState.meta && mcState.meta.disclaimer) || '';
}

// 이벤트 위임 — 그리드/아코디언이 재렌더돼도 리스너를 다시 붙이지 않는다.
function mcBindOnce() {
  if (mcState.bound) return;
  mcState.bound = true;

  const grid = $('#mc-grid');
  if (grid) {
    grid.addEventListener('click', (ev) => {
      const cell = ev.target.closest('[data-mc-ymd]');
      if (!cell) return;
      mcState.selected = cell.getAttribute('data-mc-ymd');
      mcRenderGrid();
      mcRenderDay();
    });
  }

  const months = $('#mc-months');
  if (months) {
    months.addEventListener('click', (ev) => {
      const btn = ev.target.closest('.mc-acc > button');
      if (!btn) return;
      btn.parentElement.classList.toggle('is-open');
    });
  }

  const step = (delta) => {
    const nextIdx = mcState.monthIdx + delta;
    if (nextIdx < 0 || nextIdx >= mcState.months.length) return;
    mcState.monthIdx = nextIdx;
    const today = todayKST();
    mcState.selected = mcState.months[nextIdx] === today.slice(0, 7) ? today : null;
    mcRenderMonth();
  };
  const prev = $('#mc-prev'); if (prev) prev.addEventListener('click', () => step(-1));
  const next = $('#mc-next'); if (next) next.addEventListener('click', () => step(1));

  const todayBtn = $('#mc-today-btn');
  if (todayBtn) {
    todayBtn.addEventListener('click', () => {
      if (!mcState.months.length) return;
      mcState.monthIdx = mcPickInitialMonth();
      const today = todayKST();
      mcState.selected = mcState.months[mcState.monthIdx] === today.slice(0, 7) ? today : null;
      mcRenderMonth();
    });
  }
}

// ledger.js / market.js 가 쓰는 최소한의 통로. 개인 데이터는 여전히 localStorage 안에서만 오간다.
window.SeedBridge = {
  API,
  apiGet,
  apiPost,
  todayKST,
  csvPresets: CSV_PRESETS,
  getTransactions: () => state.transactions,
  setTransactions: (arr) => { state.transactions = Array.isArray(arr) ? arr : []; },
  notifyDataChanged: () => { try { notifyDataChanged(); } catch (e) { /* 동기화 실패는 무시 */ } },
};

window.addEventListener('DOMContentLoaded', boot);

// 서비스 워커 등록. 실패해도 앱은 그대로 동작해야 하므로 조용히 넘어간다.
// localhost 와 https 에서만 등록된다(브라우저 정책).
// 인라인 스크립트로 두면 CSP script-src 에 'unsafe-inline' 이 필요해져서 여기로 옮겼다.
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => { /* 설치 안 돼도 그냥 웹으로 쓴다 */ });
  });
}
})();
