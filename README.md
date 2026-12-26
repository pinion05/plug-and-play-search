# Plug and Play Search

**Credit-free web search for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH).** A drop-in `ctx.web` search provider that keeps the built-in `web_search` tool exactly as it is — no API key, no per-query billing — by crawling public search result pages with a rank-ordered router, junk filtering, a circuit breaker, and a recycled low-memory headless browser.

```
web_search ──▶ ctx.web.search() ──▶ headless-router provider
                                       │
                 ┌─────────────────────┼──────────────────────┐
                 ▼                     ▼                      ▼
           plain HTTP (fast)    headless Chrome (JS/bot walls)   merge
           Bing RSS · Bing HTML  DuckDuckGo · Ecosia · Yahoo    reciprocal-rank fusion
                 └──────────► relevance filter ► junk detector ► circuit breaker ──► sources
```

## Why

The shipped web search providers bill per query (DeepSeek Search API) or need a subscription key (Brave). When credits run out, `web_search` stops working. This plugin routes the same tool through search result pages instead, in the order a measurement says works, and falls over automatically when an engine throttles or blocks.

- **Zero credits, zero keys** — nothing to sign up for.
- **Same tool, same UI** — `web_search` keeps its schema, rendering, and settings page; only the provider behind it changes.
- **Measured routing** — 15 engines × 3 delivery paths were benchmarked (see [`docs/BENCH.md`](docs/BENCH.md)); the default order is the ranking that came out of it.
- **Low memory** — ~90–110 MB with `chrome-headless-shell`, pages capped, browser recycled; the host measured 109 MB peak with five concurrent sessions (1.7 GB before).
- **Junk-proof** — engines pad thin queries with unrelated popular pages; a relevance filter and a cross-query junk detector remove them before they reach the model.

## Requirements

