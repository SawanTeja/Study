# Module 02: Complete Libraries Reference, Internals & Usage Guide

This module provides an exhaustive technical reference for **every external and standard-library package** used across the `web-scraper-job-search` engine—explaining **what** each library does, **how it works under the hood**, **why it was selected**, **where it is used**, and **practical code examples**.

> **Clarification on Boost / `Boost.Asio`**: The C++ **Boost** library is **not** imported or used anywhere in this Python codebase. Its only occurrence in the repository is as resume text inside `CANDIDATE_PROFILE` in `src/ranking/rank_internships.py` (lines 225 and 230: *"Built peer-to-peer networking systems in C++ using Boost.Asio"*). All networking, concurrency, browser control, AI inference, storage, and desktop UI in this project are built with the Python ecosystem documented below.

---

## 1. Library Inventory Matrix

| Category | Library / Module | Installed Version | Primary Files | Why Used |
| :--- | :--- | :--- | :--- | :--- |
| **HTTP Networking** | `httpx` | `0.28.1` | `ats_scraper.py`, `harvest_companies_massive.py`, `import_csv_companies.py`, `crawl_and_verify_massive_ats.py` | Thread-safe TCP/TLS Keep-Alive connection pooling (`httpx.Limits`) |
| **HTTP Fallback / Recon** | `urllib.request`, `urllib.parse` | Python Stdlib | `ats_parser.py`, `company_crawler.py`, `keka_scraper.py`, `intern_scraper_fast.py` | Zero-dependency fallback + custom `_NoFollowRedirect` handler + query parsing |
| **Browser Automation** | `playwright` | `1.62.0` | `intern_scraper_fast.py`, `rank_internships.py`, `company_crawler.py` | Async Chromium control over WebSocket Chrome DevTools Protocol (CDP) |
| **Anti-Bot Evasion** | `playwright-stealth` | `2.0.3` | `intern_scraper_fast.py`, `rank_internships.py`, `company_crawler.py` | Patches `navigator.webdriver`, plugins, WebGL/canvas & automation leaks |
| **Primary AI Inference** | `groq` (`Groq`, `AsyncGroq`) | `1.7.0` | `rank_internships.py`, `groq_limits.py` | LPU ultra-fast inference (`async`), raw HTTP header access (`with_raw_response`) |
| **Extraction AI** | `google-genai` (`genai.Client`) | `2.33.0` | `gemini_manager.py` | Async Gemini Flash-Lite extraction (`client.aio`) + native JSON mode |
| **Database Engine** | `sqlite3` | Python Stdlib | `db.py`, `archive_companies.py`, `prune_csv_ats_companies.py` | Embedded ACID storage with WAL concurrent readers + zero external server |
| **Concurrency** | `concurrent.futures`, `asyncio`, `threading` | Python Stdlib | `ats_scraper.py`, `rank_internships.py`, `intern_scraper_fast.py`, `gui.py` | Hybrid model: threads for sync HTTP, `asyncio` for Playwright/LLMs, daemon threads for GTK |
| **Process & OS Control** | `psutil`, `subprocess`, `signal`, `atexit` | `psutil 7.1.0` + Stdlib | `process_manager.py`, `gui.py`, `main.py`, `ats_scraper.py` | Spawning isolated scraper jobs, graceful `SIGTERM`/`SIGINT`, orphaned process reaping |
| **Desktop GUI** | `PyGObject` (`gi.repository`: `Gtk 4.0`, `GLib`, `Pango`, `Gdk`) | `3.56.2` | `gui.py` | Native Linux GTK4 widgets, CSS styling, thread-safe `GLib.idle_add` UI marshaling |
| **Text / Data Parsing** | `re`, `unicodedata`, `json`, `csv`, `xml.etree.ElementTree`, `html` | Python Stdlib | `job_filter.py`, `ats_parser.py`, `ats_scraper.py`, `groq_tracker.py` | Compiled NFA regexes, Unicode NFKD stripping, XML (Personio), JSON/CSV streaming |
| **Config & CLI UX** | `python-dotenv`, `rich`, `argparse`, `webbrowser` | `dotenv 1.2.3`, `rich 13.9.4` | `main.py`, `rank_internships.py`, `groq_limits.py`, `import_csv_companies.py` | `.env` secret loading, live terminal progress bars, CLI flags, browser launch |

---

## 2. `httpx` (0.28.1) — Pooled Keep-Alive HTTP Client

