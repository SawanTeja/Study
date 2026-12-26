# Module 02: C API & Application Integration Layer

## 1. Why an ABI-Stable C Interface?

FluxDrop is a cross-platform project whose UI frontends are written in completely different toolkits and runtimes:
- **Linux Desktop**: C++20 + **GTK4** (`Linux/src/ui/session_panel.cpp`)
- **Windows Desktop**: C++20 + **Qt6 Widgets** (`Windows/src/ui/session_panel.cpp`)
- **Android Mobile**: **Kotlin / Jetpack Compose** bridged via **JNI** (`android/app/src/main/cpp/jni_bridge.cpp`)
- **External Consumers**: Python (`ctypes`), Dart/Flutter (`dart:ffi`), Rust (`extern "C"`), Go (`cgo`), or pure C applications.

C++ lacks a universal Application Binary Interface (ABI): name mangling, `std::string` memory layouts, exception tables, and `vtable` conventions differ across GCC (`libstdc++`), Clang (`libc++`), and MSVC.

By exposing a pure `extern "C"` boundary in [fluxdrop_core.h](file:///home/sawan/Tejashvi/FluxDrop/Engine/include/fluxdrop_core.h) and compiling to both `libfluxdrop_core.a` (static) and `libfluxdrop_core.so` / `fluxdrop_core.dll` (shared), FluxDrop hides 100% of its C++20 internals (Boost.Asio, libsodium, `nlohmann/json`, `std::thread`) behind flat C function pointers and POD structs.

---

## 2. Complete Public Surface of `fluxdrop_core.h`

The current architecture is **purely session-based**: there are only **2 structs**, **9 callback typedefs**, and **14 C functions** covering lifecycle, discovery, and bidirectional sessions.

### 2.1 C Data Types ([fluxdrop_core.h](file:///home/sawan/Tejashvi/FluxDrop/Engine/include/fluxdrop_core.h#L13-L35))

```c
typedef struct {
    uint32_t session_id;   // Room / session identifier (default: 482913)
    int port;              // Host's ephemeral TCP listening port
    const char* ip;        // Host's IPv4 address string (valid during callback)
} fd_device_t;

typedef struct {
    uint32_t session_id;   // Authenticated session ID
    const char* peer_ip;   // Remote peer's IPv4 address
    int peer_port;         // Remote peer's TCP port
    int role;              // 0 = HOST, 1 = GUEST
} fd_session_info_t;
```

### 2.2 Callback Function Pointers ([fluxdrop_core.h](file:///home/sawan/Tejashvi/FluxDrop/Engine/include/fluxdrop_core.h#L19-L45))

| Callback Typedef | Signature | When Invoked |
|---|---|---|
| `fd_client_device_found_cb` | `void (*)(const fd_device_t* device)` | Discovery thread receives a valid `FLUXDROP_RESPONSE` from another device. |
| `fd_session_ready_cb` | `void (*)(const char* ip, int port, int pin)` | Host bound its TCP port, generated its 4-digit PIN, and is ready for a guest. |
| `fd_session_established_cb` | `void (*)(const fd_session_info_t* info)` | PIN auth succeeded and both peers entered `run_message_loop()`. |
| `fd_session_ended_cb` | `void (*)()` | Session exited (local disconnect, peer `SESSION_END`, or broken socket). |
| `fd_session_status_cb` | `void (*)(const char* message)` | Human-readable lifecycle/progress status messages for UI display. |
| `fd_session_error_cb` | `void (*)(const char* error)` | Authentication failures, disk-space errors, path-traversal rejections, or socket errors. |
| `fd_session_file_offer_cb` | `bool (*)(const char* filename, uint64_t file_size)` | Synchronous decision hook when peer offers a file (`true` = accept, `false` = `FILE_REJECT`). |
| `fd_session_progress_cb` | `void (*)(const char* filename, uint64_t transferred, uint64_t total, double speed_mbps)` | Throttled (~300ms) real-time send/receive progress and speed in MiB/s. |
| `fd_session_file_complete_cb` | `void (*)(const char* filename)` | A single file finished sending, finished receiving, or was skipped after rejection. |

### 2.3 All 14 Exported Functions ([fluxdrop_core.h](file:///home/sawan/Tejashvi/FluxDrop/Engine/include/fluxdrop_core.h#L23-L68))

| Category | Function | Behavior |
|---|---|---|
| **Lifecycle** | `fd_init()` | Logs startup; prepares engine usage. |
| | `fd_cleanup()` | Calls `fd_stop_discovery()` and `fd_session_disconnect()` to cleanly stop all threads. |
| **Discovery** | `fd_start_discovery(room_id, found_cb)` | Starts background `DiscoveryListener` on UDP `45454`. Pass `482913` for default room or `0` for all rooms. |
| | `fd_stop_discovery()` | Stops and destroys `g_discovery`, joining its listener + prober threads. |
| **Session Control** | `fd_session_host(...)` | Tears down any previous session, creates a new `Session`, reapplies persisted save dir, and spawns `g_session_thread` calling `Session::host()`. |
| | `fd_session_join(ip, port, pin, save_dir, ...)` | Tears down any previous session, persists `save_dir`, and spawns `g_session_thread` calling `Session::join()`. |
| | `fd_session_disconnect()` | Sends `SESSION_END`, closes active socket/acceptor, joins `g_session_thread`, and resets `g_session`. |
| **File Transfers** | `fd_session_send_files(file_paths, num_files)` | Thread-safely enqueues filesystem paths (files or folders) into the connected session's `send_queue_`. |
| | `fd_session_send_files_with_names(file_paths, file_names, num_files)` | Thread-safely enqueues `(actual_path, wire_display_name)` pairs — essential for Android `/proc/self/fd/<N>` descriptors. |
| | `fd_session_set_save_dir(dir)` | Updates `g_session_save_dir` AND applies it to the active `g_session` if one exists. |
| **State Getters** | `fd_session_get_pin()` | Returns host's 4-digit PIN (or `0`). |
| | `fd_session_get_port()` | Returns host's bound TCP port (or `0`). |
| | `fd_session_get_ip()` | Returns host's selected IPv4 address string (or `""`). |
| | `fd_session_is_connected()` | Returns `true` iff `g_session` exists and `is_connected()` is true. |

---

## 3. Session State Lifecycle Across the C API

```mermaid
stateDiagram-v2
    [*] --> Idle : fd_init()
    Idle --> Hosting : fd_session_host()
    Idle --> Joining : fd_session_join()

    Hosting --> WaitingForGuest : on_ready(ip, port, pin)
    WaitingForGuest --> Authenticating : Guest TCP Connect
    Joining --> Authenticating : TCP Connect + AUTH

    Authenticating --> ActiveSession : AUTH_OK -> on_session_established()
    Authenticating --> WaitingForGuest : Host received wrong PIN (AUTH_FAIL)
    Authenticating --> Idle : Guest received AUTH_FAIL -> on_error()

    state ActiveSession {
        [*] --> MessageLoop
        MessageLoop --> SendingBatch : fd_session_send_files*()
        SendingBatch --> MessageLoop : All queued files sent
        MessageLoop --> ReceivingFile : Incoming FILE_META -> on_file_offer()
        ReceivingFile --> MessageLoop : Transfer finished / rejected
    }

    ActiveSession --> Idle : fd_session_disconnect() or Peer Left -> on_session_ended()
    WaitingForGuest --> Idle : fd_session_disconnect()
```

---

## 4. Deep Dive: Implementation Internals in `core_api.cpp`

### 4.1 Global State Management ([core_api.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/core_api.cpp#L14-L63))

```cpp
static std::unique_ptr<networking::DiscoveryListener> g_discovery;

static std::unique_ptr<networking::Session> g_session;
static std::thread g_session_thread;
static std::string g_session_save_dir;  // Persists across session recreation
```

Notice the subtle and very practical design of `g_session_save_dir`:
- Desktop UIs often call `fd_session_set_save_dir("/home/user/Downloads")` **before** the user clicks "Host Session".
- When `fd_session_host()` runs later, `g_session` is newly constructed. Lines 74–77 of [core_api.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/core_api.cpp#L74-L77) automatically reapply `g_session_save_dir` to the fresh `Session` object so the host saves incoming files into the user's chosen directory rather than the working directory!
- Similarly, `fd_session_join()` saves `dir_str` into `g_session_save_dir` for future sessions.

### 4.2 ABI Memory Safety: `thread_local` vs `static` String Storage

When C++ invokes a C callback passing a struct containing `const char*`, that pointer must remain valid for the entire duration of the callback without leaking heap memory.

In [core_api.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/core_api.cpp#L39-L47) and [core_api.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/core_api.cpp#L85-L96), callbacks running on background worker threads use `static thread_local std::string`:

```cpp
callbacks.on_session_established = [established_cb](const networking::SessionInfo& info) {
    if (established_cb) {
        static thread_local std::string ip_storage;
        ip_storage = info.peer_ip;
        fd_session_info_t c_info;
        c_info.session_id = info.session_id;
        c_info.peer_ip = ip_storage.c_str();
        c_info.peer_port = info.peer_port;
        c_info.role = (info.role == networking::SessionRole::HOST) ? 0 : 1;
        established_cb(&c_info);
    }
};
```

> [!WARNING]
> **Lifetime Contract**: Callbacks receive pointers to engine-owned buffers (`ip_storage.c_str()` or `std::string::c_str()`). Frontends **must copy** the string (e.g., `std::string(msg)`, `QString::fromUtf8(msg)`, `env->NewStringUTF(msg)`) before returning from the callback — especially when posting events asynchronously to a GUI main loop (`g_idle_add` in GTK4, `QMetaObject::invokeMethod` in Qt6, or Android `Handler`). Note also that `fd_session_get_ip()` ([core_api.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/core_api.cpp#L261-L268)) returns a pointer backed by a `static std::string`, so callers should copy it immediately.

### 4.3 Passing `g_session.get()` Safely to `g_session_thread`

Both `fd_session_host()` and `fd_session_join()` capture raw pointer `s = g_session.get()` inside the `std::thread` lambda. Why is this guaranteed safe against dangling pointers?
Because `fd_session_disconnect()` ([core_api.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/core_api.cpp#L240-L251)) enforces strict teardown ordering:
1. Signals `g_session->disconnect()` (unblocking any socket I/O).
2. Calls `g_session_thread.join()` (waiting until the worker thread has completely exited).
3. Only **after** the thread terminates does it call `g_session.reset()`!

And both `fd_session_host()` and `fd_session_join()` call `fd_session_disconnect()` at the very top before allocating a new `g_session`.

---

## 5. Step-by-Step Working of Module 02 (`core_api.cpp`)

### Flow A: Hosting a Session (`fd_session_host`)
1. **Step 1**: Logs entry (`CORE_LOG("fd_session_host()")`).
2. **Step 2**: Calls `fd_session_disconnect()` to cleanly end any active session and join any prior `g_session_thread`.
3. **Step 3**: Allocates `g_session = std::make_unique<networking::Session>()`.
4. **Step 4**: If `g_session_save_dir` is non-empty, calls `g_session->set_save_dir(g_session_save_dir)`.
5. **Step 5**: Builds a `networking::SessionCallbacks` struct containing 8 C++ lambdas that null-check each C function pointer (`if (ready_cb) ...`) and marshal C++ types (`std::string`, `SessionInfo`) into C types (`const char*`, `fd_session_info_t`). Note: if `file_offer_cb` is `NULL`, the wrapper defaults to returning `true` (auto-accept).
6. **Step 6**: Spawns `g_session_thread`, which runs `s->host(callbacks)` in the background and returns **immediately** to the caller so the UI never freezes.

### Flow B: Joining a Session (`fd_session_join`)
1. **Step 1**: Calls `fd_session_disconnect()` to clean up any previous session.
2. **Step 2**: Allocates a fresh `g_session`.
3. **Step 3**: Builds the 7 guest `SessionCallbacks` lambdas (omitting `on_ready`, which is host-only).
4. **Step 4**: Copies `ip`, `pin`, and `save_dir` into owned `std::string` objects **on the calling thread** (handling `NULL` safely via `ip ? ip : ""`) before spawning the background thread — preventing use-after-free if the caller frees its C strings right after `fd_session_join()` returns!
5. **Step 5**: Persists `dir_str` into `g_session_save_dir` if non-empty.
6. **Step 6**: Spawns `g_session_thread` invoking `s->join(ip_str, port, pin_str, dir_str, callbacks)`.

### Flow C: Sending Files (`fd_session_send_files` / `fd_session_send_files_with_names`)
1. **Step 1**: Checks `if (!g_session || !g_session->is_connected()) return;` — safely ignores calls when no peer is connected.
2. **Step 2**: Copies each non-null C string pointer in `file_paths[0..num_files-1]` (and `file_names[i]` for the named variant) into an owned `std::vector`.
3. **Step 3**: Calls `g_session->queue_send_files(paths)` (or `queue_send_files_with_names(files)`), which locks `send_mtx_`, pushes the batch, and returns immediately to the UI thread.

### Flow D: Disconnecting (`fd_session_disconnect` / `fd_cleanup`)
1. **Step 1**: If `g_session` is non-null, calls `g_session->disconnect()` (sets `stop_flag_`, sends `SESSION_END`, closes active socket/acceptor).
2. **Step 2**: If `g_session_thread.joinable()`, blocks until the worker thread exits `run_message_loop()` and fires `on_session_ended`.
3. **Step 3**: Destroys `g_session` via `g_session.reset()`.
4. **Step 4** (`fd_cleanup` only): Also calls `fd_stop_discovery()` beforehand so UDP discovery sockets and threads are fully released.

---

## 6. Real-World Platform Integration Patterns

### A. Android JNI Bridge ([jni_bridge.cpp](file:///home/sawan/Tejashvi/FluxDrop/android/app/src/main/cpp/jni_bridge.cpp))
Because `core_api.cpp` fires callbacks from native C++ worker threads that the JVM doesn't know about, FluxDrop's Android bridge uses a `thread_local JniThreadState` helper:
- On first callback from a native thread, it calls `g_jvm->AttachCurrentThread(&env, nullptr)`.
- When the thread exits (e.g., after `fd_session_disconnect()` joins `g_session_thread`), the `thread_local` destructor automatically calls `g_jvm->DetachCurrentThread()`.
- Kotlin callback objects are pinned with `env->NewGlobalRef(callbackObj)` and every temporary `jstring`/`jclass` is freed with `DeleteLocalRef`.

### B. Native C Consumer (Dynamic Linking)

```c
#include "fluxdrop_core.h"
#include <stdio.h>

void on_ready(const char* ip, int port, int pin) {
    printf("[HOST] Listening on %s:%d | PIN: %d\n", ip, port, pin);
}

void on_established(const fd_session_info_t* info) {
    printf("[SESSION] Connected to %s:%d (role=%s, id=%u)\n",
           info->peer_ip, info->peer_port, info->role == 0 ? "HOST" : "GUEST", info->session_id);
}

bool on_file_offer(const char* filename, uint64_t size) {
    printf("[OFFER] Accepting %s (%llu bytes)\n", filename, (unsigned long long)size);
    return true;
}

void on_progress(const char* filename, uint64_t done, uint64_t total, double mbps) {
    int pct = total > 0 ? (int)((done * 100) / total) : 100;
    printf("\r[PROGRESS] %s: %d%% (%.2f MB/s)", filename, pct, mbps);
    fflush(stdout);
}

int main(void) {
    fd_init();
    fd_session_set_save_dir("./downloads");
    fd_session_host(on_ready, on_established, NULL, NULL, NULL, on_file_offer, on_progress, NULL);

    getchar(); // Wait for Enter
    fd_cleanup();
    return 0;
}
```

Compile without copying any Engine source files:
```bash
gcc main.c \
    -I/home/sawan/Tejashvi/FluxDrop/Engine/include \
    -L/home/sawan/Tejashvi/FluxDrop/Engine/build \
    -lfluxdrop_core \
    -Wl,-rpath,/home/sawan/Tejashvi/FluxDrop/Engine/build \
    -o fluxdrop_host
```

### C. Python FFI (`ctypes`)

```python
import ctypes, time

lib = ctypes.CDLL("/home/sawan/Tejashvi/FluxDrop/Engine/build/libfluxdrop_core.so")

READY_CB = ctypes.CFUNCTYPE(None, ctypes.c_char_p, ctypes.c_int, ctypes.c_int)

@READY_CB
def on_ready(ip, port, pin):
    print(f"Host ready on {ip.decode()}:{port} | PIN: {pin}")

lib.fd_init()
lib.fd_session_set_save_dir(b"./downloads")
lib.fd_session_host(on_ready, None, None, None, None, None, None, None)

time.sleep(30)
lib.fd_cleanup()
```

In the next module, we examine the **Binary Protocol, TCP Framing, and Wire Serialization** layer in detail.
