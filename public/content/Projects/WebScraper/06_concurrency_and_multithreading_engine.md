# Module 6: Concurrency, Asyncio & Multithreading Architecture

## 1. Overview of the Concurrency Model

A high-performance scraping and AI evaluation engine must handle thousands of network I/O operations simultaneously without blocking. In Python, concurrency requires navigating the **Global Interpreter Lock (GIL)**, selecting the correct concurrency paradigm for each workload, and ensuring thread-safe database operations.

This codebase employs a **hybrid concurrency architecture**:

```mermaid
flowchart TD
    subgraph WorkloadClassification["Workload Demands"]
        W1["Browser Automation\n(Playwright CDP WebSockets)"]
        W2["Direct REST/JSON Scraping\n(45+ ATS Endpoints)"]
        W3["LLM API Inference\n(Groq Cloud Streaming)"]
        W4["Desktop GUI Rendering\n(Linux GTK4 Event Loop)"]
    end

    subgraph ConcurrencyParadigms["Concurrency Subsystems"]
        C1["asyncio Event Loop\n(Single-Threaded Cooperative Multitasking)"]
        C2["ThreadPoolExecutor\n(Multi-Threaded Preemptive I/O Workers)"]
        C3["GLib Main Context + Worker Threads\n(Thread-Safe Desktop UI Dispatching)"]
    end

    W1 --> C1
    W3 --> C1
    W2 --> C2
    W4 --> C3
```

---

## 2. The Python Global Interpreter Lock (GIL) & I/O-Bound Workloads

The **GIL** is a mutual-exclusion lock that prevents multiple native OS threads from executing Python bytecode simultaneously.

### Why Multithreading Works for Network Scraping:
While CPU-bound tasks (e.g. heavy image processing) cannot scale across CPU cores using Python threads alone, **network I/O tasks release the GIL**:
1. When a thread calls `urllib.request.urlopen()` or reads from a socket, the underlying C extension calls `Py_BEGIN_ALLOW_THREADS`.
2. The OS thread drops the GIL and enters the kernel's network stack (e.g. `epoll` or `select`).
3. While Thread 1 waits for a server response from Greenhouse, Thread 2 acquires the GIL and dispatches an HTTP request to Lever.
4. Consequently, **15 to 25 worker threads achieve near-linear speedup** for network scraping.

---

## 3. Subsystem Concurrency Implementations

