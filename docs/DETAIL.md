# Plug and Play Search (free web search)

## What it does
Turns the built-in `web_search` tool into a credit-free search: the provider crawls public search result pages (Bing RSS, Bing, DuckDuckGo HTML, Ecosia, Yahoo; Google through the ego-local browser when `browser: ego`) in a measured rank order, with a per-engine circuit breaker, and registers as `headless-router` on the web seam. No API key, no credits.

## How to use
1. Install the bundle; the patch repins `searchProvider` to `headless-router`, so `web_search` works as before.
2. Pick it or switch back any time in **Settings > Web search** (title: "Plug and Play Search").
3. Optional: set `strategy: fallback` for the fastest path (Bing RSS only, ~0.2 s), or `browser: ego` to put Google first through the running ego-local browser.

## Limits
- Slower than a paid API: ~0.2 s on Bing RSS, 2–4 s when a headless page is needed, ~4 s for Google in ego mode (first query adds ~1.5 s of Chrome start-up).
- Each engine's bot checks apply; an engine that trips is skipped for 10 minutes. Brave Search blocks this network entirely and is not routed by default.
- `browser: ego` shares the ego-local backing browser with your sessions; the provider only opens and closes its own tabs.
- Search requests carry only `query` and `maxResults`; recency or domain filters are not supported by the seam.
