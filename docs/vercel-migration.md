# Render → Vercel 이전 안내

`node server.js` 로 띄우는 방식(Render·로컬)은 **예전 그대로** 동작한다. 아래는 같은 코드를
Vercel 에 올릴 때 달라지는 점과, 사람이 직접 해야 하는 전환 순서다.

## 무엇이 어떻게 바뀌나

| 예전 (상시 서버) | Vercel (요청이 올 때만 도는 함수) |
|---|---|
| `server.listen` 으로 계속 켜져 있음 | `api/index.js` 가 `server.js` 의 `requestHandler` 만 가져다 씀 |
| 정적 파일을 서버가 직접 내보냄 | 빌드 때 `scripts/build-public.js` 가 화이트리스트 파일만 `public/` 으로 복사, Vercel 이 내보냄 |
| 2분마다 시세 예열 (`setInterval`) | 없음. 시세는 요청 때 받아서 인스턴스 `/tmp` 에 캐시 |
| 6시간마다 이벤트 갱신, 매일 종목 마스터 | Vercel Cron `/api/cron/daily` (매일 06시대 KST) + 이벤트는 1시간 넘게 오래되면 요청 한 건이 갱신 |
| 09:30 / 18:00 뉴스 (프로세스 안 1분 틱) | Vercel Cron `/api/cron/news-am`(09시대), `/api/cron/news-pm`(18시대) |
| 뉴스 중복 발송 방지 = 메모리 변수 | Upstash 에 slot 키 선점 (`SET NX`) — 재시작·인스턴스 여러 개에도 한 번만 |
| 텔레그램 동기화 봇 = getUpdates 롱폴링 | 웹훅 `/api/telegram/webhook` (비밀 헤더 확인) |
| 페어링 대기열 = 메모리 | Upstash (키마다 만료) |
| `data/` 에 파일 쓰기 | `/tmp/seed-data` 에 쓰기(캐시 전용). 남아야 하는 값은 Upstash |

## 한계 (Vercel 무료 Hobby 플랜 기준)

- **뉴스 시각이 흔들린다.** Hobby 의 Cron 은 지정한 시각의 1시간 안 아무 때나 실행된다.
  아침 뉴스는 09:00~09:59, 저녁 뉴스는 18:00~18:59 사이에 나간다. 아침 Cron 이 09:30 전에
  오면 그 시각에 보낸다(30분 앞당김 허용). 정각이 필요하면 Pro 플랜이 필요하다.
- **토스증권 실전 연동이 안 된다.** 토스는 서버 IP 를 "허용 IP" 로 등록해야 하는데, Vercel 은
  나가는 IP 가 고정되지 않는다(고정 IP 는 유료 Pro 의 별도 기능). 한국투자(KIS)는 영향 없다.
- **업로드는 4.5MB 까지.** Vercel 함수는 요청 본문이 4.5MB 를 넘으면 함수에 닿기 전에 끊는다.
  PDF 가져오기(예전 10MB)와 텔레그램 백업(4MB)이 이 안에 들어와야 한다.
- **속도 제한은 인스턴스마다 따로 센다.** IP 별 분당 제한이 메모리에 있어서, 인스턴스가 여러 개
  뜨면 그만큼 느슨해진다. 페어링 4자리 확인의 3회 제한은 Upstash 에 있어 그대로 지켜진다.
- **사이트 주소가 바뀌면 브라우저 데이터가 따라오지 않는다.** 자산·가계부는 브라우저
  localStorage 에 주소별로 저장된다. 새 주소에서는 비어 보이므로, 옛 사이트에서 텔레그램
  동기화로 백업한 뒤 새 사이트에서 다시 페어링해 받아와야 한다. (같은 봇 토큰을 쓰면 백업은 그대로 있다.)

## Vercel 환경변수

예전 Render 값을 그대로 옮긴다: `NAVER_CLIENT_ID`, `NAVER_CLIENT_SECRET`, `DART_API_KEY`,
`DATA_GO_KR_SERVICE_KEY`, `KRX_ID`, `KRX_PW`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_NEWS_BOT_TOKEN`,
`TELEGRAM_NEWS_CHAT_ID`, `ADMIN_TOKEN`, `NEWS_CRON_SECRET`, `NEWS_TRIGGER_GRACE_MIN`, `SYNC_CRED_TTL_DAYS`.

Vercel 에서 **새로 꼭 필요한 값**:

| 이름 | 용도 |
|---|---|
| `KV_REST_API_URL`, `KV_REST_API_TOKEN` | Upstash Redis(무료). 뉴스 중복 방지·페어링·이벤트·종목 마스터. Render 에 이미 있으면 같은 값을 쓰면 공지·해제 목록이 그대로 이어진다. |
| `CRON_SECRET` | Vercel 이 Cron 요청에 `Authorization: Bearer <값>` 으로 붙인다. 없으면 Cron 이 503 으로 아무것도 안 한다. |
| `TELEGRAM_WEBHOOK_SECRET` | 기기 동기화를 쓸 때. 영문·숫자·`_`·`-` 만. 웹훅을 걸 때 같은 값을 쓴다. |

넣지 말 것: `PORT`, `TRUSTED_PROXY_HOPS`(Vercel 을 알아서 감지), `NODE_ENV`.
`PUBLIC_SITE_URL` 은 비워 두면 Vercel 운영 도메인을 쓴다.

## 진행 상황 (2026-12-26)

Vercel 운영 주소는 https://seed-ledger-six.vercel.app 이다. 환경변수 입력·main 합치기·
Render 일시정지까지 끝났고, 텔레그램 웹훅만 사람이 직접 건다.

## 전환 순서 (사람이 직접)

1. Upstash 준비 — Render 에 쓰던 값이 있으면 그대로, 없으면 Upstash 에서 무료 Redis 를 만든다.
2. Vercel 에서 이 GitHub 저장소로 프로젝트를 만들고 위 환경변수를 넣는다. `vercel.json` 이
   빌드 명령·출력 폴더·Cron·서울 리전(icn1)을 정해 둔다.
3. 배포 주소에서 확인: `/healthz` → `ok`, `/api/config-status` → `runtime.host` 가 `vercel`,
   `runtime.kv` 가 `true`.
4. (동기화를 쓰면) Render 서비스를 **먼저 멈추고** 웹훅을 건다:
   `node scripts/telegram-webhook.js set https://<Vercel 도메인>` → `info` 로 확인.
   Render 가 켜져 있으면 깨어날 때마다 웹훅을 지운다.
5. GitHub 저장소의 Actions 변수 `SEED_BASE_URL` 에 Vercel 주소를 넣는다(예비 뉴스 호출).
   Vercel Cron 과 둘 다 불러도 slot 선점 덕분에 한 번만 나간다.
6. 며칠 지켜본 뒤 Render 서비스를 지운다.

되돌리기: Render 를 다시 켜고 `node scripts/telegram-webhook.js delete`,
`SEED_BASE_URL` 을 지우면 예전 상태다.
