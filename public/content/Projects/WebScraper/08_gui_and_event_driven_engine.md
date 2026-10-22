# Module 8: Linux Desktop GTK4 GUI & Event-Driven Engine

## 1. Overview & Technology Selection

The **Desktop Presentation Engine** ([`src/gui/gui.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/gui/gui.py)) provides a native, modern Linux graphical interface to browse job postings, execute scrapers, inspect Groq API rate limits, and track application workflows.

### Why GTK4 (`PyGObject`) Over Webviews / Tkinter?
- **Native Wayland & X11 Integration**: Uses the platform's native rendering pipeline (via GSK / Vulkan / OpenGL) with sub-pixel text rendering and zero webview bloat (Electron/Chromium wrappers often consume 400+ MB of RAM just for a window).
- **CSS3 Styling Engine**: Full CSS support for modern dark themes, rounded badges, custom scrollbars, and hover effects.
- **Asynchronous Event Loop**: Direct integration with GLib's event loop (`GMainContext`), supporting idle callbacks and non-blocking worker thread dispatching.

---

## 2. Desktop Interface Architecture

```mermaid
flowchart TD
    subgraph MainWindow["JobAppWindow (Gtk.ApplicationWindow)"]
        Header["Gtk.HeaderBar\nSearch Box | Live Status | API Limits Button | Scrape Button"]
        Stack["Gtk.Stack / Notebook\n(Tabbed Workspace)"]
    end

    subgraph Tabs["Application Tabs"]
        Tab1["Fresh Jobs Tab\nLive Rank Filters (HIGH, MED, LOW)\nBatch Rendered Job Cards"]
        Tab2["Applied Tracker Tab\nState Pipeline (Applied, Ongoing, Rejected, NA)"]
        Tab3["Companies Manager Tab\nATS Platform Filter | Add / Delete / Seed"]
        Tab4["Priority Sorting Tab\nTrigger Stage 1, 2, 3 or Full Stream Pipeline"]
        Tab5["API Limits Dialog\nLive Token Gauge across all Groq Keys"]
    end

    Header --> Stack
    Stack --> Tab1
    Stack --> Tab2
    Stack --> Tab3
    Stack --> Tab4
    Header -.->|Modal Trigger| Tab5

    subgraph Concurrency["Thread Safety Boundary"]
        MainThread["Main GTK4 Event Loop\n(UI Rendering & Events)"]
        WorkerThread["Background Worker Thread\n(threading.Thread)"]
    end

    Tab4 -->|Start Pipeline| WorkerThread
    WorkerThread -.->|GLib.idle_add()| MainThread
```

---

## 3. Performance Engineering: Batch Rendering

When loading a database containing 5,000+ job listings, instantiating 5,000 `Gtk.Box`, `Gtk.Label`, and `Gtk.Button` widgets in a single loop causes the window to freeze for several seconds, dropping frames on Wayland.

### The Slice-Based Idle Renderer:
The engine solves this by chunking widget instantiation into non-blocking slices using `GLib.idle_add` and `BATCH_SIZE = 20`:

```mermaid
sequenceDiagram
    participant Queue as _batch_queue (5,000 jobs)
    participant EvLoop as GLib Event Loop
    participant DOM as Gtk.ListBox

    Queue->>EvLoop: Schedule batch render via GLib.idle_add()
    Note over EvLoop: User can still scroll, click, and resize!
    EvLoop->>DOM: Render Slice 1 (Jobs 1 to 20)
    EvLoop->>DOM: Render Slice 2 (Jobs 21 to 40)
    EvLoop->>DOM: Render Slice 3 (Jobs 41 to 60)
    Note over Queue: Repeats until _batch_queue is empty
```

### Code Implementation in `gui.py`:
```python
BATCH_SIZE = 20

def _process_render_batch(self):
    """Render a small slice of jobs per idle tick so the UI never stutters."""
    if not self._batch_queue:
        self._batch_source_id = None
        return GLib.SOURCE_REMOVE # Stops idle loop

    slice_to_render = self._batch_queue[:BATCH_SIZE]
    self._batch_queue = self._batch_queue[BATCH_SIZE:]

    for url, data in slice_to_render:
        if url not in self.rendered_jobs:
            row_widget = self.create_job_row(url, data)
            self.job_list_box.append(row_widget)
            self.rendered_jobs.add(url)

    # Continue running on the next idle tick
    return GLib.SOURCE_CONTINUE
```

---

## 4. Debounced Live Keyword Search

The search bar allows real-time filtering across job titles, company names, tech stacks, and locations:

```python
def on_search_changed(self, entry):
    """Debounces search input to avoid re-filtering on every micro-keystroke."""
    if hasattr(self, '_search_timer') and self._search_timer:
        GLib.source_remove(self._search_timer)
    
    # 250ms debounce delay
    self._search_timer = GLib.timeout_add(250, self.execute_search_filter)
```

The search algorithm tokenizes user input and matches across multiple fields:
```python
def matches_search(data, search_text):
    if not search_text:
        return True
    terms = search_text.lower().split()
    searchable_blob = f"{data.get('title', '')} {data.get('company', '')} {data.get('reason', '')}".lower()
    return all(term in searchable_blob for term in terms)
```

---

## 5. CSS Theming & Visual Hierarchy

In GTK4, widgets are styled using CSS providers (`Gtk.CssProvider`) loaded into the display's style context:

```python
def setup_css(self):
    css_provider = Gtk.CssProvider()
    css_data = """
    window {
        background-color: #121212;
        color: #ffffff;
    }
    .job-card {
        background-color: #1e1e1e;
        border-radius: 8px;
        padding: 12px;
        margin-bottom: 8px;
        border: 1px solid #2a2a2a;
    }
    .badge-high {
        background-color: #1a531b;
        color: #85e085;
        border-radius: 4px;
        padding: 2px 8px;
        font-weight: bold;
    }
    .badge-medium {
        background-color: #7a6b10;
        color: #ffeb99;
        border-radius: 4px;
        padding: 2px 8px;
    }
    """
    css_provider.load_from_data(css_data.encode())
    Gtk.StyleContext.add_provider_for_display(
        Gdk.Display.get_default(),
        css_provider,
        Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION
    )
```

### Color Mapping for AI Priority Badges:
- **`HIGH`** (`#1a531b`): High-fit engineering/systems/backend roles.
- **`MEDIUM`** (`#7a6b10`): Web development, platform, DevOps.
- **`LOW`** (`#8c4412`): Cloud/IT support, data operations.
- **`IGNORE`** (`#404040`): Ineligible or dismissed.
- **`ERROR`** (`#591313`): Scrape/timeout failure.

---

## 6. Live API Quotas Dialog

Clicking the **🔑 API Limits** button opens an asynchronous inspector dialog:
1. Dispatches `check_single_key` across all keys in parallel.
2. Displays visual progress bars representing remaining daily tokens (out of 200,000 TPD).
3. Displays rolling 60-second TPM buffer availability and countdown timers to quota reset.
