# Module 01: System Architecture & End-to-End Data Flow

## 1. Executive Overview

The **ATS Job Scraper & AI Application Tracker** (`/home/sawan/Tejashvi/web-scraper-job-search`) is a multi-engine ingestion, zero-token deterministic filtering, multi-provider LLM extraction/ranking, and GTK4 desktop tracking system. It is engineered to harvest and continuously monitor thousands of corporate Applicant Tracking System (ATS) career boards without burning LLM tokens on noise or getting stalled by search-engine rate limits.

### Core Architectural Pillars

1. **Multi-Source Ingestion Engine**:
   - **Direct ATS API Poller (`src/scrapers/ats_scraper.py`)**: Uses `httpx.Client` connection pooling + `ThreadPoolExecutor` (default `60` workers) to poll public REST/JSON/XML/HTML endpoints across **21+ ATS platforms** (`PLATFORM_FETCHERS`: Greenhouse, Lever, Ashby, SmartRecruiters, Workday CXS, BambooHR, Breezy HR, Recruitee, Workable, Paylocity, Teamtailor, Pinpoint, Jobvite, iCIMS, Oracle Cloud HCM, Keka, Personio, Rippling, JazzHR, Eightfold AI, ADP Workforce Now).
   - **Stealth Google Discovery Engine (`src/scrapers/intern_scraper_fast.py`, `intern_scraper.py`, `intern_scraper_overnight.py`)**: Uses `playwright.async_api` + `playwright_stealth` with a persistent Chromium profile (`browser_cache/`), human-like typing, `#pnnext` pagination, periodic tab recycling, and zero-network `<cite>` breadcrumb URL reconstruction.
   - **Company Discovery & Massive Harvesters (`src/scrapers/company_crawler.py`, `src/scrapers/keka_scraper.py`, `harvest_companies_massive.py`, `import_csv_companies.py`, `crawl_and_verify_massive_ats.py`)**: Discovers and validates live company career boards from GitHub directories, passive DNS APIs (`HackerTarget`, `Subdomain.center`, `RapidDNS`), DuckDuckGo HTML search, and `companies_sorted.csv` without inserting junk job rows.

2. **Deterministic Zero-Token Filtering Engine (`src/ranking/job_filter.py`)**:
   - Normalizes Unicode via `NFKD` diacritic stripping and evaluates compiled regex engines in two phases:
     - **Phase 1 Pre-Filter (`categorize_job_tier`, `apply_deterministic_filter_to_db`)**: Eliminates Senior/Lead/Manager/Mid-level (`pleno`, `semi-senior`, `SDE II+`), Non-Tech roles, Career Hub landing pages, and ineligible geographies (US, Canada, UK, Paris) using **0 AI tokens**, separating survivors into **Tier 1 (Early Career / Intern)** and **Tier 2 (General Tech / SWE)**.
     - **Phase 2 Deep JD Guard (`evaluate_deep_jd_filter`, `apply_deep_jd_filter_to_db`)**: Inspects extracted JSON details and raw JD text for `>= 1 year` experience requirements, security clearances, US citizenship mandates, and hidden non-tech duties before spending ranking tokens.

3. **Dual-Provider AI Extraction & Multi-Key Rotation Engine (`src/ranking/gemini_manager.py`, `src/ranking/rank_internships.py`, `src/ranking/groq_limits.py`, `src/ranking/groq_tracker.py`)**:
   - **Stage 1 (Structured JD Extraction)**: Uses Playwright (`fetch_job_text_adaptive`) with media/image route blocking and adaptive SPA/iframe polling, then extracts a 12-field JSON schema via `GeminiManager` (`gemini-3.5-flash-lite` -> `gemini-3.1-flash-lite`) or `GroqManager` (`qwen/qwen3.8-27b` -> `openai/gpt-oss-20b`), controlled by `SCRAPER_EXTRACTOR` (`auto`, `groq`, `gemini`).
   - **Stage 3 (Candidate Fit Ranking)**: Evaluates surviving clean JDs against `CANDIDATE_PROFILE` purely in Python + `AsyncGroq` (**0 browser overhead**), assigning `HIGH`, `MEDIUM`, `LOW`, or `IGNORE`.
   - **Quota Resilience**: Circular key rotation (up to `100` numbered keys per provider), rolling 60s TPM/RPM cooldown handling vs daily TPD/RPD exhaustion tracking (`groq_daily_usage.json`), and live `x-ratelimit-*` header inspection.

