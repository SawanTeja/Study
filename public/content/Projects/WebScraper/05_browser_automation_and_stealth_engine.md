# Module 05: Browser Automation, Anti-Bot Stealth & Adaptive DOM Extraction Engine

While `ats_scraper.py` handles known companies via direct APIs, discovering **brand-new** startups and extracting JavaScript-rendered Job Descriptions (Workday, Taleo, iCIMS iframes) requires a real Chromium browser. This module examines `src/scrapers/intern_scraper_fast.py`, `intern_scraper.py`, `intern_scraper_overnight.py`, and `fetch_job_text_adaptive()` in `src/ranking/rank_internships.py`.

---

## 1. Playwright Architecture & Pace Profiles

The Google discovery engine runs on `playwright.async_api` + `playwright_stealth` in a **headful persistent Chromium context** (`headless=False`) backed by `browser_cache/`. Three entrypoints share the exact same async engine (`scrape_google_jobs()` in `intern_scraper_fast.py:322`) with distinct human-pacing profiles:

| Script | Pace | Page Gap | Query Gap | Site Gap | Use Case |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `intern_scraper_fast.py` | `"fast"` | `4.0–6.5 s` | `10.0–16.0 s` | `15.0–25.0 s` | Interactive daytime discovery |
| `intern_scraper.py` | `"medium"` | `6.0–9.0 s` | `14.0–22.0 s` | `20.0–35.0 s` | Default balanced GUI scraping |
| `intern_scraper_overnight.py` | `"overnight"` | `10.0–15.0 s` | `25.0–45.0 s` | `35.0–60.0 s` | Low-risk unattended overnight runs |

### Target ATS Domains (`SITES`) & Broad Tech Dragnet (`SEARCH_QUERIES`)
- **`SITES` (`intern_scraper_fast.py:70-87`)**: 13 ATS domains (`boards.greenhouse.io`, `lever.co`, `jobs.ashbyhq.com`, `apply.workable.com`, `smartrecruiters.com`, `myworkdayjobs.com`, `icims.com`, `jobvite.com`, `bamboohr.com`, `successfactors.com`, `taleo.net`, `oraclecloud.com`, `keka.com`).
- **`SEARCH_QUERIES` (`lines 91-96`)**: `'Software'`, `'C++ OR Java'`, `'Javascript OR React OR Node.js'`, `'intern OR internship'`.
- **Time Filter (`SCRAPER_TIME_FILTER`)**: Defaults to `"qdr:d"` (past 24 hours), configurable to `qdr:w`, `qdr:m`, or `""` (`all`).

---

## 2. Anti-Bot Stealth & Session Authenticity Techniques

Google aggressively flags raw URL navigation (`google.com/search?q=...&start=20`) with `/sorry/index` CAPTCHAs or 0-result shadow bans. `intern_scraper_fast.py` counters this with 6 layered defenses:

```mermaid
flowchart TB
    Launch["launch_persistent_context('browser_cache')\nheadless=False, 1920x1080, America/New_York\n--disable-blink-features=AutomationControlled"] --> Stealth["Stealth().apply_stealth_async(page)"]
    Stealth --> Start0{"start == 0?"}
    Start0 -->|Yes| SearchBox["Locate textarea[name='q'] / input[name='q']\nclick() -> fill() -> press('Enter')\nGenerates authentic sclient/gs_lp/sxsrf/sca_esv tokens"]
    Start0 -->|No| NextBtn["Scroll to bottom -> Click #pnnext / 'Next' button\nPreserves Google session pagination tokens"]
    SearchBox --> Captcha{"sorry/index\ndetected?"}
    NextBtn --> Captcha
    Captcha -->|Yes| Notify["notify-send (Linux) / MessageBoxW (Windows)\nPoll every 1s until user solves CAPTCHA"]
    Captcha -->|No| HumanScroll["human_scroll_and_move(page)\nRandom mouse.move + 2-stage mouse.wheel + slight up-scroll"]
    Notify --> HumanScroll
    HumanScroll --> Recycle{"search_count % 25 == 0?"}
    Recycle -->|Yes| NewTab["page.close() -> context.new_page() + Stealth()\nReclaims V8 / DOM heap memory"]
    Recycle -->|No| Detour{"Random 12-18\nsearches?"}
    Detour -->|Yes| Home["Visit google.com homepage + scroll"]
    Detour -->|No| Extract["DOM Card + <cite> Extraction"]
```

### Deep Dive into Key Mechanisms
1. **Persistent Profile (`browser_cache/`)**: Retains cookies, `NID`/`AEC` trust tokens, and solved reCAPTCHA clearance across restarts.
2. **Real Search-Box Submission (`lines 458-473`)**: For `start == 0`, instead of reloading the URL directly, it focuses `textarea[name="q"]:not([type="hidden"])`, fills the dork built by `build_google_dork()`, and presses `"Enter"` so Google's client JS attaches `sclient=gws-wiz-serp`, `gs_lp`, `sxsrf`, and `sca_esv`.
3. **Authentic Pagination (`lines 498-513`)**: For `start > 0`, clicks `#pnnext` / `a[aria-label="Next page"]`. If absent, exits the query cleanly.
4. **Memory Leak Prevention (`lines 413-420`)**: Long-running Chromium tabs accumulate gigabytes of detached DOM nodes and V8 heap objects. Every `25` searches, the scraper closes the active tab, opens a fresh `page`, and re-applies `Stealth().apply_stealth_async(page)`.
5. **Cross-Platform CAPTCHA Alert (`notify_user`, lines 138-151)**: Fires `notify-send --urgency=critical` on Linux (or `ctypes.windll.user32.MessageBoxW` on Windows) and polls every `1s` until `"sorry/index"` disappears from `page.url` or the user closes the window (`TargetClosedError`).
6. **Early-Exit Duplicate Fast-Forward (`lines 768-786`)**:
   - Breaks immediately if a page returns **0 valid ATS results** (`valid_ats_count_on_page == 0`, meaning Google relaxed the `site:` constraint).
   - Fast-forwards to the next query after **4 consecutive duplicate pages** (`consecutive_duplicate_pages >= 4`).

