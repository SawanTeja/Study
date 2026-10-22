# Module 1: System Architecture & End-to-End Data Flow

## 1. Executive Overview

The **Web Scraper Job Search & Groq AI Application Tracker** is an autonomous, distributed-style scraping, deterministic filtering, and AI evaluation engine designed to ingest thousands of job postings across 30+ Applicant Tracking Systems (ATS), eliminate disqualified roles using zero tokens, and evaluate high-potential engineering opportunities against a candidate profile using high-speed Groq LPU inference.

### Core Capabilities
1. **Multi-Source Ingestion Engine**:
   - **Direct ATS Ingestion**: REST/JSON API polling directly from ATS career boards (Greenhouse, Lever, Ashby, SmartRecruiters, Workday, BambooHR, Breezy, Recruitee, Workable, Jobvite, iCIMS, Oracle Cloud HCM, Keka) without browser overhead or CAPTCHAs.
   - **Google Discovery Scraper**: Automated headless Chromium browsing with anti-bot evasion (`playwright-stealth`), randomized human actions, and persistent browser checkpoints to discover newly published jobs.
2. **Deterministic 0-Token Pre-Filter & Deep Guard**:
   - Strips accents/diacritics and executes optimized regular expression rules.
   - 3-tier classification: **Tier 1 (Early Career/Intern)**, **Tier 2 (General Tech/SWE)**, **Tier 3 (Immediate Disqualification / NA)**.
   - Eliminates Senior/Lead positions, non-technical professions (sales, legal, nursing, trades), and geographic mismatches (US/Canada).
3. **High-Speed Groq AI Pipeline**:
   - Multi-key circular rotation across arbitrary numbers of API keys (1 to 100+).
   - Dynamic discrimination between rolling 60-second Tokens-Per-Minute (TPM) cooldowns and daily Tokens-Per-Day (TPD) quota exhaustion.
   - Automatic fallback from primary model (`qwen/qwen3.8-27b`) to fallback model (`openai/gpt-oss-20b`).
   - Structured JSON schema extraction followed by prompt-based candidate fit scoring.
4. **Concurrent High-Performance Storage**:
   - Embedded SQLite engine utilizing **Write-Ahead Logging (WAL)** mode for concurrent multi-threaded writes and non-blocking reads.
   - Checkpoint-based resumption and deleted-URL tombstoning to prevent duplicate scraping.
5. **Desktop Dashboard**:
   - Linux GTK4 GUI with asynchronous worker threads, batch row rendering, and debounced keyword filtering.

---

## 2. End-to-End System Architecture

The following diagram illustrates the interaction between external job providers, the scraping subsystems, the filtering pipeline, the Groq LPU inference cluster, the SQLite WAL storage engine, and the GTK4 presentation layer:

