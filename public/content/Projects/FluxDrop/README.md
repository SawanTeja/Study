# FluxDrop Engine: In-Depth Study Guide (Session-Based Architecture)

Welcome to the complete, masterclass study guide for the **FluxDrop Engine** (`fluxdrop_core`). Every chapter in this guide is directly verified against the current **pure session-based bidirectional codebase** — with step-by-step execution walkthroughs for each module and deep-dive explanations of every **Computer Networks** concept powering the engine.

> [!IMPORTANT]
> **Session-Only Architecture**: FluxDrop uses exclusively a **bidirectional, persistent session architecture** (`networking::Session` + `DiscoveryListener`). A Host opens a session, a Guest discovers and authenticates with a 4-digit PIN, and once connected, **both peers are completely symmetric** — either side can send and receive files or folders at any time over the same TCP connection.

---

## Table of Contents (12 Modular Chapters)

| # | Chapter | Core Focus & Key Topics |
|:---:|---|---|
| **01** | [**System Architecture & Session-Based Overview**](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/01_architecture_and_overview.md) | 6-layer engine design, static & shared builds (`libfluxdrop_core.a` / `.so` / `.dll`), OSI & TCP/IP mapping, real platform frontends (Linux GTK4, Windows Qt6, Android Compose/JNI), and step-by-step engine lifecycle. |
| **02** | [**C API & Application Integration Layer**](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/02_c_api_and_integration.md) | ABI-stable `fluxdrop_core.h`, `core_api.cpp`, session-only API surface, `g_session_save_dir` persistence, `thread_local` FFI safety, Android JNI / GTK4 / Qt6 / Python / Dart integration, and step-by-step call flows. |
| **03** | [**Binary Protocol, Framing & Wire Serialization**](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/03_protocol_and_packet_serialization.md) | TCP byte-stream framing problem, 16-byte fixed binary header, network byte order (`htonl`/`ntohl`), all 16 `CommandType` IDs, `nlohmann/json` `FileInfo`, path traversal defense (`sanitize_relative_save_path`), and byte-level walkthrough. |
| **04** | [**Security, Threat Model & Cryptography (libsodium)**](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/04_security_and_cryptography.md) | LAN/Wi-Fi threat model, unbiased CSPRNG PIN generation (`randombytes_uniform` vs modulo bias), BLAKE2b (`crypto_generichash`), `AUTH` / `AUTH_OK` / `AUTH_FAIL` handshake, constant-time analysis, and step-by-step auth trace. |
| **05** | [**Boost.Asio, Sockets & OS Network Interfaces**](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/05_boost_asio_and_networking_deep_dive.md) | `io_context`, TCP/UDP sockets, ephemeral port binding (`port 0`), `TCP_NODELAY` (Nagle vs Delayed ACK), aggressive TCP Keepalive (`TCP_KEEPIDLE`/`INTVL`/`CNT`), `SO_ERROR`, `getifaddrs` / `GetAdaptersAddresses`, CIDR broadcast math, `/proc/net/route`, and the UDP `connect(8.8.8.8:53)` trick. |
| **06** | [**Device Discovery Subsystem & Multi-Tier UDP Probing**](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/06_device_discovery_subsystem.md) | 3-tier hybrid discovery: Limited Broadcast (`255.255.255.255`), Link-Local Multicast (`224.0.0.167` + IGMP), Subnet-Directed Broadcast, and Unicast Default Gateway Probing (Android Hotspot solution); dual-port reply; `instance_id` loop suppression; step-by-step discovery flow. |
| **07** | [**File Transfer Engine, Chunking & Resumption**](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/07_transfer_engine_and_resumption.md) | `MessageSender` & `MessageReceiver`, `check_socket_open()` (`SO_ERROR`), 64KB chunking & TCP backpressure, 300ms progress throttling, `.fluxpart` partial files, 64-bit resume offset splitting, atomic `fs::rename`, disk-space & collision guardrails, and step-by-step transfer trace. |
| **08** | [**Bidirectional Session Architecture (`networking::Session`)**](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/08_bidirectional_session_manager.md) | Complete Host/Guest symmetry, `run_message_loop()` event multiplexing (`socket.available()` + 50ms poll + 5s `PING` heartbeat), dual send queues, recursive folder expansion, `/proc/self/fd/` Android SAF support, and step-by-step session state machine. |
| **09** | [**Concurrency Model, Threading & Synchronization**](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/09_concurrency_threading_and_synchronization.md) | Complete thread map across Host & Guest, `std::atomic<bool>` flags, `send_mtx_` / `socket_mtx_` / `g_log_mutex` discipline, cross-thread blocking socket interruption, `thread_local` buffers, thread join cleanup, and step-by-step synchronization flow. |
| **10** | [**Third-Party Libraries, CMake, Logger & Testing**](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/10_testing_tooling_and_third_party_libraries.md) | Dependency matrix, `Engine/CMakeLists.txt` (`fluxdrop_core` static + `fluxdrop_core_shared` dynamic), `fluxdrop_logger` compile-time stripping & Android Logcat, GoogleTest `engine_tests` suite (10 tests), and step-by-step build & verification pipeline. |
| **11** | [**Computer Networks Concepts Encyclopedia (NEW)**](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/11_computer_networks_concepts_encyclopedia.md) | **Every single computer networking concept used in FluxDrop** explained from first principles (OSI/TCP-IP layers, IPv4/CIDR/APIPA, Routing Tables, TCP vs UDP, Ports, Unicast/Broadcast/Multicast/IGMP, 3-Way Handshake & `FIN`/`RST`, Nagle/Delayed ACK, MTU/MSS & Flow Control, Keepalives/Half-Open Connections, Non-Blocking I/O & `FIONREAD`, Endianness & Wire Framing) mapped to exact source lines. |
| **12** | [**End-to-End Step-by-Step System & Packet Walkthrough (NEW)**](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/12_end_to_end_packet_and_module_walkthrough.md) | Chronological, full-stack walkthroughs tracing exact function calls, threads, syscalls, and **hex wire packets** across all modules: Discovery, Auth, Bidirectional Folder+File Transfer, Drop & 64-Bit Resume, Android SAF Named Send, and Graceful vs Sudden Disconnect. |

