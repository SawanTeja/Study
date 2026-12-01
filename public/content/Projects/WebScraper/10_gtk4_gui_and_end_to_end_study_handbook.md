# Module 10: GTK4 Event-Driven GUI, Test Suite & Study Handbook

This final module covers the native Linux desktop interface (`src/gui/gui.py`, 2,708 lines), the automated `unittest` suite (`tests/`), and a complete end-to-end developer walkthrough and debugging checklist.

---

## 1. GTK4 Widget Hierarchy & Window Architecture (`src/gui/gui.py`)

The GUI runs on **GTK 4.0** via `PyGObject` (`gi.repository.Gtk`, `GLib`, `Pango`, `Gdk`).

```text
JobApp (Gtk.Application, id="com.github.jobscraper")
 └── JobAppWindow (Gtk.ApplicationWindow, 1300x750)
      ├── Header Action Bar: Scrape Jobs | Stop Scraper | Scrape Companies | Stop Companies
      │                      Saved Companies | Refresh Everything | Smart Tier Filter
      │                      API Limits | Delete IGNORE | Clear DB | status_label
      └── Gtk.Notebook (6 Tabs)
           ├── Tab 1: Fresh Jobs (Rank Dropdown + Debounced Gtk.SearchEntry + fresh_listbox)
           ├── Tab 2: Applied (applied_listbox)
           ├── Tab 3: Ongoing (ongoing_listbox)
           ├── Tab 4: Rejected (rejected_listbox)
           ├── Tab 5: NA (na_listbox + SQLite-paginated Load More)
           └── Tab 6: Priority Sorting (3-Stage Buttons + Scope/Extractor Dropdowns + prio_listbox)
      └── Modal Child Windows:
           ├── CompaniesWindow (Search + Platform Dropdown + Seed/Extract/Scrape + 100/150/200 Pagination)
           ├── AddCompanyWindow (parse_ats_info() live URL validation)
           ├── ClearDbWindow (Clear Companies / Clear Jobs / Clear Everything)
           └── GroqLimitsWindowGTK (Async check_all_groq_limits() 4-card dashboard + per-key table)
```

---

## 2. Three UI Responsiveness Mechanisms

Rendering thousands of `Gtk.ListBoxRow` widgets synchronously would stall the GTK main loop for seconds. `JobAppWindow` stays fluid through three techniques:

### 2.1 `GLib.idle_add` Batched Row Rendering (`lines 639–667`, `BATCH_SIZE = 20`)
- `refresh_ui()` builds a list of `(render_fn, args)` tuples in `render_queue` instead of appending widgets immediately.
- `_enqueue_rows()` registers `GLib.idle_add(self._render_batch_tick)`.
- Each idle tick renders **20 rows** (`BATCH_SIZE = 20`) and returns `True` until `_batch_queue` drains, allowing GTK to process mouse clicks, scrolling, and window repaints between chunks.
- Switching filters or typing cancels any in-flight queue cleanly via `_cancel_pending_batch()` (`GLib.source_remove`).

### 2.2 150 ms Debounced Search & Boolean Query Parser (`lines 1234–1304`)
- `Gtk.SearchEntry` `"search-changed"` fires `on_search_changed()`, which cancels any prior timer (`GLib.source_remove`) and schedules `GLib.timeout_add(150, self._apply_search)`.
- `_job_matches_search(data, link, query)` concatenates `title`, `company`, `ats_platform`, `link`, `details`, and `reason` (lowercased) and evaluates:
  - **Comma (`,`) = OR clauses** (e.g. `intern, junior`)
  - **Space (` `) = AND tokens** within each clause (e.g. `backend python, c++ systems` matches `(backend AND python) OR (c++ AND systems)`).

### 2.3 Lazy Priority Tab + 24-Hour Stale Expiry
- **`_prio_dirty` flag (`lines 129, 728-733, 1378-1386`)**: When `refresh_ui()` runs while the user is viewing another tab, Priority Sorting skips rendering and sets `_prio_dirty = True`. It only builds `prio_listbox` when the user actually switches to Tab 6 (`on_tab_switched`).
- **`expire_stale_jobs()` (`lines 593-618`, `NA_EXPIRY_HOURS = 24`)**: Automatically moves `New` jobs older than 24 hours to `status='NA', rank='IGNORE', reason='[Expired] Stale job (>24h)'` in SQLite and syncs `self.jobs_db`.

---

## 3. Automated Test Suite Map (`tests/`)

Run the entire suite anytime with `python main.py --test` (or `./scraper_env/bin/python -m unittest discover tests`):