---

## 3. DOM Extraction & 3-Tier URL Resolution Pipeline

Inside `page.evaluate()` (`lines 578-656`), two DOM strategies run in a single browser IPC call:
1. Scans organic containers (`div.MjjYud, div.g, div.tF2Cxc, div.yuRUbf`).
2. Scans all `h3` elements (`h3.closest('a')`) to catch non-standard result layouts.

Each card extracts `(url, title, cite_url, raw_url)` and passes through **`resolve_url(raw_url, context, cite_url)` (`lines 245-296`)**:

1. **Tier 1 — Zero-Network Query Unpacking (`unpack_google_url`, lines 154–180)**:
   - Parses `google.com/url?q=...` or `url=...` via `urllib.parse.parse_qs` and strips tracking parameters (`?`).
2. **Tier 2 — Zero-Network `<cite>` Breadcrumb Reconstruction (`clean_cite_to_url`, lines 183–204)**:
   - Converts Google's visual breadcrumb (`"https://boards.greenhouse.io › mark43 › jobs › 8360301"`) into `"https://boards.greenhouse.io/mark43/jobs/8360301"`—bypassing encrypted `google.com/goto` tokens with **zero HTTP calls**.
3. **Tier 3 — Parallel Encrypted `/goto` Resolution (`lines 266-294, 670-673`)**:
   - All URLs on a SERP page are resolved concurrently via `asyncio.gather(..., return_exceptions=True)`.
   - Tries `await context.request.get(raw_url, max_redirects=0, timeout=3500)` first to inspect the `Location` header; falls back to `loop.run_in_executor(None, resolve_redirect_url, raw_url)` (bounded by `asyncio.wait_for(..., timeout=3.0)`).

### Strict Validation & Company Registration (`lines 684-763`)
- `is_valid_job_url()` rejects unresolved `google.com` links and `NON_JOB_JUNK_DOMAINS` (`youtube.com`, `github.com`, `reddit.com`, `wikipedia.org`, etc.).
- **Crucial Design Choice**: `parse_ats_info()` registers the discovered company into SQLite `companies` **even if the specific link is a career hub or non-tech job** (growing the direct ATS pool for `ats_scraper.py`), while `is_career_hub()` and `is_non_tech()` prevent those non-job rows from cluttering `jobs`.

---

## 4. Adaptive Playwright JD Extraction (`fetch_job_text_adaptive`)

In `src/ranking/rank_internships.py` (lines 507–584), Stage 1 uses a headless Playwright browser with strict speed and SPA resilience optimizations:

### 4.1 Route Interception Optimization (`lines 683-689`)
```python
async def block_heavy_resources(route):
    if route.request.resource_type in ("image", "media", "imageset"):
        await route.abort()
    else:
        await route.continue_()

await context.route("**/*", block_heavy_resources)
```
Images and videos are aborted at the network layer, while JavaScript, CSS, XHR/Fetch, and fonts are allowed so React/Workday SPAs hydrate properly.

### 4.2 4-Stage Adaptive Text Extraction (`fetch_job_text_adaptive`)

```mermaid
flowchart TD
    Nav["page.goto(url, wait_until='domcontentloaded', timeout=10s)\nFallback: wait_until='commit' (6s)"] --> Snap["Wait 400ms -> page.inner_text('body')"]
    Snap --> Check1{"len(jd_text) >= 250?"}
    Check1 -->|Yes (Static Page)| Trunc["Return jd_text[:2800] (<0.5s)"]
    Check1 -->|No (SPA Skeleton)| WaitSel["wait_for_selector(Workday/ATS selectors, 3s)\n+ Poll inner_text every 0.3s up to 3.0s"]
    WaitSel --> Check2{"len(jd_text) < 100?"}
    Check2 -->|No| Trunc
    Check2 -->|Yes| JSFallback["page.evaluate: join innerText of p, li, div, span"]
    JSFallback --> Check3{"len(jd_text) < 100?"}
    Check3 -->|No| Trunc
    Check3 -->|Yes| FrameScan["Iterate page.frames (excluding main_frame)\nSupports iCIMS & Taleo embedded iframes"]
    FrameScan --> Trunc
```

- **Why `max_chars = 2800`?** Keeps extraction prompts compact (~700–900 tokens) so Groq's 8,000 TPM rolling bucket per key is never blown by a single verbose legal footer.
- **Pre-Filter Before Browser Launch**: `extract_structured_jds()` and `process_stream_pipeline()` skip Playwright startup entirely (`if need_extract > 0`) when all jobs already have cached structured JSON in `details`, and reject `oneclick-ui` (SmartRecruiters modal popups) before launching Chromium.

