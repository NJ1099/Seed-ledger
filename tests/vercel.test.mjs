// Vercel(서버리스) 배포용 계약 테스트.
//
// server.js 를 VERCEL=1 로 require 해서 api/index.js 가 받는 것과 같은 requestHandler 를
// 이 프로세스 안의 http 서버에 물린다. 외부 API·텔레그램은 부르지 않는다.
//   - 실제 뉴스 발송 경로(올바른 CRON_SECRET + news-am/pm)는 **부르지 않는다**.
//     로컬 .env 에 진짜 봇 토큰이 있으면 공개 채널로 나간다(라운드 25 사고와 같은 문).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);

// require 전에 정해야 한다(server.js 가 모듈 로드 시점에 읽는다). 비어 있지 않은 값은 .env 가 덮지 않는다.
process.env.VERCEL = '1';
process.env.NODE_ENV = 'test';
process.env.CRON_SECRET = 'cron-test-secret';
process.env.TELEGRAM_BOT_TOKEN = '000000:test-fake-token';
process.env.TELEGRAM_WEBHOOK_SECRET = 'webhook-test-secret';

const { requestHandler, _test } = require('../server.js');
const { CONTENT_SECURITY_POLICY, PUBLIC_FILES } = require('../publicFiles.js');

let srv;
let BASE;
before(async () => {
  srv = http.createServer(requestHandler);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  BASE = `http://127.0.0.1:${srv.address().port}`;
});
after(() => new Promise((r) => srv.close(r)));

// ── vercel.json ───────────────────────────────────────────
const vercel = JSON.parse(readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));

test('Vercel 프레임워크 자동 감지를 끈다(Other)', () => {
  // 감지에 맡기면 "node" 프리셋이 public/app.js(브라우저 코드)를 서버 진입점으로 잡아
  // 모든 요청이 FUNCTION_INVOCATION_FAILED 가 됐다(2026-12-20 첫 배포).
  assert.ok('framework' in vercel && vercel.framework === null);
});

test('vercel.json 의 CSP 가 server.js 와 같다', () => {
  const h = vercel.headers.flatMap((x) => x.headers).find((x) => x.key === 'Content-Security-Policy');
  assert.equal(h.value, CONTENT_SECURITY_POLICY);
});

test('Cron 은 Hobby 플랜 규칙대로 하루 한 번이고, 서버에 있는 작업만 부른다', () => {
  assert.ok(Array.isArray(vercel.crons) && vercel.crons.length >= 3);
  for (const c of vercel.crons) {
    // 분·시가 숫자 하나씩이고 나머지는 * — 하루 한 번
    assert.match(c.schedule, /^\d{1,2} \d{1,2} \* \* \*$/, c.schedule);
    assert.match(c.path, /^\/api\/cron\/(news-am|news-pm|daily)$/, c.path);
  }
});

test('출력 폴더는 화이트리스트 파일만 담는다', () => {
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build-public.js')], { cwd: ROOT, stdio: 'ignore' });
  const out = path.join(ROOT, vercel.outputDirectory);
  const files = [];
  const walk = (d) => {
    for (const n of readdirSync(d)) {
      const p = path.join(d, n);
      if (statSync(p).isDirectory()) walk(p); else files.push('/' + path.relative(out, p).split(path.sep).join('/'));
    }
  };
  walk(out);
  assert.ok(files.includes('/index.html'));
  for (const f of files) assert.ok(PUBLIC_FILES.has(f), `${f} 는 화이트리스트에 없다`);
});

// ── Cron slot ─────────────────────────────────────────────
test('Cron 이 slot 보다 30분 안으로 먼저 오면 그 slot 으로 인정한다', () => {
  const { cronSlot } = _test;
  const d = '2026-12-21';
  const at = (hour, minute) => cronSlot({ date: d, hour, minute });
  assert.deepEqual(at(9, 0), { slot: { hour: 9, minute: 30 }, date: d });
  assert.deepEqual(at(9, 5), { slot: { hour: 9, minute: 30 }, date: d });
  assert.deepEqual(at(9, 59), { slot: { hour: 9, minute: 30 }, date: d });
  assert.deepEqual(at(18, 40), { slot: { hour: 18, minute: 0 }, date: d });
  assert.deepEqual(at(17, 45), { slot: { hour: 18, minute: 0 }, date: d });
  assert.equal(at(8, 59), null);   // 31분 전 — 너무 이르다
});

