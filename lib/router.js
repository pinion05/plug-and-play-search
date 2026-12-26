import { spawn } from 'node:child_process';
import { ENGINES, normalizeResults, domExpression, BLOCK_RE, relevanceFilter, queryTokens, matchStrength } from './engines.js';
import { HeadlessBrowser, CdpError, withTimeout, DEFAULT_UA, sleep } from './cdp.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Chrome binary candidates for `chromePath: auto`, lightest first. */
export const CHROME_CANDIDATES = [path.join(os.homedir(), '.local/opt/chrome-headless-shell/chrome-headless-shell'), '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];

/**
 * Flags that cut memory and startup without changing page behavior for text
 * extraction. `--no-zygote`/`--single-process` are deliberately absent: they
 * require disabling the sandbox.
 */
export const LEAN_CHROME_ARGS = [
	'--disable-gpu', '--disable-software-rasterizer', '--renderer-process-limit=1', '--disable-site-isolation-trials',
	'--disable-extensions', '--disable-sync', '--disable-default-apps', '--disable-component-update', '--disable-breakpad', '--metrics-recording-only',
	'--mute-audio', '--disable-notifications', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
	'--disable-features=Translate,MediaRouter,OptimizationHints,BackForwardCache,Prerender2,InterestFeedContentSuggestions,AudioServiceOutOfProcess,CalculateNativeWinOcclusion,PaintHolding',
	'--blink-settings=imagesEnabled=false',
];

/** URL patterns never needed for result extraction: images, fonts, media, trackers. */
export const BLOCKED_URLS = ['*.jpg', '*.jpeg', '*.png', '*.gif', '*.webp', '*.avif', '*.svg', '*.ico', '*.woff', '*.woff2', '*.ttf', '*.otf', '*.mp4', '*.webm', '*.mp3', '*google-analytics*', '*googletagmanager*', '*doubleclick*', '*facebook.net*', '*scorecardresearch.com*', '*criteo.com*', '*ads.yahoo.com*', '*bing.com/bfd*', '*ecosia.org/ads*'];

/** Resolve `auto` to the first existing Chrome binary; a literal path is returned as is. */
export function resolveChromePath(chromePath) {
	if (chromePath !== 'auto') return chromePath;
	return CHROME_CANDIDATES.find((candidate) => candidate && fs.existsSync(candidate)) ?? CHROME_CANDIDATES[1];
}

/**
 * Search router: ordered engine fallback with a per-engine circuit breaker,
 * two transports per engine (plain HTTP, then headless Chrome), and an optional
 * rank-fusion merge of the top engines.
 * @module lib/router
 */

/** Error with a stable code; the plugin maps it onto `WebError`. */
export class RouterError extends Error {
	constructor(message, code, options) {
		super(message, options);
		this.name = 'RouterError';
		this.code = code;
	}
}

/** Read the ego-local backing browser's browser WebSocket URL from `ego-local --status`. */
export async function egoStatus(wrapperPath, timeoutMs = 8000) {
	if (!wrapperPath) return undefined;
	const status = await new Promise((resolve) => {
		let out = '';
		let settled = false;
		const done = (value) => {
			if (!settled) {
				settled = true;
				resolve(value);
			}
		};
		try {
			const child = spawn(wrapperPath, ['--status'], { stdio: ['ignore', 'pipe', 'ignore'] });
			const timer = setTimeout(() => {
				child.kill('SIGKILL');
				done(undefined);
			}, timeoutMs);
			child.stdout.on('data', (chunk) => {
				out += chunk.toString();
			});
			child.on('error', () => {
				clearTimeout(timer);
				done(undefined);
			});
			child.on('exit', () => {
				clearTimeout(timer);
				done(out);
			});
		} catch {
			done(undefined);
		}
	});
	if (!status) return undefined;
	try {
		const parsed = JSON.parse(status);
		return parsed.running && typeof parsed.wsUrl === 'string' ? parsed.wsUrl : undefined;
	} catch {
		return undefined;
	}
}

/** Reciprocal-rank fusion over ranked lists; `k` dampens top ranks. */
export function reciprocalRankFusion(lists, k = 60) {
	const scores = new Map();
	const byUrl = new Map();
	for (const list of lists) {
		list.forEach((item, rank) => {
			const score = 1 / (k + rank + 1);
			scores.set(item.url, (scores.get(item.url) ?? 0) + score);
			if (!byUrl.has(item.url)) byUrl.set(item.url, { ...item, engines: [] });
			byUrl.get(item.url).engines.push(item.engine);
		});
	}
	return [...scores.entries()]
		.sort((a, b) => b[1] - a[1])
		.map(([url]) => ({ ...byUrl.get(url), score: Number(scores.get(url).toFixed(5)) }));
}

/** True when `text` carries a bot-check interstitial signature. */
export const looksBlocked = (text) => BLOCK_RE.test(text ?? '');

export class Router {
	/**
	 * @param options - resolved router options (every field already defaulted).
	 * @param options.engines - ordered engine ids to route through.
	 * @param options.strategy - `fallback` (first engine with results wins) or `merge` (rank-fuse the top engines).
	 * @param options.mergeEngines - number of engines fused per batch in `merge` strategy.
	 * @param options.minResults - results an engine must return to count as a success.
	 * @param options.headlessMode - `auto` (HTTP first, headless when needed) or `off`.
	 * @param options.browser - `spawn` (own headless Chrome) or `ego` (attach to the ego-local backing browser).
	 * @param options.chromePath - Chrome binary for `spawn`.
	 * @param options.egoWrapper - path of the `ego-local` wrapper for `ego`.
	 * @param options.userAgent - UA override in `spawn` mode; empty keeps Chrome's default.
	 * @param options.httpTimeoutMs / headlessTimeoutMs / launchTimeoutMs - per-step budgets.
	 * @param options.cooldownMs - how long a tripped engine is skipped.
	 * @param options.maxFailures - consecutive failures that trip an engine.
	 * @param options.idleMs - headless browser shuts down after this much idle time.
	 * @param options.logger - optional `{ info, warn, debug, error }`.
	 * @param options.record - optional `({ event, data }) => void` diagnostic hook.
	 */
	constructor(options) {
		this.options = { httpTimeoutMs: 10000, headlessTimeoutMs: 15000, launchTimeoutMs: 15000, cooldownMs: 600000, maxFailures: 2, idleMs: 120000, minResults: 1, mergeEngines: 2, maxConcurrentPages: 6, maxPagesPerBrowser: 40, blockResources: true, chromeArgs: 'lean', ...options };
		this.pagesOpened = 0;
		this.recycleRequested = false;
		/** Per engine: recent { tokens, urls, time } result sets for the cross-query junk detector. */
		this.junkMemory = new Map();
		this.pageSlots = Promise.resolve();
		this.activePages = 0;
		this.breaker = new Map(); // engineId -> { failures, cooldownUntil, lastError }
		this.headlessDownUntil = 0;
		this.browser = undefined;
		this.browserPromise = undefined;
		this.idleTimer = undefined;
		this.disposed = false;
	}

	/** Engine objects in configured order, dropping unknown ids. */
	get engines() {
		return this.options.engines.map((id) => ENGINES[id]).filter((engine) => engine !== undefined && (this.options.browser === 'ego' || engine.minMode === undefined));
	}

	/** Cheap, local, network-free usability check for the seam. */
	available() {
		return this.engines.length > 0;
	}

	state(engineId) {
		let entry = this.breaker.get(engineId);
		if (entry === undefined) {
			entry = { failures: 0, cooldownUntil: 0, lastError: undefined };
			this.breaker.set(engineId, entry);
		}
		return entry;
	}

	/**
	 * Engines that have at least one transport the current mode can run: an HTTP
	 * parser, or headless when it is not switched off. Engines without one are
	 * configuration-unreachable, so they are neither tried nor counted as failures.
	 */
	get runnableEngines() {
		const headlessOff = this.options.headlessMode === 'off';
		return this.engines.filter((engine) => (headlessOff ? typeof engine.transports?.http?.parse === 'function' : Object.keys(engine.transports ?? {}).length > 0));
	}

	/** Engines not in cooldown; when every engine is cooling, all are retried (half-open). */
	candidates() {
		const now = Date.now();
		const ready = this.runnableEngines.filter((engine) => this.state(engine.id).cooldownUntil <= now);
		return ready.length > 0 ? ready : this.runnableEngines;
	}

	markSuccess(engine) {
		const entry = this.state(engine.id);
		entry.failures = 0;
		entry.cooldownUntil = 0;
		entry.lastError = undefined;
	}

	/**
	 * Count one failure. Blocks and errors trip the breaker after `maxFailures`; an
	 * empty answer (often just a thin query) needs three times as many, so one or two
	 * odd queries do not sideline a healthy engine.
	 */
	markFailure(engine, reason, kind = 'error') {
		const entry = this.state(engine.id);
		entry.failures += 1;
		entry.empties = (entry.empties ?? 0) + (kind === 'empty' ? 1 : 0);
		entry.lastError = reason;
		const limit = kind === 'empty' ? this.options.maxFailures * 3 : this.options.maxFailures;
		if (entry.failures >= limit) {
			entry.cooldownUntil = Date.now() + this.options.cooldownMs;
			this.options.logger?.warn?.(`[web-search-router] engine ${engine.id} cooling down for ${this.options.cooldownMs} ms after ${entry.failures} ${kind === 'empty' ? 'empty answers' : 'failures'}: ${reason}`);
		}
	}

	/** Run one search through the routing strategy. */
	async search(query, { maxResults = 10, signal } = {}) {
		const started = Date.now();
		const tried = [];
		const attempt = async (engine) => {
			const t0 = Date.now();
			try {
				const outcome = await this.runEngine(engine, query, signal, maxResults);
				const latencyMs = Date.now() - t0;
				if (outcome.blocked) {
					this.markFailure(engine, `blocked on ${outcome.transport}`);
					tried.push({ engine: engine.id, transport: outcome.transport, ok: false, latencyMs, reason: 'blocked' });
					return undefined;
				}
				if (outcome.results.length < this.options.minResults) {
					this.markFailure(engine, `no results on ${outcome.transport}`, 'empty');
					tried.push({ engine: engine.id, transport: outcome.transport, ok: false, latencyMs, reason: 'empty' });
					return { ...outcome, empty: true };
				}
				this.markSuccess(engine);
				tried.push({ engine: engine.id, transport: outcome.transport, ok: true, latencyMs, count: outcome.results.length });
				return outcome;
			} catch (error) {
				if (signal?.aborted) throw error;
				const latencyMs = Date.now() - t0;
				const reason = error instanceof CdpError || error instanceof RouterError ? `${error.code}: ${error.message}` : String(error?.message ?? error);
				if (error.code === 'LAUNCH' || error.code === 'CONNECT') this.headlessDownUntil = Date.now() + this.options.cooldownMs;
				this.markFailure(engine, reason);
				this.options.logger?.debug?.(`[web-search-router] engine ${engine.id} failed: ${reason}`);
				tried.push({ engine: engine.id, transport: error.transport ?? '?', ok: false, latencyMs, reason: reason.slice(0, 160) });
				return undefined;
			}
		};

		let sources = [];
		let engineUsed;
		if (this.options.strategy === 'merge') {
			const candidates = this.candidates();
			for (let i = 0; i < candidates.length && sources.length === 0; i += this.options.mergeEngines) {
				const batch = candidates.slice(i, i + this.options.mergeEngines);
				const outcomes = await Promise.all(batch.map(attempt));
				const ok = outcomes.filter((outcome) => outcome !== undefined && !outcome.empty);
				if (ok.length > 0) {
					sources = reciprocalRankFusion(ok.map((outcome) => outcome.results.map((item) => ({ ...item, engine: outcome.engine.id }))));
					engineUsed = ok.map((outcome) => outcome.engine.id).join('+');
				}
			}
		} else {
			for (const engine of this.candidates()) {
				const outcome = await attempt(engine);
				if (outcome && !outcome.empty) {
					sources = outcome.results.map((item) => ({ ...item, engine }));
					engineUsed = engine.id;
					break;
				}
			}
		}

		const latencyMs = Date.now() - started;
		this.options.record?.({ event: 'search', data: { query, strategy: this.options.strategy, engineUsed, latencyMs, tried } });
		const trace = tried.map((item) => `${item.engine}/${item.transport}:${item.ok ? `${item.count}ok` : item.reason}${item.latencyMs}ms`).join(' → ');
		if (sources.length === 0) {
			const emptyOnly = tried.length > 0 && tried.every((item) => !item.ok && item.reason === 'empty');
			if (emptyOnly) return { sources: [], truncated: false, content: `[router] no engine returned results for this query (${trace})`, meta: { engineUsed: undefined, latencyMs, tried } };
			throw new RouterError(`every engine failed: ${trace}`, 'ALL_ENGINES_FAILED');
		}
		const truncated = sources.length > maxResults;
		const page = truncated ? sources.slice(0, maxResults) : sources;
		return {
			sources: page.map(({ engine, score, engines, ...item }) => item),
			truncated,
			content: `[router] engine=${engineUsed} ${latencyMs}ms${tried.length > (this.options.strategy === 'merge' ? this.options.mergeEngines : 1) ? ` (trace: ${trace})` : ''}`,
			meta: { engineUsed, latencyMs, tried, total: sources.length },
		};
	}

	/** Try one engine's transports in order; the first non-blocked outcome with results wins. */
	async runEngine(engine, query, signal, limit) {
		const url = engine.url(query);
		let last;
		for (const transport of Object.keys(engine.transports)) {
			if (transport === 'headless' && (this.options.headlessMode === 'off' || this.headlessDownUntil > Date.now())) continue;
			try {
				const outcome = transport === 'http' ? await this.runHttp(engine, query, url, signal) : await this.runHeadless(engine, query, url, signal, limit);
				last = { ...outcome, transport, engine, results: this.filterJunk(engine, query, outcome.results) };
				if (!outcome.blocked && outcome.results.length >= this.options.minResults) return last;
				if (outcome.blocked) last.blocked = true;
			} catch (error) {
				error.transport = transport;
				if (signal?.aborted) throw error;
				if (transport === 'headless' && (error.code === 'LAUNCH' || error.code === 'CONNECT')) throw error;
				last = { results: [], blocked: false, transport, engine, error };
			}
		}
		if (last?.error) throw last.error;
		return last ?? { results: [], blocked: false, transport: '?', engine };
	}

	/**
	 * Cross-query junk detector. Engines pad thin result sets with a stable list of
	 * unrelated popular pages (Bing RSS returns the same "Vietnamese food" set for
	 * unrelated queries). A URL that already appeared for a query sharing no token
	 * with the current one is dropped unless the current query matches it on at least
	 * two tokens. Remembers the last 40 result sets per engine for six hours.
	 * @returns the results without recurring junk.
	 */
	filterJunk(engine, query, results) {
		if (results.length === 0) return results;
		const tokens = new Set(queryTokens(query));
		const now = Date.now();
		const memory = (this.junkMemory.get(engine.id) ?? []).filter((entry) => now - entry.time < 6 * 3600 * 1000);
		const recurring = new Set();
		if (tokens.size > 0) {
			for (const entry of memory) {
				if ([...tokens].some((token) => entry.tokens.has(token))) continue;
				for (const item of results) if (entry.urls.has(item.url)) recurring.add(item.url);
			}
		}
		const kept = recurring.size === 0 ? results : results.filter((item) => !recurring.has(item.url) || matchStrength(query, item) >= 2);
		if (recurring.size > 0) this.options.logger?.debug?.(`[web-search-router] dropped ${results.length - kept.length} recurring junk results from ${engine.id}`);
		memory.push({ tokens, urls: new Set(results.map((item) => item.url)), time: now });
		this.junkMemory.set(engine.id, memory.slice(-40));
		return kept;
	}

	/** Plain HTTP transport: one GET with browser-like headers and a Node-side parser. */
	async runHttp(engine, query, url, signal) {
		const spec = engine.transports.http;
		if (typeof spec?.parse !== 'function') throw new RouterError(`no http parser for ${engine.id}`, 'NO_TRANSPORT');
		const response = await withTimeout(
			fetch(url, {
				headers: {
					'user-agent': this.options.userAgent || undefined,
					'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
					'accept-language': this.options.acceptLanguage ?? 'en-US,en;q=0.9,ko;q=0.8',
				},
				redirect: 'follow',
				...signal !== undefined ? { signal } : {},
			}),
			this.options.httpTimeoutMs,
			`HTTP ${engine.id}`,
			signal,
		);
		if (!response.ok) throw new RouterError(`HTTP ${response.status} from ${new URL(url).hostname}`, 'HTTP_STATUS');
		const text = await withTimeout(response.text(), this.options.httpTimeoutMs, `HTTP body ${engine.id}`, signal);
		const results = relevanceFilter(query, normalizeResults(engine, spec.parse(text)));
		return { results, blocked: results.length === 0 && looksBlocked(text.slice(0, 60000)) };
	}

	/** Headless transport: navigate in a fresh page, extract inside the DOM, parse in Node. */
	async runHeadless(engine, query, url, signal, limit) {
		const spec = engine.transports.headless;
		if (spec === undefined) throw new RouterError(`no headless extractor for ${engine.id}`, 'NO_TRANSPORT');
		const browser = await this.getBrowser(signal);
		if (engine.heavy) this.recycleRequested = true;
		const result = await this.withPageSlot(() => browser.withPage(
			async (page) => {
				await page.goto(url, { timeoutMs: this.options.headlessTimeoutMs, waitSelector: spec.wait, waitForMs: 3500, settleMs: 300, signal });
				if (spec.raw) {
					const raw = await page.evaluate('document.getElementById("line1")?.textContent ?? document.documentElement?.textContent ?? ""');
					return { results: spec.parse(raw), text: raw.slice(0, 4000), title: await page.evaluate('document.title') };
				}
				const value = await page.evaluate(domExpression(spec.dom));
				return JSON.parse(value);
			},
			// The page-level UA override is required in spawn mode: chrome-headless-shell ignores the
			// `--user-agent` launch switch for pages and would report a `HeadlessChrome/…` UA.
			this.options.browser === 'ego' ? {} : { userAgent: this.options.userAgent || DEFAULT_UA, acceptLanguage: this.options.acceptLanguage, blockUrls: this.options.blockResources ? BLOCKED_URLS : [] },
			signal,
		), signal);
		this.scheduleIdle();
		let results = relevanceFilter(query, normalizeResults(engine, result.results));
		if (spec.redirectLinks && results.some((item) => item.url.includes(spec.redirectLinks))) {
			results = await this.resolveRedirectLinks(browser, results, spec.redirectLinks, signal, Math.max(limit ?? 10, 10));
		}
		return { results, blocked: results.length === 0 && looksBlocked(`${result.title}\n${result.text}`) };
	}

	/**
	 * Replace redirector links (Google's opaque `/goto?url=…`) with their final targets by
	 * observing each navigation's redirect in a fresh scratch page, one link at a time
	 * (sequential navigation proved reliable where parallel tabs in the ego browser dropped
	 * connections); unresolved links are dropped so every source cites a real URL.
	 * Only the first `limit` links are resolved.
	 */
	async resolveRedirectLinks(browser, results, marker, signal, limit = 10) {
		const queue = results.filter((item) => item.url.includes(marker)).slice(0, limit);
		const resolved = new Map();
		for (const item of queue) {
			if (signal?.aborted) break;
			const finalUrl = await browser.withPage((page) => page.resolveRedirect(item.url, { timeoutMs: 5000, signal }), {}, signal).catch(() => undefined);
			if (finalUrl) resolved.set(item.url, finalUrl);
			else this.options.logger?.debug?.(`[web-search-router] unresolved redirect: ${item.url.slice(0, 80)}`);
		}
		this.options.logger?.debug?.(`[web-search-router] resolved ${resolved.size}/${queue.length} redirect links`);
		const out = [];
		const seen = new Set();
		for (const item of results) {
			const url = item.url.includes(marker) ? resolved.get(item.url) : item.url;
			if (!url || seen.has(url)) continue;
			seen.add(url);
			out.push({ ...item, url });
		}
		return out;
	}

	/** The shared browser: spawned on first use, or attached to ego-local once. */
	async getBrowser(signal) {
		if (this.browser) return this.browser;
		if (!this.browserPromise) {
			this.browserPromise = (async () => {
				let browser;
				if (this.options.browser === 'ego') {
					const wsUrl = await egoStatus(this.options.egoWrapper);
					if (!wsUrl) throw new RouterError('ego-local backing browser is not running (ego-local --status)', 'CONNECT');
					browser = await HeadlessBrowser.attach({ browserWsUrl: wsUrl, logger: this.options.logger });
				} else {
					browser = await HeadlessBrowser.launch({
						chromePath: resolveChromePath(this.options.chromePath),
						userAgent: this.options.userAgent || DEFAULT_UA,
						extraArgs: this.options.chromeArgs === 'none' ? [] : this.options.chromeArgs === 'lean' ? LEAN_CHROME_ARGS : String(this.options.chromeArgs).split(/\s+/).filter(Boolean),
						timeoutMs: this.options.launchTimeoutMs,
						logger: this.options.logger,
					});
					this.pagesOpened = 0;
					this.recycleRequested = false;
				}
				if (this.disposed) {
					await browser.close();
					throw new RouterError('router disposed during launch', 'CLOSED');
				}
				this.browser = browser;
				this.options.logger?.info?.(`[web-search-router] headless browser ready (${this.options.browser}) at ${browser.httpBase}`);
				return browser;
			})().finally(() => {
				this.browserPromise = undefined;
			});
		}
		return withTimeout(this.browserPromise, this.options.launchTimeoutMs + 2000, 'headless launch', signal);
	}

	/** Restart the shared browser after a connection-level failure. */
	async resetBrowser() {
		const browser = this.browser;
		this.browser = undefined;
		if (browser) await browser.close().catch(() => {});
	}

	/**
	 * Bound concurrent headless pages (`maxConcurrentPages`): excess searches queue
	 * instead of opening more tabs, which caps Chrome memory under bursty load.
	 */
	async withPageSlot(task, signal) {
		const release = () => {
			this.activePages -= 1;
		};
		while (this.activePages >= this.options.maxConcurrentPages) {
			if (signal?.aborted) throw new RouterError('aborted while waiting for a headless page slot', 'ABORTED');
			await sleep(50, signal);
		}
		this.activePages += 1;
		this.pagesOpened += 1;
		try {
			return await task();
		} finally {
			release();
			// Recycle a long-lived browser so renderer memory never creeps: after a heavy
			// engine ran, or after `maxPagesPerBrowser` pages, once no page is open.
			if (this.activePages === 0 && this.browser && (this.recycleRequested || this.pagesOpened >= this.options.maxPagesPerBrowser)) {
				this.recycleRequested = false;
				this.resetBrowser().catch(() => {});
			}
		}
	}

	scheduleIdle() {
		clearTimeout(this.idleTimer);
		this.idleTimer = setTimeout(() => {
			this.resetBrowser().catch(() => {});
		}, this.options.idleMs);
		this.idleTimer.unref?.();
	}

	/** Shut the browser down and stop timers; called from the plugin's effect disposer. */
	async dispose() {
		this.disposed = true;
		clearTimeout(this.idleTimer);
		await this.resetBrowser();
	}
}

