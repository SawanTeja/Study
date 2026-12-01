# Module 04: Company Discovery, Massive Harvesting & Archiving Engine

Because `ats_scraper.py` can only poll companies already stored in the `companies` table, the repository includes a multi-layered **Company Discovery & Hygiene Subsystem** designed to find, verify, deduplicate, and maintain tens of thousands of active ATS career boards without polluting the `jobs` table.

---

## 1. Subsystem Component Overview

| Script | Purpose | Discovery Sources | Validation Strictness |
| :--- | :--- | :--- | :--- |
| `src/scrapers/company_crawler.py` | Core CLI crawler (`--crawl-companies`) | Seed Workday list (32), GitHub `CRAWL_FEEDS` (5), Playwright Google dorks | `is_valid_identifier()` + `verify_company_board()` (HTTP non-404) |
| `src/scrapers/keka_scraper.py` | Indian tech & Keka Hire engine | Curated Indian startups (13) & Keka slugs (98), HackerTarget, Subdomain.center, RapidDNS, DuckDuckGo | Extracts `<title>` + embedded Keka GUID (`validate_keka_portal`) |
| `harvest_companies_massive.py` | 4-engine resumable overnight harvester | GitHub feeds (12), HN Algolia/DuckDuckGo, `companies_sorted.csv`, tech slug permutations | `verify_candidate_portal()` requires **>= 1 active job** |
| `import_csv_companies.py` | Resumable CSV domain/slug prober | `companies_sorted.csv` (7.1M companies) | Requires active jobs > 0 + `is_name_compatible()` anti-collision |
| `crawl_and_verify_massive_ats.py` | Bulk `/tmp` corpus verifier | `/tmp/all_ats.csv`, `workday_companies.json`, `bamboohr_companies.json`, `icims_companies.json` | Pooled `httpx.Client` (60 workers) endpoint checks |
| `prune_csv_ats_companies.py` | CSV maintenance tool | Cross-references `companies_sorted.csv` against SQLite `companies` + `jobs` | Streaming `.tmp` rewrite + `.bak` backup + `is_compatible()` |
| `src/core/archive_companies.py` | Database hygiene tool | Active `companies` table vs `PLATFORM_FETCHERS` | Moves unsupported & duplicate `career_url`s to `archived_companies` |

---

## 2. Core Discovery Crawler (`src/scrapers/company_crawler.py`)

`run_company_crawler(target_platform="ALL", mode="all", limit=None, verify_http=True)` follows a strict 3-step pipeline with the policy **"VALID COMPANIES ONLY (0 jobs created)"**:

```mermaid
flowchart TB
    Start["run_company_crawler(platform, mode, limit)"] --> E1{"mode in ['all', 'feeds']?"}
    E1 -->|Yes| Feeds["crawl_public_directories()\n• 32 SEED_WORKDAY_COMPANIES\n• 5 GitHub READMEs (PittCSC, SimplifyJobs)"]
    E1 -->|No| E2
    Feeds --> E2{"mode in ['all', 'google']?"}
    E2 -->|Yes| Dork["asyncio.run(crawl_google_dorks())\nPlaywright headless + Stealth\nsite:myworkdayjobs.com / greenhouse / etc."]
    E2 -->|No| Dedup
    Dork --> Dedup["In-Memory Deduplication\nkey = (ats_platform, identifier.lower())"]
    Dedup --> Sort["Prioritize unknown candidates first\n(not in known_keys / known_urls)"]
    Sort --> Verify["ThreadPoolExecutor(max_workers=20)\nverify_company_board()"]
    Verify -->|Valid| Save["save_company() -> SQLite companies"]
    Verify -->|404 / Dead| Skip["Increment failed_validation"]
```

### Key Guardrails in `company_crawler.py`
- **`BLACKLIST_IDENTIFIERS` & `is_valid_identifier()` (lines 45–116)**: Rejects system tokens (`login`, `signin`, `auth`, `static`, `embed`, `wday`, `en-us`), single-character slugs, purely numeric IDs, and staging environments (`-sandbox`, `-uat`, `-staging`).
- **`verify_company_board()` (lines 119–294)**: Actively probes platform APIs via `urllib.request`:
  - Greenhouse (`boards-api.greenhouse.io/v1/boards/{id}`): extracts the official `"name"` from JSON.
  - Eightfold AI (`{id}.eightfold.ai/careers`): checks `_EF_GROUP_ID != "volkscience.com"` and `<title>` so generic template pages aren't falsely registered.
  - Workday: treats HTTP `301/302/303/307/308/401/403` as valid active tenants (since corporate Workday portals often redirect or gate root URLs).
- **Early Limit Shutdown (lines 602–608)**: Stops as soon as `new_added >= limit` by calling `executor.shutdown(wait=False, cancel_futures=True)`.

---

## 3. Keka & Indian Tech Discovery Engine (`src/scrapers/keka_scraper.py`)

Indian startups frequently host career portals on `<company>.keka.com/careers`, which requires extracting an internal GUID before jobs can be fetched. `run_keka_discovery_and_scrape()` orchestrates 4 steps:

1. **Multi-Source Passive Reconnaissance (`lines 132-206`)**:
   - `CURATED_KEKA_CANDIDATES` (98 pre-vetted Indian tech companies)
   - `fetch_from_hackertarget()`: `https://api.hackertarget.com/hostsearch/?q=keka.com`
   - `fetch_from_subdomain_center()`: `https://api.subdomain.center/?domain=keka.com`
   - `fetch_from_rapiddns()`: `https://rapiddns.io/subdomain/keka.com?full=1`
   - `fetch_from_duckduckgo()`: POSTs `KEKA_DISCOVERY_QUERIES` (`site:keka.com/careers bangalore`, `fresher`, `internship`, etc.) to `https://html.duckduckgo.com/html/` with 1s pacing.
