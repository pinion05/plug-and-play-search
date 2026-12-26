import sys, json, time, subprocess, tempfile, shutil, os, urllib.parse, re
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from engines import ENGINES, UA
from parse import parse

QUERIES = ["DeepSeek Harness dsh plugin", "GLM-5.3 release date", "서울 날씨 내일"]
CHROME = "/usr/bin/google-chrome"

def fetch_http(engine, q):
    import requests
    url = ENGINES[engine]["url"].format(q=urllib.parse.quote_plus(q))
    r = requests.get(url, headers={"User-Agent": UA, "Accept-Language": "en-US,en;q=0.9,ko;q=0.8", "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"}, timeout=20, allow_redirects=True)
    return r.status_code, r.text

def fetch_chrome(engine, q, profile):
    url = ENGINES[engine]["url"].format(q=urllib.parse.quote_plus(q))
    cmd = [CHROME, "--headless=new", "--disable-blink-features=AutomationControlled", f"--user-agent={UA}",
           f"--user-data-dir={profile}", "--no-first-run", "--no-default-browser-check", "--disable-dev-shm-usage",
           "--window-size=1366,900", "--virtual-time-budget=6000", "--dump-dom", url]
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=40)
    return (0 if p.returncode == 0 else p.returncode), p.stdout

def fetch_ego(engine, q):
    url = ENGINES[engine]["url"].format(q=urllib.parse.quote_plus(q))
    wait = ENGINES[engine].get("wait", "body")
    js = f'''
if (process.env.EGO_LOCAL_SPACE) await taskSpaces.useOrCreate(process.env.EGO_LOCAL_SPACE);
await browser.ensureRealTab().catch(() => browser.openOrReuseTab("about:blank"));
await page.goto({json.dumps(url)});
try {{ await page.waitForSelector({json.dumps(wait)}, {{ timeout: 8000 }}); }} catch {{ await page.waitForTimeout(3000); }}
const html = await page.evaluate(() => document.documentElement.outerHTML);
console.log("@@DSH_RESULT@@" + JSON.stringify({{ html }}));
'''
    env = dict(os.environ, EGO_LOCAL_SPACE="ws-bench")
    p = subprocess.run([os.path.expanduser("~/.local/bin/ego-local")], input=js, capture_output=True, text=True, timeout=60, env=env)
    m = re.search(r"^@@DSH_RESULT@@(.*)$", p.stdout, re.M)
    if not m: return (-1, p.stderr[-500:] or p.stdout[-500:])
    return 0, json.loads(m.group(1)).get("html", "")

def run(method, engines, queries, repeats=1, out=None):
    fetchers = {"http": fetch_http, "chrome": fetch_chrome, "ego": fetch_ego}
    profile = tempfile.mkdtemp(prefix="wsb-chrome-")
    rows = []
    try:
        for engine in engines:
            for q in queries:
                for rep in range(repeats):
                    t0 = time.time()
                    try:
                        code, body = fetchers[method](engine, q) if method != "chrome" else fetch_chrome(engine, q, profile)
                        lat = int((time.time() - t0) * 1000)
                        if method == "http" and code != 200:
                            rows.append(dict(method=method, engine=engine, q=q, rep=rep, ok=False, count=0, lat=lat, code=code, blocked=False, err=f"http-{code}", sample=""))
                            continue
                        parsed = parse(engine, body) if code in (0, 200) else {"results": [], "blocked": False, "err": str(body)[:200]}
                        n = len(parsed["results"])
                        rows.append(dict(method=method, engine=engine, q=q, rep=rep, ok=n > 0 and not parsed["blocked"], count=n, lat=lat, code=code,
                                         blocked=parsed["blocked"], err=parsed["err"], sample=[r["title"][:80] for r in parsed["results"][:3]], bodylen=len(body or "")))
                    except Exception as e:
                        rows.append(dict(method=method, engine=engine, q=q, rep=rep, ok=False, count=0, lat=int((time.time() - t0) * 1000), code=-9, blocked=False, err=str(e)[:200], sample=[]))
                    print(json.dumps(rows[-1], ensure_ascii=False), flush=True)
    finally:
        shutil.rmtree(profile, ignore_errors=True)
    if out:
        json.dump(rows, open(out, "w"), ensure_ascii=False, indent=1)
    return rows

if __name__ == "__main__":
    method = sys.argv[1]; engines = sys.argv[2].split(",") if len(sys.argv) > 2 and sys.argv[2] else list(ENGINES)
    queries = sys.argv[3].split("|") if len(sys.argv) > 3 and sys.argv[3] else QUERIES
    repeats = int(sys.argv[4]) if len(sys.argv) > 4 else 1
    out = sys.argv[5] if len(sys.argv) > 5 else f"results-{method}.json"
    run(method, engines, queries, repeats, out)
