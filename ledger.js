/* SEED — 가계부 (월별 수지 · 카드/변동지출 추이 · 카테고리 비중 · 소비 진단 · 추가 지출)
 *
 * 순수 계산부(SeedLedgerCore)는 Node 에서도 require 해서 테스트한다.
 * 화면부는 브라우저에서만 돌고, app.js 가 노출한 window.SeedBridge 로 거래 데이터를 읽고 쓴다.
 * 개인 데이터는 브라우저 localStorage 에만 저장된다(서버로 보내지 않음).
 */
(function (root, factory) {
  const core = factory();
  if (typeof module === 'object' && module.exports) module.exports = core;
  if (typeof window !== 'undefined') window.SeedLedgerCore = core;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // 화면에 보이는 8개 소비 카테고리 (스크린샷 기준 순서·이름)
  const SPEND_CATS = [
    { key: 'travel',    label: '여행·숙박',   color: '#3182F6', kind: 'discretionary' },
    { key: 'shopping',  label: '쇼핑',        color: '#7E5BEF', kind: 'discretionary' },
    { key: 'food',      label: '식비·카페',   color: '#FF8A3D', kind: 'discretionary' },
    { key: 'transport', label: '교통·주유',   color: '#0AC17B', kind: 'essential' },
    { key: 'utility',   label: '통신·공과금', color: '#F7BE2E', kind: 'essential' },
    { key: 'culture',   label: '문화·취미',   color: '#F04452', kind: 'discretionary' },
    { key: 'medical',   label: '의료·건강',   color: '#14B8A6', kind: 'essential' },
    { key: 'etc',       label: '보험·기타',   color: '#8B95A1', kind: 'essential' },
  ];
  const CAT_BY_KEY = Object.fromEntries(SPEND_CATS.map(c => [c.key, c]));

  // 앞에 있는 규칙이 먼저 이긴다. (예: "KTX" 는 통신 KT 보다 교통이 먼저)
  const RULES = [
    ['medical',   /의료|건강|병원|약국|의원|치과|한의원|검진|클리닉|메디|정형외과|피부과|안과|이비인후과/i],
    ['travel',    /여행|숙박|호텔|항공|에어|airline|모텔|리조트|펜션|airbnb|에어비앤비|아고다|agoda|야놀자|여기어때|트립|trip|면세|booking|익스피디아|expedia|대한항공|아시아나|제주항공|진에어|티웨이/i],
    ['transport', /교통|택시|주유|자동차|버스|지하철|철도|ktx|srt|코레일|카카오\s*t|카카오모빌리티|티머니|주차|하이패스|칼텍스|sk에너지|s-oil|에쓰오일|현대오일|알뜰주유|오일뱅크|쏘카|타다|우버|uber/i],
    ['utility',   /통신|공과금|관리비|전기|가스|수도|\bkt\b|kt통신|skt|sk텔레콤|lg\s*u\+|유플러스|u\+|인터넷|주거|한전|도시가스|아파트/i],
    ['culture',   /문화|여가|취미|영화|cgv|메가박스|롯데시네마|공연|티켓|도서|서점|교보|yes24|알라딘|넷플릭스|netflix|유튜브|youtube|스포티파이|spotify|멜론|게임|스팀|steam|헬스|피트니스|운동|구독|티빙|웨이브|왓챠|디즈니|골프|볼링|노래방/i],
    ['food',      /식사|식비|음식|외식|카페|간식|커피|스타벅스|starbucks|투썸|이디야|메가커피|빽다방|배달|배민|배달의민족|요기요|쿠팡이츠|편의점|gs25|cu\b|씨유|세븐일레븐|이마트24|베이커리|파리바게뜨|뚜레쥬르|식당|치킨|피자|맥도날드|버거|롯데리아|분식|김밥|고기|횟집|술집|주점|bhc|bbq/i],
    ['shopping',  /쇼핑|쿠팡|11번가|g마켓|지마켓|옥션|무신사|홈쇼핑|백화점|마트|이마트|홈플러스|롯데마트|코스트코|다이소|올리브영|의류|의복|미용|생활|ssg|컬리|에이블리|지그재그|29cm|오늘의집|애플|apple|네이버\s*쇼핑|스마트스토어|아울렛|유니클로|자라|h&m/i],
    ['etc',       /보험|생명|화재|손해|기타|수수료|경조|선물|교육|학원|반려|펫/i],
  ];

  function classifySpend(categoryCell, label) {
    const tries = [categoryCell, label];
    for (const s of tries) {
      const v = String(s || '').trim();
      if (!v) continue;
      for (const [key, re] of RULES) if (re.test(v)) return key;
    }
    return 'etc';
  }

  // 앱의 기존 지출 category(card/cash/rent/utility/subscription/other)로도 힌트를 얻는다.
  function effectiveSpendCat(t) {
    if (t && t.spendCat && CAT_BY_KEY[t.spendCat]) return t.spendCat;
    const guessed = classifySpend(t && t.rawCategory, t && t.label);
    if (guessed !== 'etc') return guessed;
    if (t && t.category === 'utility') return 'utility';
    if (t && t.category === 'subscription') return 'culture';
    return 'etc';
  }

  const ym = (d) => String(d || '').slice(0, 7);
  const isFixedTx = (t) => !!(t && t.recurring && t.recurring.interval === 'monthly');
  // 저축·이체는 소비가 아니다.
  const isSpendTx = (t) => t && t.type === 'expense' && t.category !== 'savings' && t.category !== 'transfer'
    && isFinite(t.amountKRW);

  function normalizeSettings(s) {
    const src = (s && typeof s === 'object') ? s : {};
    const num = (v) => (isFinite(Number(v)) ? Number(v) : 0);
    const fixed = Array.isArray(src.fixed) ? src.fixed
      .filter(f => f && typeof f.label === 'string')
      .map(f => ({ id: String(f.id || f.label), label: f.label.slice(0, 40), amount: Math.max(0, Math.round(num(f.amount))) }))
      : [];
    const bonusMan = {};
    if (src.bonusMan && typeof src.bonusMan === 'object') {
      for (const [k, v] of Object.entries(src.bonusMan)) if (/^\d{4}-\d{2}$/.test(k)) bonusMan[k] = num(v);
    }
    return {
      salaryMan: Math.max(0, num(src.salaryMan)),
      collectMan: Math.max(0, num(src.collectMan)),
      bonusMan,
      fixed,
    };
  }

  // 월간 수지.
  //  수입 = 세후 월급 + 이달 상여 (월급을 안 넣었으면 그 달 수입 거래 합)
  //  고정비 = 가계부 고정비 항목 + (항목과 이름이 겹치지 않는) 매월 반복 지출 거래
  //  카드·변동 = 반복이 아닌 지출 거래 (추가 지출 포함)
  //  총 지출 = 고정비 + 카드·변동 + 모으기
  //  순수 현금 잉여 = 수입 - 총 지출,  실질 자산축적 = 잉여 + 모으기
  function monthSummary(txs, settingsIn, month) {
    const s = normalizeSettings(settingsIn);
    const list = (txs || []).filter(t => ym(t.date) === month);
    const spend = list.filter(isSpendTx);
    const fixedLabels = new Set(s.fixed.map(f => f.label.replace(/\s/g, '')));
    const fixedTx = spend.filter(t => isFixedTx(t) && !fixedLabels.has(String(t.label || '').replace(/\s/g, '')));
    const variableTx = spend.filter(t => !isFixedTx(t));
    const sum = (a) => a.reduce((acc, t) => acc + Math.round(t.amountKRW || 0), 0);

    const fixedItems = s.fixed.reduce((a, f) => a + f.amount, 0);
    const fixed = fixedItems + sum(fixedTx);
    const variable = sum(variableTx);
    const collect = Math.round(s.collectMan * 10000);
    const salary = Math.round(s.salaryMan * 10000);
    const bonus = Math.round((s.bonusMan[month] || 0) * 10000);
    const incomeTx = sum(list.filter(t => t.type === 'income'));
    const income = salary > 0 ? salary + bonus : incomeTx + bonus;
    const totalSpend = fixed + variable + collect;
    const surplus = income - totalSpend;
    const accum = surplus + collect;
    const saveRate = income > 0 ? accum / income : null;
    return {
      month, income, incomeSource: salary > 0 ? 'salary' : 'transactions',
      salary, bonus, fixed, fixedItems, fixedTx: sum(fixedTx), variable, collect,
      totalSpend, surplus, accum, saveRate, variableCount: variableTx.length,
    };
  }

  function yearTrend(txs, year) {
    const out = [];
    for (let m = 1; m <= 12; m++) {
      const key = `${year}-${String(m).padStart(2, '0')}`;
      const amt = (txs || []).filter(t => ym(t.date) === key && isSpendTx(t) && !isFixedTx(t))
        .reduce((a, t) => a + Math.round(t.amountKRW || 0), 0);
      out.push({ month: key, amount: amt });
    }
    const active = out.filter(x => x.amount > 0);
    const avg = active.length ? Math.round(active.reduce((a, x) => a + x.amount, 0) / active.length) : 0;
    return { months: out, avg };
  }

  // 카드·변동 지출의 카테고리 비중 (연간)
  function categoryShare(txs, year) {
    const items = (txs || []).filter(t => String(t.date || '').startsWith(String(year)) && isSpendTx(t) && !isFixedTx(t));
    const totals = Object.fromEntries(SPEND_CATS.map(c => [c.key, 0]));
    for (const t of items) totals[effectiveSpendCat(t)] += Math.round(t.amountKRW || 0);
    const total = Object.values(totals).reduce((a, b) => a + b, 0);
    const rows = SPEND_CATS.map(c => ({
      key: c.key, label: c.label, color: c.color,
      amount: totals[c.key], share: total > 0 ? totals[c.key] / total : 0,
    }));
    return { rows, total, count: items.length };
  }

  // 소비 진단 — 줄일 곳 / 점검할 곳 / 유지할 곳
  function diagnose(txs, month) {
    const year = month.slice(0, 4);
    const share = categoryShare(txs, year);
    const monthTotals = Object.fromEntries(SPEND_CATS.map(c => [c.key, 0]));
    const prevMonths = new Set();
    const prevTotals = Object.fromEntries(SPEND_CATS.map(c => [c.key, 0]));
    for (const t of txs || []) {
      if (!isSpendTx(t) || isFixedTx(t)) continue;
      const k = ym(t.date);
      const cat = effectiveSpendCat(t);
      if (k === month) monthTotals[cat] += Math.round(t.amountKRW || 0);
      else if (k.startsWith(year) && k < month) { prevTotals[cat] += Math.round(t.amountKRW || 0); prevMonths.add(k); }
    }
    const nPrev = prevMonths.size;
    const reduce = share.rows
      .filter(r => CAT_BY_KEY[r.key].kind === 'discretionary' && r.share >= 0.15)
      .sort((a, b) => b.share - a.share).slice(0, 2)
      .map(r => ({ key: r.key, label: r.label, share: r.share, amount: r.amount }));
    const check = [];
    if (nPrev > 0) {
      for (const c of SPEND_CATS) {
        const avg = prevTotals[c.key] / nPrev;
        const cur = monthTotals[c.key];
        if (cur - avg >= 100000 && cur >= avg * 1.3) check.push({ key: c.key, label: c.label, current: cur, avg: Math.round(avg) });
      }
      check.sort((a, b) => (b.current - b.avg) - (a.current - a.avg));
    }
    const reduceKeys = new Set(reduce.map(r => r.key));
    const checkKeys = new Set(check.map(r => r.key));
    const keep = share.rows
      .filter(r => r.amount > 0 && !reduceKeys.has(r.key) && !checkKeys.has(r.key) && r.share < 0.15)
      .sort((a, b) => a.share - b.share).slice(0, 3)
      .map(r => ({ key: r.key, label: r.label, share: r.share, amount: r.amount }));
    return { reduce, check: check.slice(0, 3), keep, comparedMonths: nPrev, hasData: share.total > 0 };
  }

  // 원 → "434만" / "1,250만" / "8,500원"
  function fmtMan(won) {
    if (won == null || !isFinite(won)) return '—';
    const sign = won < 0 ? '-' : '';
    const a = Math.abs(won);
    if (a >= 10000) {
      const man = a / 10000;
      const txt = man >= 100 ? Math.round(man).toLocaleString('ko-KR') : (Math.round(man * 10) / 10).toLocaleString('ko-KR');
      return sign + txt + '만';
    }
    return sign + Math.round(a).toLocaleString('ko-KR') + '원';
  }

  return {
    SPEND_CATS, CAT_BY_KEY, classifySpend, effectiveSpendCat, normalizeSettings,
    monthSummary, yearTrend, categoryShare, diagnose, fmtMan, isSpendTx, isFixedTx,
  };
});