2. **Concurrent Portal Validation (`validate_keka_portal`, lines 228–249)**:
   - Uses `ThreadPoolExecutor(max_workers=25)` to fetch `https://{subdomain}.keka.com/careers`, verify HTTP 200, extract a valid UUID GUID (`[0-9a-f]{8}-...`), and normalize `<title>` via `clean_company_name()`.
3. **Database Registration (`lines 313-326`)**:
   - Registers all verified Keka portals plus 13 `CURATED_INDIAN_STARTUPS` on Lever/Greenhouse/Ashby (Paytm, Meesho, CRED, Groww, DevRev, Atlan, SigNoz, etc.).
4. **Targeted Job Ingestion (`lines 338-419`)**:
   - Unless `--discover-only` or `--no-jobs` is passed, concurrently scrapes all Keka + curated Indian companies using `PLATFORM_FETCHERS` and inserts raw jobs (`status='New'`, `rank='UNKNOWN'`).

---

## 4. Massive Overnight Harvesting & CSV Probing

### 4.1 `harvest_companies_massive.py` (4-Engine Overnight Harvester)
Designed to run unattended overnight without Google or CAPTCHAs:
- **Engine 1 (`run_engine_feeds`)**: Pulls 12 GitHub tech company repositories (`SimplifyJobs`, `PittCSC`, `RemoteInTech`, `Hiring Without Whiteboards`, `tramcar/tech-companies`, etc.).
- **Engine 2 (`run_engine_hn_algolia` & `run_engine_duckduckgo`)**: Searches Hacker News Algolia API and DuckDuckGo for ATS portal links.
- **Engine 3 (`run_engine_csv`)**: Streams `companies_sorted.csv` (7.1M companies), filters by tech industry / employee count, generates candidate slugs (`generate_candidate_slugs`), and probes ATS APIs.
- **Engine 4 (`run_engine_wordlist`)**: Combines `TECH_SLUG_SEEDS` × `TECH_SLUG_MODIFIERS` (`-ai`, `-tech`, `-labs`, `-cloud`, etc.) to probe startup slugs.
- **Strict Verification (`verify_candidate_portal`)**: Unlike `company_crawler.py`, this harvester requires **at least 1 active job** (`len(jobs) >= 1`) and samples 1–2 jobs before saving.
- **Crash-Safe Resumability**: Saves progress atomically to `harvest_companies_checkpoint.json` via `.tmp` write + `os.replace(tmp, CHECKPOINT_FILE)`.

### 4.2 `import_csv_companies.py` (Anti-Collision CSV Prober)
When probing short slugs derived from `companies_sorted.csv` (e.g. `tcs`, `att`), generic ATS boards can belong to unrelated companies (e.g., `tcs` → *Thornbury Community Services*). `import_csv_companies.py` prevents this via:
1. **`probe_domain_careers()` (line 351)**: First fetches `https://{domain}/careers` (and `/jobs` on 404) with `httpx.Client` to detect official redirects or embedded ATS links directly from the company's own website (authoritative match).
2. **`probe_ats_slug()` + `is_name_compatible()` (lines 164–348)**: When probing guessed slugs against Greenhouse, Lever, Ashby, SmartRecruiters, and Keka, tokenizes both CSV company name and live ATS board name (stripping `GENERIC_WORDS` like `inc`, `llc`, `solutions`) and requires token or domain-root overlap before accepting the match.
3. **Rich Terminal Progress (`rich.progress`)**: Displays live `Progress` bars, ETA, and verified counts while persisting row progress in `csv_import_checkpoint.json`.

### 4.3 `crawl_and_verify_massive_ats.py`
Pools pre-extracted datasets from `/tmp/all_ats.csv`, `/tmp/workday_companies.json`, `/tmp/bamboohr_companies.json`, and `/tmp/icims_companies.json`, shuffles them with `random.seed(42)` to interleave platforms evenly, verifies endpoints concurrently via `httpx.Client` (60 workers), and batch-inserts verified boards into `jobs_db.sqlite`.

---

## 5. Dataset Hygiene: CSV Pruning & Safe Archiving

### 5.1 `prune_csv_ats_companies.py`
Prevents redundant probing on massive CSV reruns:
1. Loads active companies (`job_count > 0`) and distinct ATS job companies from `jobs_db.sqlite`.
2. Streams `companies_sorted.csv` line-by-line into `companies_sorted.csv.tmp`, filtering out rows matched via `is_compatible()` (token overlap ≥ 4 chars or domain-root + name validation).
3. Creates `companies_sorted.csv.bak` before replacing the original CSV.

### 5.2 `src/core/archive_companies.py`
Keeps the active `companies` table fast and clean with zero data loss:
1. Creates `archived_companies` table (mirroring `companies` plus `archived_at` and `archive_reason`).
2. **Step 1 (`unsupported_platform`)**: Moves any company whose `ats_platform` is not in `PLATFORM_FETCHERS` out of `companies` in chunks of `5,000` IDs (respecting SQLite parameter limits).
3. **Step 2 (`duplicate_url`)**: Groups rows sharing the same `career_url`, sorts by `(job_count > 0) DESC, (last_scraped_at IS NOT NULL) DESC, id ASC` so the healthiest record stays, and archives/deletes excess rows.
4. **Step 3**: Runs `PRAGMA optimize` and commits.

---

## 6. CLI Examples

```bash
# Crawl Workday portals from public feeds and Google dorks (max 100 new companies)
python main.py --crawl-companies --crawl-platform workday --crawl-limit 100

# Discover and scrape Indian tech startups & Keka boards
python src/scrapers/keka_scraper.py --workers 30

# Archive unsupported platforms and deduplicate career URLs safely
python src/core/archive_companies.py
```

