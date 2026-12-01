# Module 03: ATS Parsing & Direct Ingestion Engine

This module covers how raw job URLs are deterministically classified into corporate Applicant Tracking Systems (`src/scrapers/ats_parser.py`) and how those career boards are polled concurrently at high throughput without headless browsers (`src/scrapers/ats_scraper.py`).

---

## 1. Why Direct ATS Ingestion Beats Search-Engine Scraping

| Dimension | Google Search Scraping (`intern_scraper_fast.py`) | Direct ATS Polling (`ats_scraper.py`) |
| :--- | :--- | :--- |
| **Mechanism** | Playwright Chromium + Stealth DOM scraping | Pooled `httpx.Client` HTTP/REST/XML/HTML requests |
| **Throughput** | ~10 results per ~5–15 seconds (human-paced) | **60 concurrent workers**, ~20–60 companies/sec |
| **Rate Limits / CAPTCHAs** | Aggressive (`/sorry/index` reCAPTCHA) | Zero Google dependency; public career board feeds |
| **Metadata Quality** | Title + URL + truncated snippet only | Structured `title`, `url`, and native `location` |
| **RAM / CPU Overhead** | ~300–700 MB per Chromium instance | ~40–80 MB total in Python + `httpcore` sockets |

The two engines complement each other: Google discovery and company crawlers populate the `companies` table, and `ats_scraper.py` polls those saved boards directly in seconds.

---

## 2. ATS Platform Parser (`src/scrapers/ats_parser.py`)

`ats_parser.py` deterministically identifies **25+ ATS URL patterns** and normalizes each URL into a canonical company descriptor `(ats_platform, identifier, career_url)`.

### 2.1 `ATS_PATTERNS` Registry & Composite Identifiers

Each entry in `ATS_PATTERNS` (`ats_parser.py:19-396`) is a 3-tuple `(platform_name, compiled_regex, extractor_lambda)`:

