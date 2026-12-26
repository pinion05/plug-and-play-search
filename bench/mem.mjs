// Memory/compatibility harness for headless browser backends.
// node bench/mem.mjs <backend> [flagset]   backends: chrome shell lightpanda ; flagsets: F0 F1 F2 F3
import { HeadlessBrowser, Page, CdpConnection, DEFAULT_UA } from '../lib/cdp.js';
import { ENGINES, domExpression } from '../lib/engines.js';
import { execSync, spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';

const [backend = 'chrome', flagset = 'F1', concurrencyArg = '6'] = process.argv.slice(2);
const CONC = Number(concurrencyArg);
const SHELL = `${os.homedir()}/.cache/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-linux64/chrome-headless-shell`;
const LIGHTPANDA = `${os.homedir()}/.local/opt/lightpanda/lightpanda`;
const QUERIES = ['서울 날씨 내일', 'GLM-5.3 release date', 'DeepSeek Harness plugin', '부산 날씨 모레', 'Rust async tokio tutorial', 'React 19 server components'];

const BASE = ['--disable-blink-features=AutomationControlled', '--no-first-run', '--no-default-browser-check', '--disable-dev-shm-usage', '--window-size=1366,900'];
const LEAN = [
	'--disable-gpu', '--disable-software-rasterizer', '--renderer-process-limit=1', '--disable-site-isolation-trials',
	'--disable-extensions', '--disable-sync', '--disable-default-apps', '--disable-component-update', '--disable-breakpad', '--metrics-recording-only',
	'--mute-audio', '--disable-notifications', '--disable-background-networking', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
	'--disable-features=Translate,MediaRouter,OptimizationHints,BackForwardCache,Prerender2,InterestFeedContentSuggestions,AudioServiceOutOfProcess,CalculateNativeWinOcclusion,PaintHolding,LazyFrameLoading',
	'--blink-settings=imagesEnabled=false',
];
const FLAGSETS = {
	F0: [...BASE],
	F1: [...BASE, ...LEAN],
	F2: [...BASE, ...LEAN],
	F3: [...BASE, ...LEAN, '--single-process'],
};
const BLOCK = flagset === 'F2' ? ['*.jpg', '*.jpeg', '*.png', '*.gif', '*.webp', '*.avif', '*.svg', '*.ico', '*.woff', '*.woff2', '*.ttf', '*.otf', '*.mp4', '*.webm', '*.mp3', '*google-analytics*', '*googletagmanager*', '*doubleclick*', '*facebook.net*', '*schema.org*'] : [];

let marker = '';
const rssMb = () => {
	try {
		return Number(execSync(`ps -eo rss,args | grep -F '${marker}' | grep -v grep | awk '{s+=$1} END {print int(s/1024)}'`).toString().trim() || 0);
	} catch {
		return 0;
	}
};
const freePort = () => new Promise((resolve) => {
	const s = net.createServer();
	s.listen(0, '127.0.0.1', () => {
		const { port } = s.address();
		s.close(() => resolve(port));
	});
});

async function launch() {
	if (backend === 'lightpanda') {
		const port = await freePort();
		const child = spawn(LIGHTPANDA, ['serve', '--host', '127.0.0.1', '--port', String(port)], { stdio: ['ignore', 'pipe', 'pipe'] });
		marker = `lightpanda serve --host 127.0.0.1 --port ${port}`;
		for (let i = 0; i < 50; i++) {
			try {
				const r = await fetch(`http://127.0.0.1:${port}/json/version`);
				if (r.ok) {
					const v = await r.json();
					return { browser: await HeadlessBrowser.attach({ browserWsUrl: v.webSocketDebuggerUrl }), cleanup: async () => { child.kill('SIGTERM'); } };
				}
			} catch {}
			await new Promise((r) => setTimeout(r, 100));
		}
		throw new Error('lightpanda did not start');
	}
	marker = `dsh-mem-${backend}-${flagset}`;
	const dir = `/tmp/${marker}`;
	fs.rmSync(dir, { recursive: true, force: true });
	const browser = await HeadlessBrowser.launch({
		chromePath: backend === 'shell' ? SHELL : '/usr/bin/google-chrome',
		userAgent: DEFAULT_UA,
		extraArgs: [...(backend === 'shell' ? ['--headless'] : []), ...FLAGSETS[flagset], `--user-data-dir=${dir}`].filter((a, i, arr) => !(a.startsWith('--user-data-dir') && arr.indexOf(a) !== i)),
	});
	// launch() already adds its own --user-data-dir; make the marker match the real one
	marker = browser.profileDir ?? marker;
	return { browser, cleanup: async () => {} };
}

async function searchOnce(browser, q) {
	const engine = ENGINES.ddg_html;
	const spec = engine.transports.headless;
	const t0 = Date.now();
	const page = await browser.newPage({ userAgent: backend === 'lightpanda' ? undefined : DEFAULT_UA, blockUrls: BLOCK });
	try {
		await page.goto(engine.url(q), { timeoutMs: 20000, waitSelector: spec.wait, waitForMs: 4000, settleMs: 200 });
		const value = await page.evaluate(domExpression(spec.dom));
		const r = JSON.parse(value);
		return { n: r.results?.length ?? 0, lat: Date.now() - t0, title: r.title, text: (r.text ?? '').slice(0, 80) };
	} finally {
		await page.close();
	}
}

const { browser, cleanup } = await launch();
await new Promise((r) => setTimeout(r, 500));
const base = rssMb();
const first = await searchOnce(browser, QUERIES[0]);
await new Promise((r) => setTimeout(r, 300));
const steady1 = rssMb();
const results = [];
let peak = 0;
const sampler = setInterval(() => {
	peak = Math.max(peak, rssMb());
}, 200);
let i = 1;
const worker = async () => {
	while (i < QUERIES.length + CONC - 1) {
		const q = QUERIES[i++ % QUERIES.length];
		try {
			results.push(await searchOnce(browser, q));
		} catch (e) {
			results.push({ n: 0, error: String(e.message).slice(0, 80) });
		}
	}
};
await Promise.all(Array.from({ length: CONC }, worker));
const peak6 = peak;
clearInterval(sampler);
await new Promise((r) => setTimeout(r, 800));
const afterClose = rssMb();
await browser.close();
await cleanup();
console.log(JSON.stringify({
	backend, flagset, block: BLOCK.length > 0, baseRSS: base, steady1RSS: steady1, peak6RSS: peak6, afterCloseRSS: afterClose,
	first, ok: results.filter((r) => r.n > 0).length, total: results.length, latP50: results.map((r) => r.lat ?? 0).sort((a, b) => a - b)[Math.floor(results.length / 2)],
	errors: [...new Set(results.filter((r) => r.error).map((r) => r.error))].slice(0, 3), sample: results[0]?.title,
}));
process.exit(0);