---

## Visual Architecture Map

```mermaid
graph TD
    App["Frontends: Linux (GTK4) / Windows (Qt6) / Android (Kotlin JNI) / FFI"]

    subgraph "FluxDrop Engine Guide Modules"
        Ch01["Module 01: Architecture Overview"]
        Ch02["Module 02: C API (fluxdrop_core.h)"]
        Ch08["Module 08: Bidirectional Session (Session)"]
        Ch06["Module 06: Device Discovery (UDP)"]
        Ch07["Module 07: Transfer Engine (TCP)"]
        Ch03["Module 03: Binary Protocol & JSON"]
        Ch04["Module 04: Security (libsodium)"]
        Ch05["Module 05: Boost.Asio & OS Interfaces"]
        Ch09["Module 09: Concurrency & Threading"]
        Ch10["Module 10: CMake, Logger & Tests"]
        Ch11["Module 11: Computer Networks Encyclopedia"]
        Ch12["Module 12: End-to-End Walkthroughs"]
    end

    App -->|"C ABI / JNI / FFI"| Ch02
    Ch02 --> Ch08
    Ch02 --> Ch06
    Ch08 --> Ch07
    Ch08 --> Ch06
    Ch08 --> Ch04
    Ch07 --> Ch03
    Ch07 --> Ch05
    Ch06 --> Ch05
    Ch09 -.->|"Synchronizes"| Ch08
    Ch10 -.->|"Builds & Tests"| Ch02
    Ch11 -.->|"Networking Theory Behind"| Ch05
    Ch12 -.->|"Traces End-to-End"| Ch08
```

---

## Quick Computer Networks Concept Index

Looking for a specific networking topic used in FluxDrop? Jump straight to it:

