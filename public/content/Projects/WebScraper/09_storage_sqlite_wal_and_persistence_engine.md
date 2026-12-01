# Module 09: Storage Engine, SQLite WAL Internals & Persistence

All scraped job postings, company ATS boards, archived URLs, checkpoints, and deleted-URL tombstones live in a single embedded SQLite database (`jobs_db.sqlite`, overridable via `JOBS_DB_PATH`). This module examines `src/core/db.py` (789 lines) and `src/core/archive_companies.py` (188 lines).

---

## 1. SQLite WAL Architecture & Connection Tuning (`get_conn`)

Every database consumer—GTK4 GUI, direct ATS scraper, Google Playwright scraper, and AI ranker—opens connections via `get_conn()` (`src/core/db.py:19-31`):

```python
def get_conn(db_path=None):
    target_db = db_path or DB_FILE
    conn = sqlite3.connect(target_db, check_same_thread=False, timeout=30.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")    # Concurrent readers + single writer
    conn.execute("PRAGMA synchronous=NORMAL")  # Safe in WAL; skips extra fsync per commit
    conn.execute("PRAGMA cache_size=-8000")    # ~8 MB negative KiB page cache in RAM
    conn.execute("PRAGMA busy_timeout=30000")  # Wait up to 30s on SQLITE_BUSY
    return conn
```

### How WAL Mode Works on Disk
```text
┌─────────────────────────┐      Read Snapshot       ┌──────────────────────────┐
│  GTK4 GUI (Reader)      │ ◄──────────────────────► │  jobs_db.sqlite          │
└─────────────────────────┘                          │  (Main B-Tree Pages)     │
                                                     └────────────▲─────────────┘
┌─────────────────────────┐   Append-only WAL Pages               │ Checkpoint (PASSIVE)
│  ats_scraper (Writer)   │ ─────────────────────────► jobs_db.sqlite-wal
└─────────────────────────┘                          jobs_db.sqlite-shm (WAL Index)
```
- **Why WAL over default `DELETE` journal?** In `DELETE` mode, a scraper writing a batch blocks the GUI from reading. In `WAL` mode, readers continue reading consistent committed pages from `jobs_db.sqlite` + `jobs_db.sqlite-wal` without waiting, while `PRAGMA synchronous=NORMAL` preserves crash durability without forcing an `fsync()` on every transaction.
- **Periodic Checkpointing**: `ats_scraper.py` (line 1131) runs `PRAGMA wal_checkpoint(PASSIVE)` every ~2,000 companies to fold WAL frames back into `jobs_db.sqlite` without blocking concurrent readers.
- **Auto-Initialization**: Importing `src.core.db` immediately executes `init_db()` at module bottom (`line 789`), ensuring tables and upgrade columns exist before any query runs.

---

## 2. Database Schema & Entity-Relationship Diagram

The database defines **6 tables** across `src/core/db.py` and `src/core/archive_companies.py`:

```mermaid
erDiagram
    jobs {
        TEXT url PK
        TEXT title
        TEXT status "Default 'New'"
        TEXT rank "Default 'UNKNOWN'"
        TEXT reason
        TEXT added_at "UTC ISO-8601"
        TEXT details "JSON blob"
        TEXT company
        TEXT ats_platform
    }

    companies {
        INTEGER id PK
        TEXT name
        TEXT ats_platform "NOT NULL"
        TEXT identifier "NOT NULL"
        TEXT career_url "NOT NULL"
        TEXT last_scraped_at
        INTEGER job_count "Default 0"
        TEXT created_at
    }

    archived_companies {
        INTEGER id PK
        TEXT name
        TEXT ats_platform "NOT NULL"
        TEXT identifier "NOT NULL"
        TEXT career_url "NOT NULL"
        TEXT last_scraped_at
        INTEGER job_count
        TEXT created_at
        TEXT archived_at
        TEXT archive_reason "unsupported_platform | duplicate_url"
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

    excluded_ats_sites {
        TEXT site PK
        TEXT created_at
    }
```

