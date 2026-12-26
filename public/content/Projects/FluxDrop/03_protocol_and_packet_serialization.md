# Module 03: Binary Protocol, Framing & Wire Serialization

## 1. Computer Networks Foundation: The TCP Byte-Stream Framing Problem

A fundamental rule of TCP (Layer 4) is that **TCP is a byte stream, NOT a message stream**:
- If a sender calls `write()` twice — first writing a 16-byte header and then a 120-byte JSON payload — the receiver's TCP stack might deliver all 136 bytes in one `recv()`, or deliver 7 bytes first and 129 bytes later, or coalesce 5 packets together depending on MTU fragmentation and Nagle/kernel buffering.
- Conversely, UDP preserves datagram boundaries (`1 sendto == 1 recvfrom`), which is why FluxDrop uses simple pipe-delimited text strings for UDP discovery, but **must** define an explicit framing protocol over TCP.

FluxDrop solves TCP framing using a **Fixed-Header Length-Prefixed Binary Protocol** (a compact variant of TLV — Type-Length-Value):
1. Every TCP message starts with an exact **16-byte fixed binary header**.
2. The receiver always reads **exactly 16 bytes** (`boost::asio::read` loops until all 16 bytes arrive).
3. The header tells the receiver both the **command type** and the **exact `payload_size`** in bytes to read next before the subsequent 16-byte header begins.

Why a custom binary protocol instead of HTTP/WebSockets/gRPC?
- **99.976% Wire Efficiency**: A 16-byte header on a 65,536-byte `FILE_CHUNK` incurs only **0.024% overhead** (zero Base64 inflation, zero HTTP chunked hex delimiters).
- **Zero-Copy Streaming Path**: File bytes go straight from `std::ifstream` into a 64KB buffer and onto the TCP socket.
- **Deterministic Memory Allocation**: Receivers allocate the exact `payload_size` needed without scanning for escape sequences.

---

## 2. The 16-Byte Wire Header Layout

