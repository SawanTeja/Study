# Module 08: Concurrency Models, Async Execution & Process Lifecycle Engine

This codebase is a textbook study in choosing the right concurrency primitive per workload. Rather than forcing everything into one paradigm, it combines **four distinct execution models** across threads, async coroutines, GTK idle callbacks, and OS subprocesses.

---

## 1. Concurrency Matrix Across the Codebase

| Subsystem | Concurrency Mechanism | Workers / Pace | Why This Model? |
| :--- | :--- | :--- | :--- |
| **Direct ATS Polling** (`ats_scraper.py`) | `ThreadPoolExecutor` + `httpx.Client` | `60` workers (default, `ATS_WORKERS`) | Synchronous HTTP sockets release Python's GIL during network I/O; `httpx` shares a thread-safe keep-alive pool. |
| **Company Crawling & Massive CSV** (`company_crawler.py`, `keka_scraper.py`, `harvest_companies_massive.py`, `import_csv_companies.py`) | `ThreadPoolExecutor` + `as_completed` | `20–50` workers | Thousands of independent HTTP probes; main thread drains `as_completed()` into SQLite without multi-writer lock contention. |
| **Groq Quota Checker** (`groq_limits.py`) | `ThreadPoolExecutor` + `executor.map` | `min(keys, 10)` | `Groq(...).with_raw_response` uses sync HTTP; parallelizes 7–100 key probes into < 0.5 seconds. |
| **Backfill & Location Sync** (`db.py`, `ats_parser.py`, `job_filter.py`) | `ThreadPoolExecutor` | `25` workers | Parallelizes `google.com/goto` redirect lookups and ATS board location fetches. |
| **Google Scraper & AI Pipeline** (`intern_scraper_fast.py`, `rank_internships.py`, `gemini_manager.py`) | `asyncio` single-thread event loop | Cooperative async tasks | `playwright.async_api`, `AsyncGroq`, and `genai.Client.aio` are natively async; single-threaded execution eliminates shared-state races on key rotation. |
| **GTK4 Desktop UI** (`gui.py`) | `threading.Thread(daemon=True)` + `GLib.idle_add` | On-demand background threads | Keeps GTK main event loop responsive while loading DB, running filters, or waiting on child processes. |
| **GUI-Launched Scrapers/Rankers** (`gui.py` + `process_manager.py`) | `subprocess.Popen` + `stop.flag` + `SIGTERM`/`psutil` | Isolated child OS processes | Isolates Chromium / `asyncio` loops from GTK; supports clean cancellation and startup orphan reaping. |

---

## 2. Pattern 1: Single-Writer Producer-Consumer with `ThreadPoolExecutor`

In `ats_scraper.py`, `company_crawler.py`, `keka_scraper.py`, and `import_csv_companies.py`, **worker threads never write to SQLite**. Instead, the codebase uses a **Single-Writer Fan-Out / Fan-In** architecture:

```mermaid
flowchart LR
    Main["Main Thread\n(Owns SQLite conn & known_urls set)"] -->|Submit 1,000-company chunk| Pool["ThreadPoolExecutor (60 workers)\nPure HTTP I/O only"]
    Pool -->|as_completed()| Main
    Main -->|"In-memory dedup + BATCH_SIZE=250 buffer"| DB[("jobs_db.sqlite\nWAL Mode")]
```

### Why This Eliminates Data Races & SQLite Locks
1. **Zero SQLite Lock Contention**: SQLite allows only one active writer at a time. Keeping all `INSERT`/`UPDATE`/`COMMIT` calls on the single consumer thread guarantees zero `OperationalError: database is locked` collisions among the 60 HTTP workers.
2. **Thread-Safe `known_urls` Mutation**: `known_urls` (a Python `set`) is read and updated **exclusively** on the main consumer thread as `as_completed(future_to_company)` yields results.
3. **Bounded Memory via Chunking (`CHUNK_SIZE = 1000`)**: Submitting 45,000 futures at once would allocate tens of thousands of `Future` objects upfront. Slicing `companies[chunk_start:chunk_start + 1000]` bounds memory and makes `stop.flag` checks between chunks immediate (`ats_scraper.py:1032-1052`).
4. **Thread-Safe `httpx.Client`**: `httpcore` internally synchronizes socket checkout/check-in across all 60 threads.

> **Contrast with `executor.map` (`ats_parser.py:560`, `groq_limits.py:260`)**: `executor.map()` preserves submission order and yields results sequentially (blocking if item #1 is slow while #2-#10 finished), which is fine for small batches (`<= 200` URLs or `10` keys). `ats_scraper.py` uses `as_completed()` so fast ATS boards flush to SQLite immediately without waiting on slow hosts.

---

## 3. Pattern 2: `asyncio` Cooperative Concurrency & Bridging Sync Code

`intern_scraper_fast.py` and `rank_internships.py` run inside a single `asyncio` event loop started via `asyncio.run(...)`.

### 3.1 Parallel Async Gather (`intern_scraper_fast.py:670-673`)
When resolving Google redirects on a search page (10 cards), `scrape_google_jobs()` fires all 10 resolutions concurrently:
```python
resolved_urls = await asyncio.gather(
    *(resolve_url(u, context, c) for u, c in zip(raw_urls, cite_urls)),
    return_exceptions=True,
)
```
Inside `resolve_url()`, if `urllib.request`-based `resolve_redirect_url()` is needed, it bridges synchronous blocking socket I/O onto Python's default executor so the event loop (and Playwright's CDP heartbeat) is never blocked:
```python
loop = asyncio.get_running_loop()
target = await asyncio.wait_for(
    loop.run_in_executor(None, resolve_redirect_url, raw_url),
    timeout=3.0,
)
```

