import z from '@deepseek-ai/schemastery';
import { WebError } from '@deepseek-ai/dsh-web';
import fs from 'node:fs';
import { homedir } from 'node:os';
import { Router, RouterError, resolveChromePath } from './lib/router.js';
import { ENGINES, DEFAULT_ENGINES_SPAWN, DEFAULT_ENGINES_EGO } from './lib/engines.js';
import { CdpError } from './lib/cdp.js';

/**
 * Free web search provider for the web capability seam (`ctx.web`).
 *
 * Registers the `headless-router` search provider: queries are served by crawling
 * public search result pages (Bing RSS / Bing web / DuckDuckGo HTML / Ecosia / Yahoo,
 * optionally Google through the ego-local backing browser) with a rank-ordered
 * fallback and a per-engine circuit breaker. No API key and no per-query credits.
 * Result mapping follows the seam's `WebSearchSource`; the seam owns `maxResults`.
 * @module plug-and-play-search
 */

/** Stable id this provider registers under (pin it with `searchProvider` on the `web` row). */
export const PROVIDER_ID = 'headless-router';

/** Default ego-local wrapper path. */
const DEFAULT_EGO_WRAPPER = '~/.local/bin/ego-local';

/** Expand a leading `~` to the user home. */
const expandHome = (p) => (typeof p === 'string' && p.startsWith('~') ? `${homedir()}${p.slice(1)}` : p);

/** True for a fetch/`AbortSignal` abort. */
const isAbort = (signal, error) => signal?.aborted === true || error?.code === 'ABORTED' || (error instanceof DOMException && error.name === 'AbortError');

/**
 * The routing search provider. Each search resolves its options once so one search
 * never mixes two config sections; failures map onto the seam's `WebError` vocabulary.
 */
class RouterSearchProvider {
	/**
	 * @param resolveOptions - thunk returning the options for the NEXT search.
	 * @param logger - optional `{ info, warn, debug, error }`.
	 */
	constructor(resolveOptions, logger) {
		this.resolveOptions = resolveOptions;
		this.logger = logger;
		this.router = undefined;
		this.routerKey = undefined;
	}

	id = PROVIDER_ID;

	title = 'Plug and Play Search (free web search)';

	description = {
		en: 'Searches by crawling public search result pages (Bing RSS, Bing, DuckDuckGo, Ecosia, Yahoo; Google via the ego-local browser when enabled) with rank-ordered fallback. No API key, no credits; slower than a paid API and subject to each engine\'s bot checks.',
		ko: '공개 검색 결과 페이지(Bing RSS·Bing·DuckDuckGo·Ecosia·Yahoo, 활성화 시 ego-local 브라우저로 Google)를 크롤링해 순위 폴백으로 검색합니다. API 키·크래딧이 없고, 유료 API보다 느리며 각 엔진의 봇 검사를 받습니다.',
	};

	/** Cheap local usability check; must not make network calls. */
	available() {
		const options = this.resolveOptions();
		return options.engines.length > 0 && (options.headlessMode === 'off' || options.browser === 'ego' || fs.existsSync(resolveChromePath(options.chromePath)));
	}

	/** No credential is needed, so the provider is always ready. */
	async ready() {
		return true;
	}

	/** Return the router for the current options, rebuilding it when the options that shape it changed. */
	routerFor(options) {
		const key = JSON.stringify([options.engines, options.strategy, options.mergeEngines, options.headlessMode, options.browser, options.chromePath, options.egoWrapper, options.userAgent, options.acceptLanguage, options.timeouts, options.cooldownMs, options.maxFailures, options.minResults, options.maxConcurrentPages, options.chromeArgs, options.blockResources, options.maxPagesPerBrowser]);
		if (this.router === undefined || this.routerKey !== key) {
			const previous = this.router;
			this.router = new Router({ ...options, ...options.timeouts, logger: this.logger, record: options.record });
			this.routerKey = key;
			if (previous) previous.dispose().catch(() => {});
		}
		return this.router;
	}