| Platform | URL Pattern Matched | Extracted `identifier` Format | Normalized `career_url` |
| :--- | :--- | :--- | :--- |
| `greenhouse` | `(boards\|job-boards\|boards.eu).greenhouse.io/<slug>/jobs/<id>` | `<slug>` | `https://boards.greenhouse.io/<slug>` |
| `lever` | `jobs.lever.co/<slug>/<uuid>` | `<slug>` | `https://jobs.lever.co/<slug>` |
| `ashby` | `jobs.ashbyhq.com/<slug>/<uuid>` | `<slug>` | `https://jobs.ashbyhq.com/<slug>` |
| `smartrecruiters` | `(jobs\|careers).smartrecruiters.com/<slug>/<id>` | `<slug>` (case-preserved) | `https://jobs.smartrecruiters.com/<slug>` |
| `workday` | `<tenant>.<server>.myworkdayjobs.com/(en-US/)?<site>` | `tenant\|server\|site` | `https://<tenant>.<server>.myworkdayjobs.com/<site>` |
| `bamboohr` | `<slug>.bamboohr.com/(careers\|jobs)/<id>` | `<slug>` | `https://<slug>.bamboohr.com/careers` |
| `breezy` | `<slug>.breezy.hr/p/<id>` | `<slug>` | `https://<slug>.breezy.hr` |
| `recruitee` | `<slug>.recruitee.com/o/<id>` | `<slug>` | `https://<slug>.recruitee.com` |
| `jobvite` | `jobs.jobvite.com/<slug>/job/<id>` | `<slug>` | `https://jobs.jobvite.com/<slug>` |
| `workable` | `apply.workable.com/<slug>/j/<id>` or `<slug>.workable.com` | `<slug>` | `https://apply.workable.com/<slug>` |
| `icims` | `<slug>.icims.com/jobs/<id>` | `<slug>` | `https://<slug>.icims.com/jobs/search` |
| `oraclecloud` | `<tenant>.fa.<region>.oraclecloud.com/.../sites/<site>/job/<id>` | `tenant\|region\|site` | `https://<tenant>.fa.<region>.oraclecloud.com/.../sites/<site>` |
| `keka` | `<slug>.keka.com/careers/(jobdetails\|applyjob)/<id>` | `<slug>` | `https://<slug>.keka.com/careers` |
| `personio` | `<slug>.jobs.personio.(de\|com\|es\|fr\|it\|co.uk)` | `<slug>` | `https://<slug>.jobs.personio.de` |
| `rippling` | `ats.rippling.com/<slug>/jobs/<id>` | `<slug>` | `https://ats.rippling.com/<slug>/jobs` |
| `teamtailor` | `<slug>.teamtailor.com/jobs/<id>` | `<slug>` | `https://<slug>.teamtailor.com` |
| `pinpoint` | `<slug>.pinpointhq.com/.../jobs/<id>` | `<slug>` | `https://<slug>.pinpointhq.com` |
| `jazzhr` | `<slug>.applytojob.com/apply/<id>` | `<slug>` | `https://<slug>.applytojob.com` |
| `comeet` | `comeet.com/jobs/<slug>/<id>` | `<slug>` | `https://www.comeet.com/jobs/<slug>` |
| `jobylon` | `(emp\|jobs).jobylon.com/(companies/)?<slug>` | `<slug>` | `https://emp.jobylon.com/companies/<slug>/` |
| `taleo` | `<tenant>.taleo.net/careersection/<site>` | `tenant\|site` | `.../careersection/<site>/jobsearch.ftl` |
| `csod` | `<tenant>.csod.com/ux/ats/careersite/<site>` | `tenant\|site` | `.../ux/ats/careersite/<site>/home` |
| `zohorecruit` | `<slug>.zohorecruit.(com\|in)/jobs` | `<slug>` | `https://<slug>.zohorecruit.com/jobs/Careers` |
| `freshteam` | `<slug>.freshteam.com/jobs/<id>` | `<slug>` | `https://<slug>.freshteam.com/jobs` |
| `paylocity` | `recruiting.paylocity.com/recruiting/jobs/All/<guid>` | `<guid>` | `https://recruiting.paylocity.com/recruiting/jobs/All/<guid>` |
| `eightfold` | `<slug>.eightfold.ai/careers/job/<id>` | `<slug>` | `https://<slug>.eightfold.ai/careers` |
| `join_com` | `join.com/companies/<slug>/jobs/<id>` | `<slug>` | `https://join.com/companies/<slug>` |
| `paycom` | `paycomonline.net/v4/ats/web.php/jobs?clientkey=<key>` | `<key>` | `https://www.paycomonline.net/...clientkey=<key>` |
| `adp` | `workforcenow.adp.com/...?cid=<cid>` | `<cid>` | `https://workforcenow.adp.com/...?cid=<cid>` |

Notice how multi-tenant enterprise platforms (`workday`, `oraclecloud`, `taleo`, `csod`) encode **multiple routing parameters** into a single pipe-delimited `identifier` (e.g., `nvidia|wd5|NVIDIAExternalCareerSite`) so `companies` needs only a single `UNIQUE(ats_platform, identifier)` constraint.

### 2.2 Google Redirect Unpacking & Title Cleanup

1. **`resolve_redirect_url(url, timeout=3.0)` (`ats_parser.py:410-438`)**:
   - Decodes `google.com/url?q=...` synchronously using `urllib.parse.parse_qs`.
   - For encrypted `google.com/goto` redirects, attaches `_NoFollowRedirect` (`HTTPRedirectHandler`) to capture the HTTP `Location` header without downloading the destination HTML.
2. **`build_google_dork(site, query_term)` (`ats_parser.py:441-457`)**:
   - Strips schemes/paths (`https://boards.greenhouse.io/` → `boards.greenhouse.io`) and wraps `OR` clauses in parentheses: `site:boards.greenhouse.io (C++ OR Java)`.
3. **`clean_company_name_from_title(title)` (`ats_parser.py:460-485`)**:
   - Extracts human-readable company names from `"Job Application for <Role> at <Company>"`, `"<Company> - <Role>"`, or `"<Role> @ <Company>"`.
4. **`batch_test_and_extract_companies()` (`ats_parser.py:516-595`)**:
   - Queries jobs missing `company` or containing `google.com`, resolves redirects concurrently with `ThreadPoolExecutor(max_workers=25)`, deduplicates against `(ats_platform, identifier)` and `career_url`, and updates `jobs` + `companies`.

---

## 3. Direct ATS Scraper Architecture (`src/scrapers/ats_scraper.py`)

