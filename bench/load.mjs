// Load test for the router (standalone, same options as the deployed plugin).
// node bench/load.mjs [phase ...]   phases: base c5 c10 burst_rss burst_ddg
import { Router } from '../lib/router.js';
import { DEFAULT_ENGINES_SPAWN } from '../lib/engines.js';
import { execSync } from 'node:child_process';

const QUERIES = [
	'서울 날씨 내일', 'GLM-5.3 release date', 'DeepSeek Harness plugin', '부산 날씨 모레', 'TypeScript 5.9 features',
	'제주도 여행 코스', 'Rust async tokio tutorial', 'React 19 server components', 'Python 3.14 새로운 기능', 'LLM agent benchmark 2026',
	'넷플릭스 요금 인상', 'Apple M5 맥북 출시일', '리눅스 커널 6.18 변경점', '한파 대비 건강 수칙', 'quantum computing 2026 progress',
	'네이버 카페 인기 글', '의정부 맛집 추천', 'WebGPU 브라우저 지원', 'sqlite vec 확장', 'gpt-5 api pricing',
	'서울 지하철 2호선 지연', '스마트폰 배터리 수명 늘리는 법', 'homeassistant 2026 release', 'cloudflare workers ai', '딥시크 v4 벤치마크',
	'강릉 커피거리', 'git rebase 충돌 해결', 'docker compose vs kubernetes', '햄스트러스 사육 방법', '개인 블로그 SEO 팁',
];

const chromeRssMb = () => {
	try {
		const out = execSync("ps -eo rss,args | grep 'dsh-web-search-router-' | grep -v grep | awk '{s+=$1} END {print int(s/1024)}'").toString().trim();
		return Number(out || 0);
	} catch {
		return 0;
	}
};
const pct = (arr, p) => {
	if (arr.length === 0) return 0;
	const s = [...arr].sort((a, b) => a - b);
	return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};

async function runPhase(name, { concurrency, queries, engines = DEFAULT_ENGINES_SPAWN, strategy = 'merge', headlessMode = 'auto' }) {
	const logger = { info: () => {}, warn: (m) => console.log(`  [warn] ${m}`), debug: () => {}, error: (m) => console.log(`  [err] ${m}`) };
	const router = new Router({ engines, strategy, mergeEngines: 2, headlessMode, chromePath: 'auto', logger, idleMs: 60000 });
	let peak = 0;
	const sampler = setInterval(() => {
		peak = Math.max(peak, chromeRssMb());
	}, 400);
	const results = [];
	let index = 0;
	const t0 = Date.now();
	const worker = async () => {
		while (index < queries.length) {
			const q = queries[index++];
			const s = Date.now();
			try {
				const r = await router.search(q, { maxResults: 8 });
				results.push({ ok: r.sources.length > 0, lat: Date.now() - s, q, engine: r.meta.engineUsed, n: r.sources.length, tried: r.meta.tried });
			} catch (e) {
				results.push({ ok: false, lat: Date.now() - s, q, engine: null, n: 0, error: `${e.code}: ${e.message.slice(0, 120)}`, tried: [] });
			}
		}
	};
	await Promise.all(Array.from({ length: concurrency }, worker));
	const wall = Date.now() - t0;
	clearInterval(sampler);
	await router.dispose();
	await new Promise((r) => setTimeout(r, 1500));

	const ok = results.filter((r) => r.ok);
	const lats = ok.map((r) => r.lat);
	const perEngine = {};
	for (const r of results) for (const t of r.tried) {
		const e = (perEngine[t.engine] ??= { ok: 0, blocked: 0, empty: 0, error: 0, lat: [] });
		if (t.ok) {
			e.ok++;
			e.lat.push(t.latencyMs);
		} else if (t.reason === 'blocked') e.blocked++;
		else if (t.reason === 'empty') e.empty++;
		else e.error++;
	}
	const served = {};
	for (const r of ok) served[r.engine] = (served[r.engine] ?? 0) + 1;
	console.log(`\n## ${name}: ${results.length} queries, concurrency ${concurrency}, ${strategy} [${engines.join(',')}] — wall ${(wall / 1000).toFixed(1)}s, ${(results.length / (wall / 1000)).toFixed(2)} q/s`);
	console.log(`   success ${ok.length}/${results.length} (${((100 * ok.length) / results.length).toFixed(0)}%) | sources/query avg ${(ok.reduce((a, r) => a + r.n, 0) / Math.max(ok.length, 1)).toFixed(1)} | latency p50 ${pct(lats, 50)}ms p95 ${pct(lats, 95)}ms max ${Math.max(0, ...lats)}ms`);
	console.log(`   served by: ${JSON.stringify(served)}`);
	for (const [engine, e] of Object.entries(perEngine)) console.log(`   ${engine.padEnd(10)} ok=${e.ok} empty=${e.empty} blocked=${e.blocked} error=${e.error} lat p50=${pct(e.lat, 50)}ms`);
	const errs = results.filter((r) => r.error);
	if (errs.length) console.log(`   errors: ${[...new Set(errs.map((r) => r.error))].join(' | ').slice(0, 400)}`);
	const breaker = Object.fromEntries([...router.breaker.entries()].filter(([, v]) => v.failures > 0).map(([k, v]) => [k, { failures: v.failures, cooldown: v.cooldownUntil > Date.now(), lastError: v.lastError?.slice(0, 80) }]));
	if (Object.keys(breaker).length) console.log(`   breaker: ${JSON.stringify(breaker)}`);
	console.log(`   chrome peak RSS ${peak} MB | leftover procs ${execSync("ps -eo args | grep 'dsh-web-search-router-' | grep -v grep | wc -l").toString().trim()} | leftover dirs ${execSync("ls -d /tmp/dsh-web-search-router-* 2>/dev/null | wc -l").toString().trim()}`);
	return results;
}

const phases = process.argv.slice(2);
const want = (p) => phases.length === 0 || phases.includes(p);
const pick = (n, offset = 0) => Array.from({ length: n }, (_, i) => QUERIES[(i + offset) % QUERIES.length]);

if (want('base')) await runPhase('A baseline', { concurrency: 1, queries: pick(10) });
if (want('c5')) await runPhase('B concurrency 5', { concurrency: 5, queries: pick(20, 10) });
if (want('c10')) await runPhase('C concurrency 10', { concurrency: 10, queries: pick(40) });
if (want('burst_rss')) await runPhase('D burst bing_rss x20 rapid (throttle probe)', { concurrency: 1, queries: pick(20, 5), engines: ['bing_rss'], strategy: 'fallback' });
if (want('burst_ddg')) await runPhase('E burst ddg_html x10 rapid (throttle probe)', { concurrency: 1, queries: pick(10, 3), engines: ['ddg_html'], strategy: 'fallback' });
if (want('http_only')) await runPhase('F http-only c10 (headless off)', { concurrency: 10, queries: pick(30), strategy: 'merge', headlessMode: 'off' });