4. **Concurrent SQLite WAL Persistence (`src/core/db.py`, `src/core/archive_companies.py`)**:
   - Embedded `jobs_db.sqlite` configured with `PRAGMA journal_mode=WAL`, `PRAGMA synchronous=NORMAL`, 8 MB page cache (`cache_size=-8000`), and 30-second busy timeout.
   - Tombstones deleted/ignored URLs in `deleted_urls` so scrapers never re-add dismissed postings, and loads only active jobs + paginated `NA` rows (`load_active_jobs(na_limit=50)`) to prevent RAM bloat.

5. **GTK4 Desktop Application & Process Lifecycle (`src/gui/gui.py`, `src/core/process_manager.py`)**:
   - Native Linux GTK4 interface (`PyGObject`) using `GLib.idle_add` 20-row batched rendering, 150 ms debounced keyword search, background daemon threads, `subprocess.Popen` workers, `stop.flag` cooperative cancellation, and `psutil` orphaned-process cleanup.

---

## 2. Repository Layout & Module Map

```text
web-scraper-job-search/
├── main.py                              # Master CLI & GTK4 GUI launcher + venv auto-switch
├── requirements.txt                     # Direct pip dependencies
├── .env / groq_daily_usage.json         # API keys & UTC daily quota tracking
├── jobs_db.sqlite (+ -wal, -shm)        # Primary SQLite WAL database
├── prompts.json                         # Audit log of LLM extraction/ranking prompts & outputs
├── companies_sorted.csv                 # Large company seed corpus for massive harvesting
│
├── src/
│   ├── core/
│   │   ├── db.py                        # SQLite WAL engine, schema, migrations, tombstones
│   │   ├── process_manager.py           # Subprocess tracking, SIGINT/SIGTERM/atexit, psutil reaper
│   │   └── archive_companies.py         # Archives unsupported platforms & deduplicates URLs
│   ├── scrapers/
│   │   ├── ats_parser.py                # 25+ ATS regex patterns, redirect resolver, dork builder
│   │   ├── ats_scraper.py               # 21-platform pooled HTTPX direct board scraper
│   │   ├── company_crawler.py           # Public GitHub feed + Playwright Google dork company crawler
│   │   ├── keka_scraper.py              # Passive DNS + DuckDuckGo Indian tech & Keka discovery
│   │   ├── intern_scraper_fast.py       # Async Playwright stealth Google scraper (Fast pace)
│   │   ├── intern_scraper.py            # Wrapper with Medium pace
│   │   └── intern_scraper_overnight.py  # Wrapper with Overnight pace
│   ├── ranking/
│   │   ├── job_filter.py                # 3-tier deterministic pre-filter & Phase-2 deep JD guard
│   │   ├── gemini_manager.py            # Multi-key/multi-model Gemini async extraction manager
│   │   ├── rank_internships.py          # GroqManager + Stage 1/3/Stream Playwright+LLM pipeline
│   │   ├── groq_limits.py               # Parallel 1-token header probe across all Groq keys
│   │   ├── groq_tracker.py              # Atomic daily UTC token usage persistence
│   │   └── reset_ranks.py               # Resets non-Applied jobs back to UNKNOWN
│   ├── gui/
│   │   └── gui.py                       # GTK4 desktop UI, batched rendering, modal dialogs
│   ├── database/ & ranker/              # Legacy compatibility re-export shims
│
├── harvest_companies_massive.py         # 4-engine resumable overnight company harvester
├── import_csv_companies.py              # Resumable CSV domain prober with anti-collision check
├── crawl_and_verify_massive_ats.py      # Multi-corpus (/tmp) ATS endpoint verifier
├── prune_csv_ats_companies.py           # Removes already-harvested ATS companies from CSV
└── tests/                               # 12 unittest modules covering every subsystem
```

> **Legacy Compatibility Shims**: Root scripts (`intern_scraper.py`, `intern_scraper_fast.py`, `intern_scraper_overnight.py`, `ats_parser.py`) and packages (`src/database/`, `src/ranker/`) re-export symbols from `src/core/`, `src/scrapers/`, and `src/ranking/` so old CLI invocations continue working seamlessly.

---

## 3. Bootstrapping & CLI Dispatch (`main.py`)

Before importing third-party libraries, `main.py` (lines 25–36) performs **self-healing virtual environment re-execution**:
1. Checks if `scraper_env/bin/python` exists and `sys.executable != venv_python`.
2. Attempts `import groq, playwright, dotenv`; if `ImportError` occurs, immediately replaces the current OS process image using `os.execv(venv_python, [venv_python] + sys.argv)`.
3. Prepends `ROOT_DIR` and `SRC_DIR` to `sys.path`.
4. Runs `cleanup_orphaned_scrapers(repo_root=ROOT_DIR)` and `setup_process_signals()` so stale scraper processes holding SQLite locks from crashed terminals are terminated before anything writes to `jobs_db.sqlite`.