// ============================================================
// 화면 (브라우저 전용)
// ============================================================
(function () {
  'use strict';
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const C = window.SeedLedgerCore;
  const LS_KEY = 'seed:ledger';
  const ui = { month: null, showForm: false, editFixed: false, uncatOnly: false, txShown: 40 };

  const B = () => window.SeedBridge;
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const won = (n) => Math.round(n || 0).toLocaleString('ko-KR') + '원';

  function readSettings() {
    try { return C.normalizeSettings(JSON.parse(localStorage.getItem(LS_KEY) || '{}')); }
    catch { return C.normalizeSettings({}); }
  }
  function writeSettings(s) {
    try { localStorage.setItem(LS_KEY, JSON.stringify(C.normalizeSettings(s))); } catch {}
    try { B().notifyDataChanged(); } catch {}
  }
  function today() { return (B() && B().todayKST) ? B().todayKST() : new Date().toISOString().slice(0, 10); }
  function txs() { return (B() && B().getTransactions()) || []; }

  async function txOp(body) {
    const b = B();
    const r = await b.apiPost(b.API.tx, body);
    b.setTransactions(r.transactions || []);
  }

  function sourceLabel(t) {
    const b = B();
    const p = b && b.csvPresets && b.csvPresets[t.source];
    if (p) return p.label;
    if (t.source === 'ledger') return '가계부';
    return '직접 입력';
  }

  function render() {
    const host = document.getElementById('spend-sub-ledger');
    if (!host || host.classList.contains('hidden')) return;
    if (!ui.month) ui.month = today().slice(0, 7);
    const month = ui.month;
    const year = month.slice(0, 4);
    const mNum = Number(month.slice(5, 7));
    const all = txs();
    const settings = readSettings();
    const sum = C.monthSummary(all, settings, month);
    const trend = C.yearTrend(all, year);
    const share = C.categoryShare(all, year);
    const diag = C.diagnose(all, month);

    const rate = sum.saveRate == null ? '—' : Math.round(sum.saveRate * 100) + '%';
    const rateTone = sum.saveRate == null ? '' : (sum.saveRate < 0 ? 'neg' : 'pos');
    const fixedLine = settings.fixed.length
      ? settings.fixed.map(f => `${esc(f.label)} ${C.fmtMan(f.amount).replace('만', '')}`).join(' · ')
      : '항목 없음';

    const maxTrend = Math.max(1, ...trend.months.map(x => x.amount));
    const sources = new Set(all.filter(t => C.isSpendTx(t) && String(t.date).startsWith(year) && !C.isFixedTx(t)).map(sourceLabel));

    const monthVar = all.filter(t => t.date && t.date.slice(0, 7) === month && C.isSpendTx(t) && !C.isFixedTx(t) && t.source !== 'ledger')
      .sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    const monthVarShown = (ui.uncatOnly ? monthVar.filter(t => !t.spendCat) : monthVar);
    const extras = all.filter(t => t.source === 'ledger' && t.date && t.date.slice(0, 7) === month)
      .sort((a, b) => (a.date || '').localeCompare(b.date || ''));

    const catOptions = (sel) => C.SPEND_CATS.map(c => `<option value="${c.key}"${c.key === sel ? ' selected' : ''}>${c.label}</option>`).join('');

    // 다시 그리면 작성 중이던 지출 폼과 포커스가 사라지므로 잠깐 들고 있다가 되돌린다.
    const oldForm = document.getElementById('lg-extra-form');
    const draft = oldForm && ui.showForm ? Object.fromEntries(new FormData(oldForm)) : null;
    if (draft && ui.renderedMonth !== month) delete draft.date;
    ui.renderedMonth = month;
    const focused = host.contains(document.activeElement)
      ? Array.from(document.activeElement.attributes).filter(a => a.name === 'name' || a.name.startsWith('data-lg-'))
        .map(a => `[${a.name}="${CSS.escape(a.value)}"]`).join('') : '';

    host.innerHTML = `
      <div class="lg-card">
        <div class="lg-card-head">
          <div class="lg-title">월별 선택</div>
          <div class="lg-year">
            <button type="button" class="lg-icon-btn" data-lg-year="-1" aria-label="이전 해">‹</button>
            <span class="tnum">${year}년</span>
            <button type="button" class="lg-icon-btn" data-lg-year="1" aria-label="다음 해">›</button>
          </div>
        </div>
        <div class="lg-months">
          ${Array.from({ length: 12 }, (_, i) => {
            const k = `${year}-${String(i + 1).padStart(2, '0')}`;
            return `<button type="button" class="lg-month${k === month ? ' active' : ''}" data-lg-month="${k}">${i + 1}월</button>`;
          }).join('')}
        </div>
      </div>

      <div class="lg-card">
        <div class="lg-card-head">
          <div class="lg-title">${mNum}월 월간 수지</div>
          <span class="lg-badge ${rateTone}">실질 저축률 ${rate}</span>
        </div>
        <div class="lg-sum-grid">
          <div class="lg-sum"><div class="lg-sum-label">세후 월수입(+상여)</div><div class="lg-sum-val tnum">${C.fmtMan(sum.income)}원</div>
            <div class="lg-sum-sub">${sum.incomeSource === 'salary' ? '입력한 월급 기준' : '이달 수입 거래 기준'}</div></div>
          <div class="lg-sum"><div class="lg-sum-label">총 지출(고정+변동)</div><div class="lg-sum-val tnum">${C.fmtMan(sum.totalSpend)}원</div>
            <div class="lg-sum-sub">고정 ${C.fmtMan(sum.fixed)} + 카드·변동 ${C.fmtMan(sum.variable)} + 모으기 ${C.fmtMan(sum.collect)}</div></div>
          <div class="lg-sum ${sum.surplus < 0 ? 'neg' : 'pos'}"><div class="lg-sum-label">순수 현금 잉여저축</div><div class="lg-sum-val tnum">${C.fmtMan(sum.surplus)}원</div>
            <div class="lg-sum-sub">주식 모으기 제외 후</div></div>
          <div class="lg-sum ${sum.accum < 0 ? 'neg' : 'pos'}"><div class="lg-sum-label">실질 자산축적(모으기 포함)</div><div class="lg-sum-val tnum">${C.fmtMan(sum.accum)}원</div>
            <div class="lg-sum-sub">토스 모으기 월 ${C.fmtMan(sum.collect)}</div></div>
        </div>
        <div class="lg-inputs">
          <label>세후 월급(만원)<input type="number" inputmode="decimal" min="0" step="1" data-lg-set="salaryMan" value="${settings.salaryMan || ''}" placeholder="0"></label>
          <label>이달 상여·기타수입(만원)<input type="number" inputmode="decimal" step="1" data-lg-set="bonusMan" value="${settings.bonusMan[month] || ''}" placeholder="0"></label>
          <label>토스 주식 모으기(만원/월)<input type="number" inputmode="decimal" min="0" step="1" data-lg-set="collectMan" value="${settings.collectMan || ''}" placeholder="0"></label>
        </div>
      </div>

      <div class="lg-card">
        <div class="lg-card-head">
          <div class="lg-title">${year}년 월별 카드·변동지출 추이</div>
          <span class="lg-badge">월평균 ${C.fmtMan(trend.avg)}</span>
        </div>
        <div class="lg-bars">
          ${trend.months.map((x, i) => {
            const h = Math.round((x.amount / maxTrend) * 100);
            const on = x.month === month;
            return `<button type="button" class="lg-bar${on ? ' active' : ''}" data-lg-month="${x.month}" title="${i + 1}월 ${won(x.amount)}">
              <span class="lg-bar-val tnum">${on || x.amount === maxTrend ? C.fmtMan(x.amount) : ''}</span>
              <span class="lg-bar-col" style="height:${Math.max(x.amount > 0 ? 4 : 0, h)}%"></span>
              <span class="lg-bar-lab">${i + 1}월</span></button>`;
          }).join('')}
        </div>
      </div>

      <div class="lg-card">
        <div class="lg-card-head">
          <div class="lg-title">소비 진단: 줄일 곳 vs 유지할 곳</div>
          <span class="lg-badge">지출 분석</span>
        </div>
        ${diag.hasData ? `
        <div class="lg-diag red"><div class="lg-diag-h">줄일 곳</div>
          ${diag.reduce.length ? diag.reduce.map(r => `<p><b>${esc(r.label)}</b>이 올해 카드·변동지출의 ${Math.round(r.share * 1000) / 10}%(${C.fmtMan(r.amount)})예요. 한 달 예산을 정해 두면 가장 크게 줄일 수 있어요.</p>`).join('')
            : '<p>비중이 15%를 넘는 선택 지출이 없어요.</p>'}</div>
        <div class="lg-diag yellow"><div class="lg-diag-h">점검할 곳</div>
          ${diag.check.length ? diag.check.map(r => `<p><b>${esc(r.label)}</b> ${mNum}월 ${C.fmtMan(r.current)}, 올해 이전 달 평균 ${C.fmtMan(r.avg)}보다 많아요.</p>`).join('')
            : `<p>${diag.comparedMonths ? '평소보다 크게 늘어난 카테고리가 없어요.' : '비교할 이전 달 기록이 아직 없어요.'}</p>`}</div>
        <div class="lg-diag green"><div class="lg-diag-h">유지할 곳</div>
          ${diag.keep.length ? diag.keep.map(r => `<p><b>${esc(r.label)}</b> 비중 ${Math.round(r.share * 1000) / 10}%(${C.fmtMan(r.amount)}) — 지금 수준이면 괜찮아요.</p>`).join('')
            : '<p>아직 판단할 만큼 기록이 쌓이지 않았어요.</p>'}</div>
        ` : '<p class="muted small">카드 내역을 가져오거나 지출을 추가하면 진단이 나와요.</p>'}
      </div>

      <div class="lg-card">
        <div class="lg-card-head">
          <div class="lg-title">연간 카테고리 비중${sources.size ? ` (${esc(Array.from(sources).slice(0, 3).join('·'))}${sources.size > 3 ? ' 외' : ''})` : ''}</div>
          <span class="lg-badge">${share.count.toLocaleString('ko-KR')}건 기준</span>
        </div>
        ${share.rows.map(r => `
          <div class="lg-cat">
            <span class="lg-cat-name">${r.label}</span>
            <span class="lg-cat-track"><span class="lg-cat-fill" style="width:${Math.round(r.share * 1000) / 10}%;background:${r.color}"></span></span>
            <span class="lg-cat-pct tnum">${Math.round(r.share * 1000) / 10}%</span>
            <span class="lg-cat-amt tnum">${C.fmtMan(r.amount)}</span>
          </div>`).join('')}
      </div>

      <div class="lg-card">
        <div class="lg-card-head">
          <div class="lg-title">${mNum}월 카드 내역 · 카테고리 정리</div>
          <button type="button" class="chip${ui.uncatOnly ? ' active' : ''}" data-lg-uncat>직접 분류 안 한 것만</button>
        </div>
        ${monthVarShown.length ? `<div class="lg-txs">
          ${monthVarShown.slice(0, ui.txShown).map(t => `
            <div class="lg-tx">
              <div class="lg-tx-main"><div class="lg-tx-label">${esc(t.label)}</div>
                <div class="lg-tx-sub">${esc(sourceLabel(t))} · ${esc((t.date || '').slice(5).replace('-', '.'))}</div></div>
              <select class="lg-cat-select" data-lg-cat="${esc(t.id)}" aria-label="카테고리">${catOptions(C.effectiveSpendCat(t))}</select>
              <div class="lg-tx-amt tnum">${won(t.amountKRW)}</div>
            </div>`).join('')}
          </div>
          ${monthVarShown.length > ui.txShown ? `<button type="button" class="btn-ghost lg-more" data-lg-more>${monthVarShown.length - ui.txShown}건 더 보기</button>` : ''}`
          : `<p class="muted small">${mNum}월 카드·변동 지출 내역이 없어요. 거래 내역 탭의 CSV 가져오기(카드사·토스 가계부)로 불러올 수 있어요.</p>`}
      </div>

      <div class="lg-card">
        <div class="lg-card-head">
          <div class="lg-title">${mNum}월 추가 지출 내역</div>
          <button type="button" class="btn-primary lg-add-btn" data-lg-toggle-form>${ui.showForm ? '닫기' : '+ 지출 추가'}</button>
        </div>
        ${ui.showForm ? `
        <form class="lg-form" id="lg-extra-form">
          <input name="label" maxlength="60" placeholder="항목 (예: 롯데홈쇼핑 무이자 할부)" required>
          <select name="cat">${catOptions('shopping')}</select>
          <input name="date" type="date" value="${month === today().slice(0, 7) ? today() : month + '-01'}" required>
          <input name="amount" type="number" inputmode="numeric" min="1" placeholder="금액(원)" required>
          <button type="submit" class="btn-primary">추가</button>
        </form>` : ''}
        ${extras.length ? extras.map(t => `
          <div class="lg-extra">
            <div class="lg-tx-main"><div class="lg-tx-label">${esc(t.label)}</div>
              <div class="lg-tx-sub">${esc(C.CAT_BY_KEY[C.effectiveSpendCat(t)].label)} · ${esc((t.date || '').slice(5).replace('-', '.'))}</div></div>
            <div class="lg-tx-amt tnum">${won(t.amountKRW)}</div>
            <button type="button" class="lg-x" data-lg-del="${esc(t.id)}" aria-label="삭제">×</button>
          </div>`).join('') : '<p class="muted small">카드 내역에 안 잡히는 지출(현금·할부·경조사 등)을 여기 적어 두세요.</p>'}
        <div class="lg-fixed">
          <span>고정비 월 <b class="tnum">${won(settings.fixed.reduce((a, f) => a + f.amount, 0))}</b> (${fixedLine})</span>
          <button type="button" class="btn-xs" data-lg-edit-fixed>${ui.editFixed ? '완료' : '고정비 편집'}</button>
        </div>
        ${ui.editFixed ? `
        <div class="lg-fixed-edit">
          ${settings.fixed.map(f => `
            <div class="lg-fixed-row">
              <input data-lg-fixed-label="${esc(f.id)}" value="${esc(f.label)}" maxlength="40">
              <input data-lg-fixed-amt="${esc(f.id)}" type="number" inputmode="decimal" min="0" step="0.1" value="${Math.round(f.amount / 1000) / 10}"><span class="muted small">만원</span>
              <button type="button" class="lg-x" data-lg-fixed-del="${esc(f.id)}" aria-label="삭제">×</button>
            </div>`).join('')}
          <button type="button" class="btn-ghost" data-lg-fixed-add>+ 고정비 항목</button>
          <p class="muted small">고정비 항목과 이름이 같은 '매월 반복' 거래는 두 번 더하지 않아요.</p>
        </div>` : ''}
      </div>`;

    const form = document.getElementById('lg-extra-form');
    if (form && draft) for (const [k, v] of Object.entries(draft)) form.elements[k].value = v;
    if (focused) { const el = host.querySelector(focused); if (el) el.focus({ preventScroll: true }); }
  }

  // change 는 누르는 도중(포커스가 빠질 때) 온다. 바로 다시 그리면 누르던 버튼이 사라져 클릭이 안 먹는다.
  let pressing = false, renderPending = false;
  document.addEventListener('pointerdown', () => { pressing = true; }, true);
  for (const type of ['pointerup', 'pointercancel']) {
    document.addEventListener(type, () => setTimeout(() => {
      pressing = false;
      if (renderPending) { renderPending = false; render(); }
    }, 0), true);
  }
  // 한 박자 늦춰 Tab 으로 옮겨 간 포커스가 자리 잡은 뒤에 그린다.
  const renderSoon = () => setTimeout(() => { if (pressing) renderPending = true; else render(); }, 0);

  function onClick(e) {
    const host = document.getElementById('spend-sub-ledger');
    if (!host || !host.contains(e.target)) return;
    const t = e.target;
    const yearBtn = t.closest('[data-lg-year]');
    if (yearBtn) {
      const y = Number(ui.month.slice(0, 4)) + Number(yearBtn.getAttribute('data-lg-year'));
      ui.month = `${y}-${ui.month.slice(5, 7)}`; ui.txShown = 40; render(); return;
    }
    const mBtn = t.closest('[data-lg-month]');
    if (mBtn) { ui.month = mBtn.getAttribute('data-lg-month'); ui.txShown = 40; render(); return; }
    if (t.closest('[data-lg-uncat]')) { ui.uncatOnly = !ui.uncatOnly; render(); return; }
    if (t.closest('[data-lg-more]')) { ui.txShown += 40; render(); return; }
    if (t.closest('[data-lg-toggle-form]')) { ui.showForm = !ui.showForm; render(); return; }
    if (t.closest('[data-lg-edit-fixed]')) { ui.editFixed = !ui.editFixed; render(); return; }
    const del = t.closest('[data-lg-del]');
    if (del) {
      txOp({ op: 'delete', id: del.getAttribute('data-lg-del') }).then(render).catch(err => alert('삭제 실패: ' + err.message));
      return;
    }
    if (t.closest('[data-lg-fixed-add]')) {
      const s = readSettings();
      s.fixed.push({ id: 'fx-' + Date.now().toString(36), label: '새 항목', amount: 0 });
      writeSettings(s); render(); return;
    }
    const fdel = t.closest('[data-lg-fixed-del]');
    if (fdel) {
      const s = readSettings();
      const id = fdel.getAttribute('data-lg-fixed-del');
      s.fixed = s.fixed.filter(f => f.id !== id);
      writeSettings(s); render();
    }
  }

  function onChange(e) {
    const host = document.getElementById('spend-sub-ledger');
    if (!host || !host.contains(e.target)) return;
    const t = e.target;
    const key = t.getAttribute('data-lg-set');
    if (key) {
      const s = readSettings();
      const v = Number(t.value) || 0;
      if (key === 'bonusMan') s.bonusMan[ui.month] = v; else s[key] = v;
      writeSettings(s); renderSoon(); return;
    }
    const lid = t.getAttribute('data-lg-fixed-label');
    const aid = t.getAttribute('data-lg-fixed-amt');
    if (lid || aid) {
      const s = readSettings();
      const f = s.fixed.find(x => x.id === (lid || aid));
      if (f) {
        if (lid) f.label = String(t.value || '').trim().slice(0, 40) || f.label;
        else f.amount = Math.max(0, Math.round((Number(t.value) || 0) * 10000));
      }
      writeSettings(s); renderSoon(); return;
    }
    const txId = t.getAttribute('data-lg-cat');
    if (txId) {
      txOp({ op: 'update', transaction: { id: txId, spendCat: t.value } }).then(renderSoon).catch(err => alert('분류 저장 실패: ' + err.message));
    }
  }

  function onSubmit(e) {
    if (e.target.id !== 'lg-extra-form') return;
    e.preventDefault();
    const fd = new FormData(e.target);
    const date = String(fd.get('date') || '');
    const amount = Math.round(Number(fd.get('amount')) || 0);
    const label = String(fd.get('label') || '').trim().slice(0, 60);
    const cat = String(fd.get('cat') || 'etc');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || amount <= 0 || !label) return;
    const tx = {
      id: 'tx-' + date.replace(/-/g, '') + '-lg' + Date.now().toString(36),
      date, type: 'expense', category: cat === 'utility' ? 'utility' : 'card',
      amountKRW: amount, label, recurring: null, source: 'ledger', spendCat: cat,
    };
    txOp({ op: 'create', transaction: tx }).then(() => { ui.showForm = false; render(); })
      .catch(err => alert('추가 실패: ' + err.message));
  }

  document.addEventListener('click', onClick);
  document.addEventListener('change', onChange);
  document.addEventListener('submit', onSubmit);

  window.SeedLedger = { render };
})();
