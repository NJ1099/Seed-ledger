/* SEED — 주식 하위 메뉴 화면: 주도주 · 주도섹터 · 시장종합 · 증시지도 · 수급 · 뉴스
 *
 * 데이터: 서버 /api/market/* (네이버 금융 = 국장, 야후 파이낸스 = 미장). 차트는 기존 /api/history.
 * 모든 화면은 국장 → 미국장 순서로 두 덩어리를 보여 준다. 색은 한국식(상승 빨강 / 하락 파랑).
 */
(function () {
  'use strict';
  if (typeof window === 'undefined') return;

  const ui = {
    sub: 'leaders',
    active: false,
    sort: { kr: 'change', us: 'change' },
    expanded: new Set(),        // 펼친 섹터 key (mkt:name)
    openChart: null,            // 열어 둔 종목 차트 key (mkt:code)
    ranges: {},                 // 시장종합 카드별 기간
    data: {},                   // `${view}:${mkt}` → 응답
    status: null,
    timer: null,
    loading: new Set(),
  };
  const AUTO_REFRESH_MS = 60 * 1000;
  const VIEWS = ['leaders', 'sectors', 'overview', 'map', 'flows', 'news'];

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const host = () => document.getElementById('stock-sub-market');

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
  const tone = (p) => (p == null || !isFinite(p) || p === 0 ? 'flat' : (p > 0 ? 'up' : 'down'));
  const mktLabel = (m) => (m === 'KOSDAQ' ? '코스닥' : m === 'KOSPI' ? '코스피' : m || '');
  const safeUrl = (u) => (/^https?:\/\//i.test(String(u || '')) ? String(u) : '');

  // ---------- 데이터 ----------
  async function load(view, mkt, { force = false } = {}) {
    const key = `${view}:${mkt}`;
    const sort = view === 'sectors' ? ui.sort[mkt] : '';
    const loadKey = `${key}:${sort}`;
    if (ui.loading.has(loadKey)) return;
    ui.loading.add(loadKey);
    // 기다리는 동안 정렬이 바뀌었으면 버리고, 실패면 같은 정렬의 이전 값을 남긴다.
    const store = (j) => {
      if (sort && ui.sort[mkt] !== sort) return;
      const old = ui.data[key];
      ui.data[key] = !j.ok && old && old.ok && old.sort === sort ? { ...old, stale: true } : { ...j, sort };
    };
    const qs = new URLSearchParams({ mkt });
    if (sort) qs.set('sort', sort);
    if (force) qs.set('force', '1');
    try {
      const r = await fetch(`/api/market/${view}?${qs}`);
      const j = await r.json().catch(() => ({ ok: false, error: `http ${r.status}` }));
      store(j || { ok: false });
      if (j && j.status) ui.status = j.status;
    } catch (e) {
      store({ ok: false, error: '네트워크 오류' });
    } finally {
      ui.loading.delete(loadKey);
    }
  }

  async function refresh(force) {
    if (!ui.active) return;
    const view = ui.sub;
    if (force) histCache.clear();
    renderShell();
    await Promise.all(['kr', 'us'].map(m => load(view, m, { force })));
    if (ui.sub === view && ui.active) renderBody();
  }

  function schedule() {
    clearInterval(ui.timer);
    ui.timer = setInterval(() => {
      if (!ui.active || document.hidden) return;
      const s = ui.status;
      // 두 시장이 다 닫혀 있으면 자동 갱신할 이유가 없다(뉴스는 예외).
      if (s && !s.kr.open && !s.us.open && ui.sub !== 'news') return;
      refresh(false);
    }, AUTO_REFRESH_MS);
  }

  // ---------- 틀 ----------
  function statusDot(open) { return `<span class="mk-dot ${open ? 'on' : ''}"></span>`; }
  function marketHead(mkt, title, sub) {
    const s = ui.status && ui.status[mkt];
    const name = mkt === 'us' ? '미국장' : '국장';
    return `<div class="mk-mhead">
      <div class="mk-mname">${name} ${statusDot(s && s.open)}<span class="mk-mstate">${esc(s ? s.label : '확인 중')}</span></div>
      ${title ? `<div class="mk-mtitle"><b>${esc(title)}</b>${sub ? ` <span class="muted small">${esc(sub)}</span>` : ''}</div>` : ''}
    </div>`;
  }

  function renderShell() {
    const el = host();
    if (!el) return;
    const s = ui.status;
    if (!el.querySelector('.mk-top')) {
      el.innerHTML = `<div class="mk-top">
          <div class="mk-status" id="mk-status"></div>
          <button type="button" class="btn-xs mk-refresh" data-mk-refresh>새로고침</button>
        </div>
        <div class="mk-body" id="mk-body"></div>`;
    }
    const st = el.querySelector('#mk-status');
    st.innerHTML = s
      ? `공개 시세 · ${statusDot(s.kr.open)} 국장 ${esc(s.kr.label)} · ${statusDot(s.us.open)} 미국장 ${esc(s.us.label)}`
      : '공개 시세 · 장 상태 확인 중';
    st.title = s ? s.note : '';
    const body = el.querySelector('#mk-body');
    if (!ui.data[`${ui.sub}:kr`] && !ui.data[`${ui.sub}:us`]) body.innerHTML = '<div class="mk-loading muted small">불러오는 중…</div>';
  }

  function errBox(d) {
    const msg = d && d.error ? String(d.error) : '데이터 없음';
    return `<div class="mk-empty">지금은 정보를 불러오지 못했어요. 잠시 뒤 새로고침해 주세요. <span class="muted small">(${esc(msg)})</span></div>`;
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
    renderShell();
    const body = el.querySelector('#mk-body');
    const parts = [];
    if (ui.sub === 'news') {
      parts.push(`<div class="mk-news-cols">${['kr', 'us'].map(viewNews).join('')}</div>`);
    } else {
      for (const mkt of ['kr', 'us']) {
        const d = ui.data[`${ui.sub}:${mkt}`];
        if (!d) { parts.push(`<section class="mk-sec">${marketHead(mkt)}<div class="mk-loading muted small">불러오는 중…</div></section>`); continue; }
        const fn = { leaders: viewLeaders, sectors: viewSectors, overview: viewOverview, map: viewMap, flows: viewFlows }[ui.sub];
        parts.push(`<section class="mk-sec" data-mkt="${mkt}">${fn(mkt, d)}</section>`);
      }
    }
    body.innerHTML = parts.join('');
    afterRender();
  }

  // ---------- 주도주 ----------
  function viewLeaders(mkt, d) {
    const head = marketHead(mkt, '주도주', '거래대금 상위 · 종목을 누르면 1일 차트');
    if (!d.ok) return head + errBox(d);
    const max = Math.max(1, ...d.items.map(x => x.tradingValue || 0));
    return head + `<div class="mk-list">${d.items.map(x => {
      const key = `${mkt}:${x.code}`;
      return `<div class="mk-row mk-click" data-mk-chart="${esc(key)}" data-type="${esc(x.chart.type)}" data-ticker="${esc(x.chart.ticker)}">
        <div class="mk-rank tnum">${x.rank}</div>
        <div class="mk-main">
          <div class="mk-name">${esc(x.name)}${(x.badges || []).map(b => `<span class="mk-badge ${b === '대장주' ? 'gold' : b === '급등' ? 'up' : 'down'}">${esc(b)}</span>`).join('')}</div>
          <div class="mk-sub">${esc(x.code)}${x.market && mkt === 'kr' ? ' · ' + esc(mktLabel(x.market)) : ''} · 거래량 ${fmtShares(x.volume)}</div>
          <div class="mk-valbar"><span style="width:${Math.max(2, Math.round((x.tradingValue || 0) / max * 100))}%"></span></div>
          <div class="mk-sub">대금 ${fmtValue(mkt, x.tradingValue)}${x.sector ? ` · 업종 ${esc(x.sector)}` : ''}</div>
        </div>
        <div class="mk-right">
          <div class="mk-price tnum">${fmtPrice(mkt, x.price)}</div>
          <div class="mk-pct tnum ${tone(x.changePct)}">${fmtPct(x.changePct)}</div>
        </div>
      </div>${ui.openChart === key ? chartSlot(key) : ''}`;
    }).join('')}</div>${srcLine(d)}`;
  }

  function chartSlot(key) {
    return `<div class="mk-inline-chart"><canvas data-mk-canvas="${esc(key)}"></canvas><div class="mk-chart-note muted small" data-mk-note="${esc(key)}">1일 차트 불러오는 중…</div></div>`;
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
      return `<div class="mk-row mk-sector">
        <div class="mk-rank tnum">${x.rank}</div>
        <div class="mk-main">
          <div class="mk-name">${esc(x.name)}${x.etf ? ` <span class="muted small">${esc(x.etf)}</span>` : ''}${x.rank === 1 ? '<span class="mk-badge gold">주도섹터</span>' : ''}</div>
          <div class="mk-sub">종목 ${x.total ?? '—'}개 · 상승 ${x.up ?? '—'} · 하락 ${x.down ?? '—'}</div>
          <div class="mk-valbar"><span style="width:${Math.max(2, Math.round((x.tradingValue || 0) / max * 100))}%"></span></div>
          <div class="mk-sub">대금 ${fmtValue(mkt, x.tradingValue)}</div>
          ${x.stocks && x.stocks.length ? `<button type="button" class="mk-expand" data-mk-expand="${esc(key)}">${open ? '접기 ▲' : '주도 종목 ▼'}</button>` : ''}
          ${open ? `<div class="mk-substocks">${x.stocks.map(s => `
            <div class="mk-subrow">
              <span class="mk-sname">${esc(s.name)} <span class="muted small">${esc(s.code)} · 대금 ${fmtValue(mkt, s.tradingValue)}</span></span>
              <span class="tnum">${fmtPrice(mkt, s.price)}</span>
              <span class="tnum mk-pct ${tone(s.changePct)}">${fmtPct(s.changePct)}</span>
            </div>`).join('')}</div>` : ''}
        </div>
        <div class="mk-right"><div class="mk-pct big tnum ${tone(x.changePct)}">${fmtPct(x.changePct)}</div></div>
      </div>`;
    }).join('')}</div>${srcLine(d)}`;
  }

  // ---------- 시장종합 ----------
  function viewOverview(mkt, d) {
    const head = marketHead(mkt, '시장종합');
    if (!d.ok) return head + errBox(d);
    return head + `<div class="mk-ov-grid">${d.items.map(x => {
      const key = `${mkt}:${x.key}`;
      const range = ui.ranges[key] || '1d';
      const isFx = x.key === 'USDKRW';
      const val = x.price == null ? '—' : x.price.toLocaleString(isFx ? 'ko-KR' : 'en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      return `<div class="mk-ov">
        <div class="mk-ov-label">${esc(x.label)}</div>
        <div class="mk-ov-val tnum">${val}${isFx ? '원' : ''}</div>
        <div class="mk-ov-chg tnum ${tone(x.changePct)}">${x.change == null ? '—' : (x.change > 0 ? '▲' : x.change < 0 ? '▼' : '') + Math.abs(x.change).toFixed(2)} (${fmtPct(x.changePct)})</div>
        <div class="mk-seg small">${['1d', '1mo', '3mo'].map(r => `<button type="button" class="${r === range ? 'active' : ''}" data-mk-range="${esc(key)}:${r}">${r === '1d' ? '1일' : r === '1mo' ? '1개월' : '3개월'}</button>`).join('')}</div>
        <canvas class="mk-ov-canvas" data-mk-ov="${esc(key)}" data-ticker="${esc(x.key)}" data-range="${range}"></canvas>
      </div>`;
    }).join('')}</div>${srcLine(d)}`;
  }

  // ---------- 증시지도 ----------
  function viewMap(mkt, d) {
    const head = marketHead(mkt, '증시지도', mkt === 'us' ? '섹터별 시가총액 상위 종목' : '시가총액 상위 종목 · 업종별');
    if (!d.ok) return head + errBox(d);
    const caption = d.sizeBy === 'tradingValue'
      ? '칸 크기는 거래대금(시가총액을 못 받아서 대신), 색은 등락률이에요. 빨강은 상승, 파랑은 하락.'
      : '칸 크기는 시가총액, 색은 등락률이에요. 빨강은 상승, 파랑은 하락, 진할수록 많이 움직였어요.';
    return head + `<div class="mk-map" data-mk-map="${mkt}"></div><div class="mk-src muted small">${caption}</div>${srcLine(d)}`;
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
    const t = Math.min(1, Math.abs(p) / 5);
    const from = [229, 232, 235];
    const to = p >= 0 ? [214, 38, 54] : [27, 100, 218];
    const c = from.map((v, i) => Math.round(v + (to[i] - v) * (0.25 + 0.75 * t)));
    if (Math.abs(p) < 0.05) return '#C4CAD1';
    return `rgb(${c[0]},${c[1]},${c[2]})`;
  }

  function drawMap(el, d) {
    const W = el.clientWidth || 600;
    const H = Math.round(Math.max(320, Math.min(560, W * 0.62)));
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
        html.push(`<div class="mk-tm-cell" title="${esc(c.it.name)} ${fmtPct(c.it.changePct)}" style="left:${c.x}px;top:${c.y}px;width:${Math.max(0, c.w - 1)}px;height:${Math.max(0, c.h - 1)}px;background:${heatColor(c.it.changePct)}">
          ${mid ? `<span class="mk-tm-name${big ? '' : ' sm'}">${esc(c.it.name)}</span>` : ''}${big ? `<span class="mk-tm-pct">${fmtPct(c.it.changePct)}</span>` : ''}</div>`);
      }
    }
    el.innerHTML = html.join('');
  }

  // ---------- 수급 ----------
  function viewFlows(mkt, d) {
    const head = marketHead(mkt, '수급', mkt === 'us' ? '거래량 급증' : '외국인·기관 순매수/순매도 상위 (당일)');
    if (!d.ok) return head + errBox(d);
    const note = d.note ? `<div class="mk-src muted small">${esc(d.note)}</div>` : '';
    return head + note + `<div class="mk-flow-grid">${d.groups.map(g => `
      <div class="mk-flow">
        <div class="mk-flow-h ${/매도/.test(g.label) ? 'down' : 'up'}">${esc(g.label)}</div>
        ${g.items.length ? g.items.map(x => `
          <div class="mk-subrow">
            <span class="mk-sname"><span class="muted tnum">${x.rank}</span> ${esc(x.name)}${x.market ? ` <span class="muted small">${esc(mktLabel(x.market))}</span>` : ''}</span>
            ${x.ratio != null
              ? `<span class="tnum">${x.ratio.toFixed(1)}배</span><span class="tnum mk-pct ${tone(x.changePct)}">${fmtPct(x.changePct)}</span>`
              : `<span class="tnum">${fmtKrw(x.amount)}</span>`}
          </div>`).join('') : '<div class="muted small">자료 없음</div>'}
      </div>`).join('')}</div>${srcLine(d)}`;
  }

  // ---------- 뉴스 ----------
  function viewNews(mkt) {
    const d = ui.data[`news:${mkt}`];
    const head = marketHead(mkt, mkt === 'us' ? '미국 증시 뉴스' : '국내 증시 뉴스');
    if (!d) return `<section class="mk-sec">${head}<div class="mk-loading muted small">불러오는 중…</div></section>`;
    if (!d.ok) return `<section class="mk-sec">${head}${errBox(d)}</section>`;
    return `<section class="mk-sec">${head}<div class="mk-news">${d.items.map(n => {
      const url = safeUrl(n.url);
      const t = n.publishedAt ? String(n.publishedAt).replace('T', ' ').slice(0, 16) : '';
      return `<a class="mk-news-item"${url ? ` href="${esc(url)}" target="_blank" rel="noopener noreferrer"` : ''}>
        <div class="mk-news-title">${esc(n.title)}</div>
        <div class="muted small">${esc(n.source || '')}${t ? ' · ' + esc(t) : ''}</div></a>`;
    }).join('')}</div>${srcLine({ ok: true, source: d.query ? '검색어 “' + d.query + '”' : '', ts: d.ts })}</section>`;
  }

  // ---------- 차트 ----------
  // 다시 그릴 때마다(기간 변경·창 크기·재진입) 차트 전부를 새로 받지 않게 55초 들고 있는다.
  const histCache = new Map();   // 주소 → { at, points: Promise }
  function fetchHistory(type, ticker, range) {
    const url = `/api/history?type=${encodeURIComponent(type)}&ticker=${encodeURIComponent(ticker)}&range=${encodeURIComponent(range)}`;
    const hit = histCache.get(url);
    if (hit && Date.now() - hit.at < 55_000) return hit.points;
    const points = fetch(url).then(r => r.json()).then(j => (j && j.ok ? j.points || [] : null)).catch(() => null);
    histCache.set(url, { at: Date.now(), points });
    points.then(p => { if (!p) histCache.delete(url); });
    return points;
  }

  function drawArea(canvas, points, { range = '1d', height = 150 } = {}) {
    const W = canvas.parentElement ? canvas.parentElement.clientWidth : 300;
    const H = height;
    const dpr = window.devicePixelRatio || 1;
    canvas.style.width = W + 'px'; canvas.style.height = H + 'px';
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    if (!points || points.length < 2) {
      ctx.fillStyle = '#8B95A1'; ctx.font = '12px sans-serif'; ctx.fillText('차트 데이터가 없어요', 8, H / 2);
      return;
    }
    const padL = 4, padR = 52, padT = 8, padB = 18;
    const vals = points.map(p => p.c);
    let mn = Math.min(...vals), mx = Math.max(...vals);
    if (mn === mx) { mn -= 1; mx += 1; }
    const span = mx - mn; mn -= span * 0.06; mx += span * 0.06;
    const t0 = points[0].t, t1 = points[points.length - 1].t;
    const X = (t) => padL + ((t - t0) / Math.max(1, t1 - t0)) * (W - padL - padR);
    const Y = (v) => padT + (1 - (v - mn) / (mx - mn)) * (H - padT - padB);
    const up = vals[vals.length - 1] >= vals[0];
    const col = up ? '#F04452' : '#3182F6';
    // 격자 + y축
    ctx.strokeStyle = '#EFF1F4'; ctx.fillStyle = '#8B95A1'; ctx.font = '10px sans-serif'; ctx.lineWidth = 1;
    for (let i = 0; i <= 3; i++) {
      const v = mn + ((mx - mn) * i) / 3, y = Y(v);
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(W - padR, y); ctx.stroke();
      ctx.fillText(v >= 1000 ? Math.round(v).toLocaleString('ko-KR') : v.toFixed(2), W - padR + 4, y + 3);
    }
    // 영역
    const g = ctx.createLinearGradient(0, padT, 0, H - padB);
    g.addColorStop(0, up ? 'rgba(240,68,82,0.22)' : 'rgba(49,130,246,0.22)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.beginPath();
    points.forEach((p, i) => (i ? ctx.lineTo(X(p.t), Y(p.c)) : ctx.moveTo(X(p.t), Y(p.c))));
    ctx.lineTo(X(t1), H - padB); ctx.lineTo(X(t0), H - padB); ctx.closePath();
    ctx.fillStyle = g; ctx.fill();
    ctx.beginPath();
    points.forEach((p, i) => (i ? ctx.lineTo(X(p.t), Y(p.c)) : ctx.moveTo(X(p.t), Y(p.c))));
    ctx.strokeStyle = col; ctx.lineWidth = 1.6; ctx.stroke();
    // x축 라벨 (현지 시각이 아니라 한국 시각으로 보여 준다)
    ctx.fillStyle = '#8B95A1';
    const fmt = (t) => {
      const d = new Date(t);
      return range === '1d'
        ? d.toLocaleTimeString('ko-KR', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', hour12: false })
        : d.toLocaleDateString('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric' });
    };
    [t0, (t0 + t1) / 2, t1].forEach((t, i) => {
      const label = fmt(t); const w = ctx.measureText(label).width;
      const x = i === 0 ? padL : i === 2 ? W - padR - w : X(t) - w / 2;
      ctx.fillText(label, x, H - 4);
    });
  }

  function afterRender() {
    const el = host();
    if (!el) return;
    el.querySelectorAll('[data-mk-map]').forEach(m => {
      const d = ui.data[`map:${m.getAttribute('data-mk-map')}`];
      if (d && d.ok) drawMap(m, d);
    });
    el.querySelectorAll('canvas[data-mk-ov]').forEach(async (cv) => {
      const range = cv.getAttribute('data-range');
      const pts = await fetchHistory('index', cv.getAttribute('data-ticker'), range);
      if (cv.isConnected) drawArea(cv, pts, { range, height: 140 });
    });
    el.querySelectorAll('canvas[data-mk-canvas]').forEach(async (cv) => {
      const key = cv.getAttribute('data-mk-canvas');
      const row = el.querySelector(`[data-mk-chart="${CSS.escape(key)}"]`);
      if (!row) return;
      const pts = await fetchHistory(row.getAttribute('data-type'), row.getAttribute('data-ticker'), '1d');
      if (!cv.isConnected) return;
      drawArea(cv, pts, { range: '1d', height: 160 });
      const note = el.querySelector(`[data-mk-note="${CSS.escape(key)}"]`);
      if (note) note.textContent = pts && pts.length ? '1일 차트 · 야후 파이낸스' : '차트를 불러오지 못했어요.';
    });
  }

  // ---------- 이벤트 ----------
  document.addEventListener('click', (e) => {
    const el = host();
    if (!el || !el.contains(e.target)) return;
    const t = e.target;
    if (t.closest('[data-mk-refresh]')) { refresh(true); return; }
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
    const row = t.closest('[data-mk-chart]');
    if (row) {
      const k = row.getAttribute('data-mk-chart');
      ui.openChart = ui.openChart === k ? null : k;
      renderBody();
    }
  });

  let resizeT = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeT);
    resizeT = setTimeout(() => { if (ui.active && (ui.sub === 'map' || ui.sub === 'overview')) renderBody(); }, 200);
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
  }

  window.SeedMarket = { show, pause, _squarify: squarify };
})();