Defined in [include/protocol/packet.hpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/include/protocol/packet.hpp#L27-L32):

```
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                        command (uint32)                       |  Bytes 0..3
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                     payload_size (uint32)                     |  Bytes 4..7
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                      session_id (uint32)                      |  Bytes 8..11
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                       reserved (uint32)                       |  Bytes 12..15
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
```

| Field | C++ Type | Byte Offset | Normal Usage | Special Usage (`CommandType::RESUME`) |
|---|---|---|---|---|
| `command` | `uint32_t` | `0..3` | `CommandType` opcode (`1`–`16`). | `6` (`CommandType::RESUME`) |
| `payload_size` | `uint32_t` | `4..7` | Exact byte count of payload following this header (`0` for control-only packets). | **Lower 32 bits** of the 64-bit byte resume offset (`offset & 0xFFFFFFFFull`). No trailing payload follows! |
| `session_id` | `uint32_t` | `8..11` | Session identifier (`482913` by default; `0` in guest's initial `AUTH` before host assigns it in `AUTH_OK`). | Same `session_id`. |
| `reserved` | `uint32_t` | `12..15` | `0` (reserved for future protocol extensions). | **Upper 32 bits** of the 64-bit byte resume offset (`offset >> 32`). |

> [!NOTE]
> **Special Sentinel — All-Zero Header (`{0, 0, 0, 0}`)**: In `MessageReceiver::receive_header()` ([transfer.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/transfer.cpp#L177-L202)), if the socket closes gracefully (TCP `FIN` → `boost::asio::error::eof`) or is aborted (`operation_aborted`), the function returns an all-zero `PacketHeader{0, 0, 0, 0}`. Because no valid `CommandType` has value `0`, `Session` uses all-zeros as the clean EOF disconnect sentinel.

---

## 3. Endianness, Network Byte Order & Struct Packing

### 3.1 Why Network Byte Order Exists
CPUs store multi-byte integers in memory in two opposite byte orders:
- **Little-Endian** (Least Significant Byte at lowest address): x86_64, ARM64 (Windows, Linux, Android). For example, `0x00010000` (`65536`) is stored in RAM as `00 00 01 00`.
- **Big-Endian** (Most Significant Byte at lowest address): Network routers, MIPS/SPARC/PowerPC, and the **Internet Standard Network Byte Order** (RFC 1700). `65536` on the wire is always `00 01 00 00`.

Every TCP/IP header field (IPv4 addresses, TCP ports, sequence numbers) uses **Big-Endian**. FluxDrop follows the exact same standard in [src/packet.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/packet.cpp#L12-L42):
- `htonl(x)` (**H**ost **to** **N**etwork **L**ong): Converts a 32-bit unsigned integer from CPU native order to Big-Endian before transmission.
- `ntohl(x)` (**N**etwork **to** **H**ost **L**ong): Converts a 32-bit unsigned integer from Big-Endian back to CPU native order after reception.

### 3.2 Avoiding Struct Padding Bugs via `std::memcpy`
Never cast `&header` directly to `char*` and send a C++ struct raw over a socket! Compilers may insert padding bytes between struct members or violate strict aliasing rules. Instead, [packet.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/packet.cpp#L12-L42) explicitly copies each converted `uint32_t` into fixed offsets of `std::array<uint8_t, 16>`:

```cpp
std::array<uint8_t, 16> serialize_header(const PacketHeader& header) {
    std::array<uint8_t, 16> buffer;
    uint32_t cmd = htonl(header.command);
    uint32_t payload = htonl(header.payload_size);
    uint32_t session = htonl(header.session_id);
    uint32_t res = htonl(header.reserved);

    std::memcpy(buffer.data(), &cmd, 4);
    std::memcpy(buffer.data() + 4, &payload, 4);
    std::memcpy(buffer.data() + 8, &session, 4);
    std::memcpy(buffer.data() + 12, &res, 4);

    return buffer;
}
```

### 3.3 Concrete Wire Example (Hex Dump)
Suppose we send a `FILE_CHUNK` (`command = 2`) with `payload_size = 65536` (`0x00010000`), `session_id = 482913` (`0x00075E61`), and `reserved = 0`:

| Field | Decimal | Hex (Host) | Exact Bytes on Wire (Big-Endian) |
|---|---|---|---|
| `command` | `2` | `0x00000002` | `00 00 00 02` |
| `payload_size` | `65536` | `0x00010000` | `00 01 00 00` |
| `session_id` | `482913` | `0x00075E61` | `00 07 5E 61` |
| `reserved` | `0` | `0x00000000` | `00 00 00 00` |

Full 16-byte wire header: `00 00 00 02  00 01 00 00  00 07 5E 61  00 00 00 00` — followed immediately by 65,536 raw binary file bytes.

---

## 4. Complete `CommandType` Grammar

Defined in [include/protocol/packet.hpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/include/protocol/packet.hpp#L8-L25):

| ID | Enum Name | Payload | Status | Exact Semantic Role |
|:---:|---|---|---|---|
| `1` | `FILE_META` | UTF-8 JSON (`FileInfo`) | **Active** | Announces an incoming file's relative path, byte size, and MIME type. |
| `2` | `FILE_CHUNK` | Raw binary (up to 64KB) | **Active** | Streams one sequential slice of file bytes. |
| `3` | `CANCEL` | None (`0` bytes) | **Active** | Aborts an in-progress file transfer (sent by sender or receiver). |
| `4` | `PING` | None (`0` bytes) | **Active** | Application-level keepalive heartbeat (sent every 5s when idle). |
| `5` | `PONG` | None (`0` bytes) | **Active** | Dual purpose: (1) reply to `PING`, and (2) **accepts** a `FILE_META` offer starting at byte 0. |
| `6` | `RESUME` | None (`0` bytes; offset packed in header) | **Active** | Accepts a `FILE_META` offer and instructs sender to seek to the 64-bit byte offset encoded in `reserved \| payload_size`. |
| `7` | `AUTH` | 64-byte ASCII hex string | **Active** | Guest sends `BLAKE2b(pin)` immediately after TCP connect. |
| `8` | `AUTH_OK` | None (`0` bytes) | **Active** | Host confirms PIN match and supplies `session_id` in the header. |
| `9` | `AUTH_FAIL` | None (`0` bytes) | **Active** | Host rejects incorrect PIN. |
| `10` | `SESSION_REQUEST` | — | Reserved | Reserved for future multi-guest session negotiation. |
| `11` | `SESSION_ACCEPT` | — | Reserved | Reserved for future multi-guest session negotiation. |
| `12` | `SESSION_DENY` | — | Reserved | Reserved for future multi-guest session negotiation. |
| `13` | `FILE_OFFER` | — | Reserved | Reserved for future batch-level file negotiation. |
| `14` | `FILE_ACCEPT` | — | Reserved | Reserved for future batch-level file negotiation. |
| `15` | `FILE_REJECT` | None (`0` bytes) | **Active** | Receiver declines a file (user rejected, insufficient disk space, or unsafe path). |
| `16` | `SESSION_END` | None (`0` bytes) | **Active** | Signals orderly session termination before closing the TCP socket. |

```mermaid
graph TD
    subgraph "Handshake Phase"
        P_AUTH["AUTH (7): 64-char BLAKE2b hex"]
        P_OK["AUTH_OK (8): session_id assigned"]
        P_FAIL["AUTH_FAIL (9): wrong PIN"]
    end

    subgraph "Transfer Negotiation & Data"
        P_META["FILE_META (1): JSON FileInfo"]
        P_PONG["PONG (5): Accept from byte 0"]
        P_RESUME["RESUME (6): Accept from 64-bit offset"]
        P_REJECT["FILE_REJECT (15): Decline file"]
        P_CHUNK["FILE_CHUNK (2): <= 64KB file data"]
        P_CANCEL["CANCEL (3): Abort active transfer"]
    end

    subgraph "Session Control"
        P_PING["PING (4) <-> PONG (5): 5s Keepalive"]
        P_END["SESSION_END (16): Orderly close"]
    end
```

---

## 5. Metadata Serialization with `nlohmann/json`

Before streaming raw file bytes, the sender transmits a `FILE_META` header followed by a JSON-encoded `protocol::FileInfo` ([include/protocol/file_meta.hpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/include/protocol/file_meta.hpp#L9-L15)):

```cpp
namespace protocol {

struct FileInfo {
    std::string filename;  // Relative POSIX-style path, e.g. "Photos/2026/trip.jpg"
    uint64_t size;         // Exact file size in bytes (supports > 4GB files!)
    std::string mime;      // Currently "application/octet-stream" in Session sends
};

NLOHMANN_DEFINE_TYPE_NON_INTRUSIVE(FileInfo, filename, size, mime)

} // namespace protocol
```

`NLOHMANN_DEFINE_TYPE_NON_INTRUSIVE` generates `to_json` and `from_json` ADL functions at compile time:
- **Encode (`MessageSender::send_file_meta`)**: `nlohmann::json j = info; std::string payload = j.dump();` produces `{"filename":"Photos/trip.jpg","mime":"application/octet-stream","size":52428800}`.
- **Decode (`MessageReceiver::receive_file_meta`)**: Reads exactly `header.payload_size` bytes from the TCP socket, parses JSON, and materializes `protocol::FileInfo` via `j.get<protocol::FileInfo>()`.

Because `size` is a 64-bit `uint64_t` inside JSON (which `nlohmann/json` supports natively up to `0xFFFFFFFFFFFFFFFF`, verified in [test_transfer.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/tests/test_transfer.cpp#L29-L36)), FluxDrop transfers files well beyond the 4 GiB 32-bit barrier.

---

## 6. Path Traversal Defense (`sanitize_relative_save_path`)

Because FluxDrop preserves nested directory structures (e.g., `Project/src/main.cpp`), the wire `filename` contains path separators. Without strict validation, a compromised peer could attempt a **Directory Traversal / Zip Slip attack (CWE-22)** by sending `../../../.ssh/authorized_keys` or `C:\Windows\System32\evil.dll`.

FluxDrop enforces defense-in-depth in [src/session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L36-L62):

```cpp
fs::path sanitize_relative_save_path(const std::string& remote_name) {
    std::string normalized = remote_name;
    std::replace(normalized.begin(), normalized.end(), '\\', '/');

    fs::path parsed(normalized);
    if (parsed.is_absolute() || parsed.has_root_name() || parsed.has_root_directory()) {
        throw std::runtime_error("Sender provided an absolute file path.");
    }

    fs::path sanitized;
    for (const auto& part : parsed) {
        std::string token = part.generic_string();
        if (token.empty() || token == ".") {
            continue;
        }
        if (token == "..") {
            throw std::runtime_error("Sender tried to write outside the selected folder.");
        }
        sanitized /= part;
    }

    if (sanitized.empty()) {
        throw std::runtime_error("Sender provided an empty file name.");
    }

    return sanitized.lexically_normal();
}
```

If any check fails, `Session::handle_incoming_file()` catches the exception, notifies `on_error`, immediately sends `FILE_REJECT` (`cmd = 15`), and never touches the filesystem.

---

## 7. Step-by-Step Working of Module 03 (`packet.cpp` + `file_meta.hpp`)

### Sending a Framed Metadata Packet (`FILE_META`)
1. **Step 1 — Construct `FileInfo`**: `Session` builds `protocol::FileInfo{job.filename, fsize, "application/octet-stream"}` with forward-slash relative path (`path.generic_string()`).
2. **Step 2 — JSON Serialization**: `MessageSender::send_file_meta()` converts `FileInfo` to a compact UTF-8 JSON string via `nlohmann::json::dump()`.
3. **Step 3 — Construct Header**: Creates `PacketHeader{CommandType::FILE_META (1), payload.size(), session_id, 0}`.
4. **Step 4 — Endianness Conversion & Packing**: `protocol::serialize_header()` calls `htonl()` on all four `uint32_t` fields and `memcpy`s them into a contiguous `std::array<uint8_t, 16>`.
5. **Step 5 — Atomic Wire Transmission**: Calls `boost::asio::write()` for the 16-byte header, immediately followed by `boost::asio::write()` for the `payload.size()` JSON bytes.

### Receiving & Validating a Framed Metadata Packet
1. **Step 1 — Exact 16-Byte Read**: `MessageReceiver::receive_header()` calls `boost::asio::read(socket, buffer(16))` — looping across TCP segments until all 16 bytes arrive (or returning `{0,0,0,0}` on EOF/abort).
2. **Step 2 — Unpacking & Host Endianness**: `protocol::deserialize_header()` `memcpy`s the 4 words out of the byte array and applies `ntohl()` to each field.
3. **Step 3 — Dispatch**: `Session::run_message_loop()` switches on `static_cast<CommandType>(header.command)`. Seeing `FILE_META (1)`, it delegates to `handle_incoming_file(socket, header)`.
4. **Step 4 — Exact Payload Read & Parse**: `receive_file_meta()` allocates `std::vector<char>(header.payload_size)`, reads exactly `header.payload_size` bytes from TCP, parses JSON, and extracts `FileInfo`.
5. **Step 5 — Security Sanitization**: `sanitize_relative_save_path(meta.filename)` normalizes slashes, rejects absolute/drive-rooted paths and `..` segments, and produces a safe relative `fs::path` anchored strictly inside `save_dir_`.

In the next module, we explore the **Security, Threat Model & Cryptography Subsystem (`libsodium`)**.