### Indexes Created by `init_db()` (`db.py:63-103`) & `setup_archive_table()` (`archive_companies.py:41-42`)
- `jobs`: `idx_status(status)`, `idx_rank(rank)`, `idx_jobs_status_rank(status, rank)`, `idx_jobs_status_added(status, added_at)` — accelerates GUI status counts, rank filtering, and 24-hour expiry queries.
- `companies`: `UNIQUE(ats_platform, identifier)`, `idx_companies_ats(ats_platform)`, `idx_companies_last_scraped(last_scraped_at)` — enables fast incremental scheduling (`max_age_hours`).
- `deleted_urls`: `idx_deleted_urls(url)` — accelerates `UNION` deduplication checks.
- `archived_companies`: `idx_archived_plat(ats_platform)`, `idx_archived_reason(archive_reason)`.

---

## 3. Tombstone Architecture (`deleted_urls`)

When a user clicks **🗑 Delete IGNORE** in the GUI (calling `delete_jobs_by_rank("IGNORE")`) or calls `delete_jobs_by_status(...)`:
1. Matching URLs are copied atomically into `deleted_urls` (`INSERT OR IGNORE INTO deleted_urls ... SELECT url, ?, 'deleted_' || rank FROM jobs WHERE rank=?`).
2. Rows are then deleted from `jobs`.
3. Every scraper queries `get_all_urls(conn)` (`SELECT url FROM jobs UNION SELECT url FROM deleted_urls`) or `job_exists(url, conn)` before inserting—guaranteeing deleted spam/Senior/US jobs are **never re-scraped** while keeping the active `jobs` table compact.

---

## 4. RAM Optimization: `load_active_jobs(na_limit=50)` vs `load_db()`

In large scrapes, `jobs` can accumulate **1.2M+ `NA` rows** (`status = 'NA'`). Deserializing every JSON `details` column via `load_db()` would consume gigabytes of RAM and freeze GUI startup.

`load_active_jobs(na_limit=50)` (`db.py:165-201`) solves this:
1. Loads **all** non-`NA` jobs (`WHERE status != 'NA'`) and parses their `details` JSON.
2. Loads only the **50 most recent** `NA` rows (`WHERE status = 'NA' ORDER BY rowid DESC LIMIT ?`).
3. When the user clicks **Load More** on the GUI `NA` tab, `get_na_jobs(limit, offset)` (`db.py:204-222`) streams additional `NA` pages directly from SQLite.
4. `get_status_counts()` (`db.py:150-162`) runs `SELECT status, count(*) FROM jobs GROUP BY status` in SQLite so header counters remain exact even when `NA` rows aren't loaded into memory.

---

## 5. Company Deduplication, Upserts & Safe Archiving

- **`save_company()` (`db.py:261-306`)**: Normalizes `identifier` (lowercase/stripped) and `career_url` (stripped, no trailing `/`). Checks `(ats_platform=? AND identifier=?) OR career_url=?`. If found, only enriches missing `name` or positive `job_count` instead of creating duplicates.
- **`save_scraper_checkpoint()` (`db.py:643-660`)**: Uses SQLite `ON CONFLICT(scraper_name) DO UPDATE SET ...` for atomic checkpoint upserts.
- **`update_job(url, conn, **kwargs)` (`db.py:512-524`)**: Dynamically builds parameterized `UPDATE jobs SET col1=?, ... WHERE url=?` queries and auto-serializes `dict` values in `details` to JSON—avoiding full-table `save_db()` rewrites on single-row GUI clicks.
- **`migrate_from_json("jobs_db.json")` (`db.py:746-785`)**: Legacy one-time `INSERT OR IGNORE` importer from flat JSON storage.
- **`run_archive_and_deduplicate()` (`src/core/archive_companies.py`)**: Moves unsupported ATS platforms and redundant `career_url` duplicates into `archived_companies`, chunking deletes by `5,000` IDs to stay well below SQLite's bind-variable limit, and finishes with `PRAGMA optimize`.

