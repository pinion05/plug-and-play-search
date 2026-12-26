/**
 * Search engine adapters.
 *
 * Every engine declares how to build its URL, which transports it supports and in
 * which order, and how to turn a response into results:
 *   - `http` parsers take the raw response text (Node side, regex/XML based; no DOM).
 *   - `dom` extractors run INSIDE the page (headless browser) and return a JSON string.
 * The router tries the transports of one engine in declaration order.
 * @module lib/engines
 */

/** Patterns that, together with zero results, mark a page as a bot-check interstitial. */
export const BLOCK_RE = /unusual traffic|captcha|are you a robot|not a robot|verify you are human|access denied|Too Many Requests|Request rate exceeded|unusual activity|Verifying your request|enable javascript|enablejs|Press & hold|security check|If this persists, please email us/i;

/** Tokens too generic to establish relevance between a query and a result. */
const STOP_TOKENS = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'what', 'how', 'why', 'when', 'best', 'top', 'new', 'latest', 'guide', 'review', 'list', 'about', 'into', 'your', 'are', 'not', 'test', '테스트', '관련', '정보', '검색', '결과']);

/** True for scripts written without spaces (Han, Hiragana, Katakana, Hangul). */
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/**
 * Split a query into relevance tokens: letter/number runs of 2+ characters that are
 * not generic words. Latin-only tokens need 3+ characters unless they carry a letter
 * outside a-z; pure digits (years, random numbers) are dropped because they match
 * too easily inside URLs.
 * @param query - the raw query.
 * @returns lowercase tokens; empty when nothing specific remains.
 */
export function queryTokens(query) {
	return String(query ?? '')
		.toLowerCase()
		.split(/[^\p{L}\p{N}.-]+/u)
		.map((token) => token.replace(/^[.-]+|[.-]+$/g, ''))
		.filter((token) => token.length >= 2 && !STOP_TOKENS.has(token))
		.filter((token) => !/^\d+$/.test(token))
		.filter((token) => /[^a-z]/.test(token) || token.length >= 3);
}

/**
 * Relevance variants of a token: the token itself plus, for space-less CJK scripts,
 * every 2-character slice, so "東京天気" still matches "東京の天気".
 */
function tokenVariants(token) {
	const variants = [token];
	if (CJK_RE.test(token) && token.length > 2) for (let i = 0; i + 2 <= token.length; i++) variants.push(token.slice(i, i + 2));
	return variants;
}

/**
 * Count how many distinct query tokens a result matches anywhere in its title, snippet,
 * or URL. Used by the router's junk detector to tell a real hit from a coincidental one.
 * @param query - the raw query.
 * @param item - one normalized result.
 * @returns the number of distinct matched tokens (0 when the query has no specific token).
 */
export function matchStrength(query, item) {
	const tokens = queryTokens(query);
	const haystack = `${item.title} ${item.snippet ?? ''} ${item.url}`.toLowerCase();
	return tokens.filter((token) => tokenVariants(token).some((variant) => haystack.includes(variant))).length;
}

/**
 * Drop results that are not relevant to the query. A result is relevant when its
 * title or URL contains a query token, or — only for multi-token queries — when
 * title, snippet, and URL together match at least two distinct tokens. Snippet-only
 * single-token hits are rejected: engines pad thin result sets with unrelated popular
 * pages whose text merely mentions the word (Bing RSS does this on low-match queries),
 * and a zero-match result set is returned EMPTY so the router tries the next engine.
 * Only a query with no specific token at all skips the filter.
 * @param query - the raw query.
 * @param results - one engine's normalized results.
 * @returns the filtered results (possibly empty).
 */
export function relevanceFilter(query, results) {
	if (results.length === 0) return results;
	const tokens = queryTokens(query);
	if (tokens.length === 0) return results;
	return results.filter((item) => {
		const strong = `${item.title} ${item.url}`.toLowerCase();
		if (tokens.some((token) => tokenVariants(token).some((variant) => strong.includes(variant)))) return true;
		return tokens.length >= 2 && matchStrength(query, item) >= 2;
	});
}