### What & Why
`httpx` is a modern HTTP/1.1 & HTTP/2 client for Python built on top of `httpcore`. Unlike `urllib.request.urlopen()`—which opens a brand-new TCP socket and performs a full TLS 1.3 handshake on **every** request—`httpx.Client` maintains a thread-safe **connection pool** (`httpcore.ConnectionPool`).

When `ats_scraper.py` scans 10,000+ companies across Greenhouse (`boards-api.greenhouse.io`), Lever (`api.lever.co`), Ashby (`api.ashbyhq.com`), or Workday (`*.myworkdayjobs.com`), multiple companies share the same API hostnames. Reusing warm TLS sockets cuts latency from ~150–400 ms per company down to ~15–40 ms.

### How It Works Under the Hood
```text
ThreadPoolExecutor (60 workers)
   ├── Worker 1 ─┐
   ├── Worker 2 ─┼──► httpx.Client (thread-safe httpcore ConnectionPool)
   └── Worker N ─┘       ├── Host: boards-api.greenhouse.io  [Keep-Alive Socket #1..K]
                         ├── Host: api.lever.co              [Keep-Alive Socket #1..M]
                         └── Host: api.ashbyhq.com           [Keep-Alive Socket #1..P]
```
1. `httpx.Limits(max_connections=max_workers * 2, max_keepalive_connections=max_workers, keepalive_expiry=30.0)` caps total open file descriptors while keeping up to `max_workers` idle sockets open for 30 seconds.
2. `httpx.Timeout(timeout=3.0, connect=2.0, read=3.0, pool=2.0)` enforces **fail-fast** bounds: dead corporate domains fail within 2 seconds instead of stalling worker threads for default OS TCP timeouts (60–120s).
3. `httpcore` protects its internal pool state with thread locks, making a single `httpx.Client` instance safe to share across all 60 `ThreadPoolExecutor` workers in `src/scrapers/ats_scraper.py` (lines 1018–1027).

### Codebase Pattern & Example
```python
import httpx

client = httpx.Client(
    headers={"User-Agent": "Mozilla/5.0 ...", "Accept": "application/json"},
    timeout=httpx.Timeout(timeout=3.0, connect=2.0, read=3.0, pool=2.0),
    follow_redirects=True,
    limits=httpx.Limits(
        max_connections=120,
        max_keepalive_connections=60,
        keepalive_expiry=30.0,
    ),
)

try:
    resp = client.get("https://boards-api.greenhouse.io/v1/boards/stripe/jobs")
    if resp.status_code == 200:
        jobs = resp.json().get("jobs", [])
finally:
    client.close()
```

---

## 3. `urllib.request` & `urllib.parse` — Stdlib HTTP, Redirect Interception & URL Decoding

### Why Still Used Alongside `httpx`?
1. **Fallback Resilience**: `ats_scraper.py` sets `HAS_HTTPX` and falls back to `urllib.request` if `httpx` is not installed.
2. **Zero-Body Redirect Interception (`_NoFollowRedirect`)**: In `src/scrapers/ats_parser.py` (lines 399–438), resolving `google.com/goto` links must **not** download the target career page HTML—we only want the `Location` response header. Subclassing `urllib.request.HTTPRedirectHandler` and returning `None` from `redirect_request()` aborts the redirect immediately after capturing `self.location = newurl`.
3. **Query Parameter Unpacking (`urllib.parse`)**: In `intern_scraper_fast.py` (`unpack_google_url`), `urlparse` + `parse_qs` decode `/url?q=<target>` links with **zero network I/O**.

### Codebase Example (`_NoFollowRedirect` in `ats_parser.py`)
```python
import urllib.request

class _NoFollowRedirect(urllib.request.HTTPRedirectHandler):
    def __init__(self):
        super().__init__()
        self.location = None

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        self.location = newurl  # Capture redirect target header
        return None             # Stop urllib from fetching the destination body

handler = _NoFollowRedirect()
opener = urllib.request.build_opener(handler)
req = urllib.request.Request("https://www.google.com/goto?...", headers={"User-Agent": "Mozilla/5.0"})
try:
    opener.open(req, timeout=3.0)
except urllib.error.HTTPError:
    pass  # Expected when redirect_request returns None on 302
destination = handler.location
```

---

## 4. `playwright` (1.62.0) & `playwright-stealth` (2.0.3)