| Computer Network Concept | Primary Deep Dive | Codebase Location |
|---|---|---|
| OSI 7-Layer & TCP/IP 4-Layer Mapping | [Module 01](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/01_architecture_and_overview.md), [Module 11](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/11_computer_networks_concepts_encyclopedia.md) | Entire `Engine/` stack |
| IPv4, CIDR Subnet Masks, Directed Broadcast & APIPA (`169.254.x.x`) | [Module 05](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/05_boost_asio_and_networking_deep_dive.md), [Module 11](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/11_computer_networks_concepts_encyclopedia.md) | [networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L33-L202) |
| IP Routing Table (`/proc/net/route`), Default Gateway & UDP `connect()` Trick | [Module 05](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/05_boost_asio_and_networking_deep_dive.md), [Module 11](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/11_computer_networks_concepts_encyclopedia.md) | [networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L204-L297) |
| UDP Unicast, Broadcast (`255.255.255.255`), Multicast (`224.0.0.167`) & IGMP | [Module 06](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/06_device_discovery_subsystem.md), [Module 11](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/11_computer_networks_concepts_encyclopedia.md) | [networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L332-L454), [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L125-L209) |
| TCP 3-Way Handshake, Ephemeral Ports (`port 0`), `FIN` vs `RST` | [Module 05](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/05_boost_asio_and_networking_deep_dive.md), [Module 11](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/11_computer_networks_concepts_encyclopedia.md) | [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L109-L430) |
| TCP Byte Stream Framing, Network Byte Order (`htonl`/`ntohl`) & Endianness | [Module 03](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/03_protocol_and_packet_serialization.md), [Module 11](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/11_computer_networks_concepts_encyclopedia.md) | [packet.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/packet.cpp#L12-L42) |
| Nagle's Algorithm, Delayed ACK & `TCP_NODELAY` | [Module 05](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/05_boost_asio_and_networking_deep_dive.md), [Module 11](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/11_computer_networks_concepts_encyclopedia.md) | [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L449-L466) |
| Half-Open Connections, `SO_KEEPALIVE`, `TCP_KEEPIDLE`/`INTVL`/`CNT`, App `PING`/`PONG` & `SO_ERROR` | [Module 05](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/05_boost_asio_and_networking_deep_dive.md), [Module 07](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/07_transfer_engine_and_resumption.md), [Module 11](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/11_computer_networks_concepts_encyclopedia.md) | [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L450-L553), [transfer.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/transfer.cpp#L30-L47) |
| MTU/MSS Segmentation, TCP Sliding Window & Backpressure | [Module 07](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/07_transfer_engine_and_resumption.md), [Module 11](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/11_computer_networks_concepts_encyclopedia.md) | [transfer.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/transfer.cpp#L226-L386) |
| Blocking vs Non-Blocking I/O (`would_block`), `FIONREAD` (`socket.available()`) & `SO_REUSEADDR` | [Module 05](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/05_boost_asio_and_networking_deep_dive.md), [Module 08](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/08_bidirectional_session_manager.md), [Module 11](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/11_computer_networks_concepts_encyclopedia.md) | [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L221-L556), [networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L337-L420) |

---

## Suggested Learning Paths

1. **Computer Networks First (Academic / Systems Mastery)**:
   [Module 11](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/11_computer_networks_concepts_encyclopedia.md) → [Module 03](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/03_protocol_and_packet_serialization.md) → [Module 05](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/05_boost_asio_and_networking_deep_dive.md) → [Module 06](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/06_device_discovery_subsystem.md) → [Module 07](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/07_transfer_engine_and_resumption.md) → [Module 12](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/12_end_to_end_packet_and_module_walkthrough.md).
2. **Engine Architecture & C++ Systems**:
   [Module 01](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/01_architecture_and_overview.md) → [Module 02](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/02_c_api_and_integration.md) → [Module 08](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/08_bidirectional_session_manager.md) → [Module 09](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/09_concurrency_threading_and_synchronization.md) → [Module 12](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/12_end_to_end_packet_and_module_walkthrough.md).
3. **Cryptography & Security**:
   [Module 04](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/04_security_and_cryptography.md) and Section 6 of [Module 03](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/03_protocol_and_packet_serialization.md) (Path Traversal Sanitization).
4. **Build Systems, Logging & QA**:
   [Module 10](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/10_testing_tooling_and_third_party_libraries.md).
