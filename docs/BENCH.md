# 검색 엔진 크롤링 실측 (2026-12-26, 서울 KR IP, Chrome 145)

쿼리 3종(영어 2 · 한국어 1) × 엔진 15개 × 경로 3종 = 135 요청. `ok` = 봇차단 없이 결과 ≥1개 파싱. 지연시간은 성공 요청의 중앙값(ms). ①=curl 상당 plain HTTP, ②=자체 헤드리스 Chrome 스폰(`--headless=new --disable-blink-features=AutomationControlled`, 빈 프로필), ③=ego-local 백킹 브라우저(실제 사용자 식별자 이식).

| 순위 | 엔진 | ① plain HTTP | ② 자체 헤드리스 Chrome | ③ ego-local | 비고 |
|---|---|---|---|---|---|
| 1 | **Bing RSS** | ✅ 3/3 · 178ms · 10개 | ✅ 3/3 · 617ms · 10개 | ✅ 3/3 · 605ms · 7개 |  |
| 2 | **Bing Web** | ✅ 3/3 · 207ms · 10개 | ✅ 3/3 · 2429ms · 7개 | ✅ 3/3 · 3754ms · 10개 | ①에서 `setlang=en&cc=US` 강제 시 한국어 쿼리 품질 나쁨(PDF API 결과) — 플러그인은 파라미터 미강제, 한국어 결과 정상 |
| 3 | **DuckDuckGo HTML** | ❌ 0/3 · HTTP 202 챌린지(빈 본문) | ✅ 3/3 · 1691ms · 10개 | ✅ 3/3 · 5834ms · 10개 |  |
| 4 | **Ecosia** | ❌ 0/3 · HTTP 403 | ✅ 3/3 · 3233ms · 10개 | ✅ 3/3 · 5661ms · 10개 | 표의 blocked 플래그는 Cloudflare precursor 스크립트 오탐(false positive); 결과 10개 정상 렌더 |
| 5 | **Yahoo** | ❌ 0/3 · 0개/JS 필요, HTTP 500 | ✅ 1/3 · 3386ms · 7개 | ✅ 3/3 · 4311ms · 7개 | ①은 같은 쿼리도 200/500이 무작위로 섞임. ②③ 헤드리스는 안정적(7개) |
| 6 | **Google** | ❌ 0/3 · 0개/JS 필요 | ❌ 0/3 · captcha/차단 | ✅ 3/3 · 4108ms · 9개 | ①②는 'unusual traffic/enable JS'로 차단. ③(ego-local 실제 식별자)은 SERP 로드·결과 8~10개 — href가 암호화 `/goto`라 플러그인이 CDP로 리다이렉트를 해석(실측 10/10, 검색 전체 3.8초) |
| 7 | **Naver** | ❌ 0/3 · captcha/차단 | ✅ 3/3 · 2175ms · 31개 | ✅ 3/3 · 9211ms · 35개 | SSR HTML은 로드되나 클래스명이 난독화돼 파싱 노이즈 큼(내비게이션 다수) — v1 미포함 |
| 8 | **Yandex** | ❌ 0/3 · captcha/차단 | ✅ 3/3 · 8785ms · 13개 | ✅ 3/3 · 5752ms · 13개 | 동작하나 6~16초로 느림 — 선택 엔진 |
| 9 | **Startpage** | ❌ 0/3 · 0개/JS 필요 | ❌ 0/3 · captcha/차단 | ✅ 2/3 · 6426ms · 10개 | Anubis PoW(JS) — ③에서 2/3만 통과 |
| 10 | **Brave Search(web)** | ❌ 0/3 · HTTP 429 rate limit | ❌ 0/3 · captcha/차단 | ❌ 0/3 · captcha/차단 | 모든 경로 CAPTCHA/429 — 이 IP를 Brave가 봇으로 분류. Brave API 크래딧도 소진 상태 |
| 11 | **DuckDuckGo Lite** | ❌ 0/3 · HTTP 202 챌린지(빈 본문) | ❌ 0/3 · 0개/JS 필요 | ❌ 0/3 · 0개/JS 필요 | 렌더 후에도 결과 셀렉터 불일치(0개) |
| 12 | **Marginalia** | ❌ 0/3 · 0개/JS 필요 | ❌ 0/3 · 0개/JS 필요 | ❌ 0/3 · 0개/JS 필요 | 신규 UI 셀렉터 불일치 |
| 13 | **Mojeek** | ❌ 0/3 · HTTP 403 | ❌ 0/3 · captcha/차단 | ❌ 0/3 · captcha/차단 | ②③ Captcha 페이지 |
| 14 | **Qwant** | ❌ 0/3 · 0개/JS 필요 | ❌ 0/3 · 0개/JS 필요 | ❌ 0/3 · 0개/JS 필요 | JS 전용 앱, 덤프 DOM에 결과 없음 |
| 15 | **Wikipedia** | ❌ 0/3 · HTTP 429 rate limit | ✅ 1/3 · 2674ms · 21개 | ✅ 1/3 · 4238ms · 21개 | 웹 검색 아님(참고용) |

## 결론 — 플러그인 기본 라우팅 순서