| Test File | Subsystem Covered | Key Assertions |
| :--- | :--- | :--- |
| `tests/test_ats_parser.py` | `ats_parser.py` | Platform regex extraction (Workday, Greenhouse, Lever, Ashby, etc.), dork formatting |
| `tests/test_ats_parser.py` / `test_scraper_performance.py` | `ats_scraper.py` | Tuning constants (`HTTP_TIMEOUT`, `CHUNK_SIZE`, `BATCH_SIZE`), fetcher JSON/HTML parsing |
| `tests/test_company_crawler.py` | `company_crawler.py` | Identifier blacklists, feed extraction, companies-only DB writes |
| `tests/test_harvest_companies.py` | `harvest_companies_massive.py` | Slug generation, checkpoint load/save, mocked ATS verification |
| `tests/test_intern_scraper_fast.py` | `intern_scraper_fast.py` | `unpack_google_url`, `clean_cite_to_url`, `is_valid_job_url`, mocked redirect resolution |
| `tests/test_job_filter.py` | `job_filter.py` | Tier 1/2/3 classification, Senior/Non-Tech/US/CA/UK/Paris, `Bangalore, IN` & `Paris, TX` guards, Deep JD experience checks |
| `tests/test_gemini_manager.py` | `gemini_manager.py` | Key loading, circular key rotation, 429/503 model fallback |
| `tests/test_jd_extractor_choice.py` | `rank_internships.py` | `SCRAPER_EXTRACTOR` routing (`auto`, `groq`, `gemini`) |
| `tests/test_groq_limits.py` | `groq_limits.py` | Header parsing (`x-ratelimit-*`), TPM vs TPD classification, parallel key checking |
| `tests/test_db.py` | `db.py` | SQLite WAL initialization, `deleted_urls` tombstoning, `load_active_jobs` |
| `tests/test_process_manager.py` | `process_manager.py` | `stop.flag` lifecycle, child process registration & cleanup |
| `tests/test_gui_search.py` | `gui.py` | `_job_matches_search` comma-OR / space-AND query matching |

---

## 4. End-to-End Study & Tracing Handbook

Follow this recommended reading and execution path to trace a job posting from discovery to final application:

### Step 1: Trace Configuration & Startup
1. Inspect `.env` (API keys `GROQ_API_KEY_1..N`, `GEMINI_API_KEY_1..N`) and run `python main.py --limits` to verify live `Groq` TPM/TPD headers via [src/ranking/groq_limits.py](../src/ranking/groq_limits.py).
2. Read `main()` in [main.py](../main.py#L39-L178) to see how `os.execv` switches into `scraper_env`, `cleanup_orphaned_scrapers()` frees dangling locks, and flags dispatch into subsystems.

### Step 2: Trace Company & Job Ingestion
1. **Company Pool**: Run `python main.py --crawl-companies --crawl-mode feeds --crawl-limit 20` and follow `crawl_public_directories()` → `verify_company_board()` → `save_company()` in [src/scrapers/company_crawler.py](../src/scrapers/company_crawler.py).
2. **Direct ATS Polling**: Run `python src/scrapers/ats_scraper.py -n 20` and trace how `httpx.Client` + `ThreadPoolExecutor` + `as_completed()` + `flush_batch()` persist raw jobs into `jobs_db.sqlite`.
3. **Google Stealth Discovery**: Read `scrape_google_jobs()` in [src/scrapers/intern_scraper_fast.py](../src/scrapers/intern_scraper_fast.py#L322-L820) to trace persistent Chromium context, `Stealth()`, search-box typing, `#pnnext`, and `resolve_url()`.

### Step 3: Trace Zero-Token Filtering
1. Read `categorize_job_tier()` and `evaluate_deep_jd_filter()` in [src/ranking/job_filter.py](../src/ranking/job_filter.py#L825-L1270).
2. Run `python main.py --filter` and verify how Tier 3 jobs transition to `status='NA', rank='IGNORE'` while Tier 1 Early Career jobs receive `[Tier 1: Early Career]` in `reason`.

### Step 4: Trace AI Extraction, Quota Rotation & Ranking
1. Trace `process_stream_pipeline()` in [src/ranking/rank_internships.py](../src/ranking/rank_internships.py#L885-L1137):
   - `fetch_job_text_adaptive()` (Playwright SPA + iframe polling)
   - `extract_job_details_with_llm()` (`GeminiManager` → `GroqManager` fallback)
   - `evaluate_deep_jd_filter()` (Phase 2 guard before spending ranking tokens)
   - `evaluate_job_with_llm()` (AsyncGroq scoring against `CANDIDATE_PROFILE`)
2. Inspect `prompts.json` and `groq_daily_usage.json` after a run to observe exact token accounting and prompt inputs/outputs.

### Step 5: Trace GTK4 UI & Storage Inspection
1. Launch `python main.py --gui` and trace how `load_active_jobs(na_limit=50)` populates `JobAppWindow`, how `_render_batch_tick()` keeps scrolling responsive, and how `on_status_changed()` / `on_quick_na_clicked()` write single-row updates via `update_job()`.
2. Inspect `jobs_db.sqlite` schema & WAL files (`jobs_db.sqlite-wal`, `jobs_db.sqlite-shm`) directly with `sqlite3 jobs_db.sqlite ".schema"` and `SELECT status, rank, COUNT(*) FROM jobs GROUP BY status, rank;`.

