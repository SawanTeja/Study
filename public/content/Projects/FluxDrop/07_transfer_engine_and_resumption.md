# Module 07: File Transfer Engine, Chunking & Resumption

## 1. High-Throughput Streaming Architecture

The Transfer Engine ([include/transfer.hpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/include/transfer.hpp), [src/transfer.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/transfer.cpp)) provides two stateless utility classes — **`MessageSender`** and **`MessageReceiver`** — that operate directly on the persistent session `tcp::socket&`.

```mermaid
graph TD
    subgraph "Sender Side (MessageSender)"
        S0["check_socket_open(): verify is_open() & SO_ERROR == 0"] --> S1["Open std::ifstream (binary) & seekg(start_offset)"]
        S1 --> S2["Read 64KB chunk into byte buffer"]
        S2 --> S3["Check cancel_flag -> if set, send CANCEL"]
        S3 --> S4["Send 16-byte FILE_CHUNK header + payload via boost::asio::write"]
        S4 --> S5["Throttle progress_cb every 300ms (or final byte)"]
        S5 --> S2
    end

    subgraph "Receiver Side (MessageReceiver)"
        R1["Create parent dirs and open .fluxpart file (binary / app)"] --> R2["Check cancel_flag -> if set, send CANCEL"]
        R2 --> R3["receive_header(): read 16 bytes"]
        R3 --> R4{"Command?"}
        R4 -->|"FILE_CHUNK (2)"| R5["boost::asio::read exact payload_size & write to .fluxpart"]
        R4 -->|"CANCEL (3)"| R6["Close & delete .fluxpart -> CANCELLED"]
        R4 -->|"PING (4)"| R7["Reply PONG (5) & continue"]
        R5 --> R8{"total_received == expected_size?"}
        R8 -->|"No"| R2
        R8 -->|"Yes"| R9["replace_with_completed_file(): atomic fs::rename()"]
    end

    S4 -.->|"TCP Byte Stream (Sliding Window Flow Control)"| R3
```

