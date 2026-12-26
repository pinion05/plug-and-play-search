import { Router } from '../lib/router.js';
import os from 'node:os';
import path from 'node:path';
const router = new Router({ engines: ['google'], strategy: 'fallback', browser: 'ego', chromePath: '/usr/bin/google-chrome', egoWrapper: path.join(os.homedir(), '.local/bin/ego-local'),
  logger: { info: (m) => console.error('[info]', m), debug: (m) => console.error('[dbg]', m), warn: (m) => console.error('[warn]', m) }, idleMs: 30000 });
for (const q of ['서울 날씨 내일', 'DeepSeek Harness dsh plugin']) {
  const t0 = Date.now();
  try { const r = await router.search(q, { maxResults: 8 }); console.log(`\n### ${q} (${Date.now() - t0}ms) ${r.content}`); for (const s of r.sources) console.log('  - ' + s.title.slice(0, 70) + ' | ' + s.url.slice(0, 90) + (s.snippet ? ' | ' + s.snippet.slice(0, 60) : '')); }
  catch (e) { console.log(`### ${q} FAILED: ${e.code} ${e.message}`); }
}
await router.dispose();
