/* SEED — 종목 차트 (네이버 증권 · 야후 파이낸스 스타일)
 *
 *  - 라인(야후식: 영역 + 전일 종가 점선) / 캔들(네이버식: 봉 + 이동평균선) 두 모드
 *  - 거래량 막대, 최고·최저 표시, 마지막 가격 꼬리표
 *  - 십자선 + 툴팁 (마우스·터치·키보드 ←/→), 가리키는 값을 onHover 로 바깥에 알린다
 *  - 의존성 없음. 캔버스 2장(바탕 / 십자선)으로 그려서 마우스 이동 때 바탕을 다시 그리지 않는다.
 *
 *  사용:
 *    const c = SeedChart.create(el, { height: 300, onHover(info) {} });
 *    c.set({ points, mode: 'candle', range: '3mo', prevClose, currency: 'KRW', ma: [5, 20, 60] });
 *    c.destroy();
 *
 *  points: [{ t(ms), o, h, l, c, v }]  — o/h/l/v 가 없으면 c 로 채운다(라인 전용 데이터도 받는다).
 *  색: 한국식(상승 빨강 / 하락 파랑).
 */
(function () {
  'use strict';
  if (typeof window === 'undefined') return;

  const COLORS = {
    up: '#F04452', down: '#3182F6', flat: '#8B95A1',
    grid: '#EFF1F4', axis: '#8B95A1', text: '#333D4B',
    cross: 'rgba(25,31,40,0.45)', prev: '#8B95A1',
  };
  const MA_COLORS = { 5: '#12B886', 20: '#F59F00', 60: '#7E5BEF', 120: '#868E96' };
  const FONT = '"Pretendard", -apple-system, BlinkMacSystemFont, system-ui, sans-serif';

  // ---------- 숫자 · 날짜 ----------
  function decimalsFor(points, currency) {
    if (currency === 'KRW' && points.every(p => Number.isInteger(p.c))) return 0;
    const last = points.length ? Math.abs(points[points.length - 1].c) : 0;
    return last >= 10000 ? 0 : 2;
  }
  function fmtNum(v, dec) {
    if (v == null || !isFinite(v)) return '—';
    return v.toLocaleString('ko-KR', { minimumFractionDigits: dec, maximumFractionDigits: dec });
  }
  function fmtVol(v) {
    if (v == null || !isFinite(v) || v <= 0) return '—';
    if (v >= 1e8) return (v / 1e8).toFixed(v >= 1e10 ? 0 : 1).replace(/\.0$/, '') + '억';
    if (v >= 1e4) return Math.round(v / 1e4).toLocaleString('ko-KR') + '만';
    return Math.round(v).toLocaleString('ko-KR');
  }
  const KST = 'Asia/Seoul';
  function fmtTime(t, range, long) {
    const d = new Date(t);
    if (range === '1d') {
      const hm = d.toLocaleTimeString('ko-KR', { timeZone: KST, hour: '2-digit', minute: '2-digit', hour12: false });
      return long ? d.toLocaleDateString('ko-KR', { timeZone: KST, month: 'numeric', day: 'numeric' }) + ' ' + hm : hm;
    }
    if (range === '1w') {
      const md = d.toLocaleDateString('ko-KR', { timeZone: KST, month: 'numeric', day: 'numeric' });
      return long ? md + ' ' + d.toLocaleTimeString('ko-KR', { timeZone: KST, hour: '2-digit', minute: '2-digit', hour12: false }) : md;
    }
    if (range === '5y' && !long) {
      return d.toLocaleDateString('ko-KR', { timeZone: KST, year: '2-digit', month: 'numeric' });
    }
    return d.toLocaleDateString('ko-KR', { timeZone: KST, year: long ? 'numeric' : undefined, month: 'numeric', day: 'numeric' });
  }

  // 단순 이동평균. 앞쪽 period-1 개는 null.
  function sma(points, period) {
    const out = new Array(points.length).fill(null);
    let sum = 0;
    for (let i = 0; i < points.length; i++) {
      sum += points[i].c;
      if (i >= period) sum -= points[i - period].c;
      if (i >= period - 1) out[i] = sum / period;
    }
    return out;
  }

  function normalize(points) {
    return (points || [])
      .filter(p => p && isFinite(p.t) && isFinite(p.c))
      .map(p => {
        const c = +p.c;
        const o = isFinite(p.o) && p.o != null ? +p.o : c;
        const h = isFinite(p.h) && p.h != null ? +p.h : Math.max(o, c);
        const l = isFinite(p.l) && p.l != null ? +p.l : Math.min(o, c);
        return { t: +p.t, o, h: Math.max(h, o, c), l: Math.min(l, o, c), c, v: isFinite(p.v) && p.v > 0 ? +p.v : 0 };
      })
      .sort((a, b) => a.t - b.t);
  }

  // ---------- 차트 ----------
  function create(container, opts = {}) {
    const o = Object.assign({ height: 280, compact: false, onHover: null }, opts);
    container.classList.add('sc-wrap');
    container.style.position = container.style.position || 'relative';
    const base = document.createElement('canvas');
    const over = document.createElement('canvas');
    base.className = 'sc-base'; over.className = 'sc-over';
    over.tabIndex = 0;
    over.setAttribute('role', 'img');
    const tip = document.createElement('div');
    tip.className = 'sc-tip'; tip.hidden = true;
    container.append(base, over, tip);

    const st = {
      points: [], mode: 'line', range: '1mo', prevClose: null, currency: 'KRW', ma: [], dec: 0,
      maLines: {}, geom: null, hover: -1, width: 0, empty: '차트 불러오는 중…',
    };

    function layout() {
      const W = Math.max(120, Math.round(container.clientWidth || 300));
      const H = o.height;
      const hasVol = !o.compact && st.points.some(p => p.v > 0);
      const padL = o.compact ? 2 : 4;
      // 오른쪽 가격 축 폭은 가장 긴 가격 글자에 맞춘다(지수 2,996.59 같은 값이 잘리지 않게).
      let widest = 0;
      if (st.points.length) {
        const mctx = measureCtx();
        mctx.font = `700 10.5px ${FONT}`;
        const hi = Math.max(...st.points.map(p => Math.abs(p.h)));
        widest = mctx.measureText(fmtNum(hi * 1.1, st.dec)).width;
      }
      const padR = Math.max(o.compact ? 40 : 52, Math.min(96, Math.ceil(widest) + 14));
      const padT = o.compact ? 6 : 14;
      const padB = 20;
      const volH = hasVol ? Math.round((H - padT - padB) * 0.2) : 0;
      const gap = hasVol ? 8 : 0;
      const priceH = H - padT - padB - volH - gap;
      const n = Math.max(1, st.points.length);
      const plotW = W - padL - padR;
      const step = plotW / n;
      return { W, H, padL, padR, padT, padB, volH, gap, priceH, hasVol, step, plotW, n };
    }

    let mctxCache = null;
    function measureCtx() { return mctxCache || (mctxCache = document.createElement('canvas').getContext('2d')); }

    function sizeCanvas(cv, W, H) {
      const dpr = window.devicePixelRatio || 1;
      cv.style.width = W + 'px'; cv.style.height = H + 'px';
      cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
      const ctx = cv.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      return ctx;
    }

    function baseline() {
      if (st.range === '1d' && st.prevClose != null && isFinite(st.prevClose)) return st.prevClose;
      return st.points.length ? st.points[0].c : null;
    }

    function draw() {
      const g = layout();
      st.geom = g;
      st.width = g.W;
      container.style.height = g.H + 'px';
      const ctx = sizeCanvas(base, g.W, g.H);
      sizeCanvas(over, g.W, g.H);
      ctx.clearRect(0, 0, g.W, g.H);
      const pts = st.points;
      if (pts.length < 2) {
        ctx.fillStyle = COLORS.axis; ctx.font = `12px ${FONT}`; ctx.textAlign = 'center';
        ctx.fillText(st.empty, g.W / 2, g.H / 2);
        over.setAttribute('aria-label', st.empty);
        return;
      }
      const candle = st.mode === 'candle';
      const base0 = baseline();

      // y 범위
      let mn = Infinity, mx = -Infinity;
      for (const p of pts) {
        const lo = candle ? p.l : p.c, hi = candle ? p.h : p.c;
        if (lo < mn) mn = lo; if (hi > mx) mx = hi;
      }
      for (const k of Object.keys(st.maLines)) for (const v of st.maLines[k]) if (v != null) { if (v < mn) mn = v; if (v > mx) mx = v; }
      if (st.range === '1d' && base0 != null) { mn = Math.min(mn, base0); mx = Math.max(mx, base0); }
      if (mn === mx) { mn -= Math.abs(mn) * 0.01 || 1; mx += Math.abs(mx) * 0.01 || 1; }
      const span = mx - mn; mn -= span * 0.08; mx += span * 0.08;
      const X = (i) => g.padL + (i + 0.5) * g.step;
      const Y = (v) => g.padT + (1 - (v - mn) / (mx - mn)) * g.priceH;
      g.X = X; g.Y = Y; g.mn = mn; g.mx = mx;

      // 격자 + 오른쪽 가격 축
      ctx.font = `10.5px ${FONT}`; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      ctx.lineWidth = 1;
      const rows = o.compact ? 3 : 4;
      for (let i = 0; i <= rows; i++) {
        const v = mn + ((mx - mn) * (i + 0.5)) / (rows + 1);
        const y = Math.round(Y(v)) + 0.5;
        ctx.strokeStyle = COLORS.grid;
        ctx.beginPath(); ctx.moveTo(g.padL, y); ctx.lineTo(g.W - g.padR, y); ctx.stroke();
        ctx.fillStyle = COLORS.axis;
        ctx.fillText(fmtNum(v, st.dec), g.W - g.padR + 6, y);
      }

      // x 축 라벨
      ctx.textBaseline = 'alphabetic';
      const labelN = Math.max(2, Math.min(o.compact ? 3 : 5, Math.floor(g.plotW / 90)));
      let lastRight = -Infinity;
      for (let k = 0; k < labelN; k++) {
        const i = Math.round((k * (pts.length - 1)) / (labelN - 1));
        const label = fmtTime(pts[i].t, st.range, false);
        const w = ctx.measureText(label).width;
        let x = X(i) - w / 2;
        x = Math.max(g.padL, Math.min(x, g.W - g.padR - w));
        if (x < lastRight + 8) continue;
        ctx.fillStyle = COLORS.axis;
        ctx.fillText(label, x, g.H - 5);
        lastRight = x + w;
        if (!o.compact) {
          ctx.strokeStyle = COLORS.grid;
          ctx.beginPath(); ctx.moveTo(Math.round(X(i)) + 0.5, g.padT); ctx.lineTo(Math.round(X(i)) + 0.5, g.padT + g.priceH); ctx.stroke();
        }
      }

      // 전일 종가 점선 (1일)
      if (st.range === '1d' && st.prevClose != null) {
        const y = Math.round(Y(st.prevClose)) + 0.5;
        ctx.save();
        ctx.setLineDash([3, 3]); ctx.strokeStyle = COLORS.prev; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(g.padL, y); ctx.lineTo(g.W - g.padR, y); ctx.stroke();
        ctx.restore();
        if (!o.compact) {
          ctx.fillStyle = COLORS.axis; ctx.font = `10px ${FONT}`;
          ctx.fillText('전일 종가', g.padL + 4, y - 4);
        }
      }

      const last = pts[pts.length - 1];
      const upAll = base0 == null ? true : last.c >= base0;
      const lineCol = last.c === base0 ? COLORS.flat : (upAll ? COLORS.up : COLORS.down);

      if (candle) {
        const bw = Math.max(1, Math.min(14, g.step * 0.68));
        for (let i = 0; i < pts.length; i++) {
          const p = pts[i];
          const up = p.c >= p.o;
          const col = p.c === p.o ? (i && p.c < pts[i - 1].c ? COLORS.down : COLORS.up) : (up ? COLORS.up : COLORS.down);
          const x = X(i);
          ctx.strokeStyle = col; ctx.fillStyle = col; ctx.lineWidth = 1;
          ctx.beginPath(); ctx.moveTo(Math.round(x) + 0.5, Y(p.h)); ctx.lineTo(Math.round(x) + 0.5, Y(p.l)); ctx.stroke();
          const y1 = Y(Math.max(p.o, p.c)), y2 = Y(Math.min(p.o, p.c));
          ctx.fillRect(x - bw / 2, y1, bw, Math.max(1, y2 - y1));
        }
      } else {
        const grad = ctx.createLinearGradient(0, g.padT, 0, g.padT + g.priceH);
        const rgb = lineCol === COLORS.up ? '240,68,82' : lineCol === COLORS.down ? '49,130,246' : '139,149,161';
        grad.addColorStop(0, `rgba(${rgb},0.20)`);
        grad.addColorStop(1, `rgba(${rgb},0)`);
        ctx.beginPath();
        pts.forEach((p, i) => (i ? ctx.lineTo(X(i), Y(p.c)) : ctx.moveTo(X(i), Y(p.c))));
        ctx.lineTo(X(pts.length - 1), g.padT + g.priceH); ctx.lineTo(X(0), g.padT + g.priceH); ctx.closePath();
        ctx.fillStyle = grad; ctx.fill();
        ctx.beginPath();
        pts.forEach((p, i) => (i ? ctx.lineTo(X(i), Y(p.c)) : ctx.moveTo(X(i), Y(p.c))));
        ctx.strokeStyle = lineCol; ctx.lineWidth = o.compact ? 1.5 : 1.8; ctx.lineJoin = 'round'; ctx.stroke();
      }

      // 이동평균
      for (const k of Object.keys(st.maLines)) {
        const arr = st.maLines[k];
        ctx.beginPath();
        let started = false;
        arr.forEach((v, i) => {
          if (v == null) return;
          if (!started) { ctx.moveTo(X(i), Y(v)); started = true; } else ctx.lineTo(X(i), Y(v));
        });
        ctx.strokeStyle = MA_COLORS[k] || '#999'; ctx.lineWidth = 1.2; ctx.stroke();
      }

      // 최고 · 최저 (네이버식 표식)
      if (!o.compact) {
        let hi = 0, lo = 0;
        pts.forEach((p, i) => {
          if ((candle ? p.h : p.c) > (candle ? pts[hi].h : pts[hi].c)) hi = i;
          if ((candle ? p.l : p.c) < (candle ? pts[lo].l : pts[lo].c)) lo = i;
        });
        const mark = (i, v, isHi) => {
          const x = X(i), y = Y(v);
          const text = `${isHi ? '최고' : '최저'} ${fmtNum(v, st.dec)}`;
          ctx.font = `600 10.5px ${FONT}`;
          const w = ctx.measureText(text).width;
          const right = x + w + 14 < g.W - g.padR;
          const ty = isHi ? Math.max(g.padT + 8, y - 6) : Math.min(g.padT + g.priceH - 2, y + 13);
          ctx.strokeStyle = isHi ? COLORS.up : COLORS.down; ctx.fillStyle = ctx.strokeStyle; ctx.lineWidth = 1;
          ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(right ? x + 8 : x - 8, ty - 3); ctx.stroke();
          ctx.textAlign = right ? 'left' : 'right';
          ctx.fillText(text, right ? x + 10 : x - 10, ty);
          ctx.textAlign = 'left';
        };
        if (hi !== lo) { mark(hi, candle ? pts[hi].h : pts[hi].c, true); mark(lo, candle ? pts[lo].l : pts[lo].c, false); }
      }

      // 거래량
      if (g.hasVol) {
        const vy0 = g.padT + g.priceH + g.gap;
        const vmax = Math.max(...pts.map(p => p.v)) || 1;
        const bw = Math.max(1, Math.min(14, g.step * 0.68));
        for (let i = 0; i < pts.length; i++) {
          const p = pts[i];
          if (!p.v) continue;
          const up = candle ? p.c >= p.o : (i === 0 ? true : p.c >= pts[i - 1].c);
          ctx.fillStyle = up ? 'rgba(240,68,82,0.45)' : 'rgba(49,130,246,0.45)';
          const h = Math.max(1, (p.v / vmax) * g.volH);
          ctx.fillRect(X(i) - bw / 2, vy0 + g.volH - h, bw, h);
        }
        ctx.strokeStyle = COLORS.grid;
        ctx.beginPath(); ctx.moveTo(g.padL, vy0 - 0.5); ctx.lineTo(g.W - g.padR, vy0 - 0.5); ctx.stroke();
        ctx.fillStyle = COLORS.axis; ctx.font = `10px ${FONT}`; ctx.textBaseline = 'top';
        ctx.fillText(fmtVol(vmax), g.W - g.padR + 6, vy0);
        ctx.fillText('거래량', g.padL + 2, vy0 + 1);
        ctx.textBaseline = 'alphabetic';
      }

      // 마지막 가격 꼬리표
      const ly = Y(last.c);
      ctx.save();
      ctx.setLineDash([2, 3]); ctx.strokeStyle = lineCol; ctx.globalAlpha = 0.6;
      ctx.beginPath(); ctx.moveTo(g.padL, Math.round(ly) + 0.5); ctx.lineTo(g.W - g.padR, Math.round(ly) + 0.5); ctx.stroke();
      ctx.restore();
      tag(ctx, g, ly, fmtNum(last.c, st.dec), lineCol);

      const chg = base0 ? ((last.c - base0) / base0) * 100 : 0;
      over.setAttribute('aria-label', `가격 차트. ${fmtTime(pts[0].t, st.range, true)}부터 ${fmtTime(last.t, st.range, true)}까지, 마지막 ${fmtNum(last.c, st.dec)}, ${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%. 좌우 화살표로 값을 볼 수 있어요.`);
      drawCross();
    }

    function tag(ctx, g, y, text, col) {
      ctx.font = `700 10.5px ${FONT}`;
      const w = Math.min(g.padR - 4, ctx.measureText(text).width + 10);
      const x = g.W - g.padR + 2;
      const yy = Math.max(g.padT + 8, Math.min(g.padT + g.priceH - 8, y));
      ctx.fillStyle = col;
      roundRect(ctx, x, yy - 8, w, 16, 3); ctx.fill();
      ctx.fillStyle = '#fff'; ctx.textBaseline = 'middle';
      ctx.fillText(text, x + 5, yy + 0.5, w - 8);
      ctx.textBaseline = 'alphabetic';
    }
    function roundRect(ctx, x, y, w, h, r) {
      ctx.beginPath();
      ctx.moveTo(x + r, y); ctx.lineTo(x + w - r, y); ctx.quadraticCurveTo(x + w, y, x + w, y + r);
      ctx.lineTo(x + w, y + h - r); ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
      ctx.lineTo(x + r, y + h); ctx.quadraticCurveTo(x, y + h, x, y + h - r);
      ctx.lineTo(x, y + r); ctx.quadraticCurveTo(x, y, x + r, y); ctx.closePath();
    }

    // ---------- 십자선 ----------
    function infoAt(i) {
      const pts = st.points;
      const p = pts[i];
      const b = baseline();
      const prev = i > 0 ? pts[i - 1].c : (st.range === '1d' && st.prevClose != null ? st.prevClose : null);
      const ma = {};
      for (const k of Object.keys(st.maLines)) ma[k] = st.maLines[k][i];
      return {
        index: i, point: p, ma,
        changeFromBase: b ? p.c - b : null,
        changePctFromBase: b ? ((p.c - b) / b) * 100 : null,
        changePctFromPrev: prev ? ((p.c - prev) / prev) * 100 : null,
        timeLabel: fmtTime(p.t, st.range, true),
        decimals: st.dec,
      };
    }

    function drawCross() {
      const g = st.geom;
      const ctx = over.getContext('2d');
      ctx.clearRect(0, 0, g ? g.W : over.width, g ? g.H : over.height);
      const i = st.hover;
      if (!g || !g.X || i < 0 || i >= st.points.length) { tip.hidden = true; return; }
      const p = st.points[i];
      const x = Math.round(g.X(i)) + 0.5, y = Math.round(g.Y(p.c)) + 0.5;
      ctx.save();
      ctx.strokeStyle = COLORS.cross; ctx.lineWidth = 1; ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(x, g.padT); ctx.lineTo(x, g.H - g.padB); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(g.padL, y); ctx.lineTo(g.W - g.padR, y); ctx.stroke();
      ctx.restore();
      ctx.fillStyle = '#fff'; ctx.strokeStyle = st.mode === 'candle' ? COLORS.text : (p.c >= (baseline() ?? p.c) ? COLORS.up : COLORS.down);
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(x, y, 3.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      tag(ctx, g, y, fmtNum(p.c, st.dec), COLORS.text);
      // 아래 시각 꼬리표
      ctx.font = `600 10.5px ${FONT}`;
      const tl = fmtTime(p.t, st.range, true);
      const tw = ctx.measureText(tl).width + 10;
      const tx = Math.max(g.padL, Math.min(x - tw / 2, g.W - g.padR - tw));
      ctx.fillStyle = COLORS.text; roundRect(ctx, tx, g.H - g.padB + 2, tw, 16, 3); ctx.fill();
      ctx.fillStyle = '#fff'; ctx.textBaseline = 'middle'; ctx.fillText(tl, tx + 5, g.H - g.padB + 10.5);
      ctx.textBaseline = 'alphabetic';

      if (o.compact) { tip.hidden = true; return; }
      const info = infoAt(i);
      const rowsHtml = [];
      if (st.mode === 'candle' || p.o !== p.c) {
        rowsHtml.push(['시가', fmtNum(p.o, st.dec)], ['고가', fmtNum(p.h, st.dec)], ['저가', fmtNum(p.l, st.dec)]);
      }
      rowsHtml.push(['종가', fmtNum(p.c, st.dec)]);
      if (info.changePctFromPrev != null) rowsHtml.push(['전봉 대비', pctText(info.changePctFromPrev), tone(info.changePctFromPrev)]);
      if (p.v) rowsHtml.push(['거래량', fmtVol(p.v)]);
      for (const k of Object.keys(info.ma)) if (info.ma[k] != null) rowsHtml.push([`MA${k}`, fmtNum(info.ma[k], st.dec), '', MA_COLORS[k]]);
      tip.innerHTML = `<div class="sc-tip-t">${escapeHtml(info.timeLabel)}</div>` + rowsHtml.map(([k, v, cls, dot]) =>
        `<div class="sc-tip-r"><span>${dot ? `<i style="background:${dot}"></i>` : ''}${k}</span><b class="${cls || ''}">${v}</b></div>`).join('');
      tip.hidden = false;
      const tw2 = tip.offsetWidth || 130;
      const left = x > g.W / 2 ? x - tw2 - 12 : x + 12;
      tip.style.left = Math.max(2, Math.min(left, g.W - tw2 - 2)) + 'px';
      tip.style.top = g.padT + 4 + 'px';
    }
    const pctText = (v) => (v > 0 ? '+' : '') + v.toFixed(2) + '%';
    const tone = (v) => (v > 0 ? 'up' : v < 0 ? 'down' : '');
    const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    function setHover(i) {
      const n = st.points.length;
      const next = n && i != null && i >= 0 ? Math.max(0, Math.min(n - 1, i)) : -1;
      if (next === st.hover) return;
      st.hover = next;
      drawCross();
      if (typeof o.onHover === 'function') o.onHover(next >= 0 ? infoAt(next) : null);
    }
    function indexFromEvent(e) {
      const g = st.geom;
      if (!g || !st.points.length) return -1;
      const rect = over.getBoundingClientRect();
      const x = e.clientX - rect.left;
      if (x < g.padL - 4 || x > g.W - g.padR + 4) return -1;
      return Math.floor((x - g.padL) / g.step);
    }

    // 터치: 가로로 끌면 십자선, 세로 스크롤은 그대로(touch-action: pan-y).
    over.addEventListener('pointermove', (e) => setHover(indexFromEvent(e)));
    over.addEventListener('pointerdown', (e) => setHover(indexFromEvent(e)));
    over.addEventListener('pointerleave', () => setHover(-1));
    over.addEventListener('pointercancel', () => setHover(-1));
    over.addEventListener('pointerup', (e) => { if (e.pointerType === 'touch') setTimeout(() => setHover(-1), 1200); });
    over.addEventListener('keydown', (e) => {
      const n = st.points.length;
      if (!n) return;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        const cur = st.hover < 0 ? n - 1 : st.hover + (e.key === 'ArrowLeft' ? -1 : 1);
        setHover(cur);
      } else if (e.key === 'Home') { e.preventDefault(); setHover(0); }
      else if (e.key === 'End') { e.preventDefault(); setHover(n - 1); }
      else if (e.key === 'Escape') setHover(-1);
    });
    over.addEventListener('blur', () => setHover(-1));

    let ro = null;
    if (typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(() => {
        const w = Math.round(container.clientWidth || 0);
        if (w && w !== st.width) draw();
      });
      ro.observe(container);
    }

    function set(data = {}) {
      if ('points' in data) st.points = normalize(data.points);
      if (data.mode) st.mode = data.mode === 'candle' ? 'candle' : 'line';
      if (data.range) st.range = data.range;
      if ('prevClose' in data) st.prevClose = data.prevClose == null ? null : +data.prevClose;
      if (data.currency) st.currency = data.currency;
      if (Array.isArray(data.ma)) st.ma = data.ma.slice();
      if (data.empty) st.empty = data.empty;
      if (data.decimals != null) st.dec = data.decimals; else st.dec = decimalsFor(st.points, st.currency);
      st.maLines = {};
      for (const k of st.ma) if (st.points.length > k) st.maLines[k] = sma(st.points, k);
      st.hover = -1;
      tip.hidden = true;
      draw();
    }

    return {
      set,
      redraw: draw,
      clear(msg) { st.points = []; st.maLines = {}; st.empty = msg || '차트 불러오는 중…'; st.hover = -1; tip.hidden = true; draw(); },
      get maAvailable() { return Object.keys(st.maLines).map(Number); },
      destroy() { if (ro) ro.disconnect(); base.remove(); over.remove(); tip.remove(); },
    };
  }

  window.SeedChart = { create, sma, MA_COLORS, fmtVol };
})();
