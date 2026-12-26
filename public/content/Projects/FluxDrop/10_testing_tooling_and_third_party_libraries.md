# Module 10: Third-Party Libraries, CMake, Logger & Testing

## 1. Master Dependency Catalog

Every dependency in `Engine/CMakeLists.txt` serves a single, clearly bounded architectural purpose:

| Library / Sub-module | Packaging | Role in FluxDrop Engine |
|---|---|---|
| **Boost.Asio** (`find_package(Boost REQUIRED)`) | Header-only C++ templates | Portable TCP/UDP sockets, multicast joins, endpoint resolution, synchronous/non-blocking buffers. |
| **libsodium** (`pkg_check_modules(SODIUM REQUIRED libsodium)`) | C library | Hardware-seeded CSPRNG (`randombytes_uniform`) and BLAKE2b hashing (`crypto_generichash`). |
| **nlohmann/json** (`nlohmann_json::nlohmann_json`) | Header-only C++ | Automatic serialization/deserialization of `protocol::FileInfo`. |
| **fluxdrop_logger** (`../Logger`) | Internal static library | Thread-safe timestamped logging (`stderr` on desktop, `__android_log_print` on Android) stripped to zero overhead in Release builds. |
| **Threads::Threads** | OS native (`pthreads` / Win32) | Backing implementation for ISO C++20 `std::thread` and `std::mutex`. |
| **Windows System Libs** (`WIN32` only) | OS import libs | `ws2_32` (Winsock2), `mswsock` (Microsoft socket extensions), `bcrypt` (Windows CNG RNG for libsodium), `iphlpapi` (`GetAdaptersAddresses` interface & gateway discovery). |
| **GoogleTest** (`release-1.12.1`) | CMake `FetchContent` | Automated unit test framework (`engine_tests`) discovered by CTest. |

---

## 2. Dissecting `Engine/CMakeLists.txt`

