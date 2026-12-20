# Seed · Liquid Ledger — 공개 배포판

현금·저축·예적금·주식·코인·부동산을 한 화면에서 입력/평가하고, 실시간 시세로 자산 변동을
시각화하는 단일 페이지 자산 포트폴리오 대시보드. 이 저장소는 **누구나 자신의 브라우저에서
독립적으로 쓸 수 있는 공개 배포판** 이다.

## 핵심 원칙

- **개인 데이터는 서버로 가지 않는다.** 계좌, 거래, 자산 스냅샷은 전부 브라우저
  `localStorage` 에 저장된다. 다른 사용자의 기기와 완전히 분리된다.
- **서버는 공공 정보만 프록시한다.** 주식·코인·환율 시세와 주요 이벤트 캘린더
  (FOMC · 실적 · CPI 등) 만 서버 쪽에서 캐시·제공한다.
- **브라우저 저장소를 비우면 초기화된다.** 개발자 도구 → Application → Local Storage 에서
  `seed:*` 키를 삭제하면 백지 상태로 돌아간다.

## 로컬 실행

```bash
npm install
npm start            # 기본 포트 4274
# 또는
PORT=4275 npm start  # 포트 지정

npm test             # node --test · 66건 (logic · stock-search · smoke · ratelimit)
```

브라우저에서 `http://localhost:4274/` 로 접속. 최초 접속 시 계좌·거래가 비어 있고,
자산 탭의 `+` 버튼으로 직접 추가하거나 증권사 PDF 를 드래그·드롭해 일괄 등록할 수 있다.

Node 는 `pdf-parse` 가 요구하는 **20.16 이상(21 제외) 또는 22.3 이상** 이어야 한다.
`package.json` 의 `engines` 와 같다. 의존성은 `pdf-parse@2.4.5` 하나이고, 이 버전이
현재 안정 최신이다. `pdfjs-dist` 는 그 패키지가 고정하므로 따로 올리지 않는다.

## Render 로 배포

이 저장소 (혹은 `seed-public/` 서브폴더) 를 GitHub 에 올리고 Render 대시보드에서
**New → Blueprint** 로 연결하면 `render.yaml` 이 자동으로 해석된다. 별다른 설정 없이
무료 플랜으로 바로 뜬다.

수동 설정을 원하면:

| 항목 | 값 |
|---|---|
| Environment | Node |
| Build Command | `npm install` |
| Start Command | `npm start` |
| Health Check Path | `/healthz` |

`PORT` 환경변수는 Render 가 자동 주입하므로 건드리지 않는다.

## Vercel 로 배포

`vercel.json` 이 들어 있어 Vercel 에서 이 저장소를 가져오면 그대로 뜬다. 서버는
`api/index.js` 함수로 돌고, 주기 작업은 Vercel Cron, 텔레그램 동기화는 웹훅으로 바뀐다.
Upstash(무료)와 `CRON_SECRET` 이 꼭 필요하다. 달라지는 점·한계·전환 순서는
[docs/vercel-migration.md](docs/vercel-migration.md) 참고.

## 데이터 아키텍처

```
┌──────────────────────┐       ┌──────────────────────┐
│  브라우저 (사용자)    │       │  Render 서버         │
│                      │       │                      │
│  localStorage        │       │  data/quote-cache    │
│   ├ seed:accounts    │       │  data/events.json    │
│   ├ seed:transactions│       │  data/popular-tick.. │
│   ├ seed:snapshots   │       │                      │
│   └ seed:events:per..│       │  /api/quotes  ────┐  │
│                      │  ──→  │  /api/events (GET)│  │
│                      │       │  /api/history     │  │
│                      │       │  /api/import-pdf  │  │
│                      │       └───────────────────┼──┘
│                                                  │
│                      Upbit · Naver · Yahoo ←─────┘
└──────────────────────┘
```

- 자산 탭의 `+` 로 추가한 계좌 → `seed:accounts` 키에 저장.
- 거래 탭의 `+` 로 추가한 거래 → `seed:transactions` 키.
- 매일 자동으로 잡히는 스냅샷 → `seed:snapshots` 키 (날짜별 객체).
- 이벤트 탭: 서버의 공유 이벤트 + 사용자가 추가한 개인 이벤트(`seed:events:personal`) 가
  합쳐져 표시된다.

## 기기 간 동기화 (Telegram, 선택)