### 3.1. ThreadPoolExecutor for High-Throughput REST Ingestion
In [`ats_scraper.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/scrapers/ats_scraper.py#L472-L485) and [`ats_parser.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/scrapers/ats_parser.py#L326-L350), `ThreadPoolExecutor` distributes network queries:

```python
with ThreadPoolExecutor(max_workers=15) as executor:
    # 1. Dispatch work items to the thread pool
    future_to_company = {
        executor.submit(scrape_company_ats, comp, filter_tech): comp
        for comp in companies
    }

    # 2. Consume completed futures in completion order (non-blocking)
    for future in as_completed(future_to_company):
        comp = future_to_company[future]
        try:
            _, jobs = future.result()
        except Exception as e:
            continue
        # Process and commit batch...
```

#### Why `as_completed()` Over `map()`?
- `executor.map()` returns results strictly in the order tasks were submitted. If the first company's server takes 10 seconds to respond, all subsequent processed companies are blocked in memory.
- `as_completed()` yields results the moment any thread receives its network packet, ensuring immediate database commits and responsive progress logging.

---

### 3.2. Asynchronous Event Loops (`asyncio`) for Playwright & Groq
In [`intern_scraper_fast.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/scrapers/intern_scraper_fast.py) and [`rank_internships.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/ranking/rank_internships.py), `asyncio` drives Chromium automation and AsyncGroq queries:

```python
async def process_stream_pipeline(conn=None):
    # Asynchronous context management
    async with async_playwright() as p:
        browser = await p.chromium.launch(headless=True)
        context = await browser.new_context(...)
        
        # Async coroutines yield control cooperatively
        await page.goto(url, wait_until="networkidle", timeout=20000)
        
        # Non-blocking pause
        await asyncio.sleep(random.uniform(3, 8))
```

#### Timeout Enforcement with `asyncio.wait_for`:
Web pages frequently hang due to third-party trackers, ad scripts, or broken CDNs. The engine enforces strict isolation timeouts:
```python
rank, reason, details = await asyncio.wait_for(fetch_and_extract(), timeout=90)
```
If a job page fails to finish DOM rendering and extraction within 90 seconds, `asyncio.TimeoutError` is raised, closing the page frame cleanly and updating the job status to `ERROR` without crashing the master pipeline.

---

### 3.3. Desktop UI Concurrency: GTK4 Event Loop + Background Worker Threads
In [`gui.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/gui/gui.py), the desktop UI runs on GTK4's **GLib Main Context**:

> [!CAUTION]
> **The Golden Rule of GUI Architecture**: Never execute network requests, database migrations, or scraper scripts on the GTK main thread! Doing so freezes the window, triggers OS "Window Not Responding" warnings, and stops animation tickers.

#### The Background Thread + `GLib.idle_add` Pattern:
```mermaid
sequenceDiagram
    participant User as User (Button Click)
    participant UI as GTK4 Main Thread
    participant Worker as Background Thread
    participant DB as SQLite WAL

    User->>UI: Click "🏢 Scrape Companies"
    UI->>UI: Update Button (Spinner Active, Disable Inputs)
    UI->>Worker: threading.Thread(target=run_scraping_worker).start()
    Note over UI: Main Thread remains completely responsive!
    
    Worker->>Worker: Run ATS HTTP Requests
    Worker->>DB: Write New Jobs
    
    Note over Worker: UI calls from secondary threads cause X11/Wayland crashes!
    Worker->>UI: GLib.idle_add(self.update_ui_with_results, new_jobs)
    UI->>UI: Safely updates GTK widgets on Main Thread
```

```python
def on_scrape_companies_clicked(self, widget):
    self.set_status("Scraping ATS boards in background...")
    
    def worker():
        # Executes on a separate OS thread
        new_jobs = run_ats_scraper(max_workers=15)
        # Dispatches UI updates back to the GTK main loop safely
        GLib.idle_add(self.on_scrape_finished, new_jobs)

    thread = threading.Thread(target=worker, daemon=True)
    thread.start()
```

---

## 4. Thread-Safe Database Transactions in SQLite

SQLite defaults to single-thread mode (`check_same_thread=True`). When multiple threads access the same connection, SQLite raises `sqlite3.ProgrammingError`.

The engine ensures thread safety through two core mechanisms:
1. **`check_same_thread=False`**:
   ```python
   conn = sqlite3.connect(target_db, check_same_thread=False)
   ```
2. **Write-Ahead Logging (`PRAGMA journal_mode=WAL`)**:
   WAL allows multiple background worker threads to execute concurrent `SELECT` queries without locking the database while a writer commits an `INSERT` batch.
3. **Batch Commit Frequency**:
   Rather than committing per job (which forces an fsync disk write for every row), the engine commits in pages or batches:
   ```python
   # Commit once per page of results
   if new_jobs_found > 0:
       conn.commit()
   ```

---

## 5. Graceful Interruption & The Stop-Flag Protocol

When running overnight scrapers or long extraction queues, users must be able to halt execution without corrupting open database transactions or leaving orphaned Chromium child processes.

The engine implements a file-based **Stop-Flag Protocol**:
1. When the user clicks "Stop" in the GUI or issues a command, `stop.flag` is created on disk.
2. The core scraping and ranking loops check for `stop.flag` on every iteration:
   ```python
   if os.path.exists("stop.flag"):
       print("🛑 Pause requested. Exiting gracefully...")
       try:
           os.remove("stop.flag")
       except Exception:
           pass
       break
   ```
3. Open database connections are cleanly committed and closed, browser contexts are destroyed (`await context.close()`), and the process exits with zero data corruption.