Unlike older single-target builds, [Engine/CMakeLists.txt](file:///home/sawan/Tejashvi/FluxDrop/Engine/CMakeLists.txt) compiles **both** a static archive and a dynamic shared library from the exact same six source files:

| Target Name | Artifact Output | Intended Consumers |
|---|---|---|
| **`fluxdrop_core`** (`STATIC`, [L19–L43](file:///home/sawan/Tejashvi/FluxDrop/Engine/CMakeLists.txt#L19-L43)) | `libfluxdrop_core.a` (Linux/MinGW) / `fluxdrop_core.lib` (MSVC) | Linux GTK4 GUI (`Linux/CMakeLists.txt`), Windows Qt6 GUI (`Windows/CMakeLists.txt`), and unit test binary `engine_tests`. |
| **`fluxdrop_core_shared`** (`SHARED`, [L46–L72](file:///home/sawan/Tejashvi/FluxDrop/Engine/CMakeLists.txt#L46-L72)) | `libfluxdrop_core.so` (Linux) / `fluxdrop_core.dll` (Windows) via `OUTPUT_NAME "fluxdrop_core"` | External FFI consumers (Python `ctypes`, Dart/Flutter FFI, Rust, Go, C#) that link dynamically without installing Boost/libsodium/nlohmann_json headers! |
| **`engine_tests`** (`tests/CMakeLists.txt`, [L1–L15](file:///home/sawan/Tejashvi/FluxDrop/Engine/tests/CMakeLists.txt)) | `tests/engine_tests` | GoogleTest executable registered via `gtest_discover_tests(engine_tests)`. |

### Core Source Files Compiled into Both Targets
```cmake
src/networking.cpp   # Interface enumeration, gateway lookup, UDP DiscoveryListener
src/transfer.cpp     # SO_ERROR check, 64KB chunked TCP I/O, .fluxpart & atomic rename
src/packet.cpp       # 16-byte big-endian PacketHeader codec (htonl/ntohl)
src/security.cpp     # libsodium PIN generation & BLAKE2b hashing
src/session.cpp      # Bidirectional Session (host, join, message loop, batch transfer)
src/core_api.cpp     # Extern "C" FFI layer & background thread lifecycle
```

### Notable CMake Details
- **C++20 Requirement**: `set(CMAKE_CXX_STANDARD 20)` enables `std::filesystem`, structured bindings, and modern threading utilities.
- **Automatic GoogleTest Fetching**: When `BUILD_TESTING=ON` (CTest's default), `FetchContent` pulls `googletest` `release-1.12.1` automatically and sets `gtest_force_shared_crt ON` to prevent MSVC runtime linkage conflicts (`MT` vs `MD`) on Windows.

---

## 3. The Logging Subsystem (`fluxdrop_logger`)

Defined in [Logger/include/logger.hpp](file:///home/sawan/Tejashvi/FluxDrop/Logger/include/logger.hpp) and [Logger/src/logger.cpp](file:///home/sawan/Tejashvi/FluxDrop/Logger/src/logger.cpp):

1. **Zero-Cost Compile-Time Toggle**:
   ```cpp
   #if !defined(NDEBUG) || defined(FLUXDROP_DEBUG)
   #define FD_LOGGER_ENABLED 1
   #else
   #define FD_LOGGER_ENABLED 0
   #endif
   ```
   In Release builds (`-DNDEBUG` without `-DFLUXDROP_DEBUG`), every `FD_LOG_*` and `CORE_LOG` macro compiles away to `do {} while (0)`, eliminating all string formatting and mutex costs on the hot 64KB transfer path.
2. **Thread-Safe Formatting & Platform Sinks**:
   - Locks `static std::mutex g_log_mutex`.
   - Strips directory prefixes via `file_basename(__FILE__)` for concise logs like `[session.cpp:441]`.
   - On **Android** (`#ifdef __ANDROID__`), routes directly to `__android_log_print(android_level, "FluxDropCore", ...)` so native C++ engine diagnostics appear seamlessly in `adb logcat`.
   - On **Linux / Windows**, formats millisecond timestamps (`HH:MM:SS.mmm`) and prints cleanly to `stderr` via lightweight `fprintf` (avoiding `<iostream>` binary bloat).

---

## 4. GoogleTest Unit Test Suite (`engine_tests`)

The Engine includes **10 automated unit tests across 3 test suites** in `Engine/tests/`:

| Test File | Test Suite & Cases | What It Verifies |
|---|---|---|
| [test_packet.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/tests/test_packet.cpp) | `PacketTest`: `SerializeDeserializeHeader`, `SerializeDeserializeMaxValues`, `SerializeDeserializeZeros` (3 tests) | Round-trip `htonl`/`ntohl` fidelity for normal values (`FILE_META`, `1024`, `42`, `0`), unsigned 32-bit max boundaries (`0xFFFFFFFF`), and the all-zero EOF sentinel (`{0,0,0,0}`). |
| [test_security.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/tests/test_security.cpp) | `SecurityTest`: `GeneratePinBounds`, `HashConsistency`, `HashDifference`, `VerifyPin` (4 tests) | 100 consecutive PINs lie strictly in `[1000, 9999]`; deterministic BLAKE2b output; avalanche difference (`"1234"` vs `"1235"`); `verify_pin()` accepts exact match and rejects wrong/empty strings. |
| [test_transfer.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/tests/test_transfer.cpp) | `TransferTest`: `FileInfoJsonSerialization`, `FileInfoEdgeCases`, `FileInfoSpecialCharacters` (3 tests) | `nlohmann/json` round-trip for normal metadata, empty strings / zero-byte files, and extreme edge cases: traversal strings (`../../etc/passwd`), control whitespace (`\n`, `\t`), UTF-8 emoji (`🚀`), and 64-bit max file size (`0xFFFFFFFFFFFFFFFF`). |

---

## 5. Step-by-Step Working of Module 10 (Build & Verification Pipeline)

Follow these exact steps to compile both `fluxdrop_core` targets and execute the test suite:

1. **Step 1 — Enter Engine Directory & Create Out-of-Source Build Folder**:
   ```bash
   cd /home/sawan/Tejashvi/FluxDrop/Engine
   mkdir -p build && cd build
   ```
2. **Step 2 — Configure CMake (Resolves Boost, libsodium, nlohmann_json, Logger & Fetches GoogleTest)**:
   ```bash
   cmake -DBUILD_TESTING=ON ..
   ```
   *(Pass `-DCMAKE_BUILD_TYPE=Release` to strip debug logs, or `-DCMAKE_BUILD_TYPE=Debug` to enable `[DIAG]` traces.)*
3. **Step 3 — Compile Static Library, Shared Library & Unit Tests in Parallel**:
   ```bash
   cmake --build . -j$(nproc)
   ```
   Outputs generated inside `Engine/build/`:
   - `libfluxdrop_core.a` (static)
   - `libfluxdrop_core.so` (shared, on Linux) / `fluxdrop_core.dll` (Windows)
   - `logger/libfluxdrop_logger.a`
   - `tests/engine_tests` (GoogleTest executable)
4. **Step 4 — Run Unit Tests via CTest or Directly**:
   ```bash
   ctest --output-on-failure
   # or run the test binary directly:
   ./tests/engine_tests
   ```
5. **Step 5 — Verify Expected Test Output (10/10 Passed)**:
   ```text
   [==========] Running 10 tests from 3 test suites.
   [----------] 3 tests from PacketTest
   [  PASSED  ] PacketTest.SerializeDeserializeHeader
   [  PASSED  ] PacketTest.SerializeDeserializeMaxValues
   [  PASSED  ] PacketTest.SerializeDeserializeZeros
   [----------] 4 tests from SecurityTest
   [  PASSED  ] SecurityTest.GeneratePinBounds
   [  PASSED  ] SecurityTest.HashConsistency
   [  PASSED  ] SecurityTest.HashDifference
   [  PASSED  ] SecurityTest.VerifyPin
   [----------] 3 tests from TransferTest
   [  PASSED  ] TransferTest.FileInfoJsonSerialization
   [  PASSED  ] TransferTest.FileInfoEdgeCases
   [  PASSED  ] TransferTest.FileInfoSpecialCharacters
   [==========] 10 tests from 3 test suites ran.
   [  PASSED  ] 10 tests.
   ```

Now proceed to the two new masterclass modules:
- [**Module 11: Computer Networks Concepts Encyclopedia**](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/11_computer_networks_concepts_encyclopedia.md) — Every single networking concept in FluxDrop explained from first principles.
- [**Module 12: End-to-End Step-by-Step System & Packet Walkthrough**](file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/12_end_to_end_packet_and_module_walkthrough.md) — Chronological full-stack and hex-packet traces across all modules.