### CLI Command Matrix (`main.py`)

| Flag | Target Function / Module | Execution Model |
| :--- | :--- | :--- |
| `(none)` / `--gui` | `JobApp().run(sys.argv)` (`src/gui/gui.py`) | GTK4 GLib main loop + daemon threads + `Popen` |
| `--ats` | `run_ats_scraper()` (`src/scrapers/ats_scraper.py`) | `ThreadPoolExecutor(60)` + `httpx.Client` pool |
| `--crawl-companies` | `run_company_crawler(...)` (`src/scrapers/company_crawler.py`) | `urllib` feeds + `asyncio` Playwright + `ThreadPoolExecutor(20)` |
| `--backfill` | `extract_companies_from_existing_jobs(max_workers=25)` (`src/core/db.py`) | `ThreadPoolExecutor(25)` redirect resolution |
| `--seed` | `seed_starter_companies()` (`src/core/db.py`) | Synchronous SQLite insert |
| `--scrape` | `asyncio.run(scrape_google_jobs())` (`src/scrapers/intern_scraper_fast.py`) | `asyncio` + Playwright persistent Chromium |
| `--filter` | `apply_deterministic_filter_to_db(sync_locations=False)` (`src/ranking/job_filter.py`) | Synchronous regex scan over `jobs` table |
| `--extract` | `rank_jobs(mode="extract")` (`src/ranking/rank_internships.py`) | `asyncio` Playwright + Gemini/Groq extraction |
| `--jd-filter` | `apply_deep_jd_filter_to_db()` (`src/ranking/job_filter.py`) | Synchronous regex scan over extracted JSON |
| `--ai-rank` | `rank_jobs(mode="rank")` (`src/ranking/rank_internships.py`) | `asyncio` + `AsyncGroq` (0 browser overhead) |
| `--rank` | `rank_jobs(mode="full")` (`src/ranking/rank_internships.py`) | Unified stream: Extract → Deep Filter → AI Rank |
| `--limits` | `run_limits_cli()` (`src/ranking/groq_limits.py`) | `ThreadPoolExecutor(10)` 1-token Groq probes |
| `--test` | `unittest.defaultTestLoader.discover("tests")` | Standard `unittest` runner |

Two environment variables bridge CLI/GUI options into the ranking subsystem:
- `SCRAPER_TIER_MODE`: `"tier1"` (scopes Stage 1/3/Stream to Tier 1 Early Career/Intern roles only) or `"all"`.
- `SCRAPER_EXTRACTOR`: `"auto"` (Gemini first, Groq fallback), `"groq"`, or `"gemini"`.

---

## 4. End-to-End System Architecture Diagram