	/** Run one search; honor `signal` for cancellation. */
	async search(request, signal) {
		const options = this.resolveOptions();
		const router = this.routerFor(options);
		try {
			const result = await router.search(request.query, { maxResults: request.maxResults, signal });
			return { content: result.content, sources: result.sources, truncated: result.truncated };
		} catch (error) {
			if (isAbort(signal, error)) throw new WebError('Router search aborted', 'WEB_ABORTED', { cause: signal?.aborted === true ? signal.reason : error });
			if (error instanceof RouterError || error instanceof CdpError) {
				throw new WebError(`Web search router failed: ${error.message}`, 'WEB_PROVIDER_ERROR', { cause: error });
			}
			throw new WebError(`Web search router failed: ${String(error?.message ?? error)}`, 'WEB_PROVIDER_ERROR', { cause: error });
		}
	}

	/** Shut the browser down; called from the plugin's effect disposer. */
	async dispose() {
		if (this.router) await this.router.dispose().catch(() => {});
	}
}

/**
 * Cordis plugin name used by loader diagnostics.
 * @type {string}
 */
export const name = 'web-search-router';

/** The web seam this provider registers into. */
export const inject = ['web'];

export const Config = z.object({
	strategy: z.union(['fallback', 'merge']).default('merge').description('merge: query the top `mergeEngines` engines in parallel and fuse by reciprocal rank (best quality, ~2 s). fallback: try engines in rank order until one returns results (fastest, ~0.2 s on Bing RSS).'),
	engines: z.array(z.string()).default([]).description('Engine ids in routing order. Empty = measured default for the browser mode (spawn: bing_rss, ddg_html, bing_html, ecosia, yahoo; ego: google first). Known ids: ' + Object.keys(ENGINES).join(', ') + '.'),
	mergeEngines: z.number().step(1).min(1).max(4).default(2).description('Engines fused per batch in `merge` strategy.'),
	headlessMode: z.union(['auto', 'off']).default('auto').description('auto: plain HTTP first, headless Chrome when an engine needs it. off: HTTP-only engines.'),
	browser: z.union(['spawn', 'ego']).default('spawn').description('spawn: a dedicated headless Chrome this plugin starts and stops. ego: attach to the running ego-local backing browser (real identity; enables Google).'),
	chromePath: z.string().default('auto').description('Chrome binary for `spawn` mode; `auto` prefers ~/.local/opt/chrome-headless-shell (about half the RAM of full Chrome), then /usr/bin/google-chrome.'),
	chromeArgs: z.string().default('lean').description('`lean` (default): memory-saving flags that leave page behavior unchanged. `none`: off. Otherwise extra Chrome flags separated by spaces.'),
	blockResources: z.boolean().default(true).description('Never load images, fonts, media, or trackers in headless pages (result extraction needs none of them).'),
	maxPagesPerBrowser: z.number().step(5).min(5).max(1000).default(40).description('Pages after which the spawned browser is recycled so renderer memory does not creep (heavy engines such as Ecosia recycle it sooner).'),
	egoWrapper: z.string().default(DEFAULT_EGO_WRAPPER).description('Path of the `ego-local` wrapper queried with `--status` in `ego` mode.'),
	userAgent: z.string().default('').description('User-Agent override for `spawn` mode; empty keeps the default Chrome 145 desktop UA.'),
	acceptLanguage: z.string().default('en-US,en;q=0.9,ko;q=0.8').description('Accept-Language sent with every request.'),
	httpTimeoutMs: z.number().step(500).min(1000).max(60000).default(10000).description('Per-request budget for the HTTP transport.'),
	headlessTimeoutMs: z.number().step(500).min(2000).max(60000).default(15000).description('Navigation budget per headless page.'),
	launchTimeoutMs: z.number().step(500).min(2000).max(60000).default(15000).description('Budget for starting the headless Chrome.'),
	cooldownMs: z.number().step(1000).min(0).max(86400000).default(600000).description('How long an engine that failed `maxFailures` times in a row is skipped.'),
	maxFailures: z.number().step(1).min(1).max(10).default(2).description('Consecutive failures that trip an engine.'),
	idleMs: z.number().step(1000).min(0).max(3600000).default(120000).description('Idle time before the spawned headless Chrome is stopped (0 = never).'),
	maxConcurrentPages: z.number().step(1).min(1).max(16).default(6).description('Headless pages opened at once; further searches queue here (caps Chrome memory under bursty load).'),
	minResults: z.number().step(1).min(1).max(5).default(1).description('Results an engine must return to count as a success; below it the next engine is tried.'),
}).description('Headless-router web search configuration.');

