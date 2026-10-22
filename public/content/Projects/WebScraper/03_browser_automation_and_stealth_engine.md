# Module 3: Browser Automation & Anti-Bot Stealth Engine

## 1. Overview

While direct API scraping ([Module 2](/topic/Projects/webscraper-module-02-ats-direct-scraper)) handles known companies, discovering new companies and newly published listings requires web scraping across Google Search indexes and dynamic job boards.

The **Browser Automation Engine** ([`intern_scraper_fast.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/scrapers/intern_scraper_fast.py)) uses **Playwright** with Chromium, wrapped with **`playwright-stealth`**, anti-detection flags, persistent browser caches, and human behavior emulation.

---

## 2. Playwright vs. Selenium / Puppeteer

| Feature | Playwright (Python Async) | Selenium WebDriver | Puppeteer (Node.js) |
| :--- | :--- | :--- | :--- |
| **Protocol** | Chrome DevTools Protocol (CDP) via WebSocket. Zero HTTP polling latency. | HTTP JSON Wire Protocol / W3C WebDriver. Slower round-trip latency. | CDP via WebSocket. |
| **Python Support** | First-class asynchronous coroutines (`async with async_playwright()`). | Blocking synchronous calls (requires thread wrappers for async). | Python ports are unmaintained third-party ports (`pyppeteer`). |
| **Context Isolation** | Multi-tenant browser contexts with independent cookies, cache, and storage. | Heavy: Requires separate browser processes per profile. | Supported. |
| **Network Interception** | Native request routing, header spoofing, and redirect inspection. | Limited native support. | Supported. |
| **Iframe Handling** | Transparent `frame.inner_text()` traversal across cross-origin iframes. | Cumbersome `switch_to.frame()` context switching. | Supported. |

---

## 3. Anti-Detection Stealth Architecture

Modern bot detection systems (Cloudflare Bot Management, Datadome, Google reCAPTCHA v3, Akamai) inspect low-level browser fingerprints. Headless browsers are identified immediately by specific JavaScript properties:

```mermaid
flowchart TD
    subgraph BrowserFingerprints["Browser Fingerprint Signals"]
        P1["navigator.webdriver === true"]
        P2["window.chrome is undefined or incomplete"]
        P3["Permissions API query mismatches"]
        P4["WebGL Vendor / Renderer matches SwiftShader / llvmpipe"]
        P5["User-Agent contains HeadlessChrome"]
    end

    subgraph DefenseMechanisms["Engine Stealth Countermeasures"]
        D1["--disable-blink-features=AutomationControlled"]
        D2["playwright-stealth Script Injections"]
        D3["Persistent User Cache Directory (browser_cache)"]
        D4["Desktop Chrome 122 User-Agent & Viewport"]
        D5["Human Motion Emulation (Bezier curves & scroll wheels)"]
    end

    P1 -.->|Neutralized by| D1
    P2 -.->|Spoofed by| D2
    P3 -.->|Patched by| D2
    P4 -.->|Normal hardware rendering via| D3
    P5 -.->|Overwritten by| D4
```

### 3.1. Launch Configuration
In [`intern_scraper_fast.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/scrapers/intern_scraper_fast.py), Playwright launches a **persistent context** rather than an ephemeral incognito session:

```python
context = await p.chromium.launch_persistent_context(
    user_data_dir=user_data_dir,   # Persists cookies, local storage, and GPU cache
    headless=False,                # Visible browser bypasses many headless heuristics
    user_agent=USER_AGENT,
    viewport={"width": 1920, "height": 1080},
    locale="en-US",
    timezone_id="America/New_York",
    args=[
        "--disable-blink-features=AutomationControlled", # Prevents window.navigator.webdriver = true
        "--start-maximized"
    ]
)
page = context.pages[0] if context.pages else await context.new_page()
await Stealth().apply_stealth_async(page)
```

### 3.2. What `playwright-stealth` Does Under the Hood
Before any web page script executes, `apply_stealth_async` injects initialization scripts into the document via `Page.addInitScript`:
- Deletes `window.navigator.webdriver`.
- Emulates the full `window.chrome` runtime object with `chrome.app` and `chrome.csi`.
- Overwrites `navigator.plugins` and `navigator.languages` to match genuine desktop browsers.
- Hooks the Permissions API (`navigator.permissions.query`) to emulate user consent state.

---

## 4. Human Behavior Emulation

Fixed-interval actions or teleporting mouse cursors trigger behavioral bot alarms. The engine simulates natural human browsing behavior:

### 4.1. Natural Mouse and Wheel Movements
```python
async def human_scroll_and_move(page):
    """Simulates random human scrolling and mouse movements."""
    try:
        # Move cursor to random screen coordinates
        await page.mouse.move(random.randint(100, 800), random.randint(100, 600))
        await asyncio.sleep(random.uniform(0.5, 1.5))

        # Scroll downwards
        await page.mouse.wheel(0, random.randint(400, 1200))
        await asyncio.sleep(random.uniform(2, 4))

        # 50% chance of small backwards scroll (simulating reading behavior)
        if random.choice([True, False]):
            await page.mouse.wheel(0, -random.randint(100, 300))
            await asyncio.sleep(random.uniform(1, 2))
    except Exception:
        pass
```

### 4.2. Randomized Delays & The "Homepage Detour"
- **Page-to-Page Pause**: 3 to 8 seconds randomized delay after each page load.
- **Query-to-Query Pause**: 8 to 15 seconds rest between different keywords.
- **Site-to-Site Pause**: 20 to 30 seconds break before switching ATS domains.
- **Google Homepage Detour**: Every 8 to 12 searches, the scraper navigates to `https://www.google.com`, scrolls, pauses, and acts as an idle human user before resuming scraping.

---

## 5. Google Search Query Architecture & URL Extraction

### 5.1. The Search URL Formula
```python
query = f'site:{site} {query_term}'
encoded_query = urllib.parse.quote_plus(query)
tbs_param = f"&tbs={TIME_FILTER}" if TIME_FILTER else "" # e.g. "qdr:d" (past 24h)
# &filter=0 ensures Google does NOT omit "similar" results, exposing pages 2 through 10+
search_url = f"https://www.google.com/search?q={encoded_query}{tbs_param}&start={start}&filter=0&hl=en"
```

### 5.2. Fast DOM Extraction via `eval_on_selector_all`
Instead of pulling DOM elements over the Python-Playwright bridge one by one (which causes hundreds of IPC round-trips), the scraper evaluates a single client-side JavaScript snippet directly in Chromium's V8 engine:

```python
results = await page.eval_on_selector_all(
    "div.yuRUbf, div.g",
    """elements => {
        let list = [];
        for (let e of elements) {
            let a = e.querySelector('a:has(h3)') || e.querySelector('a');
            let h3 = e.querySelector('h3');
            if (a && a.href && (h3 || e.classList.contains('yuRUbf'))) {
                list.push({
                    url: a.href,
                    title: h3 ? h3.innerText.trim() : 'Unknown Title'
                });
            }
        }
        return list;
    }"""
)
```

---

## 6. CAPTCHA Handling & Checkpoint Recovery

When Google presents a reCAPTCHA challenge, automated tools usually crash. This engine pauses gracefully, alerts the human operator, and waits:

```mermaid
flowchart TD
    Req["Request Search Page"] --> CheckCAPTCHA{"Is CAPTCHA Present?\n('sorry/index' in URL)"}
    CheckCAPTCHA -->|No| Parse["Extract Results & Commit DB Batch"]
    CheckCAPTCHA -->|Yes| Alert["Send Desktop Notification\n(notify-send / MessageBoxW)"]
    Alert --> Wait["await page.wait_for_selector('div#search', timeout=0)"]
    Wait --> Solved["Human Solves CAPTCHA in Browser"]
    Solved --> Resume["Scraper Resumes Automatically"]
```

### Checkpoint Persistence
Before executing any page search, the scraper updates `scraper_checkpoints` in SQLite:
```python
save_scraper_checkpoint("google_fast", site, query_term, start, conn=conn)
```
If the user terminates the scraper with `Ctrl+C` or the process is stopped, re-running `python main.py --scrape` reads the saved checkpoint from SQLite and instantly resumes from the exact site, query, and page number without duplicate effort.

---

## 7. Child Iframe Traversal for Enterprise Career Portals

Enterprise ATS platforms (such as **iCIMS**, **Oracle Taleo**, and **Workday**) render their job descriptions inside nested `<iframe>` elements to prevent parent CSS leakage. Standard `page.inner_text("body")` calls return empty text.

In [`rank_internships.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/ranking/rank_internships.py), the engine inspects all child frames:

```python
# If the main body text is too short, inspect child frames
if len(jd_text) < 100:
    for frame in page.frames:
        if frame != page.main_frame:
            try:
                frame_text = await frame.inner_text("body", timeout=3000)
                frame_clean = clean_text(frame_text)
                if len(frame_clean) > len(jd_text):
                    jd_text = frame_clean[:2800]
            except Exception:
                pass
```
This ensures zero data loss when scraping enterprise career portals.