- DSH `>= 0.3.0-rc.3` (declared in `engines.dsh`)
- Node `>= 22` with the native `WebSocket` global (the CDP client has no dependencies)
- One of: `chrome-headless-shell` (recommended, ~half the RAM), Google Chrome, or Chromium
- Optional: the [`ego-local`](https://github.com/pinion05) backing browser wrapper for `browser: ego` (Google results through a real-identity Chrome)

Install the lightweight browser (any one of these puts `chrome-headless-shell` on disk; the plugin auto-detects `~/.local/opt/chrome-headless-shell/chrome-headless-shell` first):

```sh
python3 -m playwright install chromium-headless-shell
mkdir -p ~/.local/opt/chrome-headless-shell
cp -a ~/.cache/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-linux64/. ~/.local/opt/chrome-headless-shell/
```

## Install

1. Clone this repository anywhere.
2. In DSH: `plugin_manager install_bundle target=<path to this repository>` (or **Plugins ▸ Add plugin** and pick the folder).

The bundle patch inserts the `web-search-router` row and repins the `web` row to `searchProvider: headless-router`, so `web_search` starts routing here immediately. Switch back any time by choosing another provider in **Settings ▸ Web search** (this one appears as *Plug and Play Search*).

Local-directory installs need `@deepseek-ai/schemastery` and `@deepseek-ai/dsh-web` resolvable from the package. If your profile does not hoist them, link the DSH installation's `node_modules` into the repository folder (`ln -s <dsh-install>/node_modules node_modules`; it is git-ignored).

## How it routes

| Mode | Behavior |
|---|---|
| `strategy: merge` (default) | The top `mergeEngines` (2) engines run in parallel and are fused by reciprocal rank; if a batch yields nothing, the next batch is tried |
| `strategy: fallback` | Engines are tried in configured order until one returns `minResults` results (fastest: ~0.2 s on Bing RSS) |

Each engine tries its transports in order — plain HTTP first where that works (Bing RSS, Bing HTML), then a headless page (DuckDuckGo HTML, Ecosia, Yahoo). Every engine's results are cleaned before they count:

- **Relevance filter** — keep a result only if its title or URL contains a query token, or (multi-token queries) if title+snippet+URL match two distinct tokens. Pure-digit tokens are ignored. A zero-match set is treated as *empty*, so the next engine is tried.
- **Cross-query junk detector** — a URL that already appeared for a query sharing no token with the current one is dropped (unless the current query matches it on two tokens). This is what kills Bing RSS's recurring "Vietnamese food" filler.
- **Circuit breaker** — blocks/errors trip an engine after `maxFailures` misses, empty answers after 3× that; a tripped engine is skipped for `cooldownMs` and all engines are retried when every one is cooling.

Default engine order (`browser: spawn`): `bing_rss → ddg_html → bing_html → ecosia → yahoo`. With `browser: ego`, `google` goes first (its opaque `/goto` links are resolved to real URLs over CDP).

## Config

| Field | Default | Meaning |
|---|---|---|
| `strategy` | `merge` | `merge` fuses the top engines; `fallback` tries them in order |
| `engines` | `[]` | Engine ids in routing order; empty = measured default for the browser mode. Known: `bing_rss`, `bing_html`, `ddg_html`, `ecosia`, `yahoo`, `yandex`, `google`, `brave_web` |
| `mergeEngines` | `2` | Engines fused per batch in `merge` strategy |
| `headlessMode` | `auto` | `auto`: HTTP first, headless when needed. `off`: HTTP-only engines |
| `browser` | `spawn` | `spawn`: dedicated headless browser this plugin starts and recycles. `ego`: attach to a running ego-local backing browser (enables Google) |
| `chromePath` | `auto` | `auto` prefers `~/.local/opt/chrome-headless-shell/chrome-headless-shell`, then `/usr/bin/google-chrome`, `/usr/bin/chromium`; or a literal path |
| `chromeArgs` | `lean` | Memory-saving flags that leave page behavior unchanged (`none`, or extra flags separated by spaces) |
| `blockResources` | `true` | Never load images, fonts, media, or trackers in headless pages |
| `maxConcurrentPages` | `6` | Headless pages opened at once; further searches queue |
| `maxPagesPerBrowser` | `40` | Recycle the browser after this many pages (heavy engines such as Ecosia recycle it right after use) |
| `idleMs` | `120000` | Idle time before the spawned browser is stopped (0 = never) |
| `egoWrapper` | `~/.local/bin/ego-local` | Wrapper queried with `--status` for the backing browser's WebSocket URL in `ego` mode |
| `userAgent` | `""` | UA override in `spawn` mode (empty keeps a Chrome 145 desktop UA). The page-level override is always applied — `chrome-headless-shell` otherwise reports a `HeadlessChrome` UA that search engines reject |
| `acceptLanguage` | `en-US,en;q=0.9,ko;q=0.8` | `Accept-Language` for every request |
| `httpTimeoutMs` / `headlessTimeoutMs` / `launchTimeoutMs` | `10000` / `15000` / `15000` | Per-step budgets |
| `cooldownMs` / `maxFailures` | `600000` / `2` | Breaker policy |
| `minResults` | `1` | Results an engine must return to count as a success |

## Results

Each engine's results map to the seam's `WebSearchSource`: `url` (redirectors such as DuckDuckGo `uddg`, Yahoo `RU=`, Bing `ck/a`, Google `/goto` resolved to the final target), `title`, `snippet`, and `publishedAt` (Bing RSS). The optional `content` line states the engine(s) used and the latency, plus the fallback trace when more than one engine was tried. Failures throw `WebError` (`WEB_ABORTED` on cancellation, `WEB_PROVIDER_ERROR` naming every attempt when all engines fail).

```
[router] engine=bing_rss+ddg_html 1922ms

Sources:
- [KMA - 부산지방기상청](https://busan.kma.go.kr) — …
- [부산광역시 시간별 날씨 | AccuWeather](https://www.accuweather.com/ko/kr/busan/222888/hourly-weather-forecast/222888) — …
```

## Measured

From this machine (Seoul, KR; Chrome 145 / chrome-headless-shell 156; December 2026 — see [`docs/BENCH.md`](docs/BENCH.md) for the full tables):

| | Result |
|---|---|
| Crawling benchmark, 15 engines × 3 paths | Plain HTTP: Bing RSS + Bing HTML only. Own headless Chrome adds DuckDuckGo HTML, Ecosia, Yahoo. Google needs a real-identity browser; Brave, Mojeek block every path |
| Load (merge, concurrency 10 × 40 queries) | 40/40, p50 0.93 s, p95 6.1 s, peak ~318 MB |
| Host, five concurrent DSH sessions | 5/5, 0.9–1.5 s per search, browser peak 109 MB |
| HTTP-only fallback (headless off) | 30/30 at 33 q/s, p50 235 ms |
| Engine bursts | Bing RSS ×20 and DuckDuckGo ×10 rapid: no throttling |

Engine behavior changes over time; the `bench/` scripts (`bench.py <http|chrome|ego>`, `aggregate.py`, `load.mjs`, `mem.mjs`, `creep.mjs`) reproduce every table.

## Limitations

- Slower than a paid API (0.2 s on Bing RSS; 1–4 s when a headless page or Google is needed; first headless query adds ~1 s of browser start-up).
- Each engine's bot checks apply. DuckDuckGo starts answering errors after a few hundred requests in a day with a `HeadlessChrome` UA; the breaker falls over to Bing.
- `browser: ego` shares a browser with your own sessions; the provider only opens and closes its own tabs.
- Search requests carry only `query` and `maxResults`; recency or domain filters are not supported by the seam.
- Lightpanda was evaluated and rejected: it refuses `Mozilla` user agents by policy, which every engine except Bing rejects.

## Layout

- `index.js` — plugin entry: Config schema, provider registration, effect disposal
- `lib/router.js` — routing strategies, transports, relevance + junk filtering, breaker, browser recycling
- `lib/engines.js` — engine registry (URL builders, HTTP parsers, in-page DOM extractors)
- `lib/cdp.js` — dependency-free Chrome DevTools Protocol client (native `WebSocket`), headless launch/attach, redirect resolution
- `bench/`, `test/` — benchmarks and standalone tests (`node test/standalone.mjs [strategy] [spawn|ego] [query…]`)
- `docs/` — measured ranking (`BENCH.md`) and the plugin detail page (`DETAIL.md`)

---

## 한국어 요약

**Plug and Play Search**는 DeepSeek Harness의 `web_search` 툴을 그대로 두고, 그 뒤의 검색 제공자만 크레딧 없이 돌아가게 하는 플러그인입니다. API 키·과금 없이 공개 검색 결과 페이지(Bing RSS·Bing·DuckDuckGo HTML·Ecosia·Yahoo, 선택으로 Google)를 크롤링하고, 실측 순위 순으로 라우팅하며, 엔진이 막히면 자동으로 다음 엔진으로 넘어갑니다.

- 설치: `plugin_manager install_bundle target=<이 저장소 경로>` — 번들 패치가 `web` 행의 `searchProvider`를 `headless-router`로 바꿉니다. 설정에서 언제든 다른 제공자로 되돌릴 수 있습니다.
- 기본 전략은 `merge`(상위 2개 엔진 융합, 품질 우선), `fallback`은 최속(Bing RSS ~0.2초).
- 메모리: `chrome-headless-shell` 자동 감지(일반 Chrome의 절반), 동시 페이지 상한, 무거운 엔진 사용 후 브라우저 재활용 — 호스트 실측 피크 109MB.
- 정크 방어: 제목/URL 토큰 매치 + 교차 쿼리 정크 탐지(Bing RSS의 '베트남 음식' 류 고정 정크 제거).
- 엔진별 실측 순위와 한계는 [`docs/BENCH.md`](docs/BENCH.md) 참고.

## License

MIT © 2026 Myungchul Park