`ats_scraper.py` implements **21 active platform fetchers** mapped in `PLATFORM_FETCHERS` (`ats_scraper.py:844-867`) plus a pooled concurrent orchestrator (`run_ats_scraper`).

### 3.1 Data Flow Diagram

```mermaid
flowchart LR
    SQLiteRead[("SQLite companies\n(never-scraped first,\noldest last_scraped_at next)")] --> ChunkLoop["Chunk Slicer\n(CHUNK_SIZE = 1000)"]
    ChunkLoop --> Pool["ThreadPoolExecutor\n(default 60 workers)"]
    Pool <-->|"Keep-Alive TLS Pool\n(timeout=3s, connect=2s)"| HTTPX["httpx.Client\n(max_connections=120)"]
    HTTPX <--> Endpoints["21 ATS Endpoints\n(JSON / POST / XML / HTML)"]
    Pool -->|"as_completed()"| Dedup["In-Memory URL Set\n(known_urls from jobs ∪ deleted_urls)"]
    Dedup -->|New URLs| Buffer["Batch Buffers\n(job_buffer, company_updates)"]
    Buffer -->|"len >= BATCH_SIZE (250)"| Flush["executemany() + commit()\n+ PRAGMA wal_checkpoint(PASSIVE)"]
    Flush --> SQLiteWrite[("jobs_db.sqlite (WAL)")]
```

### 3.2 How Each of the 21 `PLATFORM_FETCHERS` Works

Every fetcher shares the uniform signature `fetcher(identifier: str, client: httpx.Client = None) -> list[dict]` returning dicts with `{"title", "url", "location"}`, and supports both pooled `httpx.Client` and fallback `urllib.request`:

1. **Pure JSON GET APIs**:
   - **Greenhouse (`fetch_greenhouse_jobs`, line 107)**: `GET https://boards-api.greenhouse.io/v1/boards/{identifier}/jobs`. If the JSON board API is disabled or returns an error, automatically falls back to `scrape_greenhouse_html()` (`boards.greenhouse.io/{identifier}`) using regex over `<a href=".../jobs/(\d+)">`.
   - **Lever (`fetch_lever_jobs`, line 167)**: `GET https://api.lever.co/v0/postings/{identifier}` → reads `text`, `hostedUrl`, `categories.location`.
   - **Ashby (`fetch_ashby_jobs`, line 199)**: `GET https://api.ashbyhq.com/posting-api/job-board/{identifier}` → reads `jobs[].title`, `jobUrl`, `location`.
   - **SmartRecruiters (`fetch_smartrecruiters_jobs`, line 229)**: `GET https://api.smartrecruiters.com/v1/companies/{identifier}/postings` → builds `https://jobs.smartrecruiters.com/{identifier}/{id}`.
   - **BambooHR (`fetch_bamboohr_jobs`, line 308)**: `GET https://{identifier}.bamboohr.com/careers/list` (`Accept: application/json`) → reads `result[].jobOpeningName`.
   - **Breezy HR (`fetch_breezy_jobs`, line 338)**: `GET https://{identifier}.breezy.hr/json` → reads `name`, `id`, `location.name`.
   - **Recruitee (`fetch_recruitee_jobs`, line 374)**: `GET https://{identifier}.recruitee.com/api/offers/` → reads `offers[].title`, `careers_url`, `location`.
   - **Pinpoint (`fetch_pinpoint_jobs`, line 512)**: `GET https://{identifier}.pinpointhq.com/postings.json` → reads `data[].title`, `url`, `location.name`.
   - **Rippling (`fetch_rippling_jobs`, line 715)**: `GET https://ats.rippling.com/api/v1/board/{identifier}/jobs`.
   - **Oracle Cloud HCM (`fetch_oraclecloud_jobs`, line 607)**: Splits `tenant|region|site` and calls `GET https://{host}/hcmRestApi/resources/latest/recruitingCEJobRequisitions?onlyData=true&expand=requisitionList.secondaryLocations&finder=findReqs;siteNumber={site}`.
   - **ADP Workforce Now (`fetch_adp_jobs`, line 807)**: `GET https://workforcenow.adp.com/mascsr/default/careercenter/public/events/staffing/v1/job-requisitions?cid={identifier}`.

