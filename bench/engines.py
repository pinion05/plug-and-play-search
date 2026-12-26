"""Engine specs: one parser for every delivery method (http / chrome --dump-dom / ego outerHTML)."""
import re, urllib.parse

UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36"

# item: container; link/title/snippet: selectors relative to container (None = container itself)
ENGINES = {
    "ddg_html":   dict(url="https://html.duckduckgo.com/html/?q={q}", item="div.result", link="a.result__a", title="a.result__a", snippet="a.result__snippet", wait="div.result"),
    "ddg_lite":   dict(url="https://lite.duckduckgo.com/lite/?q={q}", item="div.result-link", link="a.result-link", title="a.result-link", snippet="td.result-snippet", wait="a.result-link", sibling_snippet=True),
    "bing_html":  dict(url="https://www.bing.com/search?q={q}&setlang=en&cc=US", item="li.b_algo", link="h2 a", title="h2", snippet=".b_caption p", wait="li.b_algo"),
    "bing_rss":   dict(url="https://www.bing.com/search?q={q}&format=rss&count=20", rss=True),
    "yahoo":      dict(url="https://search.yahoo.com/search?p={q}", item="div.algo", link=".compTitle a", title=".compTitle a", snippet=".compText p", wait="div.algo"),
    "brave":      dict(url="https://search.brave.com/search?q={q}&source=web", item="div.snippet", link="a.heading-serpresult", title=".title", snippet=".snippet-description", wait="div.snippet"),
    "google":     dict(url="https://www.google.com/search?q={q}&num=20", item="div.kb0PBd", link="div.yuRUbf a[href]", title="h3", snippet="div.VwiC3b", wait="div.yuRUbf"),
    "naver":      dict(url="https://search.naver.com/search.naver?query={q}", naver=True, wait="main"),
    "mojeek":     dict(url="https://www.mojeek.com/search?q={q}", item="ul.results-standard li", link="a.title", title="a.title", snippet="p.s", wait="ul.results-standard li"),
    "startpage":  dict(url="https://www.startpage.com/do/search?q={q}&cat=web", item="div.result", link="a.result-link", title="a.result-link", snippet="p.result-desc", wait="div.result"),
    "yandex":    dict(url="https://yandex.com/search/?text={q}", item="li.serp-item", link="a.Link", title="h2", snippet=".OrganicTextContentSpan", wait="li.serp-item"),
    "ecosia":     dict(url="https://www.ecosia.org/search?q={q}", item="div.result__body, article.result", link="a.result__link, h2 a", title="h2", snippet="p.result__description, .result__description", wait="div.result__body, article.result"),
    "qwant":      dict(url="https://www.qwant.com/?q={q}&t=web", item="div[data-testid='webResult'], article", link="a[href^='http']", title="h3", snippet="p", wait="div[data-testid='webResult'], article"),
    "marginalia": dict(url="https://search.marginalia.nu/search?query={q}", item="div.search-result", link="a[href^='http']", title="h2", snippet="p.description", wait="div.search-result"),
    "wikipedia":  dict(url="https://en.wikipedia.org/w/index.php?search={q}", item="li.mw-search-result", link="div.mw-search-result-heading a", title="div.mw-search-result-heading", snippet="div.searchresult", wait="li.mw-search-result"),
}
BLOCK_PATTERNS = re.compile(r"unusual traffic|captcha|are you a robot|not a robot|verify you are human|access denied|challenge-platform|cf-chl|_Incapsula|Too Many Requests|Request rate exceeded|anomaly\.js|unusual activity|Verifying your request|enablejs", re.I)

def resolve(engine, href):
    if not href: return None
    if href.startswith("/l/?uddg=") or "uddg=" in href:  # ddg redirect
        m = re.search(r"uddg=([^&]+)", href); 
        if m: return urllib.parse.unquote(m.group(1))
    if href.startswith("/url?q=") or href.startswith("/url?"):  # google redirect
        m = re.search(r"[?&]q=([^&]+)", href)
        if m: return urllib.parse.unquote(m.group(1))
    if "rd.search.yahoo.com" in href or "/RU=" in href:
        m = re.search(r"/RU=([^/]+)", href)
        if m: return urllib.parse.unquote(m.group(1))
    if href.startswith("http"): return href
    if href.startswith("//"): return "https:" + href
    if engine == "google" and href.startswith("/goto?"): return "https://www.google.com" + href  # opaque redirector; plugin resolves via CDP
    return None