### What & How It Works Under the Hood
Playwright does **not** drive the browser via Selenium's HTTP WebDriver wire protocol. Instead:
1. Calling `async_playwright()` spawns a **Node.js Playwright Driver subprocess** that communicates with Python over bidirectional **stdin/stdout JSON-RPC pipes** (bridged via `greenlet` / `asyncio` + `pyee` event emitters).
2. The Playwright Driver launches Chromium with a `--remote-debugging-pipe` / WebSocket **Chrome DevTools Protocol (CDP)** channel.
3. Every `await page.goto()`, `await page.evaluate()`, or `await context.route()` becomes a CDP message (`Page.navigate`, `Runtime.evaluate`, `Fetch.enable`), allowing sub-millisecond DOM inspection, network interception, and multi-frame (`page.frames`) access.

```text
Python (asyncio) ──stdin/stdout pipes──► Node.js Playwright Driver ──CDP WebSocket──► Chromium Browser
   ▲                                                                                       │
   └────────────────── Event callbacks (route interception, DOM events) ◄──────────────────┘
```

### Why Chosen & How `playwright-stealth` Works
- **Why Playwright**: Single Page Applications (Workday, Taleo, iCIMS iframes, React portals) render job descriptions client-side via JavaScript (`fetch`/XHR). Static HTTP clients (`httpx`/`urllib`) only see an empty `<div id="root"></div>`.
- **Why `playwright-stealth`**: Headless or automated Chromium exposes fingerprints (`navigator.webdriver === true`, missing `window.chrome.runtime`, abnormal `navigator.plugins`, headless user-agent strings, WebGL vendor leaks). `await Stealth().apply_stealth_async(page)` injects CDP `Page.addScriptToEvaluateOnNewDocument` initialization scripts that mask those properties **before** any page JavaScript executes.

### Three Key Patterns in This Project
1. **Persistent Browser Profile (`intern_scraper_fast.py:364`)**: `launch_persistent_context(user_data_dir="browser_cache", headless=False, args=["--disable-blink-features=AutomationControlled", "--start-maximized"])` keeps cookies, Google session state, and solved CAPTCHA tokens across runs.
2. **Bandwidth & Speed Route Blocking (`rank_internships.py:683-689`)**:
   ```python
   async def block_heavy_resources(route):
       if route.request.resource_type in ("image", "media", "imageset"):
           await route.abort()
       else:
           await route.continue_()
   await context.route("**/*", block_heavy_resources)
   ```
   Crucially, scripts, XHR/fetch, stylesheets, and fonts remain enabled so Workday/React SPAs render cleanly while images/videos cost 0 bandwidth.
3. **Out-of-band HTTP requests via Browser Context (`intern_scraper_fast.py:270`)**: `await context.request.get(raw_url, max_redirects=0)` uses Chromium's cookie jar without navigating the active tab.

---

## 5. `groq` (`1.7.0`) — `Groq` & `AsyncGroq`

### What & Why
`groq` is the official Python SDK (generated with `httpx` + `pydantic` underneath) for Groq's LPU (Language Processing Unit) inference API. The project uses **both** clients for different workloads:
1. **Synchronous `Groq` + `with_raw_response` (`src/ranking/groq_limits.py:71-77`)**:
   - Standard `.create()` returns only the parsed Pydantic chat completion object and discards HTTP headers.
   - `client.chat.completions.with_raw_response.create(..., max_tokens=1)` returns a raw wrapper exposing `.headers`:
     - `x-ratelimit-remaining-requests`, `x-ratelimit-limit-requests`, `x-ratelimit-reset-requests`
     - `x-ratelimit-remaining-tokens`, `x-ratelimit-limit-tokens`, `x-ratelimit-reset-tokens`
   - Run across all configured keys in parallel via `ThreadPoolExecutor(max_workers=10)` in < 0.5 seconds.
2. **Asynchronous `AsyncGroq` (`src/ranking/rank_internships.py:74`)**:
   - Maintains one `AsyncGroq(api_key=k)` instance per key (`self.clients`) using `httpx.AsyncClient` under the hood so LLM calls integrate natively into the `asyncio` event loop without blocking Playwright or timers.

### Codebase Example
```python
from groq import Groq, AsyncGroq

# 1. Raw HTTP header inspection (groq_limits.py)
sync_client = Groq(api_key="gsk_...", timeout=6.0)
raw_resp = sync_client.chat.completions.with_raw_response.create(
    model="qwen/qwen3.8-27b",
    messages=[{"role": "user", "content": "ping"}],
    max_tokens=1,
)
print("Remaining TPM:", raw_resp.headers.get("x-ratelimit-remaining-tokens"))

# 2. Async inference (rank_internships.py)
async_client = AsyncGroq(api_key="gsk_...")
resp = await async_client.chat.completions.create(
    model="qwen/qwen3.8-27b",
    messages=[{"role": "user", "content": "Rank this job..."}],
    temperature=0,
)
print("Tokens used:", resp.usage.total_tokens)
```

