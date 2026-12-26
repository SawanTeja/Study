# Module 09: Concurrency Model, Threading & Synchronization

## 1. Why Concurrency Is Mandatory in FluxDrop

A local file transfer engine performs three classes of blocking/long-running operations simultaneously:
1. **UI / Application Event Loop**: Must remain 100% responsive (60–120 FPS) on GTK4, Qt6, and Android Main Thread — blocking it causes OS "Application Not Responding" (ANR) dialogs.
2. **TCP Session & Disk Streaming**: Reading gigabytes from disk and pushing through kernel TCP buffers takes seconds to minutes.
3. **UDP LAN Discovery**: Continuously probing subnets/gateways every 1 second and listening on UDP `45454`.

FluxDrop coordinates these using standard ISO C++20 primitives — `std::thread`, `std::atomic<bool>`, `std::mutex`, `std::lock_guard`, and `thread_local` — with strict ownership and lock-ordering rules.

---

## 2. Complete Thread Topology (Session-Only Architecture)

Depending on whether the device is hosting, discovering, or actively connected, up to **5 OS threads** cooperate inside the Engine:

```mermaid
graph TD
    UI["1. Caller / UI Thread<br/>(GTK4 / Qt6 / Android Main / CLI)<br/>Calls fd_* C API functions"]

    subgraph "Session Thread Hierarchy (core_api.cpp -> session.cpp)"
        SessThread["2. g_session_thread<br/>Runs Session::host() or Session::join()<br/>Owns TCP acceptor & active TCP socket"]
        HostBcast["3. Host broadcast_thread (Pre-Auth Only)<br/>UDP 45454 responder for FLUXDROP_DISCOVER"]
        HostProbe["4. Host prober thread (Pre-Auth Only)<br/>1s loop broadcasting FLUXDROP_RESPONSE"]
    end

    subgraph "Discovery Thread Hierarchy (core_api.cpp -> networking.cpp)"
        DiscRecv["5a. DiscoveryListener::thread_<br/>UDP 45454 listener for FLUXDROP_RESPONSE"]
        DiscProbe["5b. DiscoveryListener prober thread<br/>1s loop sending FLUXDROP_DISCOVER (4 vectors)"]
    end

    UI -->|"fd_session_host / join / send_files / disconnect"| SessThread
    UI -->|"fd_start_discovery / stop_discovery"| DiscRecv
    SessThread -->|"Spawns while waiting for guest<br/>Joins immediately on AUTH_OK"| HostBcast
    HostBcast -->|"Spawns & joins"| HostProbe
    DiscRecv -->|"Spawns & joins"| DiscProbe

    SessThread -.->|"Callbacks: ready, established, offer, progress, complete, ended"| UI
    DiscRecv -.->|"Callback: found_cb"| UI
```

### Thread Ownership & Lifetimes

| Thread | Created By | Joined By | Active Duration |
|---|---|---|---|
| **Caller / UI Thread** | Frontend app | OS on process exit | Entire app lifetime. Never blocks on network I/O (except `fd_session_disconnect` / `fd_stop_discovery` joining cleanly). |
| **`g_session_thread`** | `fd_session_host()` or `fd_session_join()` | `fd_session_disconnect()` | From Host/Join start until disconnect, auth failure (guest), or peer drop. |
| **Host `broadcast_thread`** | `Session::host()` | `Session::host()` | **Only while awaiting guest authentication.** Immediately joined upon `AUTH_OK` or cancel! |
| **Host `prober`** | `broadcast_thread` | `broadcast_thread` | Exact lifetime of `broadcast_thread`. |
| **`DiscoveryListener::thread_`** | `DiscoveryListener::start()` | `DiscoveryListener::stop()` / `~DiscoveryListener()` | From `fd_start_discovery()` until `fd_stop_discovery()` or `fd_cleanup()`. |
| **Guest `prober`** | `DiscoveryListener::thread_` | `DiscoveryListener::thread_` | Exact lifetime of `DiscoveryListener::thread_`. |

---

## 3. Synchronization Primitives & Shared-State Audit

### 3.1 Lock-Free Atomic Flags (`std::atomic<bool>`)
All cross-thread boolean signals use `std::atomic<bool>` (default sequential consistency `memory_order_seq_cst`), avoiding data races without locking:

| Atomic Flag | Owner | Writers | Readers |
|---|---|---|---|
| `connected_` | `Session` | `Session` worker thread | UI thread (`fd_session_is_connected()`, `fd_session_send_files*()`) |
| `stop_flag_` | `Session` | UI thread (`disconnect()`/`stop()`), Session thread (fatal error) | Accept loop, `run_message_loop()`, `send_file()`, `receive_file()` |
| `sending_` | `Session` | Session thread (`process_send_batch*()`) | Session internals |
| `broadcasting` | Local stack in `Session::host()` | Session thread (sets `false` on `AUTH_OK`/cancel) | `broadcast_thread` & Host `prober` |
| `running_` | `DiscoveryListener` | UI thread (`start()` / `stop()`) | `DiscoveryListener::thread_` & Guest `prober` |

### 3.2 Mutual Exclusion Locks (`std::mutex` + RAII `std::lock_guard`)

FluxDrop uses **three mutexes** across the entire engine + logger, and **never nests two mutexes simultaneously** (structurally preventing AB-BA lock-order deadlocks!):