/**
 * Project one resolved config section into the options the provider serves its
 * next search with: engine defaults per browser mode, validated ids, expanded paths.
 * @param ctx - plugin context supplying the logger and the current session.
 * @param config - the currently authoritative section.
 * @returns options for one search.
 */
function resolveOptions(ctx, config) {
	const logger = ctx.logger;
	const configured = Array.isArray(config.engines) ? config.engines : [];
	const known = configured.filter((id) => ENGINES[id] !== undefined);
	for (const id of configured) if (ENGINES[id] === undefined) logger?.warn?.(`[web-search-router] unknown engine id "${id}" ignored`);
	const engines = known.length > 0 ? known : config.browser === 'ego' ? DEFAULT_ENGINES_EGO : DEFAULT_ENGINES_SPAWN;
	return {
		engines,
		strategy: config.strategy,
		mergeEngines: config.mergeEngines,
		headlessMode: config.headlessMode,
		browser: config.browser,
		chromePath: config.chromePath,
		chromeArgs: config.chromeArgs,
		blockResources: config.blockResources,
		maxPagesPerBrowser: config.maxPagesPerBrowser,
		egoWrapper: expandHome(config.egoWrapper),
		userAgent: config.userAgent.trim(),
		acceptLanguage: config.acceptLanguage,
		timeouts: { httpTimeoutMs: config.httpTimeoutMs, headlessTimeoutMs: config.headlessTimeoutMs, launchTimeoutMs: config.launchTimeoutMs },
		cooldownMs: config.cooldownMs,
		maxFailures: config.maxFailures,
		idleMs: config.idleMs,
		maxConcurrentPages: config.maxConcurrentPages,
		minResults: config.minResults,
		record: (record) => {
			// Diagnostic-only record. It MUST be a plugin record (`ignorable: true`,
			// `plugin:`-prefixed type) — a plain session.append() of an unknown event
			// type makes the whole session log refuse to load (fail-closed reader).
			// Best-effort: never fail the search or the boot on a recording problem.
			try {
				const session = ctx.get('agents')?.currentInitiator()?.session;
				if (session === undefined) return;
				import('@deepseek-ai/dsh-session').then(({ appendPluginRecord }) => {
					appendPluginRecord(session, 'plugin:web/router-search-request', record);
				}).catch((error) => {
					logger?.warn?.('router search request not recorded: %s', String(error));
				});
			} catch {
				// recording is best-effort
			}
		},
	};
}

/** Register the routing search provider with `ctx.web`. */
export function apply(ctx, config) {
	const logger = ctx.logger;
	const provider = new RouterSearchProvider(() => resolveOptions(ctx, {
		engines: config.engines,
		strategy: config.strategy,
		mergeEngines: config.mergeEngines,
		headlessMode: config.headlessMode,
		browser: config.browser,
		chromePath: config.chromePath,
		chromeArgs: config.chromeArgs,
		blockResources: config.blockResources,
		maxPagesPerBrowser: config.maxPagesPerBrowser,
		egoWrapper: config.egoWrapper,
		userAgent: config.userAgent,
		acceptLanguage: config.acceptLanguage,
		httpTimeoutMs: config.httpTimeoutMs,
		headlessTimeoutMs: config.headlessTimeoutMs,
		launchTimeoutMs: config.launchTimeoutMs,
		cooldownMs: config.cooldownMs,
		maxFailures: config.maxFailures,
		idleMs: config.idleMs,
		maxConcurrentPages: config.maxConcurrentPages,
		minResults: config.minResults,
	}), logger);
	const disposeProvider = ctx.web.registerSearchProvider(provider);
	ctx.effect(() => () => {
		disposeProvider();
		provider.dispose().catch(() => {});
	}, 'web-search-router: provider + headless browser');
}
