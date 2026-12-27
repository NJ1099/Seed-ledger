// 숨은 탭에서 주식 탭의 주기 호출이 멈추는지, app.js 의 타이머 함수를 가짜 시계로 돌려 호출 수를 센다.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SRC = readFileSync(new URL('../app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const between = (from, to) => {
  const a = SRC.indexOf(from), b = SRC.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `app.js 에서 "${from}" ~ "${to}" 구간을 찾지 못했다`);
  return SRC.slice(a, b);
};
const CODE = [
  between('function schedulePolling()', '// ---------- 진입'),
  between('let _stockLoadedAt', 'async function loadIndices'),
  between('const FLOWS_REFRESH_MS', '// 순매수/순매도 한 컬럼'),
  between('async function loadSidecar', 'function renderSidecar'),
].join('\n');
const MIN = 60_000;

/** 주식 탭을 연 상태를 만든다. calls 에는 주소별 요청 수가 쌓인다. */
async function openStockTab(t) {
  mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_800_000_000_000 });
  t.after(() => mock.timers.reset());
  const calls = {};
  const hit = (name) => { calls[name] = (calls[name] || 0) + 1; };
  const document = { hidden: false, addEventListener: (_, fn) => { document.onChange = fn; } };
  const state = { tab: 'stock' };
  const others = ['Indices', 'CryptoIndicators', 'NightFutures', 'Movers', 'News', 'NpsPortfolio', 'KrxPensionTrading', 'PensionFlows'];
  const deps = {
    document, state,
    $: () => ({}),
    fetch: async (url) => { hit(url.split('?')[0]); return { ok: true, json: async () => ({ ok: true }) }; },
    stockApiGet: async (url) => { hit(url); return { ok: true }; },
    refreshQuotes: async () => hit('quotes'),
    ...Object.fromEntries(others.map((n) => ['load' + n, () => hit(n)])),
    ...Object.fromEntries(['maybeDailySnapshot', 'setupKimpToggle', 'nowKSTDisplay', 'setupFlowsRange', 'setupKrxPensionRange',
      'setupPensionRange', 'renderSidecar', 'fillKrxInvestorFlows'].map((n) => [n, () => {}])),
  };
  const app = new Function(...Object.keys(deps), `${CODE}\nreturn { schedulePolling, renderStock, stopStockRefresh };`)(...Object.values(deps));
  const settle = () => new Promise((r) => setImmediate(r));
  const pass = async (minutes) => {
    for (let i = 0; i < minutes * 4; i++) { mock.timers.tick(MIN / 4); await settle(); }
  };
  const setHidden = async (hidden) => { document.hidden = hidden; document.onChange(); await settle(); };
  const take = () => { const c = { ...calls }; for (const k in calls) delete calls[k]; return c; };
  app.schedulePolling();
  app.renderStock();
  await settle();
  take();
  return { app, state, pass, setHidden, take };
}

const FIVE_MIN = { Indices: 1, CryptoIndicators: 1, NightFutures: 1, Movers: 1, News: 1 };

test('보이는 탭의 호출 주기는 그대로다', async (t) => {
  const s = await openStockTab(t);
  await s.pass(60);
  const c = s.take();
  assert.equal(c.quotes, 240);
  assert.equal(c['/api/sidecar'], 72, '60초마다 60회 + 5분 묶음 12회');
  for (const k of Object.keys(FIVE_MIN)) assert.equal(c[k], 12, k);
  assert.equal(c['/api/krx-investor-flows'], 12, '10분마다 연기금·외국인 2회');
});

test('숨은 탭은 한 시간 동안 아무것도 부르지 않고, 돌아오면 낡은 것만 한 번씩 읽는다', async (t) => {
  const s = await openStockTab(t);
  await s.pass(2);
  s.take();
  await s.setHidden(true);
  await s.pass(60);
  assert.deepEqual(s.take(), {});

  await s.setHidden(false);
  const once = { quotes: 1, '/api/sidecar': 1, ...FIVE_MIN, '/api/krx-investor-flows': 2 };
  assert.deepEqual(s.take(), once);

  // 돌아온 직후 옛 타이머가 같은 묶음을 또 부르지 않는다
  await s.pass(4);
  const c = s.take();
  assert.equal(c.Indices, undefined);
  assert.equal(c['/api/krx-investor-flows'], undefined);
  await s.pass(1);
  assert.equal(s.take().Indices, 1);
});

test('잠깐 숨겼다 돌아오면 시세와 사이드카만 읽는다', async (t) => {
  const s = await openStockTab(t);
  await s.setHidden(true);
  await s.pass(1);
  await s.setHidden(false);
  assert.deepEqual(s.take(), { quotes: 1, '/api/sidecar': 1 });
});

test('주식 탭이 아니면 돌아와도 주식 데이터를 부르지 않는다', async (t) => {
  const s = await openStockTab(t);
  s.state.tab = 'assets';
  s.app.stopStockRefresh();
  await s.setHidden(true);
  await s.pass(60);
  await s.setHidden(false);
  assert.deepEqual(s.take(), { quotes: 1 });
});