---

## 6. `google-genai` (`2.33.0`) — `GeminiManager`

### What & Why
`google-genai` (`from google import genai; from google.genai import types`) is Google's unified GenAI Python SDK. It is used in `src/ranking/gemini_manager.py` as the **primary Stage 1 JD extractor** (`gemini-3.5-flash-lite` -> `gemini-3.1-flash-lite`) because it provides a free 500 RPD / 250k TPM tier per key—preserving precious Groq daily tokens (200k TPD/key) exclusively for Stage 3 candidate ranking.

### How It Works Under the Hood
- `genai.Client(api_key=k)` wraps both synchronous (`client.models`) and asynchronous (`client.aio.models`, backed by `httpx`/`anyio`) transports.
- Setting `types.GenerateContentConfig(response_mime_type="application/json", temperature=0.0)` instructs Gemini's decoding layer to constrain output to valid JSON with deterministic greedy sampling (`temperature=0.0`).
- `GeminiManager` initializes one `genai.Client` per configured `GEMINI_API_KEY_*` and wraps `await client.aio.models.generate_content(...)` with 429 quota rotation and 503/high-demand model fallback.

---

## 7. `sqlite3` (Python Stdlib) — Embedded WAL Database Engine

### What & Why
Python's built-in `sqlite3` binds directly to the C `libsqlite3` library—an in-process, zero-network serverless SQL engine stored in `jobs_db.sqlite`.

### How WAL Mode Works & Why It's Critical Here
In SQLite's default `DELETE` rollback journal mode, a writer locks the entire database file, blocking all readers (like the GTK4 GUI). By executing `PRAGMA journal_mode=WAL` in `src/core/db.py` (lines 22–30):
- Modified pages are appended sequentially to `jobs_db.sqlite-wal` instead of overwriting the main `.sqlite` file in place.
- `jobs_db.sqlite-shm` provides a shared-memory WAL index so separate processes (`gui.py`, `ats_scraper.py`, `rank_internships.py`) can read consistent snapshots **concurrently while a scraper is writing**.
- `conn.row_factory = sqlite3.Row` enables dictionary-like column access (`row["url"]`, `dict(row)`).
- `check_same_thread=False` + `timeout=30.0` + `PRAGMA busy_timeout=30000` let worker threads share or contend cleanly for up to 30 seconds before raising `sqlite3.OperationalError`.

---

## 8. Concurrency Primitives (`asyncio`, `concurrent.futures`, `threading`)

This project deliberately uses **three different concurrency tools** matched to each workload (covered in full detail in [Module 08](./08_concurrency_async_and_process_lifecycle_engine.md)):

| Tool | Workload Type | Where Used | Mechanism |
| :--- | :--- | :--- | :--- |
| **`ThreadPoolExecutor`** | Synchronous blocking HTTP I/O | `ats_scraper.py` (60w), `company_crawler.py` (20w), `keka_scraper.py` (25w), `groq_limits.py` (10w), `db.py` (25w) | OS threads release Python's GIL during socket `recv()`/`connect()` syscalls. `as_completed()` streams results for immediate DB batching. |
| **`asyncio`** | Async CDP browser + Async LLM APIs | `intern_scraper_fast.py`, `rank_internships.py`, `gemini_manager.py` | Single-threaded cooperative event loop (`epoll` on Linux). Bridges sync `urllib` redirects via `loop.run_in_executor(None, ...)`. |
| **`threading.Thread(daemon=True)`** | Background UI tasks | `gui.py` (`Refresh`, `Pre-Filter`, `GroqLimits`, `Popen.wait()`) | Keeps GTK4's main UI thread at 60 FPS; marshals results back via `GLib.idle_add()`. |

---

## 9. `psutil` (`7.1.0`), `subprocess`, `signal`, `atexit` — Process Lifecycle

### Why Used
When the GTK4 GUI launches `ats_scraper.py`, `intern_scraper_fast.py`, or `rank_internships.py`, it runs them in **separate Python OS processes** via `subprocess.Popen` (`gui.py:1480, 1543, 1746`). Why separate processes instead of threads?
1. Playwright and `asyncio` run best in their own isolated process/event loop without interfering with GTK's GLib main loop.
2. Separate processes can be cleanly terminated mid-flight via `stop.flag` + `SIGTERM` without corrupting the GUI process.