/** Collapse whitespace and trim. */
const clean = (text, max) => (text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** Resolve result hrefs: DDG `uddg`, Yahoo `RU=`, Google `/url?q=`, Bing `u=a1` base64, relative. */
const resolveHref = (href, base) => {
	if (!href) return null;
	let url;
	try {
		url = new URL(href, base);
	} catch {
		return null;
	}
	if (url.searchParams.has('uddg')) url = new URL(url.searchParams.get('uddg'));
	else if (/[/?]RU=([^/]+)/.test(url.href)) url = new URL(decodeURIComponent(/[/?]RU=([^/]+)/.exec(url.href)[1]));
	else if (url.pathname === '/url' && url.searchParams.has('q')) url = new URL(url.searchParams.get('q'));
	else if (url.hostname.endsWith('bing.com') && url.searchParams.has('u') && url.searchParams.get('u').startsWith('a1')) {
		try {
			const b64 = url.searchParams.get('u').slice(2).replace(/-/g, '+').replace(/_/g, '/');
			url = new URL(Buffer.from(b64, 'base64').toString('utf8'));
		} catch {
			// keep original
		}
	}
	if (!/^https?:$/.test(url.protocol)) return null;
	url.hash = '';
	return url.href;
};

/** In-page extractor; serialized with `(${extractDom})(${JSON.stringify(spec)})` via `domExpression`. */
function extractDom(spec) {
	const results = [];
	const seen = new Set();
	const resolve = (href) => {
		if (!href) return null;
		try {
			let url = new URL(href, location.href);
			if (url.searchParams.has('uddg')) url = new URL(url.searchParams.get('uddg'));
			else if (/[/?]RU=([^/]+)/.test(url.href)) url = new URL(decodeURIComponent(/[/?]RU=([^/]+)/.exec(url.href)[1]));
			else if (url.pathname === '/url' && url.searchParams.has('q')) url = new URL(url.searchParams.get('q'));
			if (!/^https?:$/.test(url.protocol)) return null;
			url.hash = '';
			return url.href;
		} catch {
			return null;
		}
	};
	const text = (el, max) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
	for (const item of document.querySelectorAll(spec.item)) {
		const linkEl = spec.link ? item.querySelector(spec.link) : item;
		if (!linkEl) continue;
		const url = resolve(linkEl.getAttribute('href'));
		if (!url || seen.has(url)) continue;
		const titleEl = spec.title ? (item.querySelector(spec.title) ?? linkEl) : linkEl;
		let snippetEl = spec.snippet ? item.querySelector(spec.snippet) : null;
		if (!snippetEl && spec.snippetFallback) snippetEl = item.querySelector(spec.snippetFallback);
		seen.add(url);
		results.push({ url, title: text(titleEl, 200), snippet: text(snippetEl, 400) });
	}
	return JSON.stringify({
		results,
		title: document.title,
		url: location.href,
		text: (document.body?.innerText ?? '').slice(0, 4000),
	});
}

/** Build the `Runtime.evaluate` expression for one engine's DOM extraction. */
export const domExpression = (spec) => `(${extractDom})(${JSON.stringify(spec)})`;

/** Strip Yahoo's "host https://host › path" breadcrumb prefix from a title. */
const stripBreadcrumb = (title) => {
	const match = /^.+?https?:\/\/\S+(?:\s+›\s+\S+)*\s+(.+)$/.exec(title);
	return match ? match[1] : title;
};

/** Parse a Bing RSS (`format=rss`) document. */
function parseBingRss(xml) {
	const decode = (s) => s?.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
	const results = [];
	for (const block of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
		const item = block[1];
		const get = (tag) => decode(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(item)?.[1]);
		const url = get('link');
		if (!url) continue;
		results.push({
			url,
			title: decode(get('title')) ?? '',
			snippet: clean(decode(get('description'))?.replace(/<[^>]+>/g, ''), 400),
			publishedAt: dateToIso(decode(get('pubDate'))),
		});
	}
	return results;
}

/** Parse Bing's HTML results (`li.b_algo`). */
function parseBingHtml(html) {
	const results = [];
	const strip = (s) => clean(s?.replace(/<[^>]+>/g, ' '), 400);
	for (const block of html.matchAll(/<li class="b_algo"[\s\S]*?(?=<li class="b_algo"|<\/ol>)/g)) {
		const chunk = block[0];
		const link = /<h2[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/m.exec(chunk);
		if (!link) continue;
		const url = resolveHref(link[1].replace(/&amp;/g, '&'), 'https://www.bing.com/');
		if (!url) continue;
		const snippet = /<p[^>]*>([\s\S]*?)<\/p>/.exec(chunk)?.[1];
		results.push({ url, title: strip(link[2]), snippet: strip(snippet) });
	}
	return results;
}

/** Convert an RFC-1123 date ("Sat, 26 Dec 2026 09:00:00 GMT") to ISO-8601, or undefined. */
function dateToIso(text) {
	if (!text) return undefined;
	const ms = Date.parse(text);
	return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

/** Browser-side DOM specs, shared by the HTTP-free headless transport. */
const DOM = {
	ddg: { item: 'div.result', link: 'a.result__a', title: 'a.result__a', snippet: 'a.result__snippet' },
	bing: { item: 'li.b_algo', link: 'h2 a', title: 'h2', snippet: '.b_caption p' },
	ecosia: { item: 'div.result__body, article.result', link: 'a.result__link, h2 a', title: 'h2', snippet: 'p.result__description, .result__description' },
	yahoo: { item: 'div.algo', link: '.compTitle a', title: '.compTitle a', snippet: '.compText p' },
	google: { item: 'div.kb0PBd', link: 'div.yuRUbf a[href]', title: 'h3', snippet: 'div.VwiC3b' },
	brave: { item: 'div.snippet', link: 'a.heading-serpresult', title: '.title', snippet: '.snippet-description' },
	yandex: { item: 'li.serp-item', link: 'a.Link', title: 'h2', snippet: '.OrganicTextContentSpan' },
};

/** Wait selectors used before extraction (headless). */
const WAIT = {
	ddg: 'div.result, .results_links, [data-testid="main-content"], main',
	bing: 'li.b_algo, #b_results',
	ecosia: 'div.result__body, article.result, main',
	yahoo: 'div.algo, #web',
	google: 'div.yuRUbf, #rso, #search',
	brave: 'div.snippet, [data-testid="serp"], main',
	yandex: 'li.serp-item, #search-result',
};

/**
 * The engine registry. Order inside `transports` is the try order for that engine.
 * `minMode` marks engines that only pass with a browser carrying a real user identity (`ego`).
 */
export const ENGINES = {
	bing_rss: {
		id: 'bing_rss',
		title: 'Bing (RSS)',
		language: 'en',
		url: (q) => `https://www.bing.com/search?q=${encodeURIComponent(q)}&format=rss&count=20`,
		transports: { http: { parse: parseBingRss }, headless: { raw: true, parse: parseBingRss } },
	},
	bing_html: {
		id: 'bing_html',
		title: 'Bing (web)',
		language: 'en',
		url: (q) => `https://www.bing.com/search?q=${encodeURIComponent(q)}&count=20`,
		transports: { http: { parse: parseBingHtml }, headless: { dom: DOM.bing, wait: WAIT.bing } },
	},
	ddg_html: {
		id: 'ddg_html',
		title: 'DuckDuckGo (HTML)',
		language: 'en',
		url: (q) => `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`,
		transports: { http: { parse: null }, headless: { dom: DOM.ddg, wait: WAIT.ddg } },
	},
	ecosia: {
		id: 'ecosia',
		title: 'Ecosia',
		language: 'en',
		url: (q) => `https://www.ecosia.org/search?q=${encodeURIComponent(q)}`,
		/** Heavy client-side app: ~700 MB renderer per page, so the browser is recycled after it runs. */
		heavy: true,
		transports: { headless: { dom: DOM.ecosia, wait: WAIT.ecosia } },
	},
	yahoo: {
		id: 'yahoo',
		title: 'Yahoo Search',
		language: 'en',
		url: (q) => `https://search.yahoo.com/search?p=${encodeURIComponent(q)}`,
		transports: { headless: { dom: DOM.yahoo, wait: WAIT.yahoo, cleanTitle: stripBreadcrumb }, http: { parse: null } },
	},
	yandex: {
		id: 'yandex',
		title: 'Yandex',
		language: 'en',
		url: (q) => `https://yandex.com/search/?text=${encodeURIComponent(q)}`,
		transports: { headless: { dom: DOM.yandex, wait: WAIT.yandex } },
	},
	google: {
		id: 'google',
		title: 'Google',
		language: 'en',
		url: (q) => `https://www.google.com/search?q=${encodeURIComponent(q)}&num=20`,
		transports: { headless: { dom: DOM.google, wait: WAIT.google, redirectLinks: '/goto?' } },
		minMode: 'ego',
	},
	brave_web: {
		id: 'brave_web',
		title: 'Brave Search (web)',
		language: 'en',
		url: (q) => `https://search.brave.com/search?q=${encodeURIComponent(q)}&source=web`,
		transports: { headless: { dom: DOM.brave, wait: WAIT.brave } },
		minMode: 'ego',
	},
};

/** Engines enabled by default in `spawn` mode (measured 2026-12-26, see docs/BENCH.md). */
export const DEFAULT_ENGINES_SPAWN = ['bing_rss', 'ddg_html', 'bing_html', 'ecosia', 'yahoo'];

/** Engines enabled by default when attached to the ego-local backing browser. */
export const DEFAULT_ENGINES_EGO = ['google', 'bing_rss', 'ddg_html', 'bing_html', 'ecosia', 'yahoo'];

/**
 * Post-process one engine's results: title cleanup, dedupe, trimming.
 * @returns the normalized result list.
 */
export function normalizeResults(engine, results) {
	const cleanTitle = engine.transports?.headless?.cleanTitle;
	const seen = new Set();
	const out = [];
	for (const item of results ?? []) {
		if (typeof item?.url !== 'string' || !/^https?:\/\//.test(item.url)) continue;
		let url;
		try {
			url = new URL(item.url);
		} catch {
			continue;
		}
		for (const key of [...url.searchParams.keys()]) if (/^(utm_|ref|source$|fbclid|gclid|mc_[ce]id$|_hsenc|_hsmi|msclkid|origin$)/i.test(key)) url.searchParams.delete(key);
		url.hash = '';
		const href = url.href.replace(/\/(?=$|\?)/, '');
		if (seen.has(href)) continue;
		seen.add(href);
		let title = clean(item.title, 200) || href;
		if (cleanTitle) title = clean(cleanTitle(title), 200) || href;
		out.push({
			url: href,
			title,
			snippet: clean(item.snippet, 400),
			...(item.publishedAt ? { publishedAt: item.publishedAt } : {}),
		});
	}
	return out;
}