### Complete API Surface of `transfer.hpp`
- **`MessageSender`**:
  - `send_header(socket, header)` ([transfer.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/transfer.cpp#L97-L116)): Serializes 16-byte big-endian `PacketHeader` and writes to socket.
  - `send_file_meta(socket, info, session_id)` ([transfer.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/transfer.cpp#L118-L150)): Encodes `FileInfo` to JSON, writes `FILE_META` header, then writes the JSON string.
  - `send_file(socket, filepath, session_id, start_offset, progress_cb, cancel_flag)` ([transfer.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/transfer.cpp#L226-L298)): Streams file contents in 64KB `FILE_CHUNK` frames starting from `start_offset`.
  - `send(socket, message)` ([transfer.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/transfer.cpp#L79-L95)): Utility newline-delimited (`\n`) text sender (paired with `MessageReceiver::receive()`).
- **`MessageReceiver`**:
  - `receive_header(socket)` ([transfer.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/transfer.cpp#L177-L202)): Reads exact 16-byte header; returns `{0, 0, 0, 0}` on TCP EOF (`FIN`) or `operation_aborted`.
  - `receive_file_meta(socket, payload_size)` ([transfer.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/transfer.cpp#L204-L224)): Reads exact `payload_size` bytes and parses JSON into `FileInfo`.
  - `receive_file(socket, filepath, expected_size, start_offset, progress_cb, cancel_flag)` ([transfer.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/transfer.cpp#L300-L386)): Writes chunks to `<filepath>.fluxpart` and returns `TransferState::COMPLETED`, `CANCELLED`, or `FAILED`.

---

## 2. Networking Mechanics Behind 64KB Chunk Streaming

### 2.1 Pre-Flight Socket Health Check (`check_socket_open`)
Before every header send, metadata send, header read, or file stream, `transfer.cpp` runs `check_socket_open()` ([transfer.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/transfer.cpp#L30-L47)):
1. Verifies `socket.is_open()`.
2. Calls `getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &len)` to inspect any pending asynchronous kernel socket error (such as `ECONNRESET` from a peer `RST` or `ETIMEDOUT` from a TCP keepalive failure).

### 2.2 Why 64KB (`65,536 bytes`) Chunks?
In `MessageSender::send_file()` ([transfer.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/transfer.cpp#L251)):
```cpp
std::vector<char> buffer(64 * 1024); // 64KB per chunk
```
1. **Protocol Overhead**: 16-byte header per 65,536-byte payload = **0.024% wire overhead** (99.976% goodput).
2. **Syscall Amortization vs Cancellation Latency**: Smaller buffers (e.g., 4KB) multiply `read`/`write` kernel syscalls by 16x; giant buffers (e.g., 16MB) delay `cancel_flag` checks and inflate RAM usage. At 100 MB/s, a 64KB chunk takes ~0.65ms, so local cancellation responds almost instantaneously.
3. **CPU Cache & TCP Segmentation**: Fits cleanly inside per-core L2 CPU cache (256KB–1MB) while feeding the kernel's TCP send buffer enough contiguous data to emit full-sized **MSS segments (~1460 bytes per Ethernet 1500B MTU frame)** and leverage hardware TCP Segmentation Offload (TSO).

### 2.3 Implicit End-to-End Flow Control (TCP Sliding Window & Backpressure)
Notice that FluxDrop does **not** send application-level ACKs after every 64KB `FILE_CHUNK`. Why doesn't a fast SSD sender overwhelm a slow Android phone's flash storage?
- **TCP Sliding Window Flow Control**: When the receiver's `file.write()` is slower than the Wi-Fi link, bytes accumulate in the receiver's OS kernel TCP receive buffer (`SO_RCVBUF`).
- As that buffer fills, the receiver's TCP stack shrinks its **Advertised Receive Window (`rwnd`)** down to `0` (`Zero Window`).
- The sender's kernel pauses transmitting segments, causing the sender's kernel send buffer (`SO_SNDBUF`) to fill up.
- Consequently, `boost::asio::write()` in `MessageSender::send_file()` automatically **blocks** until the receiver drains bytes to disk and advertises fresh window space — providing automatic, zero-overhead backpressure!

---

## 3. Progress Throttling & Live Throughput Math

Firing a GUI/JNI callback on every 64KB chunk at 100 MB/s would emit ~1,600 UI redraws per second, starving the UI thread. Both `send_file()` ([transfer.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/transfer.cpp#L271-L283)) and `receive_file()` ([transfer.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/transfer.cpp#L345-L359)) throttle updates to **at most once every 300ms** (plus a guaranteed final callback when `total == file_size`):

```cpp
if (elapsed_since_cb >= 300 || total_sent == file_size) {
    double elapsed = std::chrono::duration<double>(now - start_time).count();
    uint64_t session_sent = total_sent - start_offset; // Only bytes moved THIS attempt!
    double speed = (elapsed > 0) ? (session_sent / elapsed / (1024.0 * 1024.0)) : 0;
    progress_cb(p.filename().string(), total_sent, file_size, speed);
    last_cb_time = now;
}
```

Notice the subtle accuracy detail: `session_sent = total_sent - start_offset`. When resuming a 10 GB file from 8 GB, speed is computed strictly from the **newly transferred bytes** (`total - start_offset`) divided by elapsed seconds, preventing a bogus "8,000 MB/s" speed spike!

---

## 4. Resumption Protocol, `.fluxpart` Files & 64-Bit Offset Splitting

### 4.1 Staging Downloads in `.fluxpart`
Every incoming file is written to `<save_path>.fluxpart` (e.g., `movie.mkv.fluxpart`).
- If Wi-Fi drops mid-transfer, the incomplete `.fluxpart` stays safely on disk, while the final path `movie.mkv` does **not** exist yet (preventing users from opening a corrupt partial file).
- Note the intentional difference between **network failure** and **explicit cancellation**:
  - Network drop / exception → `.fluxpart` is **kept** so the next transfer resumes automatically.
  - Explicit `CANCEL` from sender ([transfer.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/transfer.cpp#L361-L366)) → `.fluxpart` is **removed** via `fs::remove(part_path, ec)`.

### 4.2 64-Bit Resume Offset Packing Across Two 32-Bit Header Fields
Because `PacketHeader::payload_size` is `uint32_t` (max 4 GiB − 1), files larger than 4 GiB need a 64-bit byte offset. FluxDrop packs the 64-bit `resume_offset` across `reserved` (high 32 bits) and `payload_size` (low 32 bits) in [src/session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L27-L34):

```cpp
protocol::PacketHeader make_resume_header(uint32_t session_id, uint64_t resume_offset) {
    return {
        static_cast<uint32_t>(protocol::CommandType::RESUME),
        static_cast<uint32_t>(resume_offset & 0xFFFFFFFFull), // Low 32 bits
        session_id,
        static_cast<uint32_t>(resume_offset >> 32)            // High 32 bits
    };
}

uint64_t decode_resume_offset(const protocol::PacketHeader& header) {
    return (static_cast<uint64_t>(header.reserved) << 32) | header.payload_size;
}
```
Because both `payload_size` and `reserved` pass through `htonl()` / `ntohl()`, this 64-bit encoding is completely endian-safe up to 16 EiB!

### 4.3 Pre-Transfer Guardrails & Atomic Finalization
Before `receive_file()` runs, `Session::handle_incoming_file()` ([session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L567-L683)) enforces:
1. **Path Sanitization**: Rejects `..` and absolute/drive paths with `FILE_REJECT`.
2. **Disk Space Check (`available_space_for_target`)**: Walks upward to the nearest existing ancestor directory and queries `std::filesystem::space(probe, ec).available`. If `avail > 0 && avail < meta.size`, sends `FILE_REJECT` immediately.
3. **Filename Collision Protection**: If `save_path` already exists AND `save_path + ".fluxpart"` does **not** exist (meaning it is a previously completed file, not a resumable partial download), it generates `stem (1).ext`, `stem (2).ext`, etc. until a free filename is found!
4. **Resume Detection**: Queries `fs::file_size(part_file, ec)`. If `!ec` and `resume_offset > 0`, sends `RESUME` (with the 64-bit offset); otherwise sends `PONG` (fresh start at offset `0`).
5. **Atomic Completion (`replace_with_completed_file`)** ([transfer.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/transfer.cpp#L57-L75)): After closing `std::ofstream`, removes any existing destination file and performs `fs::rename(part_path, final_path, ec)` — an atomic directory entry update on POSIX filesystems.

---

## 5. Step-by-Step Working of Module 07 (`transfer.cpp`)

### Sender Side (`MessageSender::send_file`)
1. **Step 1**: Calls `check_socket_open(socket, "send_file()")` to verify the socket is open and `SO_ERROR == 0`.
2. **Step 2**: Opens `filepath` in binary mode (`std::ios::binary`). If opening fails, sends a `CANCEL` header to unblock the receiver cleanly and returns `false`.
3. **Step 3**: Seeks to end (`seekg(0, std::ios::end)`) to read `file_size`, then seeks to `start_offset` (`0` for fresh send, or the decoded 64-bit `RESUME` offset).
4. **Step 4**: Allocates a 64KB `std::vector<char>` buffer and records `start_time` / `last_cb_time`.
5. **Step 5 (Chunk Loop)**: Reads up to 65,536 bytes from disk. Checks `cancel_flag`: if set, transmits `CANCEL` and returns `false`.
6. **Step 6**: Builds `PacketHeader{FILE_CHUNK, bytes_read, session_id, 0}`, calls `send_header()`, and writes `bytes_read` payload bytes via `boost::asio::write()`.
7. **Step 7**: Increments `total_sent`. If `>= 300ms` elapsed since `last_cb_time` or `total_sent == file_size`, computes MiB/s speed from `(total_sent - start_offset) / elapsed` and invokes `progress_cb`.
8. **Step 8**: Repeats until EOF, logs completion, and returns `true`.

### Receiver Side (`MessageReceiver::receive_file`)
1. **Step 1**: Computes `final_path(filepath)` and `part_path(filepath + ".fluxpart")`; creates any nested parent directories via `fs::create_directories()`.
2. **Step 2**: Opens `part_path` with `std::ios::binary` (adding `std::ios::app` if `start_offset > 0`).
3. **Step 3 (Receive Loop — while `total_received < expected_size`)**:
   - Checks `cancel_flag`: if set, closes `.fluxpart`, sends `CANCEL` header, and returns `TransferState::CANCELLED`.
   - Calls `receive_header(socket)`.
   - If `FILE_CHUNK (2)`: allocates `buffer(header.payload_size)`, reads exact bytes via `boost::asio::read()`, writes to `.fluxpart`, updates `total_received`, and fires 300ms-throttled `progress_cb`.
   - If `CANCEL (3)`: closes and deletes `.fluxpart`, returns `TransferState::CANCELLED`.
   - If `PING (4)`: immediately replies with `PONG (5)` so keepalives succeed even mid-transfer!
4. **Step 4**: Closes `file` handle (flushing userspace buffers to OS page cache).
5. **Step 5**: Calls `replace_with_completed_file(part_path, final_path)` to atomically rename `.fluxpart` → final file, returning `TransferState::COMPLETED` (or `FAILED` on error).

In the next module, we dissect the **Bidirectional Session Manager (`networking::Session`)** that orchestrates everything.