### How `src/core/process_manager.py` Works
- **`_REGISTERED_PROCESSES`**: Tracks active `subprocess.Popen` handles.
- **`atexit.register` & `signal.signal(SIGINT/SIGTERM)`**: Ensures `cleanup_all_child_processes()` runs on normal exit or `Ctrl+C`, writing `stop.flag`, sending `SIGTERM` (`p.terminate()`), waiting `1.5s`, and sending `SIGKILL` (`p.kill()`) to stragglers.
- **`psutil.process_iter(['pid', 'name', 'cmdline', 'ppid'])`**: On startup (`main.py:45`), `cleanup_orphaned_scrapers()` scans `/proc` via `psutil` for dangling scripts (`ats_scraper.py`, `intern_scraper*.py`, `rank_internships.py`) matching this repository path and terminates them so stale SQLite write locks never block the new session.

---

## 10. `PyGObject` (`gi.repository`: `Gtk 4.0`, `GLib`, `Pango`, `Gdk`)

### What & How It Works
`PyGObject` (`import gi; gi.require_version('Gtk', '4.0')`) exposes C libraries (`libgtk-4`, `libglib-2.0`, `libpango-1.0`, `libgdk-4`) to Python dynamically at runtime using **GObject Introspection (`.typelib` metadata files)** rather than static compiled wrappers.

### Critical GTK4 Mechanisms Used in `src/gui/gui.py`
- **`Gtk.Application` / `Gtk.ApplicationWindow`**: Application lifecycle (`do_activate`, `shutdown`, `close-request`).
- **`Gtk.CssProvider` + `Gdk.Display.get_default()`**: Injects custom dark-theme pill classes (`.rank-HIGH`, `.platform-greenhouse`, `.quick-remove-btn`, `.metric-card`).
- **`GLib.idle_add(callback)`**: **Thread-safety bridge**. GTK widgets are NOT thread-safe; background threads must schedule UI updates on the GLib main loop via `GLib.idle_add()`, and `refresh_ui()` uses it to render `BATCH_SIZE = 20` `Gtk.ListBoxRow` items per idle tick so 1,000+ rows never freeze the window.
- **`GLib.timeout_add(150, self._apply_search)`**: Debounces `Gtk.SearchEntry` keystrokes by 150 ms.
- **`Pango.WrapMode.WORD_CHAR` & `Pango.EllipsizeMode.END`**: Clean text wrapping and truncation in job titles and status banners.

---

## 11. Text, XML, Env & CLI Libraries

| Library | Usage in Project | Internal Role & Example |
| :--- | :--- | :--- |
| **`re`** | `job_filter.py`, `ats_parser.py`, `ats_scraper.py` | Pre-compiled (`re.compile`) NFA regexes for 25+ ATS URLs, 50+ US/Canada/UK/Paris location patterns, HTML scraping (`Paylocity` `window.pageData`, `Teamtailor`, `iCIMS`, `Jobvite`, `Keka` GUID extraction). |
| **`unicodedata`** | `job_filter.py:32-38` | `unicodedata.normalize("NFKD", text)` decomposes accented characters (e.g. `Québec` → `Quebec`, `estagiário` → `estagiario`, `secretaire`) by stripping combining marks (`category(c) != "Mn"`). |
| **`xml.etree.ElementTree`** | `ats_scraper.py:687-708` | C-accelerated `ElementTree.fromstring(xml_data)` parses Personio's `/xml` career feed (`root.findall(".//position")`). |
| **`json` & `csv`** | `db.py`, `groq_tracker.py`, `import_csv_companies.py`, `crawl_and_verify_massive_ats.py` | Serializes `details` column in SQLite; streams 7.1M-row `companies_sorted.csv` via `csv.DictReader` without loading into RAM. |
| **`python-dotenv`** | `main.py`, `rank_internships.py`, `groq_limits.py`, `gemini_manager.py` | `load_dotenv(os.path.join(_ROOT_DIR, ".env"))` populates `os.environ` with `GROQ_API_KEY_1..100` and `GEMINI_API_KEY_1..100`. |
| **`rich`** | `import_csv_companies.py:48-56` | Renders live terminal `Progress` bars (`BarColumn`, `TimeElapsedColumn`, `TimeRemainingColumn`) when importing massive CSV datasets (with plain-text fallback if absent). |
| **`webbrowser`** | `gui.py:1163, 2431` | Opens job application URLs and company career boards in the user's default OS browser (`webbrowser.open(link)`). |

