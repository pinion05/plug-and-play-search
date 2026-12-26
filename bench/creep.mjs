// Long-lived browser memory creep: one browser, N sequential SERP pages across engines.
// node creep.mjs <F0|F2> [pages]
import { HeadlessBrowser, DEFAULT_UA } from '../lib/cdp.js';
import { ENGINES, domExpression } from '../lib/engines.js';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
const [flagset = 'F0', pagesArg = '24'] = process.argv.slice(2);
const PAGES = Number(pagesArg);
const LEAN = ['--disable-gpu','--disable-software-rasterizer','--renderer-process-limit=1','--disable-site-isolation-trials','--disable-extensions','--disable-sync','--disable-default-apps','--disable-component-update','--disable-breakpad','--metrics-recording-only','--mute-audio','--disable-notifications','--disable-backgrounding-occluded-windows','--disable-renderer-backgrounding','--disable-features=Translate,MediaRouter,OptimizationHints,BackForwardCache,Prerender2,InterestFeedContentSuggestions,AudioServiceOutOfProcess,CalculateNativeWinOcclusion,PaintHolding','--blink-settings=imagesEnabled=false'];
const BLOCK = ['*.jpg','*.jpeg','*.png','*.gif','*.webp','*.avif','*.svg','*.ico','*.woff','*.woff2','*.ttf','*.otf','*.mp4','*.webm','*.mp3'];
const lean = flagset !== 'F0';
const browser = await HeadlessBrowser.launch({ chromePath: 'auto', userAgent: DEFAULT_UA, extraArgs: lean ? LEAN : [] });
const marker = browser.profileDir;
const rss = () => Number(execSync(`ps -eo rss,args | grep -F '${marker}' | grep -v grep | awk '{s+=$1} END {print int(s/1024)}'`).toString().trim() || 0);
const procs = () => execSync(`ps -eo args | grep -F '${marker}' | grep -v grep | grep -c -- '--type=renderer'`).toString().trim();
const engines = ['ddg_html', 'ecosia', 'yahoo', 'ddg_html'];
const qs = ['서울 날씨 내일','GLM-5.3 release date','DeepSeek Harness plugin','부산 날씨 모레','TypeScript 5.9','제주도 여행','Rust tokio','React 19'];
const samples = [];
for (let i = 0; i < PAGES; i++) {
  const engine = ENGINES[engines[i % engines.length]]; const spec = engine.transports.headless;
  const page = await browser.newPage({ userAgent: DEFAULT_UA, blockUrls: lean ? BLOCK : [] });
  try {
    await page.goto(engine.url(qs[i % qs.length]), { timeoutMs: 20000, waitSelector: spec.wait, waitForMs: 3500, settleMs: 200 });
    await page.evaluate(domExpression(spec.dom));
  } catch (e) { samples.push({ i, err: e.message.slice(0, 40) }); }
  await page.close();
  if ((i + 1) % 4 === 0) samples.push({ pages: i + 1, rssMB: rss(), renderers: procs() });
}
console.log(JSON.stringify({ flagset, samples }));
await browser.close();