```mermaid
flowchart TB
    subgraph External["External Web, ATS APIs & LLM Cloud"]
        ATS["21+ Direct ATS APIs\n(Greenhouse, Lever, Ashby, Workday,\nKeka, Oracle, Eightfold, etc.)"]
        Google["Google Search SERP\n(Stealth Chromium + Persistent Cache)"]
        Recon["Public Feeds & Recon\n(GitHub READMEs, HackerTarget,\nRapidDNS, DuckDuckGo, CSV)"]
        Gemini["Google Gemini API\n(gemini-3.5-flash-lite -> 3.1-flash-lite)"]
        Groq["Groq LPU API\n(qwen/qwen3.8-27b -> openai/gpt-oss-20b)"]
    end

    subgraph Ingestion["Ingestion & Discovery Subsystem"]
        Crawler["Company Crawlers & Harvesters\n(company_crawler, keka_scraper,\nharvest_companies_massive, import_csv)"]
        DirectATS["Direct ATS Poller\n(ats_scraper.py\nhttpx.Client + 60 Threads)"]
        GoogleScraper["Google Discovery Scraper\n(intern_scraper_fast.py\nAsync Playwright + Stealth)"]
        Parser["ATS URL Parser\n(ats_parser.py\n25+ Regex + Redirect Resolver)"]
    end

    subgraph Storage["Persistence Subsystem (SQLite WAL)"]
        DB[("jobs_db.sqlite\nPRAGMA journal_mode=WAL\n6 Tables + Indexes")]
        Usage["groq_daily_usage.json\nAtomic UTC Token Ledger"]
    end

    subgraph Filtering["Deterministic 0-Token Filtering (job_filter.py)"]
        PreFilter["Phase 1: Pre-Filter\n3-Tier Title & Location Router"]
        DeepFilter["Phase 2: Deep JD Guard\nExp >= 1yr, Clearance, Skills"]
    end

    subgraph AI["AI Extraction & Ranking Subsystem (rank_internships.py)"]
        AdaptiveFetch["fetch_job_text_adaptive()\nPlaywright SPA + iframe Poller"]
        GemMgr["GeminiManager\nMulti-Key Rotation"]
        GroqMgr["GroqManager\nTPM vs TPD Circular Ring"]
    end

    subgraph UI["Presentation & Control"]
        GUI["GTK4 Desktop App (gui.py)\nGLib Idle Batching + Search"]
        ProcMgr["process_manager.py\nstop.flag + SIGTERM/psutil"]
    end

    Recon --> Crawler
    Crawler -->|Verified Boards| DB
    ATS -->|Pooled HTTPX| DirectATS
    Google -->|Stealth DOM + cite| GoogleScraper
    GoogleScraper --> Parser
    Parser --> DB
    DirectATS -->|Batch 250 Inserts| DB
    GoogleScraper -->|Per-Page Commit| DB

    DB -->|New / UNKNOWN Jobs| PreFilter
    PreFilter -->|Tier 1/2/3 Updates| DB

    DB -->|Active Unranked| AdaptiveFetch
    AdaptiveFetch --> GemMgr
    GemMgr <--> Gemini
    GemMgr -->|Fallback / groq mode| GroqMgr
    GroqMgr <--> Groq
    GroqMgr -.->|Atomic Write| Usage

    GemMgr -->|12-Field JSON| DeepFilter
    GroqMgr -->|12-Field JSON| DeepFilter
    DeepFilter -->|Clean JDs| GroqMgr
    DeepFilter -->|Disqualified -> NA| DB
    GroqMgr -->|HIGH/MED/LOW/IGNORE| DB

    DB <-->|load_active_jobs / update_job| GUI
    GUI <-->|Popen + stop.flag| ProcMgr
```

---

## 5. End-to-End Job Data Lifecycle & State Machine

Every job posting enters `jobs_db.sqlite` with `status='New'` and `rank='UNKNOWN'` (raw ingestion never discards tech postings upfront unless a Google search result is an obvious career hub or non-tech title inside `intern_scraper_fast.py`). From there, it moves deterministically and/or via AI through clear states:

```mermaid
stateDiagram-v2
    [*] --> Ingested: Scraped by ats_scraper / intern_scraper_fast\n(status='New', rank='UNKNOWN')

    Ingested --> Tier3_NA: Phase 1 Pre-Filter (--filter)\nSenior / Non-Tech / US / CA / UK / Paris / Hub\n(rank='IGNORE', status='NA')
    Ingested --> Tier1_Queue: Phase 1 Pre-Filter\nIntern / Junior / Grad\n(rank='UNKNOWN', reason='[Tier 1: Early Career]')
    Ingested --> Tier2_Queue: Phase 1 Pre-Filter\nGeneral SWE / Tech\n(rank='UNKNOWN', reason='[Tier 2: Tech / SWE Role]')

    Tier1_Queue --> Extracted: Stage 1 Playwright + Gemini/Groq\n(details=12-field JSON)
    Tier2_Queue --> Extracted: Stage 1 (when Tier 1 & 2 mode)

    Tier1_Queue --> Error_NA: Text < 100 chars or JSON parse fail\n(rank='ERROR', status='NA')
    Tier2_Queue --> Error_NA: Timeout / Extraction failure

    Extracted --> DeepFiltered_NA: Phase 2 Deep JD Guard (--jd-filter)\nExp >= 1yr / Clearance / Location / Hard Non-Tech\n(rank='IGNORE', status='NA')
    Extracted --> AIRanked: Stage 3 AsyncGroq (--ai-rank)\nHIGH / MEDIUM / LOW (status='New')
    Extracted --> AIRanked_Ignore: Stage 3 AsyncGroq\nIGNORE (status='NA')

    AIRanked --> Applied: User clicks Status -> Applied
    Applied --> Ongoing: User updates Status -> Ongoing
    Ongoing --> Rejected: User updates Status -> Rejected
    AIRanked --> Expired_NA: GUI 24h auto-expiry\n(expire_stale_jobs)
    Tier3_NA --> Tombstoned: User clicks Delete IGNORE\n(moved to deleted_urls)
```

---

## 6. Sequence Diagram: Unified Stream Pipeline (`python main.py --rank`)

