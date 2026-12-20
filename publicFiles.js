// 정적 파일 화이트리스트와 보안 헤더 — server.js(상시 서버), scripts/build-public.js(Vercel 빌드),
// vercel.json(Vercel 정적 응답 헤더)이 같은 값을 써야 한다. vercel.json 은 JSON 이라 이 파일을
// 읽지 못하므로 tests/vercel.test.mjs 가 두 값이 같은지 확인한다.
'use strict';

// 정적 서빙 화이트리스트. 여기 등록된 경로만 브라우저로 나간다.
// 예전에는 루트 하위 아무 파일이나 서빙해서 /.env(실제 API 키 포함) · /HANDOFF.md ·
// /server.js 가 그대로 노출됐다. 새 정적 자산을 추가하면 반드시 이 목록에도 등록할 것.
const PUBLIC_FILES = new Set([
  '/index.html',
  '/app.js',
  '/styles.css',
  '/favicon.ico',
  // PWA (홈 화면 설치). 여기 빠지면 404 가 나는데 브라우저는 조용히 설치만 안 된다.
  '/manifest.webmanifest',
  '/sw.js',
  '/icons/apple-touch-icon.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  // 가계부 · 주식 하위 메뉴
  '/ledger.js',
  '/market.js',
]);

// 모든 응답에 붙는 보안 헤더. 자산 장부·증권사 키·admin 토큰이 localStorage 에 있어
// XSS 한 번이 곧 전 재산 정보 노출이다. CSP 로 스크립트 출처를 자기 자신과
// jsDelivr(Chart.js·SheetJS·pdf.js·Pretendard) 로만 좁힌다.
// - script-src 에 'unsafe-inline' 없음: 인라인 스크립트/핸들러를 쓰지 않는다.
// - style-src 'unsafe-inline': JS 템플릿이 style="..." 속성을 만든다(스타일 주입은
//   스크립트 실행으로 이어지지 않으므로 허용하되, 제거는 후속 과제).
// - worker-src blob: pdf.js 가 교차 출처 워커를 blob 래퍼로 띄운다.
// - img-src *.pstatic.net: 네이버 종목 로고(itemLogoPngUrl) 출처.
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' https://cdn.jsdelivr.net",
  "style-src 'self' https://cdn.jsdelivr.net 'unsafe-inline'",
  "font-src 'self' https://cdn.jsdelivr.net data:",
  "img-src 'self' data: https://*.pstatic.net",
  "connect-src 'self'",
  "worker-src 'self' blob: https://cdn.jsdelivr.net",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const SECURITY_HEADERS = {
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
};
module.exports = { PUBLIC_FILES, CONTENT_SECURITY_POLICY, SECURITY_HEADERS };