// ── 라우트 ────────────────────────────────────────────────
test('Cron 경로는 CRON_SECRET 없이는 아무것도 하지 않는다', async () => {
  let r = await fetch(`${BASE}/api/cron/news-am`);
  assert.equal(r.status, 401);
  r = await fetch(`${BASE}/api/cron/daily`, { headers: { Authorization: 'Bearer wrong' } });
  assert.equal(r.status, 401);
  r = await fetch(`${BASE}/api/cron/unknown`, { headers: { Authorization: 'Bearer cron-test-secret' } });
  assert.equal(r.status, 404);
});

test('텔레그램 웹훅은 비밀 헤더가 맞을 때만 받는다', async () => {
  const body = JSON.stringify({ update_id: 1, message: { text: 'hello', chat: { id: 1 } } });
  let r = await fetch(`${BASE}/api/telegram/webhook`, { method: 'POST', body });
  assert.equal(r.status, 401);
  r = await fetch(`${BASE}/api/telegram/webhook`, {
    method: 'POST', body, headers: { 'X-Telegram-Bot-Api-Secret-Token': 'nope' },
  });
  assert.equal(r.status, 401);
  // /start link_ 가 아닌 메시지 — 텔레그램을 부르지 않고 200
  r = await fetch(`${BASE}/api/telegram/webhook`, {
    method: 'POST', body, headers: { 'X-Telegram-Bot-Api-Secret-Token': 'webhook-test-secret' },
  });
  assert.equal(r.status, 200);
});

test('서버리스에서는 토스 허용 IP 를 안내하지 않는다(나가는 IP 가 고정이 아니다)', async () => {
  const j = await (await fetch(`${BASE}/api/broker-egress-ip`)).json();
  assert.equal(j.ok, false);
  assert.equal(j.dynamic, true);
});

test('함수로 들어온 요청도 민감 파일을 내보내지 않는다', async () => {
  for (const p of ['/server.js', '/.env', '/HANDOFF.md', '/vercel.json', '/data/events.json']) {
    const r = await fetch(`${BASE}${p}`);
    assert.ok(r.status === 404 || r.status === 403, `${p} 가 ${r.status}`);
  }
  assert.equal((await fetch(`${BASE}/healthz`)).status, 200);
});

test('설정 상태에 실행 환경이 나온다', async () => {
  const j = await (await fetch(`${BASE}/api/config-status`)).json();
  assert.equal(j.runtime.host, 'vercel');
  assert.equal(j.runtime.telegramMode, 'webhook');
  assert.equal(j.runtime.cronSecretRequired, true);
});

// ── PDF 가져오기 ──────────────────────────────────────────
test('PDF 파서는 서버 로드 때가 아니라 PDF 가져오기에서 처음 읽는다', async () => {
  const loaded = () => Object.keys(require.cache).some((k) => /[\\/]node_modules[\\/]pdf-parse[\\/]/.test(k));
  assert.equal(loaded(), false, '서버 로드만으로 pdf-parse 가 읽혔다');

  // 글자 한 줄짜리 최소 PDF — 지원 포맷은 아니지만 추출한 글자가 textPreview 로 돌아온다
  const text = 'SEED LEDGER SAMPLE PDF 1234567890';
  const stream = `BT /F1 12 Tf 20 100 Td (${text}) Tj ET`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objs.map((o, i) => {
    const at = pdf.length;
    pdf += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return at;
  });
  const xref = pdf.length;
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}`;
  pdf += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;

  const r = await fetch(`${BASE}/api/import-pdf`, { method: 'POST', body: pdf });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.ok(String(j.textPreview).includes(text), JSON.stringify(j));
  assert.equal(loaded(), true);
});

test('PDF 파서가 실행 중에 찾는 worker 파일을 Vercel 번들에 넣는다', () => {
  // pdf-parse 가 경로를 계산해 불러와 번들 추적이 놓친다 — 빠지면 배포본에서만 PDF 가져오기가 죽는다
  const worker = 'node_modules/pdf-parse/dist/pdf-parse/cjs/pdf.worker.mjs';
  assert.ok(statSync(path.join(ROOT, worker)).isFile(), 'pdf-parse 안의 위치가 바뀌었다');
  assert.ok(vercel.functions['api/index.js'].includeFiles.includes(worker));
});
