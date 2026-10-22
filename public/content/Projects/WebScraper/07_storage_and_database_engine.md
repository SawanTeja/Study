# Module 7: High-Performance SQLite Storage Engine

## 1. Overview & Storage Philosophy

The **Storage Subsystem** ([`src/core/db.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/core/db.py)) provides persistent, high-concurrency data storage for all scraped jobs, tracked companies, checkpoints, and dismissed listings.

### Why SQLite Over PostgreSQL / MySQL?
1. **Zero External Daemon Dependencies**: Requires no database server installation, configuration, or port management; the entire database resides in a single, portable binary file (`jobs_db.sqlite`).
2. **In-Process Performance**: Zero network socket latency between the Python runtime and the storage engine. Queries execute via direct C library calls in memory.
3. **Full ACID Compliance**: Guarantees Atomicity, Consistency, Isolation, and Durability across all transactions.

---

## 2. Low-Level SQLite Optimization Pragmas

By default, SQLite uses a **rollback journal** and synchronous disk writes, which severely limits write throughput during batch scraping. The engine applies high-performance PRAGMA configurations on every connection:

```python
def get_conn(db_path=None):
    target_db = db_path or DB_FILE
    conn = sqlite3.connect(target_db, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")   # Write-Ahead Logging
    conn.execute("PRAGMA synchronous=NORMAL") # Fast, safe disk sync
    conn.execute("PRAGMA cache_size=-8000")   # 8 MB in-memory page cache
    return conn
```

### 2.1. Write-Ahead Logging (`PRAGMA journal_mode=WAL`)
In standard rollback mode, writers require exclusive locks, blocking all readers. In **WAL mode**:
- Reads and writes occur concurrently. Readers do not block writers, and writers do not block readers.
- Changes are appended sequentially to a separate `-wal` file on disk.
- Periodically, WAL frames are committed back to the main database file in an operation called a **checkpoint**.

```mermaid
flowchart LR
    subgraph Traditional["Rollback Journal (Default)"]
        Writer1["Writer\n(Exclusive Lock)"] -.->|Blocks| Reader1["Reader 1 (Blocked)"]
        Writer1 -.->|Blocks| Reader2["Reader 2 (Blocked)"]
    end

    subgraph WALMode["Write-Ahead Logging (WAL)"]
        Writer2["Writer\n(Appends to .sqlite-wal)"]
        Reader3["Reader 1\n(Reads .sqlite snapshot)"]
        Reader4["Reader 2\n(Reads .sqlite snapshot)"]
        Writer2 --- Reader3
        Writer2 --- Reader4
    end
```

### 2.2. `PRAGMA synchronous=NORMAL`
In `FULL` synchronous mode, SQLite forces an OS disk flush (`fsync`) after every transaction. In `NORMAL` mode with WAL enabled, SQLite only flushes the disk during WAL checkpoints, increasing batch insert performance by **5x to 10x** while remaining crash-safe against application crashes.

### 2.3. `PRAGMA cache_size=-8000`
Allocates an 8,000 KB (8 MB) memory buffer for database pages, ensuring frequently accessed indexes (`idx_status`, `idx_rank`) remain cached in RAM.

---

## 3. Database Schema Design

```mermaid
erDiagram
    jobs {
        TEXT url PK
        TEXT title
        TEXT status "DEFAULT 'New'"
        TEXT rank "DEFAULT 'UNKNOWN'"
        TEXT reason
        TEXT added_at
        TEXT details "JSON Blob"
        TEXT company
        TEXT ats_platform
    }

    companies {
        INTEGER id PK
        TEXT name
        TEXT ats_platform
        TEXT identifier
        TEXT career_url
        TEXT last_scraped_at
        INTEGER job_count
        TEXT created_at
    }

    deleted_urls {
        TEXT url PK
        TEXT deleted_at
        TEXT reason
    }

    scraper_checkpoints {
        TEXT scraper_name PK
        TEXT site
        TEXT query_term
        INTEGER page_start
        TEXT updated_at
    }

    companies ||--o{ jobs : "discovered from"
    jobs ||--o{ deleted_urls : "tombstoned to"
```

### 3.1. `jobs` Table
Stores all active, evaluated, and tracked opportunities.
- **`url` (PRIMARY KEY)**: Prevents duplicate job links.
- **`details` (TEXT)**: Flexible JSON blob containing structured fields extracted by Groq LLM:
  ```json
  {
    "skills_required": ["Python", "FastAPI"],
    "experience_required": "0-1 years",
    "location": "Remote",
    "ai_evaluated": true
  }
  ```
- **Indexes**:
  ```sql
  CREATE INDEX IF NOT EXISTS idx_status ON jobs(status);
  CREATE INDEX IF NOT EXISTS idx_rank ON jobs(rank);
  ```

---

### 3.2. `companies` Table
Maintains the pool of target tech companies for direct ATS scraping:
- **`UNIQUE(ats_platform, identifier)`**: Strictly prevents duplicate company entries (e.g. Stripe cannot be registered twice on Greenhouse).

---

### 3.3. `deleted_urls` (The Tombstone Table)
A primary challenge in web scraping is handling jobs deleted by the user. If a user rejects or deletes a job, running the scraper the next morning would normally re-discover the link and re-insert it as `New`.

The **Tombstone Pattern** permanently records dismissed URLs:
```python
def job_exists(url, conn):
    """Return True if a job URL already exists in the DB or was previously deleted."""
    row = conn.execute(
        "SELECT 1 FROM jobs WHERE url=? UNION SELECT 1 FROM deleted_urls WHERE url=?",
        (url, url)
    ).fetchone()
    return row is not None
```
When jobs are deleted via `delete_jobs_by_rank()` or `delete_jobs_by_status()`, their URLs are atomically archived into `deleted_urls` before removal from `jobs`:
```sql
INSERT OR IGNORE INTO deleted_urls (url, deleted_at, reason)
SELECT url, ?, 'deleted_' || rank FROM jobs WHERE rank=?;
DELETE FROM jobs WHERE rank=?;
```

---

### 3.4. `scraper_checkpoints` Table
Maintains progress markers for scrapers:
```sql
CREATE TABLE IF NOT EXISTS scraper_checkpoints (
    scraper_name    TEXT PRIMARY KEY,
    site            TEXT,
    query_term      TEXT,
    page_start      INTEGER DEFAULT 0,
    updated_at      TEXT
);
```
Uses SQLite's `ON CONFLICT DO UPDATE` (Upsert):
```sql
INSERT INTO scraper_checkpoints (scraper_name, site, query_term, page_start, updated_at)
VALUES (?, ?, ?, ?, ?)
ON CONFLICT(scraper_name) DO UPDATE SET
    site=excluded.site,
    query_term=excluded.query_term,
    page_start=excluded.page_start,
    updated_at=excluded.updated_at;
```

---

## 4. Database Seeding & Backfill Operations

### 4.1. Starter Company Seeding
The engine includes a curated seed pool of 45+ premier technology companies across Greenhouse, Lever, Ashby, and SmartRecruiters (Stripe, Figma, Datadog, Vercel, Notion, Spotify, Netflix, Palantir):
```bash
python main.py --seed
```

### 4.2. Automated Company Backfill
When thousands of raw jobs are ingested from Google Search, [`extract_companies_from_existing_jobs()`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/core/db.py#L262-L327) scans all stored job URLs in parallel (`ThreadPoolExecutor(max_workers=25)`), inspects redirects, extracts the parent ATS platform and company identifier, and auto-populates the `companies` table.
```bash
python main.py --backfill
```