```mermaid
flowchart TB
    subgraph External["External Web & APIs"]
        ATS_APIs["Direct ATS Endpoints\n(Greenhouse, Lever, Ashby, etc.)"]
        Google_Web["Google Search Results\n(Indexed Career Pages)"]
        Groq_Cloud["Groq Cloud API\n(LPU High-Speed Inference)"]
    end

    subgraph Scrapers["Ingestion Subsystem"]
        DirectATS["ats_scraper.py\nThreadPoolExecutor (15-25 workers)"]
        GoogleScraper["intern_scraper_fast.py\nPlaywright + Stealth Context"]
        Parser["ats_parser.py\nRegex & HTTP Redirect Resolver"]
    end

    subgraph Filters["Deterministic 0-Token Filtering Engine"]
        PreFilter["job_filter.py (Pre-Filter)\n3-Tier Title & Location Categorizer"]
        DeepFilter["job_filter.py (Deep Guard)\nExperience, Clearance & JD Filter"]
    end

    subgraph Storage["Persistence Subsystem"]
        SQLiteDB[("jobs_db.sqlite\nPRAGMA journal_mode=WAL")]
        UsageJSON["groq_daily_usage.json\nLocal Quota Tracking"]
    end

    subgraph AIPipeline["Groq AI Ranking Subsystem"]
        Manager["GroqManager\nMulti-Key Circular Ring"]
        Stage1["Stage 1: Extract Structured JD\nPlaywright DOM + JSON Schema"]
        Stage3["Stage 3: AI Candidate Rank\n0-Browser AsyncGroq Scoring"]
    end

    subgraph UI["Presentation Subsystem"]
        GTK["gui.py\nLinux GTK4 + GLib Event Loop"]
    end

    %% Ingestion flows
    ATS_APIs -->|Fast JSON/REST| DirectATS
    Google_Web -->|Stealth Playwright| GoogleScraper
    GoogleScraper -->|Extract Redirects| Parser
    Parser --> DirectATS

    %% Storage & Pre-filter
    DirectATS -->|Raw Listings| PreFilter
    GoogleScraper -->|Raw Listings| PreFilter
    PreFilter -->|Write New/Ignore| SQLiteDB

    %% AI Pipeline
    SQLiteDB -->|Active Unranked Jobs| Stage1
    Stage1 --> DeepFilter
    DeepFilter -->|Disqualified (0-Tokens)| SQLiteDB
    DeepFilter -->|Qualified Clean JDs| Stage3
    Stage3 <-->|Inference Requests| Manager
    Manager <-->|Multi-Key Rotation| Groq_Cloud
    Manager -.->|Record Usage| UsageJSON
    Stage3 -->|Rank: HIGH/MED/LOW| SQLiteDB

    %% Presentation
    SQLiteDB <-->|Thread-Safe Query / Update| GTK
```

---

## 3. High-Level Data Flow

Every job opportunity flows through well-defined stages from discovery to application tracking:

```mermaid
sequenceDiagram
    autonumber
    participant Ext as Target ATS / Web
    participant Scraper as Scraper Engine
    participant Filter as Deterministic Filter
    participant DB as SQLite Storage (WAL)
    participant AI as Groq AI Engine
    participant GUI as GTK4 Dashboard

    Note over Scraper: Discovery & Ingestion
    Scraper->>Ext: Request Job Listings (REST API / Playwright)
    Ext-->>Scraper: Job Titles, URLs, Locations
    Scraper->>Filter: Check Title & Location (Regex Rules)

    alt Disqualified by Pre-Filter (Senior / Non-Tech / US / Canada)
        Filter-->>DB: INSERT URL (rank='IGNORE', status='NA')
    else Passes Pre-Filter
        Filter-->>DB: INSERT URL (rank='UNKNOWN' or Tier 1 'HIGH', status='New')
    end

    Note over AI: Stage 1: Extraction & Deep Filter
    AI->>DB: Query Active Unranked Jobs
    DB-->>AI: List of Candidates
    AI->>Ext: Fetch Job Page Text (Playwright / Iframe)
    Ext-->>AI: Raw JD Text
    AI->>Filter: Pre-Extraction Guard (Raw Text)
    alt Requires >= 1 yr or Trade Role
        Filter-->>DB: UPDATE rank='IGNORE', status='NA'
    else Passes Pre-Extraction Guard
        AI->>AI: Extract Structured JSON Schema (Groq LLM)
        AI->>Filter: Post-Extraction Guard (JSON Details)
        alt Disqualified by Experience / Clearance
            Filter-->>DB: UPDATE rank='IGNORE', status='NA'
        else Clean Candidate
            Note over AI: Stage 3: Fit Evaluation
            AI->>AI: Evaluate Fit against Resume Profile (Groq LLM)
            AI-->>DB: UPDATE rank='HIGH'|'MEDIUM'|'LOW', status='New'
        end
    end

    Note over GUI: Application Tracking
    GUI->>DB: Fetch Filtered Jobs (Debounced Search)
    DB-->>GUI: Job Rows
    GUI->>GUI: User Updates Status ('Applied', 'Ongoing', 'Rejected')
    GUI->>DB: UPDATE status
```

---

## 4. Key Subsystems and Module Inventory