### 3.2 Why `GroqManager` & `GeminiManager` Need No `asyncio.Lock` Today
In `rank_internships.py`, `GroqManager.current_idx`, `daily_exhausted_keys`, and `active_model` are mutated without a lock, **which is safe today because** `extract_structured_jds()`, `rank_clean_jobs()`, and `process_stream_pipeline()` await one job sequentially inside a single coroutine loop.
- *Important Engineering Note*: If you ever parallelize Stage 3 across multiple concurrent `asyncio.create_task()` workers sharing one `GroqManager`, you should guard `self.current_idx`, `self.daily_exhausted_keys`, and `record_usage()` (which reads/writes `groq_daily_usage.json`) with an `asyncio.Lock` to prevent lost token counts or double key skips across `await` boundaries.

---

## 4. Pattern 3: GTK4 Background Threads + `GLib.idle_add()` Marshaling

GTK4 widgets are strictly **single-threaded**—mutating a `Gtk.Label` or `Gtk.ListBox` from a Python `threading.Thread` causes segfaults or visual corruption. `src/gui/gui.py` follows a strict rule:

```mermaid
sequenceDiagram
    participant UI as GTK4 Main Loop Thread
    participant Worker as threading.Thread(daemon=True)
    participant Sub as subprocess.Popen (scraper/ranker)

    UI->>UI: button.set_sensitive(False)
    UI->>Worker: Start daemon thread
    alt In-process DB/Filter Task (Refresh, Pre-Filter, Limits)
        Worker->>Worker: Run load_active_jobs() / apply_deterministic_filter_to_db()
        Worker->>UI: GLib.idle_add(apply_refresh / update_gui)
    else Heavy Scraper / Playwright / AI Task
        Worker->>Sub: subprocess.Popen([venv_python, script], env=env)
        Worker->>Worker: register_child_process(proc) + proc.wait()
        Worker->>UI: GLib.idle_add(on_finished, success)
    end
    UI->>UI: Update labels, re-enable buttons, return False (remove idle source)
```

- **Why `return False` in `GLib.idle_add` callbacks?** In GLib, returning `True` re-schedules the callback on the next idle cycle forever; returning `False` (or `None` in PyGObject) runs it once. Conversely, `_render_batch_tick()` (`gui.py:646-661`) deliberately returns `True` while `self._batch_queue` still has rows, and `False` once empty.

---

## 5. Pattern 4: OS Process Lifecycle, Signals & Orphan Cleanup (`process_manager.py`)

When running long Playwright or 60-thread ATS scrapes from the GUI or terminal, abrupt closures (`Ctrl+C`, window close `X`, or terminal kill) can leave background processes holding SQLite WAL locks. `src/core/process_manager.py` (lines 1–171) solves this across three stages:

### 5.1 Cooperative Cancellation (`stop.flag`)
- Clicking **🛑 Stop** in the GUI or receiving `SIGINT`/`SIGTERM` calls `create_stop_flag()` (writes `"stop"` to `stop.flag`).
- Every long-running loop (`ats_scraper.py`, `intern_scraper_fast.py`, `rank_internships.py`, `harvest_companies_massive.py`) polls `os.path.exists("stop.flag")` on each chunk/page/job, commits buffered SQLite transactions, closes Playwright/HTTPX resources, and exits cleanly.

### 5.2 Escalated Termination (`cleanup_all_child_processes`, lines 60–102)
Triggered by `atexit`, `SIGINT`/`SIGTERM` (`setup_process_signals`), and GTK `close-request` / `shutdown`:
1. Guarded by `_CLEANUP_CALLED` so it executes at most once.
2. Writes `stop.flag`.
3. Sends **`SIGTERM`** (`p.terminate()`) to every active registered `Popen` child so they can flush SQLite batches.
4. Waits up to **`1.5 seconds`** per process (`p.wait(timeout=1.5)`).
5. Sends **`SIGKILL`** (`p.kill()`) to any survivor that failed to exit cleanly.

### 5.3 Startup Orphan Reaper (`cleanup_orphaned_scrapers`, lines 105–152)
On every launch of `main.py` (line 45):
1. Uses `psutil.process_iter(['pid', 'name', 'cmdline', 'ppid'])` to scan running OS processes (skipping `os.getpid()`).
2. Matches processes whose `cmdline` contains both a target script (`ats_scraper.py`, `intern_scraper*.py`, `rank_internships.py`) **and** this repository/venv path (`repo_root`, `scraper_env`, or `web-scraper-job-search`).
3. Sends `proc.terminate()`, waits `2.0s`, and escalates to `proc.kill()` if needed—guaranteeing `jobs_db.sqlite` is unlocked at startup.

