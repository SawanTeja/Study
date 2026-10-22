# Module 9: End-to-End Codebase Walkthrough & Systems Interview Handbook

## 1. Complete CLI Command Reference

All subsystems are coordinated through the central CLI entrypoint ([`main.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/main.py)):

| Command | Subsystem Triggered | Description |
| :--- | :--- | :--- |
| `python main.py` or `python main.py --gui` | Desktop Presentation Engine | Launches Linux GTK4 GUI dashboard. |
| `python main.py --ats` | Direct ATS Scraper Engine | Concurrently queries all saved company boards (Greenhouse, Lever, Ashby, Workday, etc.). |
| `python main.py --scrape` | Google Discovery Engine | Runs Playwright Chromium search scraper across ATS query dorks. |
| `python main.py --filter` | 0-Token Pre-Filter | Executes deterministic 3-tier categorization on unranked jobs. |
| `python main.py --extract` | Stage 1 Extraction | Headless Playwright fetch + Groq LLM structured JSON extraction. |
| `python main.py --jd-filter` | Stage 2 Deep JD Filter | Deterministic qualification filter on extracted requirements. |
| `python main.py --ai-rank` | Stage 3 AI Rank | Evaluates clean jobs against resume profile (100% Python + AsyncGroq, 0 browser overhead). |
| `python main.py --rank` | Full Stream Pipeline | Real-time stream: Extract JD ➔ Filter Immediately ➔ AI Rank. |
| `python main.py --limits` | Groq Quota Inspector | Parallel 1-token health check across all Groq API keys. |
| `python main.py --seed` | Company Seeder | Seeds database with 45+ premier technology companies. |
| `python main.py --backfill` | Company Discovery | Extracts and saves new ATS companies from existing database jobs. |
| `python main.py --test` | Automated Test Suite | Discovers and runs all unit tests in `tests/`. |

---

## 2. End-to-End Lifecycle of a Job Posting

To understand the architecture end-to-end, follow the lifecycle of a single job opportunity (e.g., *Stripe - Software Engineer Intern*) from discovery to final application tracking:

```mermaid
sequenceDiagram
    autonumber
    participant Net as ATS Endpoint (Greenhouse API)
    participant Scraper as ats_scraper.py
    participant Pre as job_filter.py (Pre-Filter)
    participant DB as jobs_db.sqlite (WAL)
    participant S1 as rank_internships.py (Stage 1)
    participant Groq as Groq LPU (Qwen 3.8 27B)
    participant Deep as job_filter.py (Deep Guard)
    participant S3 as rank_internships.py (Stage 3)
    participant GUI as gui.py (GTK4 Window)

    Note over Net,Scraper: Phase 1: Ingestion
    Scraper->>Net: GET /v1/boards/stripe/jobs (ThreadPoolExecutor)
    Net-->>Scraper: JSON: Title, URL, Location ("San Francisco, CA")
    
    Note over Scraper,Pre: Phase 2: Deterministic Pre-Filtering
    Scraper->>Pre: categorize_job_tier("Software Engineer Intern", "Amsterdam, Netherlands")
    Pre-->>Scraper: Tier 1 Match! rank='HIGH', status='New'
    Scraper->>DB: INSERT OR IGNORE INTO jobs (status='New', rank='HIGH')

    Note over DB,S1: Phase 3: Extraction & Deep Guard
    S1->>DB: SELECT url, title FROM jobs WHERE details IS NULL
    S1->>Net: Playwright Headless Navigation (Extract DOM + Iframes)
    Net-->>S1: Raw JD Body Text
    S1->>Pre: Pre-Extraction Guard (Raw Text) -> Passes!
    S1->>Groq: ChatCompletion: Extract JSON Schema
    Groq-->>S1: Clean Structured JSON Schema
    S1->>Deep: Post-Extraction Guard (Check experience < 1 yr, clearance)
    Deep-->>S1: Passes! Zero disqualifying criteria found.
    S1->>DB: UPDATE jobs SET details=JSON

    Note over S1,S3: Phase 4: AI Fit Scoring
    S3->>Groq: ChatCompletion: Evaluate Fit against Candidate Profile
    Groq-->>S3: RANK: HIGH | REASON: Strong fit with backend engineering and systems background.
    S3->>DB: UPDATE jobs SET rank='HIGH', reason='[AI Verified] ...'

    Note over DB,GUI: Phase 5: GUI Presentation
    GUI->>DB: SELECT * FROM jobs WHERE status='New'
    DB-->>GUI: Job Records
    GUI->>GUI: Slice-Render Card (Green 'HIGH' Badge)
    GUI->>DB: User clicks 'Apply' -> UPDATE jobs SET status='Applied'
```

---

## 3. How to Extend the Codebase

### 3.1. Adding a New ATS Platform
To add support for a new ATS (e.g. `NewATS`):
1. Open [`src/scrapers/ats_parser.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/scrapers/ats_parser.py) and append a regex tuple to `ATS_PATTERNS`:
   ```python
   (
       "newats",
       re.compile(r"https?://careers\.newats\.com/([^/?#]+)(?:/job/(\d+))?", re.I),
       lambda m: {
           "ats_platform": "newats",
           "identifier": m.group(1).lower(),
           "company_name": m.group(1).title(),
           "career_url": f"https://careers.newats.com/{m.group(1).lower()}",
           "job_id": m.group(2) if m.lastindex >= 2 else None,
       }
   )
   ```
2. Open [`src/scrapers/ats_scraper.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/scrapers/ats_scraper.py) and define the fetcher:
   ```python
   def fetch_newats_jobs(identifier: str) -> list[dict]:
       url = f"https://api.newats.com/v1/{identifier}/jobs"
       req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
       results = []
       try:
           with urllib.request.urlopen(req, timeout=8) as r:
               data = json.loads(r.read().decode("utf-8"))
               for j in data.get("jobs", []):
                   results.append({"title": j["title"], "url": j["url"]})
       except Exception:
           pass
       return results
   ```
3. Register the fetcher in `PLATFORM_FETCHERS`:
   ```python
   PLATFORM_FETCHERS["newats"] = fetch_newats_jobs
   ```

---

### 3.2. Customizing Candidate Profile & AI Scoring Rules
Open [`src/ranking/rank_internships.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/ranking/rank_internships.py#L204-L233) and update `CANDIDATE_PROFILE`:
```python
CANDIDATE_PROFILE = """
Candidate Background:
- Education: Integrated M.Sc. Mathematics and Computing
- Core Skills: Python, JavaScript, TypeScript, Node.js, SQL, Systems Architecture
- Project Focus: High-performance backend engineering, REST APIs, scrapers
"""
```

---

## 4. Systems Programming Interview Preparation (Concepts Mastered in this Project)

This codebase serves as a portfolio demonstration of systems engineering principles. Below are core architectural concepts and answers for technical interviews:

### 1. Networking & Socket I/O
- **Redirect Unwrapping without Body Downloads**:
  - Intercepting HTTP 301/302 headers using a custom handler (`_NoFollowRedirect`) drops the TCP socket immediately upon reading the `Location` header, saving bandwidth and execution time.
- **REST vs. Browser Scraping**:
  - Direct HTTP REST API ingestion operates with minimal memory and sub-second execution, whereas browser-based scraping is reserved exclusively for discovery queries that require dynamic client-side hydration.

### 2. Concurrency & Synchronization
- **The Python GIL**:
  - The Global Interpreter Lock protects Python object memory. It does not block multithreading when tasks are I/O-bound because socket and file operations release the GIL (`Py_BEGIN_ALLOW_THREADS`).
- **ThreadPoolExecutor vs. Asyncio**:
  - `ThreadPoolExecutor` is ideal for blocking I/O calls (e.g. `urllib` queries to diverse ATS hosts with differing TLS handshakes).
  - `asyncio` is ideal for high-density WebSocket interactions (Playwright's CDP channel) and streaming async LLM clients (`AsyncGroq`).
- **Asynchronous GUI Dispatching**:
  - GUI frameworks (GTK, Qt, Cocoa) run on an event loop tied to the display server. Discarding work to background OS threads and marshaling state back via `GLib.idle_add()` prevents compositor stalling.

### 3. Storage & Database Internals
- **Write-Ahead Logging (WAL)**:
  - In WAL mode, changes are written sequentially to a journal log (`-wal`), decoupling readers from writers. Readers read consistent snapshots from the main `.sqlite` file without acquiring locks, eliminating read-write contention.
- **Tombstoning Pattern**:
  - Hard deleting records in distributed scraping causes resurrection bugs. Recording deleted identifiers in a separate tombstone table (`deleted_urls`) guarantees idempotent scraping cycles.

### 4. API Resilience & Rate Limiting
- **TPM vs. TPD Discrimination**:
  - Differentiating between a rolling per-minute token bucket (cooldown = 60s) and a daily quota ceiling (cooldown = 24h at 00:00 UTC) prevents false model fallbacks and maximizes inference throughput.
- **Atomic File Swaps**:
  - Writing state to temporary files and renaming them (`temp_file.replace()`) leverages POSIX atomic filesystem operations, preventing corruption during power cuts or process terminations.

---

## 5. Troubleshooting & FAQ

### Q: Google displays a CAPTCHA during `python main.py --scrape`.
- **Solution**: The engine triggers a desktop notification and pauses execution (`await page.wait_for_selector('div#search', timeout=0)`). Open the Chromium window, check the "I am human" box, and the scraper will resume automatically without losing data.

### Q: What if all Groq API keys are exhausted?
- **Solution**: The engine automatically falls back to `openai/gpt-oss-20b`, granting a fresh 200,000 tokens per key. You can also inspect live quotas with `python main.py --limits`.

### Q: How do I reset all ranks or re-evaluate jobs?
- Run `python src/ranking/reset_ranks.py` or trigger **Rank Reset** from the GUI Priority Sorting tab.
