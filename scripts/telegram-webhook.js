// 동기화 봇(TELEGRAM_BOT_TOKEN)의 텔레그램 웹훅을 걸거나 확인하거나 지운다.
// Vercel 로 옮길 때 **사람이 한 번** 직접 돌린다(서버가 스스로 걸지 않는다).
//
//   node scripts/telegram-webhook.js info
//   node scripts/telegram-webhook.js set https://<Vercel 도메인>
//   node scripts/telegram-webhook.js delete      ← Render(롱폴링)로 되돌릴 때
//
// 필요한 환경변수(.env 또는 셸): TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET(set 할 때).
// TELEGRAM_WEBHOOK_SECRET 은 Vercel 환경변수에 넣은 값과 **같아야** 한다 — 텔레그램이 이 값을
// 헤더로 돌려주고 서버는 그 값이 맞을 때만 메시지를 처리한다.
//
// 🔴 웹훅을 걸기 전에 Render 서비스를 멈춰 둘 것. Render 서버는 깨어날 때마다
//    deleteWebhook 을 불러 웹훅을 지운다(롱폴링과 웹훅은 한 봇에서 같이 못 쓴다).
'use strict';

const fs = require('fs');
const path = require('path');

function loadDotEnv() {
  const f = path.join(__dirname, '..', '.env');
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!m || process.env[m[1]]) continue;
    process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}

async function tg(token, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw new Error(`${method}: ${j.description || r.status}`);
  return j.result;
}

async function main() {
  loadDotEnv();
  const [cmd, site] = process.argv.slice(2);
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN 이 없습니다.');

  if (cmd === 'info') {
    const info = await tg(token, 'getWebhookInfo');
    // 토큰은 출력하지 않는다. 주소·대기 건수·마지막 오류만.
    console.log({ url: info.url || '(없음 — 롱폴링 모드)', pending: info.pending_update_count, lastError: info.last_error_message || null });
    return;
  }
  if (cmd === 'delete') {
    await tg(token, 'deleteWebhook', { drop_pending_updates: false });
    console.log('웹훅을 지웠습니다. 이제 롱폴링 서버(Render)가 메시지를 받습니다.');
    return;
  }
  if (cmd === 'set') {
    const secret = (process.env.TELEGRAM_WEBHOOK_SECRET || '').trim();
    if (!secret) throw new Error('TELEGRAM_WEBHOOK_SECRET 이 없습니다(Vercel 에 넣은 값과 같게).');
    if (!/^[A-Za-z0-9_-]{1,256}$/.test(secret)) throw new Error('TELEGRAM_WEBHOOK_SECRET 은 영문·숫자·_·- 만 쓸 수 있습니다(텔레그램 규칙).');
    let u;
    try { u = new URL('/api/telegram/webhook', site); } catch { throw new Error('사이트 주소를 https://... 형태로 주세요.'); }
    if (u.protocol !== 'https:') throw new Error('텔레그램 웹훅은 https 주소만 됩니다.');
    await tg(token, 'setWebhook', { url: u.toString(), secret_token: secret, allowed_updates: ['message'] });
    console.log(`웹훅을 걸었습니다: ${u.toString()}`);
    return;
  }
  console.log('사용법: node scripts/telegram-webhook.js info | set https://<도메인> | delete');
  process.exitCode = 1;
}

main().catch((e) => { console.error(String(e.message || e)); process.exitCode = 1; });
