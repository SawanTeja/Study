# Module 01: System Architecture & Session-Based Engine Overview

## 1. Executive Summary & Mission

The **FluxDrop Engine** (`fluxdrop_core`) is a high-performance C++20 local-network peer-to-peer (P2P) file transfer runtime. It enables zero-configuration, PIN-authenticated, bidirectional file and directory sharing across **Wi-Fi**, **Ethernet**, and **Mobile Hotspots** with no internet connection and no relay servers.

FluxDrop's architecture is **100% session-based and bidirectional**:
- A **Host** creates a session (`fd_session_host`), binds an ephemeral TCP port, generates a cryptographically secure 4-digit PIN, and advertises its presence via UDP.
- A **Guest** discovers nearby hosts (`fd_start_discovery`) or enters an IP/port directly, then connects (`fd_session_join`) and proves knowledge of the PIN via a BLAKE2b hash.
- Once authenticated, **Host and Guest become symmetric peers** over a single persistent TCP socket: either peer can send files or entire directory trees to the other at any time, resume interrupted transfers via `.fluxpart` files, and maintain liveness with dual-layer keepalives until disconnect.

The engine compiles into both a **static library** (`libfluxdrop_core.a`) and a **shared library** (`libfluxdrop_core.so` on Linux / `fluxdrop_core.dll` on Windows) and exposes an ABI-stable C interface in [fluxdrop_core.h](file:///home/sawan/Tejashvi/FluxDrop/Engine/include/fluxdrop_core.h). In this repository, it powers:
- **Linux Desktop**: GTK4 GUI (`Linux/src/ui/session_panel.cpp`)
- **Windows Desktop**: Qt6 Widgets GUI (`Windows/src/ui/session_panel.cpp`)
- **Android Mobile**: Jetpack Compose UI bridged via JNI (`android/app/src/main/cpp/jni_bridge.cpp`)
- **External FFI Consumers**: Any language supporting C ABI calls (C/C++, Python `ctypes`, Dart/Flutter FFI, Rust, Go, C#).

---

## 2. High-Level Layered Architecture

The Engine is structured into six cleanly separated internal layers:

```mermaid
graph TD
    UI["Frontends: Linux GTK4 / Windows Qt6 / Android JNI / External FFI"] -->|"C ABI Calls"| C_API["Layer 1: C API Firewall (fluxdrop_core.h / core_api.cpp)"]

    subgraph "FluxDrop Core Engine (fluxdrop_core)"
        C_API --> SessionMgr["Layer 2: Bidirectional Session (session.hpp / session.cpp)"]
        C_API --> Discovery["Layer 6: UDP Discovery (DiscoveryListener)"]

        SessionMgr --> TransferEng["Layer 3: Transfer Engine (transfer.hpp / transfer.cpp)"]
        SessionMgr --> Security["Layer 5: Cryptography (security.hpp / security.cpp)"]
        SessionMgr --> NetHelpers["Layer 6: OS Interface & Gateway Helpers (networking.hpp / networking.cpp)"]

        TransferEng --> Protocol["Layer 4: Binary Framing & JSON (packet.hpp / file_meta.hpp)"]
        SessionMgr --> BoostAsio["Boost.Asio Socket Abstraction"]
        TransferEng --> BoostAsio
        Discovery --> BoostAsio

        Logger["fluxdrop_logger (Logger/)"]
    end

    subgraph "OS Kernel & External Libraries"
        BoostAsio --> OS_Sockets["POSIX BSD Sockets (Linux/Android) / Winsock2 (Windows)"]
        NetHelpers --> OS_Net["getifaddrs + /proc/net/route / GetAdaptersAddresses"]
        Security --> Libsodium["libsodium (CSPRNG + BLAKE2b)"]
        Protocol --> Nlohmann["nlohmann/json"]
        Logger --> OS_Log["stderr / Android Logcat"]
    end
```

### Layer Responsibilities

1. **Layer 1 — C API Interface ([fluxdrop_core.h](file:///home/sawan/Tejashvi/FluxDrop/Engine/include/fluxdrop_core.h), [core_api.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/core_api.cpp))**:
   - Exposes only `extern "C"` functions, plain C structs (`fd_device_t`, `fd_session_info_t`), and C function-pointer callbacks.
   - Manages global `g_discovery`, `g_session`, `g_session_thread`, and persisted `g_session_save_dir`.
   - Wraps C callbacks into C++ lambdas and protects returned C strings across thread boundaries with `thread_local` storage.
2. **Layer 2 — Bidirectional Session Manager ([session.hpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/include/session.hpp), [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp))**:
   - Implements `networking::Session` (`host()`, `join()`, `run_message_loop()`, `handle_incoming_file()`, `process_send_batch()`, `process_send_batch_with_names()`, `disconnect()`, `stop()`).
   - Owns the Host's UDP responder/broadcaster while waiting for a guest, executes the PIN authentication handshake, tunes the TCP socket, and runs the symmetric bidirectional message loop.
3. **Layer 3 — Transfer Engine ([transfer.hpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/include/transfer.hpp), [transfer.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/transfer.cpp))**:
   - Stateless utility classes `MessageSender` and `MessageReceiver` operating on an active `tcp::socket&`.
   - Validates socket health (`SO_ERROR`), streams files in 64KB chunks, handles `.fluxpart` writing + append-mode resumption, computes live MB/s with 300ms UI throttling, and atomically finalizes downloads via `fs::rename()`.
4. **Layer 4 — Protocol & Wire Serialization ([packet.hpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/include/protocol/packet.hpp), [packet.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/packet.cpp), [file_meta.hpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/include/protocol/file_meta.hpp))**:
   - Defines the fixed 16-byte big-endian `PacketHeader`, 16 `CommandType` opcodes, and `FileInfo` JSON metadata schema.
   - Solves TCP stream boundary framing and cross-architecture endianness (`htonl`/`ntohl`).
5. **Layer 5 — Security & Cryptography ([security.hpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/include/security.hpp), [security.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/security.cpp))**:
   - Generates unbiased 4-digit PINs (`1000`–`9999`) using libsodium's kernel-backed CSPRNG (`randombytes_uniform`).
   - Computes 32-byte BLAKE2b digests (`crypto_generichash`) formatted as 64-character hex strings so plaintext PINs never cross the wire.
6. **Layer 6 — Networking & Discovery ([networking.hpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/include/networking.hpp), [networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp))**:
   - Enumerates and prioritizes local IPv4 interfaces (Hotspot → Wi-Fi/Ethernet → Cellular), computes CIDR directed broadcast addresses, extracts the OS default gateway IP, and provides the UDP `DiscoveryListener`.

---

## 3. Mapping FluxDrop onto the OSI & TCP/IP Network Models

Understanding how FluxDrop maps onto standard Computer Networks layers makes every design choice immediately clear:

| OSI Layer | TCP/IP Layer | Role in FluxDrop |
|---|---|---|
| **7. Application** | Application | `CommandType` opcodes (`FILE_META`, `FILE_CHUNK`, `RESUME`, `PING`/`PONG`, `SESSION_END`), UDP discovery text grammar (`FLUXDROP_DISCOVER`, `FLUXDROP_RESPONSE\|...`), disk-space & collision checks. |
| **6. Presentation** | Application | Big-endian wire encoding (`htonl`/`ntohl`), `nlohmann/json` serialization of `FileInfo`, BLAKE2b hex digest encoding, path separator normalization (`\` → `/`). |
| **5. Session** | Application | `networking::Session` lifecycle: PIN authentication handshake (`AUTH`/`AUTH_OK`/`AUTH_FAIL`), persistent bidirectional state, `session_id` (`482913`), graceful `SESSION_END`, 5-second app-level heartbeats. |
| **4. Transport** | Transport | **UDP** (port `45454` + ephemeral prober port `0`) for connectionless LAN discovery; **TCP** (ephemeral host port `0`) for reliable, ordered, flow-controlled file streaming with `TCP_NODELAY` and `SO_KEEPALIVE`. |
| **3. Network** | Internet | IPv4 unicast, limited broadcast (`255.255.255.255`), CIDR subnet-directed broadcast (`ip \| ~mask`), link-local multicast (`224.0.0.167` + IGMP), routing table lookup (`/proc/net/route`, `GetAdaptersAddresses`, UDP `connect(8.8.8.8:53)`). |
| **2. Data Link** | Network Access | Ethernet / Wi-Fi (802.11) frames, ARP IP-to-MAC resolution, L2 broadcast MAC (`FF:FF:FF:FF:FF:FF`), L2 multicast MAC (`01:00:5E:00:00:A7`), MTU (`1500` bytes). |
| **1. Physical** | Network Access | Wi-Fi radio waves (2.4/5/6 GHz), Mobile Hotspot SoftAP, or Ethernet copper cabling. |

> [!TIP]
> For a complete textbook-level explanation of every single networking concept in this table and how the OS kernel executes it, read [Module 11: Computer Networks Concepts Encyclopedia](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/11_computer_networks_concepts_encyclopedia.md).

---

## 4. Directory Layout & File Organization

```
FluxDrop/
├── Logger/
│   ├── CMakeLists.txt              # Builds fluxdrop_logger static library
│   ├── include/logger.hpp          # Compile-time toggleable logging macros
│   └── src/logger.cpp              # Thread-safe stderr / Android Logcat sink
└── Engine/
    ├── CMakeLists.txt              # Builds fluxdrop_core (STATIC), fluxdrop_core_shared (SHARED), & CTest
    ├── include/
    │   ├── fluxdrop_core.h         # Public C ABI header (discovery + bidirectional session API)
    │   ├── networking.hpp          # InterfaceAddress, DiscoveredDevice, TransferJob, DiscoveryListener
    │   ├── session.hpp             # SessionRole, SessionInfo, SessionCallbacks, Session class
    │   ├── transfer.hpp            # TransferState, MessageSender, MessageReceiver
    │   ├── security.hpp            # generate_pin, hash_pin, verify_pin
    │   └── protocol/
    │       ├── packet.hpp          # CommandType enum, 16-byte PacketHeader, serialize/deserialize
    │       └── file_meta.hpp       # FileInfo struct + NLOHMANN_DEFINE_TYPE_NON_INTRUSIVE
    ├── src/
    │   ├── core_api.cpp            # C ABI implementation & background session thread orchestration
    │   ├── networking.cpp          # OS interface enumeration, gateway lookup, UDP DiscoveryListener
    │   ├── session.cpp             # Host/Guest lifecycle, auth, bidirectional message loop, batch send/recv
    │   ├── transfer.cpp            # SO_ERROR checks, 64KB chunked TCP I/O, .fluxpart & atomic rename
    │   ├── packet.cpp              # htonl/ntohl 16-byte wire codec
    │   └── security.cpp            # libsodium randombytes_uniform & crypto_generichash (BLAKE2b)
    └── tests/
        ├── CMakeLists.txt          # Builds engine_tests executable via GoogleTest
        ├── test_packet.cpp         # Header round-trip, max-value, and zero-value unit tests
        ├── test_security.cpp       # PIN bounds, hash determinism, avalanche, and verification tests
        └── test_transfer.cpp       # FileInfo JSON normal, empty, and exploit-payload tests
```

---

## 5. Step-by-Step Working of the Engine Architecture

Here is the complete chronological execution flow of the FluxDrop Engine from launch to shutdown:

1. **Step 1 — Initialization (`fd_init`)**:
   - The frontend calls `fd_init()`. Logging initializes, and the app configures its save folder via `fd_session_set_save_dir(dir)` (stored in `g_session_save_dir` so it persists across multiple sessions).
2. **Step 2 — Host Starts a Session (`fd_session_host`)**:
   - `core_api.cpp` disconnects any prior session, creates a `networking::Session`, reapplies `g_session_save_dir`, and launches `g_session_thread` executing `Session::host()`.
   - `Session::host()` binds a TCP `acceptor` to IPv4 port `0` (ephemeral OS-assigned port), selects the best local interface IP (prioritizing Hotspot → Wi-Fi/Ethernet → Cellular), generates a 4-digit PIN and its BLAKE2b hash, and fires `on_ready(ip, port, pin)`.
   - Simultaneously, `Session::host()` spawns `broadcast_thread` (plus a nested `prober` thread) on UDP port `45454` to broadcast `FLUXDROP_RESPONSE|<session_id>|<port>|<instance_id>` every 1 second and reply immediately to incoming `FLUXDROP_DISCOVER` probes.
3. **Step 3 — Guest Discovers the Host (`fd_start_discovery`)**:
   - The guest's `DiscoveryListener` binds UDP port `45454`, joins multicast group `224.0.0.167` on all active interfaces, and runs a nested `prober` thread sending `FLUXDROP_DISCOVER` every 1 second to: (a) `255.255.255.255`, (b) `224.0.0.167`, (c) every interface's subnet broadcast IP, and (d) the OS default gateway IP (Android Hotspot fastpath).
   - When a `FLUXDROP_RESPONSE|...` packet arrives whose `instance_id != get_instance_id()` and whose `session_id` matches `room_id` (or `room_id == 0`), `DiscoveryListener` extracts the sender's IP from the UDP packet header and invokes `found_cb`.
4. **Step 4 — TCP Connection & PIN Authentication (`fd_session_join`)**:
   - The guest calls `fd_session_join(ip, port, pin, save_dir, ...)`. `Session::join()` resolves `ip:port`, executes the TCP 3-way handshake, hashes `pin` with BLAKE2b, and transmits an `AUTH` packet (`16-byte header + 64-byte hex digest`).
   - The host accepts the TCP connection, reads `AUTH`, and compares the digest against `pin_hash`:
     - **Mismatch**: Host sends `AUTH_FAIL`, releases the socket, and loops back to `accept()` so the guest can retry without restarting the host.
     - **Match**: Host stops `broadcast_thread`, clears `active_acceptor_`, sends `AUTH_OK` (carrying `session_id`), and both peers enter `run_message_loop(socket)`.
5. **Step 5 — Symmetric Bidirectional Session Loop (`run_message_loop`)**:
   - Both sides configure `SO_KEEPALIVE` (plus Linux/Android `TCP_KEEPIDLE=2`, `TCP_KEEPINTVL=1`, `TCP_KEEPCNT=3`) and `TCP_NODELAY`, fire `on_session_established`, and execute the exact same event loop:
     - **Priority 1 (Outgoing)**: If `send_queue_` or `send_queue_with_names_` is non-empty, pop a batch and run `process_send_batch()` (expanding folders recursively) or `process_send_batch_with_names()` (supporting Android `/proc/self/fd/` descriptors).
     - **Priority 2 (Incoming)**: Check `socket.available(ec)`. If `>= 16` bytes are buffered in the kernel, read a `PacketHeader` and dispatch `FILE_META` → `handle_incoming_file()`, `PING` → reply `PONG`, `PONG` → log keepalive, or `SESSION_END` → exit cleanly.
     - **Priority 3 (Idle)**: Every 5 seconds of inactivity, send a `PING` header to keep NAT/firewalls alive and detect silent drops; otherwise sleep 50ms.
6. **Step 6 — File Negotiation, 64KB Streaming & Atomic Finalization**:
   - Sender transmits `FILE_META` (JSON `FileInfo`). Receiver sanitizes the relative path (blocking `..` and absolute roots), checks disk space (`fs::space`), asks `on_file_offer`, resolves filename collisions (`file (1).ext`), checks for an existing `.fluxpart` file, and replies with `PONG` (fresh start), `RESUME` (64-bit byte offset), or `FILE_REJECT`.
   - Sender seeks to `start_offset` and streams 64KB `FILE_CHUNK` packets; receiver writes to `<path>.fluxpart`, reports throttled 300ms progress, and calls atomic `fs::rename()` upon receiving the final byte.
7. **Step 7 — Graceful Disconnect & Cleanup (`fd_session_disconnect` / `fd_cleanup`)**:
   - Sets `stop_flag_ = true`, sends `SESSION_END`, closes active sockets/acceptors under `socket_mtx_` to unblock any I/O, joins `g_session_thread`, and frees `g_session` and `g_discovery`.

```mermaid
sequenceDiagram
    autonumber
    actor HostUser as Host User
    participant HostEngine as Host Engine
    participant LAN as LAN / Wi-Fi / Hotspot
    participant GuestEngine as Guest Engine
    actor GuestUser as Guest User

    Note over HostEngine,GuestEngine: Phase 1: Multi-Tier Discovery (UDP 45454)
    HostEngine->>LAN: UDP Broadcast/Multicast "FLUXDROP_RESPONSE|482913|port|id"
    GuestEngine->>LAN: UDP Broadcast/Multicast/Gateway Probe "FLUXDROP_DISCOVER"
    HostEngine-->>GuestEngine: Dual-Port UDP Reply "FLUXDROP_RESPONSE|482913|port|id"
    GuestEngine->>GuestUser: found_cb(Host IP, Port, Session ID)

    Note over HostEngine,GuestEngine: Phase 2: TCP Handshake & BLAKE2b Auth
    GuestEngine->>HostEngine: TCP SYN / SYN-ACK / ACK (Ephemeral Port)
    GuestEngine->>HostEngine: AUTH [64-byte BLAKE2b(PIN)]
    HostEngine->>HostEngine: Verify Digest == pin_hash
    HostEngine-->>GuestEngine: AUTH_OK (session_id=482913)
    Note over HostEngine,GuestEngine: Both Peers Enter Identical run_message_loop()

    Note over HostEngine,GuestEngine: Phase 3: Bidirectional Transfer (Host -> Guest, then Guest -> Host)
    HostUser->>HostEngine: fd_session_send_files(["video.mp4"])
    HostEngine->>GuestEngine: FILE_META {"filename":"video.mp4","size":104857600,...}
    GuestEngine->>GuestUser: on_file_offer("video.mp4", 100MB) -> true
    GuestEngine-->>HostEngine: PONG (Accept) or RESUME (64-bit offset)
    loop 64KB Chunks
        HostEngine->>GuestEngine: FILE_CHUNK [<= 65536 bytes]
        GuestEngine->>GuestEngine: Write to video.mp4.fluxpart
    end
    GuestEngine->>GuestEngine: Atomic rename video.mp4.fluxpart -> video.mp4
    GuestEngine->>GuestUser: on_file_complete("video.mp4")

    GuestUser->>GuestEngine: fd_session_send_files(["notes.pdf"])
    GuestEngine->>HostEngine: FILE_META -> PONG -> FILE_CHUNK (Same TCP Socket!)

    Note over HostEngine,GuestEngine: Phase 4: Keepalive & Orderly Teardown
    loop Every 5s Idle
        HostEngine->>GuestEngine: PING
        GuestEngine-->>HostEngine: PONG
    end
    GuestUser->>GuestEngine: fd_session_disconnect()
    GuestEngine->>HostEngine: SESSION_END
```

---

## 6. Technology Stack & Library Matrix

| Library / Component | Category | Standard / Version | Role in FluxDrop Engine |
|---|---|---|---|
| **Boost.Asio** | Networking | >= 1.70 (Header-only / System) | Cross-platform TCP/UDP sockets, multicast groups, DNS/endpoint resolution, non-blocking I/O, and scatter-gather buffers. |
| **libsodium** | Cryptography | System Pkg (1.0.18+) | OS-seeded CSPRNG (`randombytes_uniform`) and high-speed BLAKE2b hashing (`crypto_generichash`). |
| **nlohmann/json** | Serialization | 3.x (Header-only) | Automatic JSON marshalling of `protocol::FileInfo` via `NLOHMANN_DEFINE_TYPE_NON_INTRUSIVE`. |
| **GoogleTest** | Testing | 1.12.1 (`FetchContent`) | Automated unit test runner (`engine_tests`) integrated with CTest. |
| **ISO C++20** | Language | C++20 | `std::thread`, `std::atomic`, `std::mutex`, `std::filesystem`, `std::unique_ptr`, `std::chrono`. |
| **fluxdrop_logger** | Diagnostics | Internal Sub-module | Thread-safe timestamped logging with zero-cost Release stripping and Android Logcat integration. |

In the next module, we dissect the **C API & Application Integration Layer** (`fluxdrop_core.h` and `core_api.cpp`) step by step.
