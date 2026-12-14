/* SEED — 주식 하위 메뉴 화면: 주도주 · 주도섹터 · 시장종합 · 증시지도 · 수급 · 뉴스
 *
 * 데이터: 서버 /api/market/* (네이버 금융 = 국장, 야후 파이낸스 = 미장). 차트는 /api/history + stockChart.js.
 * 모든 화면은 국장 → 미국장 순서로 두 덩어리를 보여 준다(위쪽 '전체·국장·미국장' 으로 좁힐 수 있다).
 * 색은 한국식(상승 빨강 / 하락 파랑).
 *
 * 종목·지수를 누르면 종목 상세 시트가 열린다 — 네이버 증권·야후 파이낸스의 종목 화면처럼
 * 가격 머리말 + 기간 탭(1일~5년) + 라인/캔들 차트(거래량·이동평균) + 시세 요약 + 외부 링크.
 */
(function () {
  'use strict';
  if (typeof window === 'undefined') return;

  const PREF_KEY = 'seed:market:prefs';
  const prefs = (() => {
    try { return Object.assign({ focus: 'all', range: '1d', mode: 'line' }, JSON.parse(localStorage.getItem(PREF_KEY) || '{}')); }
    catch (e) { return { focus: 'all', range: '1d', mode: 'line' }; }
  })();
  const savePrefs = () => { try { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)); } catch (e) { /* 저장 못 해도 동작은 한다 */ } };

  const ui = {
    sub: 'leaders',
    active: false,
    sort: { kr: 'change', us: 'change' },
    expanded: new Set(),        // 펼친 섹터 key (mkt:name)
    ranges: {},                 // 시장종합 카드별 기간
    data: {},                   // `${view}:${mkt}` → 응답
    status: null,
    timer: null,
    tick: null,
    loading: new Set(),
    loadedAt: 0,
    charts: new Map(),          // 시장종합 카드 차트 인스턴스
  };
  const AUTO_REFRESH_MS = 60 * 1000;
  const VIEWS = ['leaders', 'sectors', 'overview', 'map', 'flows', 'news'];
  const RANGES = [['1d', '1일'], ['1w', '1주'], ['1mo', '1개월'], ['3mo', '3개월'], ['1y', '1년'], ['5y', '5년']];
  const RANGE_LABEL = Object.fromEntries(RANGES);

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const host = () => document.getElementById('stock-sub-market');
  const markets = () => (prefs.focus === 'kr' ? ['kr'] : prefs.focus === 'us' ? ['us'] : ['kr', 'us']);

  // ---------- 숫자 표기 ----------
  function fmtKrw(won) {
    if (won == null || !isFinite(won)) return '—';
    const a = Math.abs(won), sign = won < 0 ? '-' : '';
    if (a >= 1e12) {
      const jo = Math.floor(a / 1e12), eok = Math.round((a - jo * 1e12) / 1e8);
      return `${sign}${jo.toLocaleString('ko-KR')}조${eok ? ' ' + eok.toLocaleString('ko-KR') + '억' : ''}원`;
    }
    if (a >= 1e8) return `${sign}${Math.round(a / 1e8).toLocaleString('ko-KR')}억원`;
    if (a >= 1e4) return `${sign}${Math.round(a / 1e4).toLocaleString('ko-KR')}만원`;
    return `${sign}${Math.round(a).toLocaleString('ko-KR')}원`;
  }
  function fmtUsd(v) {
    if (v == null || !isFinite(v)) return '—';
    const a = Math.abs(v), sign = v < 0 ? '-' : '';
    if (a >= 1e12) return `${sign}$${(a / 1e12).toFixed(2)}T`;
    if (a >= 1e9) return `${sign}$${(a / 1e9).toFixed(1)}B`;
    if (a >= 1e6) return `${sign}$${(a / 1e6).toFixed(1)}M`;
    return `${sign}$${Math.round(a).toLocaleString('en-US')}`;
  }
  const fmtValue = (mkt, v) => (mkt === 'us' ? fmtUsd(v) : fmtKrw(v));
  function fmtPrice(mkt, p) {
    if (p == null || !isFinite(p)) return '—';
    if (mkt === 'us') return '$' + p.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return Math.round(p).toLocaleString('ko-KR') + '원';
  }
  function fmtShares(n) {
    if (n == null || !isFinite(n)) return '—';
    if (n >= 1e8) return (n / 1e8).toFixed(1).replace(/\.0$/, '') + '억주';
    if (n >= 1e4) return Math.round(n / 1e4).toLocaleString('ko-KR') + '만주';
    return Math.round(n).toLocaleString('ko-KR') + '주';
  }
  function fmtPct(p) {
    if (p == null || !isFinite(p)) return '—';
    return (p > 0 ? '+' : '') + p.toFixed(2) + '%';
  }
  const fmtIdx = (v, dec = 2) => (v == null || !isFinite(v) ? '—' : v.toLocaleString('ko-KR', { minimumFractionDigits: dec, maximumFractionDigits: dec }));
  const tone = (p) => (p == null || !isFinite(p) || p === 0 ? 'flat' : (p > 0 ? 'up' : 'down'));
  const arrow = (p) => (p == null || !isFinite(p) || p === 0 ? '' : p > 0 ? '▲' : '▼');
  const mktLabel = (m) => (m === 'KOSDAQ' ? '코스닥' : m === 'KOSPI' ? '코스피' : m || '');
  const safeUrl = (u) => (/^https?:\/\//i.test(String(u || '')) ? String(u) : '');
  function ago(ts) {
    if (!ts) return '';
    const s = Math.round((Date.now() - ts) / 1000);
    if (s < 10) return '방금';
    if (s < 60) return `${s}초 전`;
    return `${Math.floor(s / 60)}분 전`;
  }

  // 종목·지수를 상세 시트로 여는 속성. 목록 행·트리맵 칸·지수 칩 어디서든 같다.
  function openAttrs(o) {
    const pairs = { type: o.type, ticker: o.ticker, name: o.name, market: o.market || '', price: o.price ?? '', pct: o.changePct ?? '' };
    return `data-mk-open role="button" tabindex="0" ${Object.entries(pairs).map(([k, v]) => `data-${k}="${esc(v)}"`).join(' ')}`;
  }

  // ---------- 데이터 ----------
  async function load(view, mkt, { force = false } = {}) {
    const key = `${view}:${mkt}`;
    if (ui.loading.has(key)) return;
    ui.loading.add(key);
    const qs = new URLSearchParams({ mkt });
    if (view === 'sectors') qs.set('sort', ui.sort[mkt]);
    if (force) qs.set('force', '1');
    try {
      const r = await fetch(`/api/market/${view}?${qs}`);
      const j = await r.json().catch(() => ({ ok: false, error: `http ${r.status}` }));
      ui.data[key] = j;
      if (j && j.status) ui.status = j.status;
    } catch (e) {
      ui.data[key] = { ok: false, error: '네트워크 오류' };
    } finally {
      ui.loading.delete(key);
    }
  }

  async function refresh(force) {
    if (!ui.active) return;
    const view = ui.sub;
    renderShell(true);
    const jobs = ['kr', 'us'].map(m => load(view, m, { force }));
    // 지수 띠는 어느 화면에서나 보인다(시장종합과 같은 데이터, 서버 캐시 60초).
    if (view !== 'overview') ['kr', 'us'].forEach(m => jobs.push(load('overview', m)));
    await Promise.all(jobs);
    ui.loadedAt = Date.now();
    if (ui.sub === view && ui.active) renderBody();
  }

  function schedule() {
    clearInterval(ui.timer);
    clearInterval(ui.tick);
    ui.timer = setInterval(() => {
      if (!ui.active || document.hidden) return;
      const s = ui.status;
      // 두 시장이 다 닫혀 있으면 자동 갱신할 이유가 없다(뉴스는 예외).
      if (s && !s.kr.open && !s.us.open && ui.sub !== 'news') return;
      refresh(false);
    }, AUTO_REFRESH_MS);
    ui.tick = setInterval(() => { if (ui.active) updateStatus(); }, 15 * 1000);
  }

  // ---------- 틀 ----------
  function statusDot(open) { return `<span class="mk-dot ${open ? 'on' : ''}"></span>`; }
  function marketHead(mkt, title, sub, extra) {
    const s = ui.status && ui.status[mkt];
    const name = mkt === 'us' ? '미국장' : '국장';
    return `<div class="mk-mhead">
      <div class="mk-mname"><span class="mk-flag">${mkt === 'us' ? 'US' : 'KR'}</span>${name} ${statusDot(s && s.open)}<span class="mk-mstate">${esc(s ? s.label : '확인 중')}</span>${extra || ''}</div>
      ${title ? `<div class="mk-mtitle"><b>${esc(title)}</b>${sub ? ` <span class="muted small">${esc(sub)}</span>` : ''}</div>` : ''}
    </div>`;
  }

  function updateStatus() {
    const el = host();
    const st = el && el.querySelector('#mk-status');
    if (!st) return;
    const s = ui.status;
    const busy = ui.loading.size > 0;
    st.innerHTML = (s
      ? `${statusDot(s.kr.open)}국장 ${esc(s.kr.label)} <span class="mk-sep">·</span> ${statusDot(s.us.open)}미국장 ${esc(s.us.label)}`
      : '장 상태 확인 중') +
      `<span class="mk-updated">${busy ? '갱신 중…' : ui.loadedAt ? '업데이트 ' + ago(ui.loadedAt) : ''}</span>`;
    st.title = s ? s.note || '' : '';
    const btn = el.querySelector('[data-mk-refresh]');
    if (btn) btn.classList.toggle('spinning', busy);
  }

  function renderShell(loading) {
    const el = host();
    if (!el) return;
    if (!el.querySelector('.mk-top')) {
      el.innerHTML = `<div class="mk-strip" id="mk-strip" aria-label="주요 지수"></div>
        <div class="mk-top">
          <div class="mk-status" id="mk-status"></div>
          <div class="mk-top-r">
            <div class="mk-seg mk-focus" role="group" aria-label="시장 선택">
              ${[['all', '전체'], ['kr', '국장'], ['us', '미국장']].map(([k, l]) => `<button type="button" data-mk-focus="${k}" aria-pressed="${prefs.focus === k}" class="${prefs.focus === k ? 'active' : ''}">${l}</button>`).join('')}
            </div>
            <button type="button" class="mk-refresh" data-mk-refresh aria-label="새로고침" title="새로고침">
              <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M17.65 6.35A7.96 7.96 0 0 0 12 4a8 8 0 1 0 7.73 10h-2.08A6 6 0 1 1 12 6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/></svg>
            </button>
          </div>
        </div>
        <div class="mk-body" id="mk-body"></div>`;
    }
    updateStatus();
    renderStrip();
    const body = el.querySelector('#mk-body');
    if (loading && markets().every(m => !ui.data[`${ui.sub}:${m}`])) body.innerHTML = markets().map(m => `<section class="mk-sec">${marketHead(m)}${skeleton()}</section>`).join('');
  }

  function skeleton(n = 5) {
    return `<div class="mk-skel" aria-hidden="true">${Array.from({ length: n }, () => '<div class="mk-skel-row"><i></i><span><b></b><b></b></span><em></em></div>').join('')}</div><div class="sr-only">불러오는 중…</div>`;
  }

  // 야후 첫 화면처럼 맨 위에 지수 띠. 누르면 지수 상세 차트.
  function renderStrip() {
    const el = host();
    const strip = el && el.querySelector('#mk-strip');
    if (!strip) return;
    const items = [];
    for (const m of ['kr', 'us']) {
      const d = ui.data[`overview:${m}`];
      if (d && d.ok) d.items.forEach(x => items.push({ ...x, mkt: m }));
    }
    if (!items.length) { strip.innerHTML = ''; strip.hidden = true; return; }
    strip.hidden = false;
    strip.innerHTML = items.map(x => {
      const isFx = x.key === 'USDKRW';
      return `<div class="mk-chip" ${openAttrs({ type: 'index', ticker: x.key, name: x.label, market: x.mkt === 'us' ? 'US' : 'KR', price: x.price, changePct: x.changePct })}>
        <span class="mk-chip-l">${esc(x.label)}</span>
        <span class="mk-chip-v tnum">${fmtIdx(x.price)}${isFx ? '원' : ''}</span>
        <span class="mk-chip-c tnum ${tone(x.changePct)}">${arrow(x.changePct)} ${fmtPct(x.changePct).replace(/^[+-]/, '')}</span>
      </div>`;
    }).join('');
  }

  function errBox(d) {
    const msg = d && d.error ? String(d.error) : '데이터 없음';
    return `<div class="mk-empty"><div>지금은 정보를 불러오지 못했어요.</div><button type="button" class="mk-retry" data-mk-refresh>다시 시도</button> <span class="muted small">(${esc(msg)})</span></div>`;
  }
  function srcLine(d) {
    if (!d || !d.ok) return '';
    const bits = [];
    if (d.source) bits.push('출처 ' + esc(d.source));
    if (d.ts) bits.push(esc(String(d.ts).slice(11, 16)) + ' 기준');
    if (d.stale) bits.push('이전 값');
    return bits.length ? `<div class="mk-src muted small">${bits.join(' · ')}</div>` : '';
  }

  function renderBody() {
    const el = host();
    if (!el) return;
    renderShell(false);
    const body = el.querySelector('#mk-body');
    const parts = [];
    const mkts = markets();
    if (ui.sub === 'news') {
      parts.push(`<div class="mk-news-cols ${mkts.length === 1 ? 'one' : ''}">${mkts.map(viewNews).join('')}</div>`);
    } else {
      for (const mkt of mkts) {
        const d = ui.data[`${ui.sub}:${mkt}`];
        if (!d) { parts.push(`<section class="mk-sec">${marketHead(mkt)}${skeleton()}</section>`); continue; }
        const fn = { leaders: viewLeaders, sectors: viewSectors, overview: viewOverview, map: viewMap, flows: viewFlows }[ui.sub];
        parts.push(`<section class="mk-sec" data-mkt="${mkt}">${fn(mkt, d)}</section>`);
      }
    }
    // 시장종합 차트 인스턴스는 DOM 과 함께 버린다.
    ui.charts.forEach(c => c.destroy());
    ui.charts.clear();
    body.innerHTML = parts.join('');
    afterRender();
  }

  // ---------- 주도주 ----------
  function viewLeaders(mkt, d) {
    const head = marketHead(mkt, '주도주', '거래대금 상위 · 종목을 누르면 차트');
    if (!d.ok) return head + errBox(d);
    const max = Math.max(1, ...d.items.map(x => x.tradingValue || 0));
    return head + `<div class="mk-list">${d.items.map(x => `
      <div class="mk-row mk-click" ${openAttrs({ ...x.chart, name: x.name, market: mkt === 'kr' ? x.market : 'US', price: x.price, changePct: x.changePct })}>
        <div class="mk-rank tnum">${x.rank}</div>
        <div class="mk-main">
          <div class="mk-name">${esc(x.name)}${(x.badges || []).map(b => `<span class="mk-badge ${b === '대장주' ? 'gold' : b === '급등' ? 'up' : 'down'}">${esc(b)}</span>`).join('')}</div>
          <div class="mk-sub">${esc(x.code)}${x.market && mkt === 'kr' ? ' · ' + esc(mktLabel(x.market)) : ''}${x.sector ? ` · ${esc(x.sector)}` : ''}</div>
          <div class="mk-valbar" title="거래대금 ${esc(fmtValue(mkt, x.tradingValue))}"><span style="width:${Math.max(2, Math.round((x.tradingValue || 0) / max * 100))}%"></span></div>
          <div class="mk-sub">대금 <b class="mk-strong">${fmtValue(mkt, x.tradingValue)}</b> · 거래량 ${fmtShares(x.volume)}</div>
        </div>
        <div class="mk-right">
          <div class="mk-price tnum">${fmtPrice(mkt, x.price)}</div>
          <div class="mk-pill tnum ${tone(x.changePct)}">${fmtPct(x.changePct)}</div>
        </div>
        <span class="mk-chev" aria-hidden="true">›</span>
      </div>`).join('')}</div>${srcLine(d)}`;
  }

  // ---------- 주도섹터 ----------
  function viewSectors(mkt, d) {
    const sort = ui.sort[mkt];
    const head = marketHead(mkt, '주도섹터', mkt === 'us' ? '섹터 ETF 등락률 · 대표 종목' : '업종 등락률 상위') +
      `<div class="mk-seg" role="group">
        <button type="button" class="${sort === 'change' ? 'active' : ''}" data-mk-sort="${mkt}:change">등락률순</button>
        <button type="button" class="${sort === 'value' ? 'active' : ''}" data-mk-sort="${mkt}:value">거래대금순</button>
      </div>`;
    if (!d.ok) return head + errBox(d);
    const max = Math.max(1, ...d.items.map(x => x.tradingValue || 0));
    return head + `<div class="mk-list">${d.items.map(x => {
      const key = `${mkt}:${x.name}`;
      const open = ui.expanded.has(key);
      const total = (x.up || 0) + (x.down || 0) + (x.flat || 0) || x.total || 0;
      const upW = total ? Math.round((x.up || 0) / total * 100) : 0;
      const downW = total ? Math.round((x.down || 0) / total * 100) : 0;
      return `<div class="mk-row mk-sector">
        <div class="mk-rank tnum">${x.rank}</div>
        <div class="mk-main">
          <div class="mk-name">${esc(x.name)}${x.etf ? ` <span class="muted small">${esc(x.etf)}</span>` : ''}${x.rank === 1 ? '<span class="mk-badge gold">주도섹터</span>' : ''}</div>
          <div class="mk-breadth" title="상승 ${x.up ?? 0} · 하락 ${x.down ?? 0}"><span class="up" style="width:${upW}%"></span><span class="down" style="width:${downW}%"></span></div>
          <div class="mk-sub">종목 ${x.total ?? '—'}개 · <span class="up">상승 ${x.up ?? '—'}</span> · <span class="down">하락 ${x.down ?? '—'}</span> · 대금 ${fmtValue(mkt, x.tradingValue)}</div>
          ${x.stocks && x.stocks.length ? `<button type="button" class="mk-expand" aria-expanded="${open}" data-mk-expand="${esc(key)}">${open ? '접기 ▲' : `주도 종목 ${x.stocks.length} ▼`}</button>` : ''}
          ${open ? `<div class="mk-substocks">${x.stocks.map(s => `
            <div class="mk-subrow mk-click" ${openAttrs({ ...(s.chart || { type: mkt === 'us' ? 'stock_us' : 'stock_kr', ticker: s.code }), name: s.name, market: mkt === 'us' ? 'US' : '', price: s.price, changePct: s.changePct })}>
              <span class="mk-sname">${esc(s.name)} <span class="muted small">${esc(s.code)} · 대금 ${fmtValue(mkt, s.tradingValue)}</span></span>
              <span class="tnum">${fmtPrice(mkt, s.price)}</span>
              <span class="tnum mk-pct ${tone(s.changePct)}">${fmtPct(s.changePct)}</span>
            </div>`).join('')}</div>` : ''}
          <div class="mk-valbar thin"><span style="width:${Math.max(2, Math.round((x.tradingValue || 0) / max * 100))}%"></span></div>
        </div>
        <div class="mk-right"><div class="mk-pill big tnum ${tone(x.changePct)}">${fmtPct(x.changePct)}</div></div>
      </div>`;
    }).join('')}</div>${srcLine(d)}`;
  }

  // ---------- 시장종합 ----------
  function viewOverview(mkt, d) {
    const head = marketHead(mkt, '시장종합', '지수·환율 · 차트 위를 움직이면 값이 보여요');
    if (!d.ok) return head + errBox(d);
    return head + `<div class="mk-ov-grid">${d.items.map(x => {
      const key = `${mkt}:${x.key}`;
      const range = ui.ranges[key] || '1d';
      const isFx = x.key === 'USDKRW';
      return `<div class="mk-ov">
        <div class="mk-ov-head mk-click" ${openAttrs({ type: 'index', ticker: x.key, name: x.label, market: mkt === 'us' ? 'US' : 'KR', price: x.price, changePct: x.changePct })}>
          <div class="mk-ov-label">${esc(x.label)} <span class="mk-chev" aria-hidden="true">›</span></div>
          <div class="mk-ov-val tnum" data-ov-val="${esc(key)}">${fmtIdx(x.price)}${isFx ? '원' : ''}</div>
          <div class="mk-ov-chg tnum ${tone(x.changePct)}" data-ov-chg="${esc(key)}">${x.change == null ? '—' : arrow(x.change) + Math.abs(x.change).toFixed(2)} (${fmtPct(x.changePct)})</div>
        </div>
        <div class="mk-seg small">${['1d', '1mo', '3mo', '1y'].map(r => `<button type="button" class="${r === range ? 'active' : ''}" data-mk-range="${esc(key)}:${r}">${RANGE_LABEL[r]}</button>`).join('')}</div>
        <div class="mk-ov-chart" data-mk-ov="${esc(key)}" data-ticker="${esc(x.key)}" data-range="${range}" data-fx="${isFx ? 1 : 0}"></div>
      </div>`;
    }).join('')}</div>${srcLine(d)}`;
  }

  // ---------- 증시지도 ----------
  function viewMap(mkt, d) {
    const head = marketHead(mkt, '증시지도', mkt === 'us' ? '섹터별 시가총액 상위 종목' : '시가총액 상위 종목 · 업종별');
    if (!d.ok) return head + errBox(d);
    const caption = d.sizeBy === 'tradingValue'
      ? '칸 크기는 거래대금(시가총액을 못 받아서 대신), 색은 등락률이에요. 칸을 누르면 차트가 열려요.'
      : '칸 크기는 시가총액, 색은 등락률이에요. 칸을 누르면 차트가 열려요.';
    const legend = `<div class="mk-legend" aria-hidden="true">${[-3, -2, -1, 0, 1, 2, 3].map(p => `<span style="background:${heatColor(p === 0 ? 0.01 : p)}">${p > 0 ? '+' : ''}${p}%</span>`).join('')}</div>`;
    return head + `<div class="mk-map" data-mk-map="${mkt}"></div><div class="mk-map-foot">${legend}<div class="mk-src muted small">${caption}</div></div>${srcLine(d)}`;
  }

  // squarified treemap
  function squarify(items, x, y, w, h) {
    const total = items.reduce((a, it) => a + it.value, 0);
    if (!total || w <= 0 || h <= 0) return [];
    const scale = (w * h) / total;
    const nodes = items.map(it => ({ it, area: it.value * scale }));
    const out = [];
    let rect = { x, y, w, h };
    let row = [];
    const worst = (r, side) => {
      const s = r.reduce((a, n) => a + n.area, 0);
      const mx = Math.max(...r.map(n => n.area)), mn = Math.min(...r.map(n => n.area));
      return Math.max((side * side * mx) / (s * s), (s * s) / (side * side * mn));
    };
    const layoutRow = (r) => {
      const s = r.reduce((a, n) => a + n.area, 0);
      if (rect.w >= rect.h) {
        const cw = s / rect.h; let cy = rect.y;
        for (const n of r) { const ch = n.area / cw; out.push({ it: n.it, x: rect.x, y: cy, w: cw, h: ch }); cy += ch; }
        rect = { x: rect.x + cw, y: rect.y, w: rect.w - cw, h: rect.h };
      } else {
        const ch = s / rect.w; let cx = rect.x;
        for (const n of r) { const cw = n.area / ch; out.push({ it: n.it, x: cx, y: rect.y, w: cw, h: ch }); cx += cw; }
        rect = { x: rect.x, y: rect.y + ch, w: rect.w, h: rect.h - ch };
      }
    };
    for (const n of nodes) {
      const side = Math.min(rect.w, rect.h);
      if (!row.length || worst(row.concat(n), side) <= worst(row, side)) row.push(n);
      else { layoutRow(row); row = [n]; }
    }
    if (row.length) layoutRow(row);
    return out;
  }

  function heatColor(p) {
    if (p == null || !isFinite(p)) return '#D1D6DB';
    if (Math.abs(p) < 0.05) return '#AEB5BE';
    const t = Math.min(1, Math.abs(p) / 3);
    const from = [200, 205, 211];
    const to = p >= 0 ? [214, 38, 54] : [27, 100, 218];
    const c = from.map((v, i) => Math.round(v + (to[i] - v) * (0.35 + 0.65 * t)));
    return `rgb(${c[0]},${c[1]},${c[2]})`;
  }

  function drawMap(el, d, mkt) {
    const W = el.clientWidth || 600;
    const H = Math.round(Math.max(320, Math.min(580, W * 0.62)));
    el.style.height = H + 'px';
    const groups = squarify(d.groups.map(g => ({ ...g, value: g.value })), 0, 0, W, H);
    const html = [];
    for (const g of groups) {
      const pad = 1, labelH = g.h > 40 && g.w > 60 ? 16 : 0;
      html.push(`<div class="mk-tm-group" style="left:${g.x}px;top:${g.y}px;width:${g.w}px;height:${g.h}px">${labelH ? `<div class="mk-tm-glabel">${esc(g.it.name)}</div>` : ''}</div>`);
      const cells = squarify(g.it.children, g.x + pad, g.y + pad + labelH, g.w - pad * 2, g.h - pad * 2 - labelH);
      for (const c of cells) {
        const big = c.w > 54 && c.h > 30;
        const mid = c.w > 34 && c.h > 18;
        const it = c.it;
        const chart = it.chart || { type: mkt === 'us' ? 'stock_us' : 'stock_kr', ticker: it.code };
        html.push(`<div class="mk-tm-cell" ${openAttrs({ ...chart, name: it.name, market: mkt === 'us' ? 'US' : '', price: it.price, changePct: it.changePct })} title="${esc(it.name)} ${esc(fmtPrice(mkt, it.price))} ${fmtPct(it.changePct)}" style="left:${c.x}px;top:${c.y}px;width:${Math.max(0, c.w - 1)}px;height:${Math.max(0, c.h - 1)}px;background:${heatColor(it.changePct)}">
          ${mid ? `<span class="mk-tm-name${big ? '' : ' sm'}">${esc(it.name)}</span>` : ''}${big ? `<span class="mk-tm-pct">${fmtPct(it.changePct)}</span>` : ''}</div>`);
      }
    }
    el.innerHTML = html.join('');
  }

  // ---------- 수급 ----------
  function viewFlows(mkt, d) {
    const head = marketHead(mkt, '수급', mkt === 'us' ? '거래량 급증' : '외국인·기관 순매수/순매도 상위 (당일)');
    if (!d.ok) return head + errBox(d);
    const note = d.note ? `<div class="mk-note small">${esc(d.note)}</div>` : '';
    return head + note + `<div class="mk-flow-grid">${d.groups.map(g => {
      const max = Math.max(1, ...g.items.map(x => Math.abs(x.amount || x.ratio || 0)));
      const sell = /매도/.test(g.label);
      return `<div class="mk-flow">
        <div class="mk-flow-h ${sell ? 'down' : 'up'}">${esc(g.label)}</div>
        ${g.items.length ? g.items.map(x => `
          <div class="mk-subrow mk-click mk-flow-row" ${openAttrs({ ...(x.chart || { type: mkt === 'us' ? 'stock_us' : 'stock_kr', ticker: x.code }), name: x.name, market: mkt === 'us' ? 'US' : x.market, price: x.price, changePct: x.changePct })}>
            <span class="mk-sname"><span class="muted tnum">${x.rank}</span> ${esc(x.name)}${x.market ? ` <span class="muted small">${esc(mktLabel(x.market))}</span>` : ''}</span>
            ${x.ratio != null
              ? `<span class="tnum">${x.ratio.toFixed(1)}배</span><span class="tnum mk-pct ${tone(x.changePct)}">${fmtPct(x.changePct)}</span>`
              : `<span class="tnum">${fmtKrw(x.amount)}</span>`}
            <span class="mk-flowbar ${sell ? 'down' : 'up'}" style="width:${Math.max(3, Math.round(Math.abs(x.amount || x.ratio || 0) / max * 100))}%"></span>
          </div>`).join('') : '<div class="muted small">자료 없음</div>'}
      </div>`;
    }).join('')}</div>${srcLine(d)}`;
  }

  // ---------- 뉴스 ----------
  function viewNews(mkt) {
    const d = ui.data[`news:${mkt}`];
    const head = marketHead(mkt, mkt === 'us' ? '미국 증시 뉴스' : '국내 증시 뉴스');
    if (!d) return `<section class="mk-sec">${head}${skeleton(6)}</section>`;
    if (!d.ok) return `<section class="mk-sec">${head}${errBox(d)}</section>`;
    return `<section class="mk-sec">${head}<div class="mk-news">${d.items.map(n => {
      const url = safeUrl(n.url);
      const t = n.publishedAt ? Date.parse(n.publishedAt) : NaN;
      const when = isFinite(t) ? relTime(t) : '';
      return `<a class="mk-news-item"${url ? ` href="${esc(url)}" target="_blank" rel="noopener noreferrer"` : ''}>
        <div class="mk-news-title">${esc(n.title)}</div>
        <div class="muted small">${esc(n.source || '')}${when ? ' · ' + esc(when) : ''}</div></a>`;
    }).join('')}</div>${srcLine({ ok: true, source: d.query ? '검색어 “' + d.query + '”' : '', ts: d.ts })}</section>`;
  }
  function relTime(t) {
    const m = Math.round((Date.now() - t) / 60000);
    if (m < 1) return '방금';
    if (m < 60) return `${m}분 전`;
    if (m < 60 * 24) return `${Math.floor(m / 60)}시간 전`;
    return new Date(t).toLocaleDateString('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric' });
  }

  // ---------- 차트 데이터 ----------
  const histCache = new Map();   // 브라우저 쪽 짧은 캐시(시트를 열었다 닫았다 할 때 다시 부르지 않게)
  async function fetchHistory(type, ticker, range) {
    const key = `${type}|${ticker}|${range}`;
    const hit = histCache.get(key);
    if (hit && Date.now() - hit.at < (range === '1d' ? 30e3 : 5 * 60e3)) return hit.data;
    try {
      const r = await fetch(`/api/history?type=${encodeURIComponent(type)}&ticker=${encodeURIComponent(ticker)}&range=${encodeURIComponent(range)}`);
      const j = await r.json().catch(() => ({ ok: false, error: `http ${r.status}` }));
      if (j && j.ok) histCache.set(key, { at: Date.now(), data: j });
      return j;
    } catch (e) {
      return { ok: false, error: '네트워크 오류' };
    }
  }

  function afterRender() {
    const el = host();
    if (!el) return;
    el.querySelectorAll('[data-mk-map]').forEach(m => {
      const mkt = m.getAttribute('data-mk-map');
      const d = ui.data[`map:${mkt}`];
      if (d && d.ok) drawMap(m, d, mkt);
    });
    el.querySelectorAll('[data-mk-ov]').forEach(async (box) => {
      const key = box.getAttribute('data-mk-ov');
      const range = box.getAttribute('data-range');
      const isFx = box.getAttribute('data-fx') === '1';
      if (!window.SeedChart) return;
      const valEl = el.querySelector(`[data-ov-val="${CSS.escape(key)}"]`);
      const chgEl = el.querySelector(`[data-ov-chg="${CSS.escape(key)}"]`);
      const orig = { val: valEl && valEl.innerHTML, chg: chgEl && chgEl.innerHTML, cls: chgEl && chgEl.className };
      const chart = window.SeedChart.create(box, {
        height: 150, compact: true,
        // 차트 위를 움직이면 카드 숫자가 그 시점 값으로 바뀐다(야후식).
        onHover(info) {
          if (!valEl || !chgEl) return;
          if (!info) { valEl.innerHTML = orig.val; chgEl.innerHTML = orig.chg; chgEl.className = orig.cls; return; }
          valEl.innerHTML = fmtIdx(info.point.c) + (isFx ? '원' : '');
          chgEl.className = `mk-ov-chg tnum ${tone(info.changePctFromBase)}`;
          chgEl.innerHTML = `${esc(info.timeLabel)} · ${fmtPct(info.changePctFromBase)}`;
        },
      });
      ui.charts.set(key, chart);
      chart.clear();
      const j = await fetchHistory('index', box.getAttribute('data-ticker'), range);
      if (!box.isConnected) return;
      if (!j || !j.ok) { chart.clear('차트를 불러오지 못했어요'); return; }
      chart.set({ points: j.points, range, prevClose: j.prevClose, currency: j.currency, mode: 'line', ma: [], decimals: 2 });
    });
  }

  // ---------- 종목 상세 시트 ----------
  const sheet = { el: null, chart: null, item: null, range: prefs.range, mode: prefs.mode, day: null, data: null, lastFocus: null, seq: 0 };

  function ensureSheet() {
    if (sheet.el) return sheet.el;
    const wrap = document.createElement('div');
    wrap.className = 'sd-root';
    wrap.hidden = true;
    wrap.innerHTML = `<div class="sd-backdrop" data-sd-close></div>
      <div class="sd-sheet" role="dialog" aria-modal="true" aria-labelledby="sd-name">
        <div class="sd-grip" aria-hidden="true"></div>
        <header class="sd-head">
          <div class="sd-id">
            <div class="sd-name" id="sd-name"></div>
            <div class="sd-code muted small" id="sd-code"></div>
          </div>
          <button type="button" class="sd-x" data-sd-close aria-label="닫기">✕</button>
        </header>
        <div class="sd-quote">
          <div class="sd-price tnum" id="sd-price">—</div>
          <div class="sd-chg tnum" id="sd-chg"></div>
          <div class="sd-when muted small" id="sd-when"></div>
        </div>
        <div class="sd-toolbar">
          <div class="mk-seg sd-ranges" role="tablist" aria-label="기간">${RANGES.map(([k, l]) => `<button type="button" role="tab" data-sd-range="${k}">${l}</button>`).join('')}</div>
          <div class="mk-seg small sd-modes" role="group" aria-label="차트 종류">
            <button type="button" data-sd-mode="line" title="라인 차트">라인</button>
            <button type="button" data-sd-mode="candle" title="캔들(봉) 차트">캔들</button>
          </div>
        </div>
        <div class="sd-legend small" id="sd-legend"></div>
        <div class="sd-chart" id="sd-chart"></div>
        <div class="sd-src muted small" id="sd-src"></div>
        <div class="sd-stats" id="sd-stats"></div>
        <div class="sd-extra" id="sd-extra"></div>
        <div class="sd-links" id="sd-links"></div>
      </div>`;
    document.body.appendChild(wrap);
    sheet.el = wrap;
    sheet.chart = window.SeedChart ? window.SeedChart.create(wrap.querySelector('#sd-chart'), { height: 300, onHover: onSheetHover }) : null;

    wrap.addEventListener('click', (e) => {
      if (e.target.closest('[data-sd-close]')) { closeSheet(); return; }
      const r = e.target.closest('[data-sd-range]');
      if (r) { sheet.range = prefs.range = r.getAttribute('data-sd-range'); savePrefs(); loadSheetRange(); return; }
      const m = e.target.closest('[data-sd-mode]');
      if (m) { sheet.mode = prefs.mode = m.getAttribute('data-sd-mode'); savePrefs(); syncToolbar(); drawSheet(); }
    });
    wrap.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); closeSheet(); return; }
      if (e.key === 'Tab') {   // 포커스를 시트 안에 가둔다
        const f = Array.from(wrap.querySelectorAll('button, a[href], [tabindex="0"]')).filter(x => x.offsetParent !== null);
        if (!f.length) return;
        const first = f[0], last = f[f.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    });
    // 모바일: 손잡이를 아래로 끌면 닫힌다.
    const grip = wrap.querySelector('.sd-grip');
    const panel = wrap.querySelector('.sd-sheet');
    let y0 = null;
    const head = wrap.querySelector('.sd-head');
    [grip, head].forEach(h => {
      h.addEventListener('touchstart', (e) => { y0 = e.touches[0].clientY; }, { passive: true });
      h.addEventListener('touchmove', (e) => {
        if (y0 == null) return;
        const dy = Math.max(0, e.touches[0].clientY - y0);
        panel.style.transform = `translateY(${dy}px)`;
      }, { passive: true });
      h.addEventListener('touchend', (e) => {
        if (y0 == null) return;
        const dy = e.changedTouches[0].clientY - y0;
        y0 = null;
        panel.style.transform = '';
        if (dy > 90) closeSheet();
      });
    });
    return wrap;
  }

  function isKrw(item) { return item.type === 'stock_kr' || (item.type === 'index' && item.ticker === 'USDKRW'); }
  function priceText(item, v, dec) {
    if (v == null || !isFinite(v)) return '—';
    if (item.type === 'stock_kr') return Math.round(v).toLocaleString('ko-KR') + '<span class="sd-unit">원</span>';
    if (item.type === 'stock_us') return '<span class="sd-unit pre">$</span>' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return fmtIdx(v, dec ?? 2) + (item.ticker === 'USDKRW' ? '<span class="sd-unit">원</span>' : '');
  }
  function plainPrice(item, v) {
    if (v == null || !isFinite(v)) return '—';
    if (item.type === 'stock_kr') return Math.round(v).toLocaleString('ko-KR') + '원';
    if (item.type === 'stock_us') return '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return fmtIdx(v);
  }
  function chgHtml(item, diff, pct) {
    if (pct == null || !isFinite(pct)) return '';
    const d = diff == null || !isFinite(diff) ? '' : `${arrow(diff)} ${plainPrice(item, Math.abs(diff)).replace(/원$/, '')} `;
    return `<span class="${tone(pct)}">${d}(${fmtPct(pct)})</span>`;
  }

  function links(item) {
    const out = [];
    const t = item.ticker;
    if (item.type === 'stock_kr') {
      out.push(['네이버 증권', `https://finance.naver.com/item/main.naver?code=${encodeURIComponent(t)}`]);
      out.push(['Yahoo Finance', `https://finance.yahoo.com/quote/${encodeURIComponent(t)}.${item.market === 'KOSDAQ' ? 'KQ' : 'KS'}`]);
    } else if (item.type === 'stock_us') {
      out.push(['Yahoo Finance', `https://finance.yahoo.com/quote/${encodeURIComponent(t)}`]);
      out.push(['네이버 검색', `https://search.naver.com/search.naver?query=${encodeURIComponent(t + ' 주가')}`]);
    } else if (item.type === 'index') {
      const ysym = { KOSPI: '^KS11', KOSDAQ: '^KQ11', SP500: '^GSPC', NASDAQ: '^IXIC', DOW: '^DJI', USDKRW: 'KRW=X' }[t];
      if (t === 'KOSPI' || t === 'KOSDAQ') out.push(['네이버 증권', `https://finance.naver.com/sise/sise_index.naver?code=${t}`]);
      if (t === 'USDKRW') out.push(['네이버 환율', 'https://finance.naver.com/marketindex/exchangeDetail.naver?marketindexCd=FX_USDKRW']);
      if (ysym) out.push(['Yahoo Finance', `https://finance.yahoo.com/quote/${encodeURIComponent(ysym)}`]);
    }
    return out.map(([l, u]) => `<a class="sd-link" href="${esc(u)}" target="_blank" rel="noopener noreferrer">${esc(l)}에서 보기 <span aria-hidden="true">↗</span></a>`).join('');
  }

  function openSheet(item) {
    ensureSheet();
    const wrap = sheet.el;
    sheet.item = item;
    sheet.day = null; sheet.data = null;
    sheet.seq++;
    sheet.lastFocus = document.activeElement;
    const typeLabel = item.type === 'index' ? (item.ticker === 'USDKRW' ? '환율' : '지수') : (item.type === 'stock_us' ? '미국' : mktLabel(item.market) || '국내');
    wrap.querySelector('#sd-name').textContent = item.name || item.ticker;
    wrap.querySelector('#sd-code').textContent = `${item.type === 'index' ? '' : item.ticker + ' · '}${typeLabel}`;
    setHeadline();
    wrap.querySelector('#sd-stats').innerHTML = '';
    wrap.querySelector('#sd-extra').innerHTML = '';
    wrap.querySelector('#sd-legend').innerHTML = '';
    wrap.querySelector('#sd-src').textContent = '';
    wrap.querySelector('#sd-links').innerHTML = links(item);
    syncToolbar();
    wrap.hidden = false;
    document.documentElement.classList.add('sd-open');
    requestAnimationFrame(() => {
      wrap.classList.add('open');
      const x = wrap.querySelector('.sd-x');
      if (x) x.focus({ preventScroll: true });
    });
    loadSheetDay();
    loadSheetRange();
    if (item.type === 'stock_kr') loadKrDetail(item, sheet.seq);
  }

  function closeSheet() {
    if (!sheet.el || sheet.el.hidden) return;
    sheet.el.classList.remove('open');
    document.documentElement.classList.remove('sd-open');
    sheet.seq++;
    setTimeout(() => { if (!sheet.el.classList.contains('open')) sheet.el.hidden = true; }, 220);
    if (sheet.lastFocus && sheet.lastFocus.isConnected) sheet.lastFocus.focus({ preventScroll: true });
  }

  function syncToolbar() {
    const wrap = sheet.el;
    wrap.querySelectorAll('[data-sd-range]').forEach(b => {
      const on = b.getAttribute('data-sd-range') === sheet.range;
      b.classList.toggle('active', on); b.setAttribute('aria-selected', on);
    });
    wrap.querySelectorAll('[data-sd-mode]').forEach(b => {
      const on = b.getAttribute('data-sd-mode') === sheet.mode;
      b.classList.toggle('active', on); b.setAttribute('aria-pressed', on);
    });
  }

  // 머리말: 오늘 시세(1일 데이터의 현재가·전일 종가). 없으면 목록에서 넘겨 받은 값.
  function headline() {
    const it = sheet.item;
    const day = sheet.day;
    let price = it.price != null && it.price !== '' ? +it.price : null;
    let pct = it.pct != null && it.pct !== '' ? +it.pct : null;
    let diff = null;
    if (day && day.ok) {
      const m = day.meta || {};
      const pts = day.points || [];
      const last = m.price ?? (pts.length ? pts[pts.length - 1].c : null);
      const prev = day.prevClose ?? m.prevClose;
      if (last != null) price = last;
      if (last != null && prev) { diff = last - prev; pct = (diff / prev) * 100; }
    } else if (price != null && pct != null && isFinite(pct)) {
      diff = price - price / (1 + pct / 100);
    }
    return { price, pct, diff };
  }
  function setHeadline(hover) {
    const wrap = sheet.el, it = sheet.item;
    const pEl = wrap.querySelector('#sd-price'), cEl = wrap.querySelector('#sd-chg'), wEl = wrap.querySelector('#sd-when');
    if (hover) {
      pEl.innerHTML = priceText(it, hover.point.c, hover.decimals);
      cEl.innerHTML = chgHtml(it, hover.changeFromBase, hover.changePctFromBase);
      wEl.textContent = hover.timeLabel + (sheet.range === '1d' ? ' · 전일 종가 대비' : ` · ${RANGE_LABEL[sheet.range]} 시작 대비`);
      return;
    }
    const h = headline();
    pEl.innerHTML = priceText(it, h.price);
    cEl.innerHTML = chgHtml(it, h.diff, h.pct);
    wEl.textContent = sheet.day && sheet.day.ok ? '오늘 · 전일 종가 대비' : (h.pct != null ? '목록 기준' : '');
  }
  function onSheetHover(info) { if (sheet.item) setHeadline(info); }

  async function loadSheetDay() {
    const it = sheet.item, seq = sheet.seq;
    const j = await fetchHistory(it.type, it.ticker, '1d');
    if (seq !== sheet.seq) return;
    sheet.day = j;
    setHeadline();
    renderStats();
  }

  async function loadSheetRange() {
    const it = sheet.item, seq = sheet.seq, range = sheet.range;
    syncToolbar();
    if (sheet.chart) sheet.chart.clear(`${RANGE_LABEL[range]} 차트 불러오는 중…`);
    sheet.el.querySelector('#sd-legend').innerHTML = '';
    const j = range === '1d' && sheet.day ? sheet.day : await fetchHistory(it.type, it.ticker, range);
    if (seq !== sheet.seq || range !== sheet.range) return;
    sheet.data = j;
    drawSheet();
    renderStats();
  }

  function drawSheet() {
    const j = sheet.data, wrap = sheet.el;
    if (!sheet.chart) return;
    const src = wrap.querySelector('#sd-src');
    if (!j || !j.ok || !(j.points || []).length) {
      sheet.chart.clear('차트 데이터를 불러오지 못했어요');
      src.textContent = j && j.error ? `(${j.error})` : '';
      return;
    }
    const daily = !['1d', '1w'].includes(sheet.range);
    const ma = daily ? (sheet.range === '5y' ? [20, 60] : [5, 20, 60]) : [];
    sheet.chart.set({
      points: j.points, mode: sheet.mode, range: sheet.range, prevClose: sheet.range === '1d' ? (j.prevClose ?? (j.meta && j.meta.prevClose)) : null,
      currency: isKrw(sheet.item) ? 'KRW' : j.currency, ma, decimals: sheet.item.type === 'index' ? 2 : undefined,
    });
    const avail = sheet.chart.maAvailable;
    const unit = sheet.range === '5y' ? '주' : '일';
    wrap.querySelector('#sd-legend').innerHTML = avail.length
      ? avail.map(k => `<span class="sd-ma"><i style="background:${window.SeedChart.MA_COLORS[k]}"></i>${k}${unit} 이동평균</span>`).join('')
      : '';
    const srcName = /naver/.test(j.source || '') ? '네이버 증권' : /upbit/.test(j.source || '') ? '업비트' : '야후 파이낸스';
    const bar = { '1d': '5분봉', '1w': '30분봉', '5y': '주봉' }[sheet.range] || '일봉';
    src.textContent = `${srcName} · ${bar} · 한국시간 기준${j.cached ? '' : ''}`;
  }

  function renderStats() {
    const wrap = sheet.el, it = sheet.item;
    if (!wrap || !it) return;
    const day = sheet.day && sheet.day.ok ? sheet.day : null;
    const m = (day && day.meta) || {};
    const dp = (day && day.points) || [];
    const rows = [];
    const p = (v) => plainPrice(it, v);
    if (dp.length) {
      rows.push(['시가', p(dp[0].o ?? dp[0].c)]);
      rows.push(['고가', p(m.dayHigh ?? Math.max(...dp.map(x => x.h ?? x.c))), 'up']);
      rows.push(['저가', p(m.dayLow ?? Math.min(...dp.map(x => x.l ?? x.c))), 'down']);
    }
    const prev = day ? (day.prevClose ?? m.prevClose) : null;
    if (prev != null) rows.push(['전일 종가', p(prev)]);
    const vol = m.volume ?? (dp.length ? dp.reduce((a, x) => a + (x.v || 0), 0) : null);
    if (vol && it.type !== 'index') rows.push(['거래량', window.SeedChart ? window.SeedChart.fmtVol(vol) + '주' : String(vol)]);
    if (m.high52 != null) rows.push(['52주 최고', p(m.high52), 'up']);
    if (m.low52 != null) rows.push(['52주 최저', p(m.low52), 'down']);
    const d = sheet.data;
    if (d && d.ok && d.points && d.points.length > 1) {
      const pts = d.points;
      const base = sheet.range === '1d' ? prev : pts[0].c;
      if (base) {
        const r = ((pts[pts.length - 1].c - base) / base) * 100;
        rows.push([`${RANGE_LABEL[sheet.range]} 수익률`, fmtPct(r), tone(r)]);
      }
      if (sheet.range !== '1d') {
        rows.push([`${RANGE_LABEL[sheet.range]} 최고`, p(Math.max(...pts.map(x => x.h ?? x.c)))]);
        rows.push([`${RANGE_LABEL[sheet.range]} 최저`, p(Math.min(...pts.map(x => x.l ?? x.c)))]);
      }
    }
    wrap.querySelector('#sd-stats').innerHTML = rows.length
      ? `<div class="sd-stats-h">시세 요약</div><div class="sd-grid">${rows.map(([k, v, cls]) => `<div class="sd-stat"><span>${esc(k)}</span><b class="tnum ${cls || ''}">${esc(v)}</b></div>`).join('')}</div>`
      : '';
  }

  // 국내 종목은 기존 '종목 한눈에 보기'(투자지표·재무·동종업계·뉴스) 를 그대로 붙인다.
  async function loadKrDetail(item, seq) {
    const box = sheet.el.querySelector('#sd-extra');
    const render = window.SeedBridge && window.SeedBridge.renderStockDetail;
    if (typeof render !== 'function') return;
    box.innerHTML = '<div class="muted small sd-extra-loading">투자지표 불러오는 중…</div>';
    try {
      const [r, nr] = await Promise.all([
        fetch(`/api/stock-detail?code=${encodeURIComponent(item.ticker)}`).then(x => x.json()).catch(() => null),
        fetch(`/api/stock-news?q=${encodeURIComponent(item.name || item.ticker)}&limit=5`).then(x => x.json()).catch(() => null),
      ]);
      if (seq !== sheet.seq) return;
      if (!r || !r.ok) { box.innerHTML = ''; return; }
      box.innerHTML = '<div class="scp-detail"></div>';
      render(box.firstChild, r, nr && nr.ok && Array.isArray(nr.news) ? nr.news : []);
    } catch (e) {
      if (seq === sheet.seq) box.innerHTML = '';
    }
  }

  function itemFromEl(el) {
    const g = (k) => el.getAttribute('data-' + k) || '';
    return { type: g('type'), ticker: g('ticker'), name: g('name'), market: g('market'), price: g('price'), pct: g('pct') };
  }

  // ---------- 이벤트 ----------
  document.addEventListener('click', (e) => {
    const el = host();
    if (!el || !el.contains(e.target)) return;
    const t = e.target;
    if (t.closest('[data-mk-refresh]')) { refresh(true); return; }
    const focusBtn = t.closest('[data-mk-focus]');
    if (focusBtn) {
      prefs.focus = focusBtn.getAttribute('data-mk-focus'); savePrefs();
      el.querySelectorAll('[data-mk-focus]').forEach(b => { const on = b === focusBtn; b.classList.toggle('active', on); b.setAttribute('aria-pressed', on); });
      renderBody(); return;
    }
    const sortBtn = t.closest('[data-mk-sort]');
    if (sortBtn) {
      const [mkt, sort] = sortBtn.getAttribute('data-mk-sort').split(':');
      ui.sort[mkt] = sort;
      load('sectors', mkt).then(renderBody);
      renderBody();
      return;
    }
    const exp = t.closest('[data-mk-expand]');
    if (exp) {
      const k = exp.getAttribute('data-mk-expand');
      if (ui.expanded.has(k)) ui.expanded.delete(k); else ui.expanded.add(k);
      renderBody(); return;
    }
    const rng = t.closest('[data-mk-range]');
    if (rng) {
      const v = rng.getAttribute('data-mk-range');
      const i = v.lastIndexOf(':');
      ui.ranges[v.slice(0, i)] = v.slice(i + 1);
      renderBody(); return;
    }
    const open = t.closest('[data-mk-open]');
    if (open) openSheet(itemFromEl(open));
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const el = host();
    const open = e.target.closest && e.target.closest('[data-mk-open]');
    if (!el || !open || !el.contains(open)) return;
    e.preventDefault();
    openSheet(itemFromEl(open));
  });

  let resizeT = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeT);
    resizeT = setTimeout(() => {
      if (!ui.active || ui.sub !== 'map') return;
      const el = host();
      el && el.querySelectorAll('[data-mk-map]').forEach(m => {
        const mkt = m.getAttribute('data-mk-map');
        const d = ui.data[`map:${mkt}`];
        if (d && d.ok) drawMap(m, d, mkt);
      });
    }, 200);
  });

  // ---------- 외부 진입점 (app.js 의 탭 전환에서 부른다) ----------
  //  show('leaders' 등) → 그 화면으로,  show(null) → 대시보드(이 화면은 쉼),  show(undefined) → 주식 탭 재진입
  function show(name) {
    if (name === null) { pause(); return; }
    if (name === undefined) {
      const panel = document.getElementById('stock-sub-market');
      if (!panel || panel.classList.contains('hidden')) return;
    } else if (VIEWS.includes(name)) {
      ui.sub = name;
    }
    ui.active = true;
    const fresh = ['kr', 'us'].every(m => ui.data[`${ui.sub}:${m}`]);
    if (fresh) renderBody();
    refresh(false);
    schedule();
  }
  function pause() {
    ui.active = false;
    clearInterval(ui.timer);
    clearInterval(ui.tick);
    closeSheet();
  }

  // 다른 화면(대시보드 검색 등)에서도 같은 상세 시트를 열 수 있게 내보낸다.
  window.SeedMarket = { show, pause, openDetail: openSheet, _squarify: squarify };
})();
