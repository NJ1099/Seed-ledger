// 서버리스 인스턴스 사이에서 잃어버리면 안 되는 상태: KRX 로그인 차단 · 텔레그램 백업 고정.
// 바깥으로는 나가지 않는다 — KRX·Upstash·텔레그램을 모두 이 파일 안의 가짜로 바꾼다.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import http from 'node:http';

const require = createRequire(import.meta.url);
const https = require('node:https');
Object.assign(process.env, {
  VERCEL: '1', NODE_ENV: 'test', KRX_ID: 'tester', KRX_PW: 'old-pass', ADMIN_TOKEN: 'admin-test-token',
  KV_REST_API_URL: 'https://kv.test', KV_REST_API_TOKEN: 'kv-test-token',
  TELEGRAM_BOT_TOKEN: '000000:test-fake-token', TELEGRAM_WEBHOOK_SECRET: 'w', SYNC_SECRET: 'sync-test-secret',
});

const kv = new Map();
let kvDown = '';            // 'GET' · 'SET' 이면 그 명령만 실패
let krxAccepts = 'new-pass';
let logins = 0;
let pinned = null;
const tgCalls = [];

function answer(host, path, body) {
  if (host === 'kv.test') {
    const [cmd, key, val, ...rest] = JSON.parse(body);
    if (cmd === kvDown) return { status: 500, text: '{}' };
    if (cmd === 'GET') return { text: JSON.stringify({ result: kv.get(key) ?? null }) };
    if (cmd === 'SET') {
      if (rest.includes('NX') && kv.has(key)) return { text: '{"result":null}' };
      kv.set(key, val);
      return { text: '{"result":"OK"}' };
    }
    if (cmd === 'DEL') return { text: JSON.stringify({ result: kv.delete(key) ? 1 : 0 }) };
  }
  if (host === 'data.krx.co.kr') {
    if (path.includes('MDCCOMS001D1.cmd')) {
      logins += 1;
      const ok = new URLSearchParams(body).get('pw') === krxAccepts;
      return { text: JSON.stringify(ok ? { _error_code: 'CD001' } : { _error_code: 'CD006', loginErrCnt: 1, loginErrMaxCnt: 5 }) };
    }
    if (path.includes('getJsonData')) return { status: 400, text: 'LOGOUT' };
    return { text: '' };
  }
  if (host === 'api.telegram.org') {
    const method = path.split('/').pop();
    tgCalls.push(method);
    if (path.startsWith('/file/')) return { text: pinned.file };
    if (method === 'unpinAllChatMessages') { pinned = null; return { text: '{"ok":true,"result":true}' }; }
    if (method === 'getChat') return { text: JSON.stringify({ ok: true, result: { id: 77, ...(pinned ? { pinned_message: { document: { file_id: 'f1' } } } : {}) } }) };
    if (method === 'getFile') return { text: JSON.stringify({ ok: true, result: { file_path: 'documents/f1.json' } }) };
    return { text: '{"ok":true,"result":{}}' };
  }
  throw new Error(`테스트가 바깥으로 나가려 했다: ${host}${path}`);
}

const realRequest = https.request;
https.request = (a, b, c) => {
  const opts = typeof a === 'string' || a instanceof URL ? { ...Object.fromEntries(['hostname', 'pathname', 'search'].map((k) => [k, new URL(a)[k]])), ...(typeof b === 'object' ? b : {}) } : a;
  const cb = typeof b === 'function' ? b : c;
  const req = new EventEmitter();
  const sent = [];
  req.write = (d) => sent.push(Buffer.from(d));
  req.setTimeout = () => req;
  req.destroy = () => {};
  req.end = (d) => {
    if (d) sent.push(Buffer.from(d));
    setImmediate(() => {
      const { status = 200, text } = answer(opts.hostname || opts.host, opts.path || opts.pathname + (opts.search || ''), Buffer.concat(sent).toString('utf8'));
      const res = new EventEmitter();
      Object.assign(res, { statusCode: status, headers: {}, resume() {}, setEncoding() {} });
      cb(res);
      setImmediate(() => { res.emit('data', Buffer.from(text)); res.emit('end'); });
    });
  };
  return req;
};
const realGet = https.get;
https.get = (...a) => { const r = https.request(...a); r.end(); return r; };

/** 새 서버리스 인스턴스 — 모듈을 처음부터 다시 읽어 메모리가 비어 있다. */
const servers = [];
async function instance() {
  delete require.cache[require.resolve('../server.js')];
  const { requestHandler, _test } = require('../server.js');
  const srv = http.createServer(requestHandler);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  servers.push(srv);
  const call = async (path, init) => (await fetch(`http://127.0.0.1:${srv.address().port}${path}`, init)).json();
  return {
    call, _test,
    krx: () => _test.getKrxSession(),
    status: () => call('/api/krx-auth-check'),
    force: () => call('/api/krx-auth-check', { headers: { 'X-Admin-Token': 'admin-test-token' } }),
  };
}
after(() => { https.request = realRequest; https.get = realGet; servers.forEach((s) => s.close()); });

