import json, statistics, sys
sys.path.insert(0, '.')
rows = []
for f in ["results-http.json", "results-chrome.json", "results-ego.json"]:
    try: rows += json.load(open(f))
    except Exception as e: print("skip", f, e)
# ecosia/yandex/naver/wikipedia: 'blocked' was a false positive when results rendered; ok = count>0 and not (blocked and count==0)
for r in rows: r["eff_ok"] = r["count"] > 0 and not (r["blocked"] and r["count"] == 0)
methods = ["http", "chrome", "ego"]
engines = []
for r in rows:
    if r["engine"] not in engines: engines.append(r["engine"])
print(f'{"engine":12s} | ' + ' | '.join(f'{m:^22s}' for m in methods) + ' | note')
summary = []
for e in engines:
    cells = []; note = ""; best = None
    for m in methods:
        rs = [r for r in rows if r["engine"] == e and r["method"] == m]
        if not rs: cells.append(f'{"-":^22s}'); continue
        ok = sum(r["eff_ok"] for r in rs); n = len(rs)
        lats = [r["lat"] for r in rs if r["eff_ok"]] or [r["lat"] for r in rs]
        med = int(statistics.median(lats)); cnts = [r["count"] for r in rs if r["eff_ok"]]
        reason = ""
        if ok < n:
            reasons = sorted(set(("blocked/captcha" if r["blocked"] else ("http-202 challenge" if r["err"]=="http-202" else ("http-500" if r["err"]=="http-500" else ("http-429" if r["err"]=="http-429" else (r["err"] or "0 results / JS"))))) for r in rs if not r["eff_ok"]))
            reason = ",".join(reasons)[:22]
        cells.append(f'{ok}/{n} {med:>5}ms n={int(statistics.median(cnts)) if cnts else 0:<2d}'.ljust(22)[:22] if ok else f'0/{n} {reason}'.ljust(22)[:22])
        if ok == n and (best is None or med < best[1]): best = (m, med)
    summary.append((e, best))
    print(f'{e:12s} | ' + " | ".join(cells) + f" | best={best[0] if best else 'none'} {best[1] if best else ''}ms")
json.dump({"rows": rows, "summary": summary}, open("results-all.json", "w"), ensure_ascii=False, indent=1)
print("\n=== RANKING (per method: engines with 3/3 success, by median latency) ===")
for m in methods:
    ok_list = []
    for e in engines:
        rs = [r for r in rows if r["engine"] == e and r["method"] == m]
        if rs and all(r["eff_ok"] for r in rs):
            ok_list.append((int(statistics.median([r["lat"] for r in rs])), e, int(statistics.median([r["count"] for r in rs]))))
    ok_list.sort()
    print(f"{m:7s}: " + (", ".join(f"{i+1}.{e} ({l}ms,{c}res)" for i, (l, e, c) in enumerate(ok_list)) or "none"))