2. **JSON POST APIs**:
   - **Workday CXS (`fetch_workday_jobs`, line 261)**: Splits `tenant|server|site` and sends `POST https://{base_host}/wday/cxs/{tenant}/{site}/jobs` with payload `{"appliedFacets": {}, "limit": 20, "offset": 0, "searchText": ""}`. Reconstructs `https://{base_host}/en-US/{site}{externalPath}`.
   - **Workable (`fetch_workable_jobs`, line 406)**: Sends `POST https://apply.workable.com/api/v3/accounts/{identifier}/jobs` with `{}` body.

3. **Two-Step Dynamic Token / HTML + JSON APIs**:
   - **Keka (`fetch_keka_jobs`, line 644)**: Step 1 fetches `https://{identifier}.keka.com/careers` and regex-extracts the embedded UUID GUID (`[0-9a-f]{8}-...`). Step 2 calls `GET https://{identifier}.keka.com/careers/api/embedjobs/default/active/{guid}`.
   - **Eightfold AI (`fetch_eightfold_jobs`, line 739)**: Step 1 fetches `https://{identifier}.eightfold.ai/careers` and extracts `window._EF_GROUP_ID`. Step 2 calls `GET https://{identifier}.eightfold.ai/api/pcsx/search?domain={domain}&query=&start=0&num=50`.

4. **Embedded JSON / XML / HTML Scrapers**:
   - **Paylocity (`fetch_paylocity_jobs`, line 446)**: Regex-extracts `window.pageData = ({.*?});` JSON from HTML.
   - **Personio (`fetch_personio_jobs`, line 685)**: Tries `.de/xml` then `.com/xml` and parses `<position>` elements with `xml.etree.ElementTree.fromstring()`.
   - **Teamtailor (`fetch_teamtailor_jobs`, line 478)**, **Jobvite (`fetch_jobvite_jobs`, line 550)**, **iCIMS (`fetch_icims_jobs`, line 577)**, **JazzHR (`fetch_jazzhr_jobs`, line 785)**: Fast regex extraction over anchor tags (`?in_iframe=1` for iCIMS).

### 3.3 Incremental Scheduling, Tuning Constants & Batch Flushing

In `run_ats_scraper()` (`ats_scraper.py:904-1162`):
- **Priority Ordering**: Queries `companies` with `max_age_hours=12.0` (skips companies scraped within the last 12 hours unless `--all` is passed), ordered by:
  ```sql
  ORDER BY CASE WHEN last_scraped_at IS NULL THEN 0 ELSE 1 END, last_scraped_at ASC, name ASC
  ```
  Never-scraped companies always run first, followed by the stalest boards.
- **Fail-Fast Network Constants** (`ats_scraper.py:88-92`):
  - `HTTP_TIMEOUT = 3.0`, `HTTP_CONNECT_TIMEOUT = 2.0`, `URLLIB_TIMEOUT = 3` — prevents a handful of dead domains from blocking worker threads.
- **Chunked Submission (`CHUNK_SIZE = 1000`)**: Submits 1,000 companies at a time to `ThreadPoolExecutor` so memory stays flat and `stop.flag` checks remain responsive.
- **Batched Writes (`BATCH_SIZE = 250`)**: Worker threads **never touch SQLite**. Only the main orchestrator thread consumes `as_completed(future_to_company)` results, checks `url in known_urls`, buffers into `job_buffer` and `company_updates`, and calls `flush_batch()` (`executemany` + `conn.commit()`) every 250 items.
- **WAL Maintenance**: Every ~2,000 companies, executes `PRAGMA wal_checkpoint(PASSIVE)` to prevent `-wal` file bloat without blocking readers.
- **Graceful Signals**: Registers `SIGINT`/`SIGTERM` handlers that write `stop.flag` and raise `KeyboardInterrupt` so the `finally:` block flushes all buffered jobs before closing `http_client` and `conn`.

---

## 4. CLI Usage Examples

```bash
# Run direct ATS scraper with default 60 workers and 12h age filter
python main.py --ats

# Force full re-scrape across Greenhouse only with 80 workers
python src/scrapers/ats_scraper.py --all -p greenhouse -w 80

# Only store titles matching TECH_KEYWORDS
python src/scrapers/ats_scraper.py --filter-tech

# Backfill companies table from existing DB job URLs
python main.py --backfill
```

