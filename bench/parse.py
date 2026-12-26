import os, re, sys, json, xml.etree.ElementTree as ET
from bs4 import BeautifulSoup
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from engines import ENGINES, resolve, BLOCK_PATTERNS

def parse(engine, html):
    spec = ENGINES[engine]
    blocked = bool(BLOCK_PATTERNS.search(html or ""))
    if spec.get("rss"):
        try:
            root = ET.fromstring(html)
        except Exception as e:
            return {"results": [], "blocked": blocked, "err": f"rss-parse:{e}"}
        out = []
        for it in root.findall(".//item"):
            out.append({"url": it.findtext("link",""), "title": (it.findtext("title") or "").strip(), "snippet": re.sub(r"<[^>]+>","",(it.findtext("description") or "")).strip(), "date": it.findtext("pubDate","")})
        return {"results": out, "blocked": blocked, "err": None}
    soup = BeautifulSoup(html or "", "html.parser")
    if spec.get("naver"):
        seen, results = set(), []
        for a in soup.select("a[href^='http']"):
            href = a.get("href", ""); 
            if any(s in href for s in ("://www.naver.com", "://m.naver.com", "://help.naver.com", "://policy.naver.com", "onelink", "://adcr", "://siaudi", "://nid.naver", "://login", "://www.orcarouter.ai/ko")): continue
            if href in seen: continue
            txt = " ".join(x.get_text(strip=True) for x in a.find_all(string=True) if "새 창 열림" not in x).strip()
            if len(txt) < 6: continue
            seen.add(href); results.append({"url": href, "title": txt[:200], "snippet": ""})
        return {"results": results, "blocked": blocked, "err": None}
    results, seen = [], set()
    items = soup.select(spec["item"]) if spec.get("item") else []
    for it in items:
        link_el = it if spec.get("link") is None else (it.select_one(spec["link"]) if spec.get("link") else it)
        href = link_el.get("href") if link_el is not None else None
        url = resolve(engine, href)
        if not url or url in seen: continue
        tsel = spec.get("title")
        title_el = link_el if tsel is None else (it.select_one(tsel) if tsel else link_el)
        title = (title_el.get_text(" ", strip=True) if title_el is not None else "") or ""
        snippet = ""
        ssel = spec.get("snippet")
        if ssel:
            s_el = it.select_one(ssel)
            if s_el is None and spec.get("sibling_snippet"):
                s_el = it.find_next("td", class_="result-snippet") or it.find_next(class_="result-snippet")
            snippet = s_el.get_text(" ", strip=True) if s_el is not None else ""
        seen.add(url); results.append({"url": url, "title": title[:200], "snippet": snippet[:300]})
    return {"results": results, "blocked": blocked, "err": None}