```mermaid
sequenceDiagram
    autonumber
    participant CLI as main.py
    participant Filter as job_filter.py
    participant DB as jobs_db.sqlite (WAL)
    participant PW as Playwright Chromium
    participant Gem as GeminiManager
    participant Groq as GroqManager

    CLI->>Filter: apply_deterministic_filter_to_db(only_unknown=True)
    Filter->>DB: SELECT New/UNKNOWN rows -> Mark Tier 3 as IGNORE/NA
    CLI->>DB: load_db(conn, status="New")
    Note over CLI: Sort candidates: Priority 0 (Tier 1) before Priority 1 (Tier 2)
    CLI->>PW: Launch headless Chromium + route block (image/media/imageset) + Stealth

    loop For each candidate job (until stop.flag or done)
        CLI->>Filter: evaluate_deterministic_ignore(title, location)
        alt Ignored by title/location
            CLI->>DB: update_job(rank='IGNORE', status='NA')
        else Needs structured JD
            CLI->>PW: fetch_job_text_adaptive(page, url, max_chars=2800)
            PW-->>CLI: Cleaned body / SPA / iframe text
            alt extractor == 'auto' or 'gemini'
                CLI->>Gem: extract_job_details(title, jd_text)
                Gem-->>CLI: 12-field JSON (or None on exhaustion/503)
            end
            opt Gemini unavailable or extractor == 'groq'
                CLI->>Groq: chat_completion(extraction_prompt)
                Groq-->>CLI: 12-field JSON
            end
        end

        CLI->>Filter: evaluate_deep_jd_filter(title, jd_text, details)
        alt Disqualified (Exp >= 1yr / US / CA / UK / Paris / Clearance)
            CLI->>DB: update_job(rank='IGNORE', status='NA', details=details)
        else Clean Surviving Candidate
            CLI->>Groq: evaluate_job_with_llm(details, "", title)
            Groq-->>CLI: RANK (HIGH|MEDIUM|LOW|IGNORE) + REASON
            CLI->>DB: update_job(rank=rank, status='New'|'NA', details['ai_evaluated']=True)
        end
    end
```

---

## 7. Study Guide Module Index

| Module | File | Focus Area |
| :--- | :--- | :--- |
| **01** | [01_system_architecture_and_data_flow.md](./01_system_architecture_and_data_flow.md) | Master architecture, CLI dispatch, end-to-end data flows, state transitions |
| **02** | [02_libraries_internals_and_usage_guide.md](./02_libraries_internals_and_usage_guide.md) | Deep-dive into every library used (`httpx`, `playwright`, `playwright-stealth`, `groq`, `google-genai`, `sqlite3`, `PyGObject`, `asyncio`, `concurrent.futures`, `psutil`, `python-dotenv`, `rich`, stdlib) |
| **03** | [03_ats_parsing_and_direct_ingestion_engine.md](./03_ats_parsing_and_direct_ingestion_engine.md) | `ats_parser.py` & `ats_scraper.py`: 25+ ATS patterns, 21 fetchers, HTTPX pooling, chunked batching |
| **04** | [04_company_discovery_and_massive_harvesting_engine.md](./04_company_discovery_and_massive_harvesting_engine.md) | `company_crawler.py`, `keka_scraper.py`, massive CSV harvesters, anti-collision, archiving |
| **05** | [05_browser_automation_and_stealth_engine.md](./05_browser_automation_and_stealth_engine.md) | Playwright Chromium, Stealth, Google SERP automation, `<cite>` resolution, adaptive JD fetching |
| **06** | [06_deterministic_zero_token_filtering_engine.md](./06_deterministic_zero_token_filtering_engine.md) | `job_filter.py`: 3-tier regex engine, Unicode NFKD, multi-country geo disambiguation, Deep JD Guard |
| **07** | [07_ai_extraction_ranking_and_quota_engine.md](./07_ai_extraction_ranking_and_quota_engine.md) | `GeminiManager`, `GroqManager`, circular key rings, TPM vs TPD, `groq_limits.py`, `groq_tracker.py` |
| **08** | [08_concurrency_async_and_process_lifecycle_engine.md](./08_concurrency_async_and_process_lifecycle_engine.md) | Thread pools, `asyncio` event loops, GTK4 daemon/idle marshaling, `process_manager.py`, race analysis |
| **09** | [09_storage_sqlite_wal_and_persistence_engine.md](./09_storage_sqlite_wal_and_persistence_engine.md) | `db.py` schema, indexes, SQLite WAL internals, tombstoning, checkpoints, RAM optimizations |
| **10** | [10_gtk4_gui_and_end_to_end_study_handbook.md](./10_gtk4_gui_and_end_to_end_study_handbook.md) | `gui.py` architecture, widgets, batching, debounced search, test suite map, debugging checklist |

