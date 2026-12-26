# Module 12: End-to-End Step-by-Step System & Packet Walkthrough

Modules 01–11 explained every module and every computer networking concept individually. This capstone module traces **six complete real-world scenarios chronologically from start to finish** — showing the exact C API calls, C++ functions, threads, kernel syscalls, and **actual bytes on the wire** across the entire session-only architecture.

---

## Scenario A: Host Startup & Guest Two-Way Discovery (Android Hotspot)

**Setup**:
- **Host (Android Phone)** running Portable Hotspot (`ap0` = `192.168.43.1/24`, broadcast `192.168.43.255`, cellular `rmnet0` = `10.84.12.9`).
- **Guest (Linux GTK4 Laptop)** connected to the phone's Wi-Fi (`wlan0` = `192.168.43.55/24`, default gateway = `192.168.43.1`).

### Step-by-Step Trace
1. **Host UI → `core_api.cpp`**: Calls `fd_init()`, `fd_session_set_save_dir("/storage/emulated/0/Download/FluxDrop")` (stored in `g_session_save_dir`), and `fd_session_host(callbacks...)`.
2. **`core_api.cpp` → `session.cpp`**: Calls `fd_session_disconnect()` (no-op), creates `g_session`, applies `g_session_save_dir`, and spawns **`g_session_thread`** running `Session::host()`.
3. **`Session::host()` → `networking.cpp`**:
   - Binds TCP `acceptor` to `0.0.0.0:0` → Linux kernel assigns ephemeral port **`51420`**.
   - Calls `get_network_interfaces()`: `ap0` (`192.168.43.1`, `is_hotspot = true`, score `+2`) beats `rmnet0` (`is_cellular = true`, score `-2`), so `ip_ = "192.168.43.1"`.
4. **`Session::host()` → `security.cpp`**:
   - Calls `generate_pin()` → `randombytes_uniform(9000) + 1000` → **`7391`**.
   - Calls `hash_pin("7391")` → 64-char BLAKE2b hex digest stored in `pin_hash`.
   - Fires `on_ready("192.168.43.1", 51420, 7391)` → Android UI displays PIN **`7391`**.