| Module Path | Primary Responsibility | Concurrency Model | Dependencies |
| :--- | :--- | :--- | :--- |
| [`main.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/main.py) | CLI argument routing, automated test runner, environment bootstrapping. | Single Process CLI | `argparse`, `sys`, `os` |
| [`src/core/db.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/core/db.py) | SQLite connection pooling, WAL mode enforcement, schema migrations, tombstoning, checkpoints. | Thread-safe connection factory | `sqlite3`, `json` |
| [`src/scrapers/ats_scraper.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/scrapers/ats_scraper.py) | High-speed direct querying across 13+ ATS platforms without browser overhead. | `concurrent.futures.ThreadPoolExecutor` | `urllib.request`, `json`, `re` |
| [`src/scrapers/ats_parser.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/scrapers/ats_parser.py) | Deterministic ATS platform identification, regex parsing, Google redirect unwrapping. | Multi-threaded resolver | `urllib.request`, `urllib.parse` |
| [`src/scrapers/intern_scraper_fast.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/scrapers/intern_scraper_fast.py) | Headless Chromium web scraping for Google search queries, anti-bot stealth, CAPTCHA mitigation. | Asyncio event loop | `playwright`, `playwright-stealth` |
| [`src/ranking/job_filter.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/ranking/job_filter.py) | Deterministic 3-tier categorization, geographic disambiguation, experience guards (0 tokens). | Synchronous CPU-bound regex | `re`, `unicodedata` |
| [`src/ranking/rank_internships.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/ranking/rank_internships.py) | 3-stage LLM pipeline (JD extraction, deep filtering, candidate fit evaluation), circular key rotation. | Asyncio + AsyncGroq client | `groq`, `playwright`, `asyncio` |
| [`src/ranking/groq_limits.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/ranking/groq_limits.py) | Live parallel rate limit & token quota monitor across all configured keys. | `ThreadPoolExecutor` | `groq`, `dotenv` |
| [`src/ranking/groq_tracker.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/ranking/groq_tracker.py) | Local persistent daily token ledger resetting at 00:00 UTC. | Atomic file I/O | `json`, `pathlib` |
| [`src/gui/gui.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/gui/gui.py) | Linux GTK4 desktop interface, live search, application state management, live quota monitor. | GTK Main Loop + Background Worker Threads | `gi.repository.Gtk`, `GLib` |

---

## 5. Job Record Lifecycle & State Machine

Every job posting in the database adheres to a strict state transition matrix governing its `status` and `rank` fields:

```mermaid
stateDiagram-v2
    [*] --> New_Discovered: Ingestion (ATS or Google)
    
    New_Discovered --> NA_PreFiltered: 0-Token Pre-Filter Match\n(Senior / Non-Tech / US / Canada)
    New_Discovered --> Unranked_Candidate: Passes Pre-Filter\n(Tier 2 SWE -> rank='UNKNOWN')
    New_Discovered --> Tier1_Candidate: Passes Pre-Filter\n(Tier 1 Intern -> rank='HIGH')
    
    Unranked_Candidate --> NA_DeepFiltered: Stage 1 Pre/Post Guard Match\n(>=1 yr exp / Clearance / Trade)
    Tier1_Candidate --> NA_DeepFiltered: Stage 1 Pre/Post Guard Match
    
    Unranked_Candidate --> AI_Evaluated: Stage 3 Groq Fit Evaluation
    Tier1_Candidate --> AI_Evaluated: Stage 3 Groq Fit Evaluation
    
    AI_Evaluated --> Applied: User Action in GUI
    AI_Evaluated --> NA_Dismissed: User Dismisses in GUI
    
    Applied --> Ongoing: Interviewing
    Ongoing --> Rejected: Rejected by Company
    Ongoing --> Offer: Accepted
    
    NA_PreFiltered --> [*]: Tombstoned in deleted_urls
    NA_DeepFiltered --> [*]: Tombstoned in deleted_urls
    NA_Dismissed --> [*]: Tombstoned in deleted_urls
```

### Definitions:
- **`status`**: Represents user-actionable workflow state: `New`, `Applied`, `Ongoing`, `Rejected`, `NA`.
- **`rank`**: Represents algorithmic fit priority: `HIGH`, `MEDIUM`, `LOW`, `UNKNOWN`, `IGNORE`, `ERROR`.
- **`deleted_urls`**: Tombstone table ensuring dismissed or ignored opportunities are never re-ingested by scrapers on subsequent runs.