운영자가 텔레그램 봇 토큰을 설정해두면, 사용자는 자기 텔레그램 계정으로 한 번 페어링한 뒤
**다른 PC·모바일에서 같은 데이터를 그대로** 보고 편집할 수 있다. 서버는 사용자 데이터를
저장하지 않는다 — 봇이 사용자의 텔레그램 채팅에 JSON 파일을 보내고 핀(고정)하는 방식이라
모든 영구 저장소가 사용자 본인의 텔레그램 클라우드에 있다.

### 운영자 설정 (1회, 5분)

1. 텔레그램에서 [@BotFather](https://t.me/BotFather) 와 채팅 → `/newbot`
   - 이름: 자유 (예: `Seed Ledger`)
   - 사용자명: `_bot` 으로 끝나야 함 (예: `MySeedLedgerBot`)
   - 발급된 토큰 복사 (형식: `1234567890:ABC...`)
2. Render 대시보드 → seed-ledger → Environment → Add Environment Variable
   - Key: `TELEGRAM_BOT_TOKEN`
   - Value: 위에서 복사한 토큰
3. 저장하면 자동 재배포. 부팅 로그에 `[sync.enabled] { bot: 'MySeedLedgerBot' }` 표시되면 완료.

> 봇은 **각 사용자의 1:1 채팅**에만 메시지를 쓴다. 그룹/채널에 추가하지 않는 한 다른 사용자
> 데이터에 접근할 수 없다. `/setdomain`, webhook 설정은 모두 불필요.

### 사용자 흐름 (2단계 페어링)

1. 좌측 사이드바 하단 `☁ 기기 동기화` 클릭 → 모달 열림
2. `텔레그램으로 연동 시작` → 6자리 코드 + 봇 링크 표시
3. 봇 링크 클릭 → 텔레그램 앱이 열리고 자동으로 `/start link_XXXXXX` 입력됨 → `시작` 누름
4. 봇이 **🔐 4자리 확인 코드** 메시지 발송 (예: `7392`) → 앱은 자동으로 다음 단계로 전환
5. 사용자가 텔레그램에서 받은 4자리를 앱에 입력 → 페어링 완료, 봇이 `✅ 연동 완료` 답장
6. 이후 자산·거래 변경 시 6초 디바운스 후 자동으로 텔레그램에 백업 전송, 직전 백업은 자동 핀 해제
7. 다른 기기에서 같은 흐름으로 페어링 → 텔레그램에 핀된 최신 백업이 있으면 "복원할까?" 확인 후 적용

> **왜 4자리 확인 단계인가.** 1단계만으로는 화면을 어깨너머로 본 사람이 자기 텔레그램에서 먼저 `/start
> link_XXXXXX` 를 보내면 그쪽으로 페어링됨. 4자리 확인은 정상 사용자만 자기 텔레그램 알림으로 받을 수 있어
> 도용 차단. 5분 만료 + 시도 3회 제한으로 추측 공격 차단.

### 보안 모델

- **자격 증명** = `chatId:HMAC(SYNC_SECRET, chatId)`. `SYNC_SECRET` 은 봇 토큰에서 결정적으로
  파생됨 (`sha256(token + ':seed-sync-v1')`) — 봇 토큰을 모르면 위변조 불가.
- **2단계 페어링**:
  1. 6자리 코드 (앱이 사용자에게 표시, 8분 TTL) — 텔레그램 deep link 식별자
  2. 4자리 확인 코드 (봇이 사용자 채팅에 발송, 5분 TTL, 시도 3회 제한) — 정상 사용자만 받음
- 서버는 chatId → cred 매핑을 저장하지 않는다. 페어링 진행 상태만 in-memory map 에 둔다 (재배포 시 휘발).
- 봇은 사용자의 1:1 채팅에 메시지를 보내고 핀하는 권한만 행사한다. 다른 채팅·채널 접근 불가.

### 사용자에게 보장되는 것

사이트 내 푸터의 "프라이버시 안내" 모달과 동일한 요약:

- **저장 위치**: 자산·거래·스냅샷·개인 이벤트는 모두 너의 브라우저 `localStorage` 에만. 서버에 일절 저장되지 않음.
- **서버가 보는 것**: 시세 조회 시 티커 심볼 (예: AAPL, KRW-BTC) 만. 누가 어떤 종목을 조회했는지 매핑 없음. 보유 수량·잔액·평균단가·평가금액·거래 내역은 서버가 절대 볼 수 없음.
- **텔레그램 동기화 시**: 백업은 너의 1:1 봇 채팅에 JSON 파일로 저장되며 서버는 사용자 데이터를 영구 보관하지 않음. 다른 사용자는 너의 데이터에 접근 불가 (봇은 너의 채팅에만 메시지 작성 가능).
- **데이터 폐기**: 브라우저 → localStorage 클리어. 텔레그램 → 봇 차단 + 채팅 삭제. 운영자에게 별도 삭제 요청 절차 없음 (애초에 보관하지 않으므로).

## 가계부 (소비 탭 → 가계부)

`ledger.js` — 모든 계산은 브라우저 안에서 하고, 설정은 localStorage `seed:ledger` 에 저장한다(텔레그램 동기화 대상).

- **월별 선택 · 월간 수지**: 세후 월급·이달 상여·토스 주식 모으기(만원)를 넣으면 총 지출(고정+카드·변동+모으기), 순수 현금 잉여, 실질 자산축적, 실질 저축률을 보여 준다. 월급을 비워 두면 그 달 수입 거래 합으로 계산한다.
- **월별 카드·변동지출 추이**: 매월 반복이 아닌 지출 거래(저축·이체 제외)의 월별 합.
- **연간 카테고리 비중**: 여행·숙박 / 쇼핑 / 식비·카페 / 교통·주유 / 통신·공과금 / 문화·취미 / 의료·건강 / 보험·기타. CSV 의 대분류 칸과 가맹점명으로 자동 분류하고, 카드 내역 목록에서 직접 바꿀 수 있다(`spendCat`).
- **소비 진단**: 줄일 곳(비중 15% 이상 선택 지출) / 점검할 곳(올해 이전 달 평균보다 30%·10만원 이상 늘어난 곳) / 유지할 곳.
- **추가 지출 · 고정비**: 카드에 안 잡히는 지출을 거래(`source: 'ledger'`)로 추가하고, 고정비 항목(월세·관리비 등)을 편집한다.

카드·토스 내역은 기존 CSV 가져오기(카드사 프리셋, `토스 가계부 / 소비내역`)로 넣는다. 토스증권 보유 종목은 기존 증권사 연동(Open API)·PDF 가져오기를 쓴다. 토스증권은 시세·업종용 공개 API 를 제공하지 않아 시세는 아래 공개 출처를 쓴다.

## 주식 하위 메뉴 (주식 탭)

`market.js`(화면) + `marketData.js`(서버 파서·집계) + `/api/market/{status,leaders,sectors,overview,map,flows,news}?mkt=kr|us`.

| 메뉴 | 국장 | 미장 |
|---|---|---|
| 주도주 | 네이버 업종별 종목의 거래대금 상위 (대장주·급등 표시, 누르면 1일 차트) | 야후 most_actives → 실패 시 대형주 목록 거래대금 |
| 주도섹터 | 네이버 업종 등락률 / 거래대금 합, 주도 종목 펼치기 | SPDR 섹터 ETF 11개 + 대표 종목 |
| 시장종합 | 코스피·코스닥·원/달러 (1일/1개월/3개월, `/api/history`) | S&P 500·나스닥·다우 |
| 증시지도 | 시가총액 상위(네이버 marketValue)를 업종별 트리맵으로 | 섹터별 대형주 트리맵 (시가총액 없으면 거래대금) |
| 수급 | 외국인·기관 순매수/순매도 상위 (네이버) | 투자자별 공개 자료가 없어 거래량 급증(3개월 평균 대비) |
| 뉴스 | 검색어 `코스피 OR 코스닥 증시` | 검색어 `뉴욕증시 OR 미국증시 OR 나스닥` |

뉴스는 `NAVER_CLIENT_ID/SECRET` 이 있으면 네이버 검색 API, 없으면 Google 뉴스 RSS 검색을 쓴다. 장중/장 마감 표시는 시간 기준이며 공휴일은 반영하지 않는다. 기존 화면은 `대시보드` 하위 메뉴로 옮겼다.

## 보안·프라이버시 요약

- 서버는 쓰기 가능한 사용자 데이터 엔드포인트 (`/api/accounts`, `/api/transactions`,
  `/api/snapshot`) 를 전부 차단했다. 호출하면 `410 Gone` 으로 응답한다.
- `/api/events` 는 GET 전용. POST/PUT/DELETE 는 `403` 으로 거부.
- `/api/import-pdf` 는 PDF 를 메모리에서만 파싱하고 디스크에 저장하지 않는다.
- `data/` 폴더 자체는 URL 로 직접 서빙되지 않는다. 전용 API 만 통한다.

## 파일 구조

```
.
├── index.html                SPA 쉘
├── app.js                    전체 프런트엔드 로직 + localStorage 스토어
├── styles.css                "Liquid Ledger" 디자인 토큰
├── server.js                 Node HTTP 서버 (시세·이벤트·동기화 프록시)
├── pdfImport.js              서버 측 PDF 파서 (토스증권 등)
├── brokerSync.js             증권사 연동 (조회 전용)
├── sw.js                     서비스 워커 (PWA · 시세 API 는 캐시하지 않는다)
├── manifest.webmanifest      PWA 매니페스트
├── icons/                    설치 아이콘 (192/512/maskable/apple-touch)
├── package.json              의존성: pdf-parse 하나 (2.4.5, 현재 안정 최신)
├── stockSearch.js            종목 검색 매칭 (한글·영문·코드·초성, 테스트 대상)
├── render.yaml               Render Blueprint
├── tests/                    node --test (logic · stock-search · smoke · ratelimit)
├── scripts/make-icons.js     아이콘 생성 유틸 (수동 실행)
├── scripts/refresh-stock-symbols.js  종목 폴백 목록 갱신 (수동 실행)
├── .github/workflows/        daily-news.yml — 일일 뉴스 발송
├── design/
│   ├── philosophy.md         디자인 철학 문서
│   └── poster.pdf            A3 포스터
└── data/
    ├── events.json           공유 이벤트 목록 (자동 수집 + 관리자 편집)
    ├── market-calendar.json   주식 캘린더 (실적·FOMC 등)
    ├── popular-tickers.json  자동 폴러 대상 목록
    ├── stock-symbols.json    종목 검색 폴백 목록 (시총 상위, 장외에도 검색 가능)
    └── quote-cache.json      시세 TTL 캐시 (자동 생성, 커밋하지 않음)
```

## 주요 이벤트 (공유 캘린더) 관리

서버가 **토스증권 공개 AI 캘린더 API** 에서 "이번 주 핵심 이벤트" 상위 5개를
6시간 주기로 자동 수집해 `data/events.json` 에 덮어쓴다. 서버 기동 후 10초 안에
첫 번째 수집이 실행된다.

- 소스: `https://wts-info-api.tossinvest.com/api/v1/calendar/ai-summary/key-events`
- 선정 기준: 토스증권이 큐레이션해 내보내는 경제지표 + 주요 실적 발표 중 **미래 일정만** 추린 Top 5
- 실패 시: 기존 `events.json` 을 그대로 두고 다음 주기에 재시도 (프런트가 빈 목록을 보지 않도록 보수적 처리)
- 2026-11-15 확인: 이 주소는 `invalid-client-state`(400) 를 반환한다. 인증 없는 대체 주소도
  같은 응답이라, 묶여 있는 `events.json` 이 마지막 성공 시점(2026-09)에 머문다.
  주식 캘린더 탭은 별도 파일 `data/market-calendar.json` 을 읽는다.

## 종목 검색

주식 탭 검색창은 `/api/stock-search` 를 250ms 디바운스로 호출한다.

- 비교는 대소문자·공백·`.` `&` `-` 같은 문장부호를 무시한다. `삼성 전자`, `brk b`, `BRK.B` 가 같은 종목으로 모인다.
- 한글 이름, 영문 별칭, KRX 6자리(및 영숫자) 코드, 미국 티커를 찾는다. `애플` 과 `AAPL` 은 같은 결과다.
- 검색어가 ㄱ–ㅎ만이면 초성으로 찾는다. `ㅅㅅㅈㅈ` → 삼성전자.
- 순위는 완전일치, 초성 완전일치, 접두, 초성 접두, 그다음 포함이다.
- 장외에도 검색되도록 `data/stock-symbols.json`(시가총액 상위)을 먼저 본다.
  네이버 검색은 `m.stock.naver.com/front-api/search` 만 호출한다. 예전에 쓰던
  `/search/total`, `ac.finance.naver.com`, `polling .../etcStockNameSearch` 는 404 이거나
  호스트가 없다. 국내 시총 목록은 주말에 비는 `api.stock.naver.com` 대신
  `m.stock.naver.com/api/stocks/marketValue` 를 쓴다.
- 목록을 다시 받으려면 `node scripts/refresh-stock-symbols.js`.

사용자가 앱에서 개별로 추가한 이벤트는 브라우저 `localStorage` 에만 남고,
서버 이벤트와 합쳐서 표시된다.

## 라이선스

사적 용도 기준으로 개발된 프로젝트. 배포·수정·상업적 이용 시 별도 고지 필요 없음.