5. **`Session::host()` → UDP Discovery Threads**:
   - Spawns **`broadcast_thread`** listening non-blocking on UDP `0.0.0.0:45454` (`SO_REUSEADDR`, `SO_BROADCAST`, IGMP join `224.0.0.167`).
   - Spawns inner **`prober`** broadcasting `"FLUXDROP_RESPONSE|482913|51420|A9xK2mP7qR4tV1zB"` every 1s (which Android's SoftAP driver may drop toward tethered clients!).
   - Enters non-blocking `acceptor.accept()` polling loop (100ms ticks).
6. **Guest UI → `core_api.cpp` → `DiscoveryListener::start(482913, cb)`**:
   - Spawns **`DiscoveryListener::thread_`** listening non-blocking on UDP `0.0.0.0:45454` + IGMP join `224.0.0.167`.
   - Spawns inner **`prober`** bound to ephemeral UDP port e.g. **`49811`**.
   - Every 1s, Guest `prober` sends 17-byte payload `"FLUXDROP_DISCOVER"` to:
     1. `255.255.255.255:45454` (limited broadcast)
     2. `224.0.0.167:45454` (link-local multicast)
     3. `192.168.43.255:45454` (directed subnet broadcast)
     4. **`192.168.43.1:45454`** (unicast default gateway parsed from `/proc/net/route`!)
7. **Host Responder Receives Unicast Probe & Replies Dual-Port**:
   - Unicast packet `192.168.43.55:49811 → 192.168.43.1:45454` bypasses Android SoftAP broadcast filtering!
   - Host `broadcast_thread` matches `message == "FLUXDROP_DISCOVER"` and immediately sends `"FLUXDROP_RESPONSE|482913|51420|A9xK2mP7qR4tV1zB"` to **both** `192.168.43.55:45454` and `192.168.43.55:49811`.
8. **Guest Parses Response & Notifies UI**:
   - `DiscoveryListener::thread_` receives the packet on port `45454`, splits on `|`: `session_id = 482913`, `port = 51420`, `instance_id = "A9xK2mP7qR4tV1zB"`.
   - Confirms `instance_id != get_instance_id()` and `session_id == 482913`.
   - Reads `device.ip = "192.168.43.1"` directly from `sender_endpoint.address()`.
   - Calls `found_cb(&dev)` (using `thread_local ip_storage`) → Laptop UI shows **192.168.43.1:51420** ready to pair!

---

## Scenario B: TCP Connection & BLAKE2b PIN Handshake (With Retry)

1. **Guest Calls `fd_session_join("192.168.43.1", 51420, "7391", "/home/user/Downloads", ...)`**:
   - `core_api.cpp` copies `ip`, `pin`, `save_dir` into owned `std::string`s, persists `g_session_save_dir`, and spawns Guest's **`g_session_thread`**.
2. **TCP 3-Way Handshake**:
   - Guest calls `resolver.resolve("192.168.43.1", "51420")` + `boost::asio::connect(socket, ...)`.
   - Kernel exchanges `SYN` → `SYN-ACK` → `ACK`; Host's `acceptor.accept(socket, ec)` succeeds on the next 100ms poll tick.
3. **Guest Sends `AUTH` Packet (80 Bytes Total on Wire)**:
   - Computes `hashed_pin = security::hash_pin("7391")` (64 lowercase hex ASCII bytes).
   - Wire bytes sent via `send_header()` + `boost::asio::write()`:
     ```text
     Header (16B): 00 00 00 07  00 00 00 40  00 00 00 00  00 00 00 00
                   [cmd=AUTH=7] [size=64  ]  [sess=0    ] [res=0     ]
     Payload(64B): <64 ASCII hex bytes of BLAKE2b("7391")>
     ```
4. **Host Verifies Digest**:
   - *(If wrong PIN)*: Host sends `00 00 00 09  00 00 00 00  00 07 5E 61  00 00 00 00` (`AUTH_FAIL`), drops socket, and **continues accepting** with the same PIN & active UDP discovery!
   - *(Correct PIN `"7391"`)*: `received_hash == pin_hash` succeeds!
     - Host sets `broadcasting = false` and joins `broadcast_thread` (shutting down UDP discovery).
     - Host clears `active_acceptor_ = nullptr`.
     - Host transmits `AUTH_OK` (16 bytes on wire):
       ```text
       Header (16B): 00 00 00 08  00 00 00 00  00 07 5E 61  00 00 00 00
                     [cmd=OK=8  ] [size=0    ] [sess=482913] [res=0     ]
       ```
5. **Both Peers Enter Symmetric `run_message_loop(socket)`**:
   - Guest stores `info_.session_id = 482913` and ensures `/home/user/Downloads` exists.
   - Both set `connected_ = true`, fire `on_session_established(&c_info)`, enable `SO_KEEPALIVE`, `TCP_NODELAY`, and Linux/Android `TCP_KEEPIDLE=2`, `TCP_KEEPINTVL=1`, `TCP_KEEPCNT=3`.

---

## Scenario C: Bidirectional Folder + File Transfer on the Same TCP Socket

**Action**: First, Laptop (Guest) sends folder `/home/user/Trip` containing `Trip/map.png` (150,000 bytes). Immediately afterward, Android (Host) sends `receipt.pdf` (40,000 bytes) **back over the exact same socket**!

```mermaid
sequenceDiagram
    autonumber
    participant Laptop as Guest (Laptop)
    participant Phone as Host (Android)

    Note over Laptop,Phone: Direction 1: Guest -> Host (Folder Transfer)
    Laptop->>Laptop: fd_session_send_files(["/home/user/Trip"]) -> send_queue_
    Laptop->>Laptop: process_send_batch() expands -> "Trip/map.png" (150,000B)
    Laptop->>Phone: FILE_META (16B hdr + 73B JSON {"filename":"Trip/map.png","mime":"...","size":150000})
    Phone->>Phone: sanitize("Trip/map.png") -> space check -> on_file_offer() -> true -> no collision -> no .fluxpart
    Phone-->>Laptop: PONG (16B hdr: cmd=5, accept from offset 0)
    Laptop->>Phone: FILE_CHUNK #1 (16B hdr + 65,536B)
    Laptop->>Phone: FILE_CHUNK #2 (16B hdr + 65,536B)
    Laptop->>Phone: FILE_CHUNK #3 (16B hdr + 18,928B)
    Phone->>Phone: Close Trip/map.png.fluxpart -> atomic fs::rename -> Trip/map.png
    Note over Laptop,Phone: Both return to run_message_loop() — TCP Socket Stays Open!

    Note over Laptop,Phone: Direction 2: Host -> Guest (Same Socket, Zero Reconnect!)
    Phone->>Phone: fd_session_send_files_with_names(["/proc/self/fd/42"], ["receipt.pdf"])
    Phone->>Laptop: FILE_META (16B hdr + JSON {"filename":"receipt.pdf","size":40000,...})
    Laptop-->>Phone: PONG (16B hdr: cmd=5)
    Phone->>Laptop: FILE_CHUNK #1 (16B hdr + 40,000B)
    Laptop->>Laptop: Atomic rename receipt.pdf.fluxpart -> receipt.pdf
```

### Exact Byte Breakdown of Direction 1 (`Trip/map.png`, 150,000 bytes)
1. **`FILE_META` JSON** (76 bytes): `{"filename":"Trip/map.png","mime":"application/octet-stream","size":150000}`
   ```text
   Header (16B): 00 00 00 01  00 00 00 4C  00 07 5E 61  00 00 00 00
                 [FILE_META ] [size=76   ] [sess=482913] [res=0     ]
   ```
2. **Host Validation (`handle_incoming_file`)**:
   - `sanitize_relative_save_path("Trip/map.png")` → valid relative path `Trip/map.png`.
   - `save_path` = `/storage/emulated/0/Download/FluxDrop/Trip/map.png`.
   - `available_space_for_target()` checks free storage >= `150,000`.
   - `on_file_offer("Trip/map.png", 150000)` returns `true`.
   - No completed file collision, no `.fluxpart` file → sends `PONG`:
     ```text
     Header (16B): 00 00 00 05  00 00 00 00  00 07 5E 61  00 00 00 00
                   [PONG=5    ] [size=0    ] [sess=482913] [res=0     ]
     ```
3. **Chunked Stream (3 `FILE_CHUNK` packets = 150,000 payload bytes + 48 header bytes)**:
   - Chunk 1: `00 00 00 02  00 01 00 00  00 07 5E 61  00 00 00 00` + `65,536` bytes (`0x10000`).
   - Chunk 2: `00 00 00 02  00 01 00 00  00 07 5E 61  00 00 00 00` + `65,536` bytes (`0x10000`).
   - Chunk 3: `00 00 00 02  00 00 49 F0  00 07 5E 61  00 00 00 00` + `18,928` bytes (`0x49F0`).
4. **Completion**:
   - Receiver creates `/storage/emulated/0/Download/FluxDrop/Trip/`, wrote all 150,000 bytes to `Trip/map.png.fluxpart`, closes the stream, calls `replace_with_completed_file()` → atomic `fs::rename()`, and fires `on_file_complete("Trip/map.png")`.
   - Both loops return cleanly to `run_message_loop()` ready for Direction 2!

---

## Scenario D: Interrupted 6 GiB File Transfer & 64-Bit Resume

Suppose a `6,442,450,944`-byte (`6 GiB`) video drops due to Wi-Fi loss at exact byte **`5,368,709,120`** (`5 GiB` = `0x00000001_40000000`, which exceeds 32-bit max `4 GiB`!):

1. **Failure Detection**:
   - Linux/Android kernel keepalive (`TCP_KEEPIDLE=2, INTVL=1, CNT=3`) or `boost::asio::write`/`read` fails after ~5s.
   - Receiver exits `receive_file()` with `TransferState::FAILED`, **leaving `video.mkv.fluxpart` (`5,368,709,120` bytes) intact on disk**.
2. **Reconnect & Re-Send**:
   - Peers pair again and sender queues `video.mkv` → sends `FILE_META` (`size = 6442450944`).
3. **Receiver Detects `.fluxpart` & Encodes 64-Bit `RESUME` Header**:
   - Collision check sees `video.mkv` does NOT exist (only `.fluxpart` exists), so it keeps the exact path.
   - `fs::file_size(".../video.mkv.fluxpart")` returns `5,368,709,120` (`0x00000001_40000000`).
   - `make_resume_header(482913, 0x0000000140000000ull)` splits high & low 32 bits:
     - `payload_size` (low 32 bits) = `0x40000000`
     - `reserved` (high 32 bits) = `0x00000001`
     ```text
     Header (16B): 00 00 00 06  40 00 00 00  00 07 5E 61  00 00 00 01
                   [RESUME=6  ] [low 32b   ] [sess=482913] [high 32b ]
     ```
4. **Sender Seeks & Receiver Appends**:
   - Sender runs `decode_resume_offset(resp)` → `(1ull << 32) | 0x40000000` = `5,368,709,120`, executes `file.seekg(5368709120)`, and streams only the remaining `1 GiB`!
   - Receiver opens `video.mkv.fluxpart` with `std::ios::binary | std::ios::app`, appends the final `1 GiB`, calculates speed purely on the `1 GiB` newly moved (`total - start_offset`), and atomically renames to `video.mkv`!

---

## Scenario E: Android SAF `/proc/self/fd/` Named Transfer via JNI

1. User picks a photo via Android's Storage Access Framework (`content://media/external/images/media/883`).
2. Kotlin opens a read-only `ParcelFileDescriptor` (`fd = 42`), queries `ContentResolver` for display name `"IMG_2026.jpg"`, and passes `["/proc/self/fd/42"]` + `["IMG_2026.jpg"]` to JNI `sessionSendFilesWithNames()`.
3. `jni_bridge.cpp` converts Java `String[]` arrays into `const char*` arrays and calls `fd_session_send_files_with_names()`.
4. `core_api.cpp` pushes `{{"/proc/self/fd/42", "IMG_2026.jpg"}}` into `send_queue_with_names_`.
5. `Session::process_send_batch_with_names()` matches `path.string().find("/proc/self/fd/") == 0` ([session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L814)), reads size via `fs::file_size()`, sends `FILE_META` with wire filename `"IMG_2026.jpg"` (NOT `"42"`!), streams bytes from `/proc/self/fd/42`, and invokes Kotlin's `onProgress` / `onFileComplete` via `thread_local JniThreadState`!

---

## Scenario F: Graceful Disconnect vs Sudden Network Drop & Engine Cleanup

### Case 1: Orderly Disconnect (`fd_session_disconnect`)
1. Caller invokes `fd_session_disconnect()` (or `fd_cleanup()`).
2. `Session::disconnect()` sets `stop_flag_ = true`, locks `socket_mtx_`, transmits `SESSION_END`:
   ```text
   Header (16B): 00 00 00 10  00 00 00 00  00 07 5E 61  00 00 00 00
                 [END=16    ] [size=0    ] [sess=482913] [res=0     ]
   ```
   and calls `active_socket_->close(ec)` (triggering TCP `FIN`).
3. Remote peer's `run_message_loop()` reads `SESSION_END (16)`, fires `on_status("Peer ended the session.")`, exits loop, sets `connected_ = false`, and calls `on_session_ended()`.
4. Local `core_api.cpp` joins `g_session_thread`, resets `g_session`, and (in `fd_cleanup`) stops `g_discovery` so **0 background threads** and **0 open sockets** remain.

### Case 2: Sudden Wi-Fi Loss (No `SESSION_END`, No `FIN`)
1. Within 2–5 seconds:
   - On Linux/Android, kernel sends 3 TCP Keepalive probes (`2s + 1s + 1s + 1s = 5s`) → marks socket `ETIMEDOUT`.
   - On all platforms (including Windows), `run_message_loop()` fires an idle `PING (4)` at the 5-second mark → `send_header()` fails (`check_socket_open` sees `SO_ERROR` or `write` throws).
2. `run_message_loop()` logs `"Connection lost."`, sets `connected_ = false`, fires `on_session_ended()`, and exits cleanly without hanging!

---

## Congratulations!

You have completed all **12 modules** of the **FluxDrop Engine Study Guide** — covering the pure session-based architecture, ABI-stable C interface, binary framing protocol, libsodium cryptography, Boost.Asio & OS interfaces, 4-vector UDP discovery, 64KB resumable transfer engine, bidirectional session event loop, 5-thread concurrency design, CMake/GoogleTest tooling, every single Computer Networks concept under the hood, and end-to-end wire-level execution walkthroughs.