- **기본(`browser: spawn`, 크래딧 0, ego 불필요):** `bing_rss`(HTTP ~0.2초) → `ddg_html`(헤드리스 ~1.7초) → `bing_html`(HTTP ~0.2초) → `ecosia`(~3.2초) → `yahoo`(~3.4초). 실패 2회 연속인 엔진은 10분 쿨다운.
- **선택(`browser: ego`):** `google` 최우선 — 실제 식별자로 SERP 통과, `/goto`는 CDP로 해석. `brave_web`는 이 IP에서 전 경로 차단이라 기본 제외(등록만 됨).
- HTTP만으로는 Bing RSS/Bing HTML만 되고, DDG HTML·Ecosia·Yahoo는 자체 스폰 헤드리스로 충분, Google·Startpage는 ego-local 식별자가 필요, Brave·Mojeek는 어느 경로든 불가.
- 플러그인 실측(스폰 모드): fallback 3/3 성공, 117~224ms(Bing RSS); merge(Bing RSS+DDG) 1.9~3.6초; ego 모드 Google 10/10 해석 3.8초.
- 품질 실측('부산 날씨 모레'): fallback Bing RSS만 → 부산 일반 정보(엉뚱); merge Bing RSS+DDG → 기상청 부산지방·AccuWeather·Ventusky(정확, 2.0초). 그래서 기본값은 `merge`(상위 2개 융합).
- Bing RSS는 희귀 쿼리에서 무관한 인기 글(베트남 음식 등)을 끼워 넣는 사례가 확인돼 쿼리 토큰 관련성 필터를 추가 — 새 세션 재실측에서 10/10 관련 결과.

## 벤치 코드

`bench/` — `engines.py`(셀렉터 사전) · `parse.py`(공용 파서) · `bench.py <http|chrome|ego>` · `aggregate.py` · `results-*.json` 원본.

## 부하테스트 · 메모리 (2026-12-26 19시)

| 구성 | 동시성 | 성공 | p50 | p95 | 피크 RSS |
|---|---|---|---|---|---|
| 이전 기본(전체 Chrome, 이미지 허용) | 1 / 5 / 10 | 10/10 · 20/20 · 40/40 | 1.57s · 3.0s · 1.9s | 4.1s · 5.6s · 4.2s | 1.2GB · 1.7GB · 2.26GB(호스트 브라우저 포함) |
| **새 기본(headless shell·경량 플래그·리소스 차단·재활용)** | 1 / 5 / 10 | 10/10 · 20/20 · 40/40 | **0.90s · 0.98s · 0.93s** | 1.3s · 1.4s · 6.1s | **313 · 316 · 318MB** |
| 호스트(dshttp 세션 5개 동시) | 5 | 5/5 | 검색당 0.88~1.48s(이전 2.6~4.4s) | — | **109MB(이전 1,705MB)** |
| HTTP 전용(headless off) | 10 | 30/30 | 235ms | 464ms | 0 |

- 엔진 버스트: Bing RSS 20회 연속 20/20(4.7 q/s), DDG 10회 연속 10/10 — 스로틀 0. 단, 당일 ~250회 누적 후 DDG는 `HeadlessChrome` UA에 오류 페이지를 내보냄(UA 오버라이드 필수).
- Yahoo는 당일 부하 뒤 `ERR_HTTP_RESPONSE_FAILURE`로 막히기 시작(라우터가 자동 스킵).
- 대체 브라우저: **chrome-headless-shell** 채택(RSS 절반, 더 빠름). **Lightpanda**는 UA 스푸핑 거부(`can't contain Mozilla`)로 Bing 외 전 엔진 차단 → 미채택. `--single-process`/`--no-zygote`는 샌드박스 해제가 필요해 미채택.
- 측정 코드: `bench/load.mjs`(동시성·버스트), `bench/mem.mjs`(백엔드별 RSS), `bench/creep.mjs`(롱라이브 크리프).

## 정크(베트남 음식 등) 방어 강화 (2026-12-26 20시)

원인 확정: **Bing RSS는 매칭이 약한 쿼리에 시장별 고정 정크 세트로 채움** — `"lightpanda zig"` → 베트남 음식 10개, `"umami"` → 쿠팡·TasteAtlas, `"부하테스트 39907 서울 버스…"` →知乎(난수 39907이 URL id 19739907의 부분문자열로 매치). 첫 필터는 스니펫의 "umami flavor"처럼 우연히 토큰을 품은 정크를 통과시켰고, "전부 걸리면 원본 통과" 폴백이 정크 세트를 그대로 내보냈다.

| 층 | 규칙 | 실측 |
|---|---|---|
| A 관련성(강화) | 제목·URL에 토큰 ≥1 또는 스니펫 포함 ≥2개 토큰. 순숫자 토큰 무시. 0매치 → 빈 결과(다음 엔진) | umami·lightpanda zig·버스 쿼리 모두 정크 0 |
| B 교차 쿼리 정크 | 토큰 불일치 쿼리에서 재등장한 URL 탈락(2토큰 매치는 예외), 엔진별 40세트/6시간 기억 | 유닛 B1~B4 통과 |
| 추가 | Bing HTML `ck/a` 리다이렉트 base64 디코딩 버그 수정(`'utf8'`→`'base64'`), 빈 답변은 3×maxFailures째부터 쿨다운 | 리다이렉트 URL 0 |

새 세션(standard) 실측: `umami`+`lightpanda zig` → ddg_html 0.9~1.0초, 10/10 관련, TasteAtlas·vietnam.travel·walmart·support.google·zhihu·coupang 전부 없음.
