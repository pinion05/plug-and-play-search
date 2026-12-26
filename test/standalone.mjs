// Standalone router test (no DSH): node test/standalone.mjs [strategy] [mode] [query...]
import { Router } from '../lib/router.js';
import { DEFAULT_ENGINES_SPAWN, DEFAULT_ENGINES_EGO } from '../lib/engines.js';
import os from 'node:os';
import path from 'node:path';

const [strategy = 'fallback', mode = 'spawn', ...queries] = process.argv.slice(2);
const q = queries.length ? queries : ['GLM-5.3 release date', '서울 날씨 내일', 'DeepSeek Harness dsh plugin'];
const logger = { info: (m) => console.error('[info]', m), warn: (m) => console.error('[warn]', m), debug: () => {}, error: (m) => console.error('[err]', m) };
const router = new Router({
	engines: mode === 'ego' ? DEFAULT_ENGINES_EGO : DEFAULT_ENGINES_SPAWN,
	strategy, mergeEngines: 2, headlessMode: 'auto', browser: mode,
	chromePath: '/usr/bin/google-chrome', egoWrapper: path.join(os.homedir(), '.local/bin/ego-local'),
	logger, idleMs: 30000,
	record: ({ data }) => console.error('[trace]', JSON.stringify(data.tried)),
});
console.error(`strategy=${strategy} mode=${mode} engines=${router.engines.map((e) => e.id).join(',')}`);
for (const query of q) {
	const t0 = Date.now();
	try {
		const r = await router.search(query, { maxResults: 8 });
		console.log(`\n### ${query}  (${Date.now() - t0}ms) content="${r.content}"`);
		for (const s of r.sources) console.log(`  - [${s.engine?.id ?? ''}] ${s.title.slice(0, 70)} | ${s.url.slice(0, 80)}${s.snippet ? ' | ' + s.snippet.slice(0, 60) : ''}`);
	} catch (e) {
		console.log(`\n### ${query} FAILED (${Date.now() - t0}ms): ${e.code} ${e.message}`);
	}
}
await router.dispose();