1. **`Session::send_mtx_`** ([session.hpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/include/session.hpp#L118-L120)):
   - Protects `send_queue_` and `send_queue_with_names_`.
   - **Critical Discipline**: `run_message_loop()` acquires `send_mtx_`, `std::move`s the front vector out of the queue, pops it, and **immediately releases the lock** before invoking `process_send_batch*()`. Thus, the UI thread can enqueue more files anytime during an active multi-gigabyte transfer without blocking!
2. **`Session::socket_mtx_`** ([session.hpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/include/session.hpp#L106-L108)):
   - Protects raw pointer handles `active_socket_` and `active_acceptor_`.
   - Worker thread locks `socket_mtx_` only to assign/clear the pointers; UI thread locks `socket_mtx_` inside `disconnect()` / `stop()` to send `SESSION_END` and call `close(ec)`.
3. **`fluxdrop::logger::g_log_mutex`** ([Logger/src/logger.cpp](file:///home/sawan/Tejashvi/FluxDrop/Logger/src/logger.cpp#L16)):
   - Serializes `fprintf(stderr, ...)` / `__android_log_print(...)` so log lines emitted concurrently by all 5 threads never interleave mid-line.

---

## 4. Key Concurrency Patterns Used in FluxDrop

### Pattern 1: Cross-Thread Blocking Socket Interruption
POSIX and Windows forbid safely "killing" a thread stuck inside a blocking `boost::asio::read()` or `connect()`. FluxDrop solves this cleanly:
1. Before blocking on `connect()`, `accept()`, or `run_message_loop()`, `g_session_thread` publishes `&socket` into `active_socket_` (under `socket_mtx_`).
2. When the user clicks "Disconnect", the UI thread calls `Session::disconnect()`: sets `stop_flag_ = true`, acquires `socket_mtx_`, sends `SESSION_END`, and calls `active_socket_->close(ec)`.
3. Closing the underlying OS file descriptor / `SOCKET` immediately wakes the kernel syscall in `g_session_thread` with `boost::asio::error::operation_aborted` (or `bad_descriptor`), unwinding cleanly through `on_session_ended()` so `g_session_thread.join()` completes in milliseconds!

### Pattern 2: Synchronous UI Decision Inside Worker Thread (`on_file_offer`)
Notice an important concurrency implication of `fd_session_file_offer_cb`:
- `Session::handle_incoming_file()` invokes `callbacks_.on_file_offer(filename, size)` **synchronously on `g_session_thread`** and waits for its `bool` return value before sending `PONG` / `RESUME` / `FILE_REJECT`.
- Therefore, GUI frontends (GTK4 / Qt6 / Android Compose) that show an interactive "Accept / Reject" modal dialog dispatch the popup to the UI thread and block `g_session_thread` on a condition variable / promise until the user clicks a button. While blocked, the Sender's negotiation loop stays alive and answers `PING` heartbeats until the decision arrives.

### Pattern 3: Thread-Local Storage (`thread_local`) Across FFI & JNI Boundaries
- In [core_api.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/core_api.cpp#L41): `static thread_local std::string ip_storage` gives each callback-invoking worker thread (`g_session_thread` vs `DiscoveryListener::thread_`) its own lock-free C string backing buffer.
- In [jni_bridge.cpp](file:///home/sawan/Tejashvi/FluxDrop/android/app/src/main/cpp/jni_bridge.cpp#L9-L36): `static thread_local JniThreadState tls_state` attaches each native worker thread to Android's `JavaVM` exactly once and detaches it automatically via RAII destructor when the thread terminates.

---

## 5. Step-by-Step Working of Module 09 (Concurrent Send + Disconnect Trace)

1. **Step 1 — Steady State**: `g_session_thread` is cycling inside `run_message_loop()` (checking `send_queue_`, checking `socket.available()`, sleeping 50ms).
2. **Step 2 — User Drops Files (UI Thread)**: UI calls `fd_session_send_files(paths, 3)` → `core_api.cpp` verifies `g_session->is_connected()` (atomic read) → copies `const char*` strings into `std::vector<std::string>` → calls `g_session->queue_send_files(paths)` → locks `send_mtx_`, pushes vector, unlocks `send_mtx_`, returns to UI in microseconds.
3. **Step 3 — Worker Picks Up Batch (`g_session_thread`)**: Within <= 50ms, `run_message_loop()` wakes from `sleep_for(50ms)`, locks `send_mtx_`, moves the vector into local `pending_files`, pops `send_queue_`, unlocks `send_mtx_`, and starts streaming via `process_send_batch()`.
4. **Step 4 — User Clicks Disconnect Mid-Transfer (UI Thread)**:
   - UI calls `fd_session_disconnect()`.
   - `g_session->disconnect()` sets `stop_flag_ = true` (atomic store).
   - Locks `socket_mtx_`, sends `SESSION_END`, calls `active_socket_->close(ec)`, unlocks `socket_mtx_`.
   - `core_api.cpp` calls `g_session_thread.join()`.
5. **Step 5 — Instant Unwind (`g_session_thread`)**:
   - Either `send_file()` sees `cancel_flag->load() == true` on the next 64KB chunk or `boost::asio::write()` aborts immediately because the socket closed.
   - `run_message_loop()` exits its `while (!stop_flag_)` loop, sets `connected_ = false`, fires `on_session_ended()`, clears `active_socket_ = nullptr` under `socket_mtx_`, and returns from the thread lambda.
6. **Step 6 — Safe Destruction (UI Thread)**: `g_session_thread.join()` returns; `core_api.cpp` executes `g_session.reset()`, guaranteeing zero dangling pointers and zero zombie threads.

In the next module, we dissect **Third-Party Libraries, CMake Build Targets, `fluxdrop_logger`, and the GoogleTest Suite**.