test('KRX 로그인 차단을 새 인스턴스도 이어받는다', async () => {
  const a = await instance();
  await Promise.all([a.krx(), a.krx(), a.krx()]);
  await a.krx();
  assert.equal(logins, 1, '한 인스턴스 안에서는 한 번');
  const b = await instance();
  assert.equal(await b.krx(), '');
  assert.equal(logins, 1, '새 인스턴스가 차단을 이어받지 못했다');
  const s = await b.status();
  assert.deepEqual([s.checked, s.loginBlocked, s.blockedBy], [false, true, 'CD006']);
  const stored = [...kv.values()].join();
  assert.ok(stored.includes('CD006') && !stored.includes('old-pass') && !stored.includes('tester'), '저장소에 자격증명이 남는다');
});

test('저장소를 못 읽으면 로그인하지 않고, 돌아오면 이어서 판단한다', async () => {
  const c = await instance();
  kvDown = 'GET';
  assert.equal(await c.krx(), '');
  assert.equal(logins, 1);
  kvDown = '';
  assert.equal(await c.krx(), '');
  assert.equal(logins, 1);
});

test('KRX 비밀번호를 고치면 차단이 저절로 풀린다', async () => {
  process.env.KRX_PW = 'new-pass';
  const d = await instance();
  await d.krx();
  assert.equal(logins, 2);
  assert.equal((await d.status()).authenticated, true);
  assert.equal((await d.status()).loginBlocked, false);
});

test('잠금을 푼 뒤 관리자 강제 판정이 성공하면 모든 인스턴스에서 풀린다', async () => {
  krxAccepts = 'nope';
  const e = await instance();
  await e.krx();
  assert.equal(logins, 3);
  krxAccepts = 'new-pass';
  const f = await instance();
  assert.equal((await f.status()).loginBlocked, true);
  assert.equal((await f.force()).authenticated, true);
  assert.equal(logins, 4);
  assert.equal((await (await instance()).status()).loginBlocked, false);
});

test('차단을 저장하지 못했어도 이 인스턴스는 계속 막는다', async () => {
  krxAccepts = 'nope';
  kvDown = 'SET';
  const g = await instance();
  await g.krx();
  const n = logins;
  const now = Date.now;
  try {
    Date.now = () => now() + 6 * 60 * 1000;   // 다시 볼 때가 지났다 — 저장소에 없다고 풀면 안 된다
    await g.krx();
    assert.equal(logins, n);
    kvDown = '';
    Date.now = () => now() + 12 * 60 * 1000;
    await g.krx();
    assert.equal(logins, n);
    assert.equal((await (await instance()).status()).loginBlocked, true, '저장소가 돌아왔는데 다시 저장하지 않았다');
  } finally {
    Date.now = now;
    kvDown = '';
  }
});

test('연동을 해제해도 백업 고정이 남아, 다시 연동하면 복원된다', async () => {
  const h = await instance();
  pinned = { file: JSON.stringify({ schema: 'seed-ledger/v1', savedAt: '2026-12-28 09:00', payload: { 'seed:accounts': 'mine' } }) };
  const as = (cred) => ({ method: 'POST', headers: { Authorization: `Bearer ${cred}` } });
  const old = h._test.signCred('77', Date.now() - 1000);
  assert.equal((await h.call('/api/sync/disconnect', as(old))).ok, true);
  assert.ok(!tgCalls.includes('unpinAllChatMessages'));
  assert.equal((await h.call('/api/sync/pull', as(old))).error, 'revoked', '해제한 자격은 그대로 못 쓴다');
  const back = await h.call('/api/sync/pull', as(h._test.signCred('77')));
  assert.deepEqual([back.ok, back.payload], [true, { 'seed:accounts': 'mine' }]);
});

// ── 앱: 빈 기기를 연동했는데 고정된 백업이 없을 때 ─────────────
async function firstSync(accounts) {
  const src = readFileSync(new URL('../app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const start = src.indexOf('async function tryFirstSyncAction');
  const body = src.slice(start, src.indexOf('\n}\n', start) + 2);
  const status = { textContent: '', className: '' };
  let pushed = 0;
  const run = new Function('ctx', `with (ctx) { ${body}\nreturn tryFirstSyncAction; }`)({
    document: { getElementById: () => status },
    lsGetAccounts: () => ({ accounts }), lsGetTx: () => ({ transactions: [] }), lsGetSnapshots: () => ({}),
    syncPullNow: async () => { throw new Error('no-backup'); },
    syncPushNow: async () => { pushed += 1; return { bytes: 10 }; },
    showPushStatus: (el, _j, text) => { el.textContent = text; },
    renderSyncActiveStage() {}, updateSyncBtn() {},
  });
  await run();
  return { pushed, text: status.textContent };
}

test('빈 기기에서 백업을 못 찾으면 빈 백업을 새로 고정하지 않고 찾는 방법을 알려 준다', async () => {
  const empty = await firstSync([]);
  assert.equal(empty.pushed, 0);
  assert.match(empty.text, /seed-state 파일을 고정/);
  const filled = await firstSync([{ id: 1 }]);
  assert.equal(filled.pushed, 1);
  assert.match(filled.text, /첫 백업 완료/);
});
