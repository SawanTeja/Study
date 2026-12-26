# Module 08: Bidirectional Session Architecture (`networking::Session`)

## 1. Pure Session-Based Symmetry

In FluxDrop's architecture, **every connection is a persistent, stateful, bidirectional `networking::Session`** ([include/session.hpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/include/session.hpp), [src/session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp)).

`SessionRole::HOST` (`0`) and `SessionRole::GUEST` (`1`) determine **only** how the TCP connection and PIN handshake begin:
- **Host (`Session::host`)**: Binds TCP ephemeral port `0`, generates the 4-digit PIN, runs UDP discovery responder/broadcaster, accepts an incoming TCP connection, and validates the Guest's `AUTH` digest.
- **Guest (`Session::join`)**: Resolves `ip:port`, initiates the TCP connection, sends `AUTH` with `BLAKE2b(pin)`, and awaits `AUTH_OK`.

The instant `AUTH_OK` is exchanged, **both sides converge onto the exact same function — `Session::run_message_loop(socket)`** — making Host and Guest 100% symmetric peers:

```mermaid
graph LR
    subgraph "Phase 1: Asymmetric Pairing"
        Host["HOST: Session::host()<br/>TCP Acceptor (port 0) + UDP 45454 + PIN"]
        Guest["GUEST: Session::join()<br/>TCP Connect + AUTH(BLAKE2b PIN)"]
        Guest -->|"TCP Handshake + AUTH -> AUTH_OK"| Host
    end

    subgraph "Phase 2: Symmetric Active Session"
        PeerA["Host -> run_message_loop()"] <-->|"Single Persistent TCP Socket<br/>(TCP_NODELAY + Keepalive)"| PeerB["Guest -> run_message_loop()"]
        PeerA -.->|"queue_send_files*()"| PeerB
        PeerB -.->|"queue_send_files*()"| PeerA
    end
```

Either peer can queue files or folders at any time via `queue_send_files()` or `queue_send_files_with_names()` without reconnecting or re-entering a PIN.

---

## 2. Anatomy of `networking::Session` ([session.hpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/include/session.hpp#L52-L122))

### State Members & Roles
| Member | Type | Protected By / Concurrency | Purpose |
|---|---|---|---|
| `connected_` | `std::atomic<bool>` | Lock-free atomic | `true` while inside `run_message_loop()`. |
| `stop_flag_` | `std::atomic<bool>` | Lock-free atomic | Cancellation/shutdown signal checked by accept loop, message loop, and active transfers. |
| `sending_` | `std::atomic<bool>` | Lock-free atomic | `true` while executing `process_send_batch*()`. |
| `active_socket_` | `tcp::socket*` | `socket_mtx_` | Raw non-owning pointer to stack-allocated socket inside `host()`/`join()` so `disconnect()`/`stop()` can close it cross-thread. |
| `active_acceptor_` | `tcp::acceptor*` | `socket_mtx_` | Pointer to Host's listening acceptor so `disconnect()`/`stop()` can abort waiting for guests. |
| `send_queue_` | `std::queue<std::vector<std::string>>` | `send_mtx_` | Batches of local file/directory paths enqueued by UI thread. |
| `send_queue_with_names_` | `std::queue<std::vector<std::pair<std::string, std::string>>>` | `send_mtx_` | Batches of `(source_path_or_fd, wire_filename)` pairs (Android SAF support). |
| `info_` | `SessionInfo` | Session thread (read on `established`) | Stores `session_id` (`482913`), `peer_ip`, `peer_port`, and `role`. |
| `save_dir_`, `pin_`, `port_`, `ip_` | Metadata fields | Written on init / `set_save_dir` | Exposed to UI via `get_pin()`, `get_port()`, `get_ip()`. |

---

## 3. The Bidirectional Event Loop: `run_message_loop()`

Implemented in [src/session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L436-L563), `run_message_loop()` multiplexes outgoing file batches, incoming control/file packets, and keepalive heartbeats on a **single worker thread** without blocking sends behind reads!

```mermaid
flowchart TD
    Start(["Enter run_message_loop(socket)"]) --> Setup["connected_ = true; on_session_established(info_)<br/>Enable SO_KEEPALIVE + TCP_NODELAY + TCP_KEEP*"]
    Setup --> CheckStop{"stop_flag_?"}
    CheckStop -->|"Yes"| Exit["connected_ = false; on_session_ended()"]

    CheckStop -->|"No"| PopQueue["Lock send_mtx_ & pop send_queue_ or send_queue_with_names_"]
    PopQueue --> HasSend{"Batch Dequeued?"}
    HasSend -->|"Path Batch"| SendBatch["process_send_batch(socket, pending_files)"] --> CheckStop
    HasSend -->|"Named Batch"| SendNamed["process_send_batch_with_names(socket, pending_named)"] --> CheckStop

    HasSend -->|"Empty"| Avail["Query socket.available(ec) (FIONREAD)"]
    Avail --> SockErr{"ec != 0?"}
    SockErr -->|"Yes"| Lost["on_status('Connection lost.')"] --> Exit

    SockErr -->|"No"| Enough{"available >= 16 bytes?"}
    Enough -->|"Yes"| RecvHdr["MessageReceiver::receive_header(socket)"]
    RecvHdr --> ZeroHdr{"All-zero header (EOF)?"}
    ZeroHdr -->|"Yes"| PeerGone["on_status('Peer disconnected.')"] --> Exit
    ZeroHdr -->|"No"| Cmd{"CommandType?"}
    Cmd -->|"FILE_META (1)"| Incoming["handle_incoming_file(socket, header)"] --> CheckStop
    Cmd -->|"PING (4)"| ReplyPong["Send PONG (5)"] --> CheckStop
    Cmd -->|"PONG (5)"| LogPong["Log keepalive PONG"] --> CheckStop
    Cmd -->|"SESSION_END (16)"| Ended["on_status('Peer ended the session.')"] --> Exit

    Enough -->|"No (< 16 bytes)"| PingDue{"Idle >= 5 seconds?"}
    PingDue -->|"Yes"| SendPing["Send keepalive PING (4)<br/>If write fails -> Connection lost"] --> Sleep50
    PingDue -->|"No"| Sleep50["sleep_for(50ms)"] --> CheckStop
```

### Why `socket.available(ec) >= 16` + 50ms Sleep Works So Cleanly
- TCP reads are blocking by default; if the loop called `receive_header()` directly while idle, it would hang waiting for the peer and could never dequeue local `send_queue_` files!
- Calling `socket.available(ec)` executes a non-blocking `FIONREAD` kernel ioctl that immediately returns how many bytes are waiting in the socket's receive buffer (or returns an error if the socket died).
- Only when `available >= 16` (at least one full `PacketHeader` has arrived) does it enter `receive_header()`.
- While idle, sleeping 50ms keeps CPU usage near 0% while guaranteeing outgoing files queued from the UI begin sending within at most **50 milliseconds**, and sending an app-level `PING` every 5 seconds detects dead sockets across **all** platforms (including Windows where Linux's `TCP_KEEPIDLE` isn't configured).

---

## 4. Sending Batches: Recursive Directories & Android `/proc/self/fd/`

### 4.1 Path-Based Send (`process_send_batch`, [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L687-L804))
When given filesystem paths (e.g., `["/home/user/Photos", "/home/user/resume.pdf"]`):
- **Directories**: Uses `std::filesystem::recursive_directory_iterator` with `skip_permission_denied`. For every regular file inside `/home/user/Photos/2026/beach.jpg`, it builds relative wire name `Photos/2026/beach.jpg` (`to_protocol_relative_path()` ensures POSIX `/` separators even when sent from Windows!).
- **Regular Files**: Uses `path.filename()` as the wire name.

### 4.2 Named Send (`process_send_batch_with_names`, [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L806-L917))
Android's Scoped Storage (Storage Access Framework) grants apps `content://` URIs rather than real filesystem paths. The Android layer opens a `ParcelFileDescriptor` and passes `/proc/self/fd/<fd>` along with the real display filename (e.g., `"Vacation.mp4"`). Look at line 814 of [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L813-L816):
```cpp
if (fs::is_regular_file(path) || path.string().find("/proc/self/fd/") == 0) {
    jobs.push({path.string(), file.second, info_.session_id});
}
```
This special check allows Linux/Android file-descriptor paths (which report as symlinks/special paths on some Android builds) to stream seamlessly with their human-readable filename!

### 4.3 Per-File Negotiation Loop Inside Both Send Functions
For each `TransferJob` in the batch:
1. Sends `FILE_META` (`FileInfo{filename, fsize, "application/octet-stream"}`).
2. Enters a response wait loop calling `receive_header(socket)`:
   - **`PONG (5)`** → calls `send_file(..., start_offset = 0)` → fires `on_file_complete`.
   - **`RESUME (6)`** → decodes 64-bit offset via `decode_resume_offset(resp)` → calls `send_file(..., start_offset = offset)` → fires `on_file_complete`.
   - **`CANCEL (3)` or `FILE_REJECT (15)`** → skips this file, fires `on_status("Peer rejected: ...")` + `on_file_complete`, and moves to the next file in the batch!
   - **`PING (4)`** → immediately replies `PONG (5)` and keeps waiting for the user to click Accept/Reject on the peer's dialog!
   - **All-zero header** → peer disconnected mid-negotiation → sets `stop_flag_ = true` and breaks.

```mermaid
sequenceDiagram
    autonumber
    participant Sender as Sender Session
    participant Receiver as Receiver Session
    actor User as Receiver UI

    Sender->>Receiver: FILE_META {"filename":"Photos/pic.jpg","size":4194304}
    Receiver->>Receiver: sanitize_relative_save_path() & available_space_for_target()
    Receiver->>User: on_file_offer("Photos/pic.jpg", 4MB)
    Note over Sender,Receiver: While User decides, keepalive PINGs still get PONGed!
    alt User Rejects / No Space / Bad Path
        User-->>Receiver: false
        Receiver-->>Sender: FILE_REJECT (15)
        Note over Sender: Skips to next file in batch
    else User Accepts & Fresh Transfer
        User-->>Receiver: true
        Receiver-->>Sender: PONG (5)
        Sender->>Receiver: FILE_CHUNK stream (offset 0)
    else User Accepts & .fluxpart Exists
        User-->>Receiver: true
        Receiver-->>Sender: RESUME (6, 64-bit offset)
        Sender->>Receiver: FILE_CHUNK stream (offset = part_size)
    end
```

---

## 5. Step-by-Step Working of Module 08 (`session.cpp`)

### Host Flow (`Session::host`, [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L102-L345))
1. **Step 1**: Initializes `info_.session_id = 482913`, `info_.role = HOST`, resets `stop_flag_` / `connected_`.
2. **Step 2**: Binds `tcp::acceptor` to IPv4 `0.0.0.0:0`, selects prioritized `ip_` from `get_network_interfaces()`, reads assigned `port_`, generates `pin_` + BLAKE2b `pin_hash`, and fires `on_ready(ip_, port_, pin_)`.
3. **Step 3**: Launches `broadcast_thread` (with nested `prober` thread) to advertise `FLUXDROP_RESPONSE` and answer `FLUXDROP_DISCOVER` on UDP `45454`.
4. **Step 4**: Publishes `active_acceptor_ = &acceptor` under `socket_mtx_` and enters the `while (!stop_flag_)` accept loop with `acceptor.non_blocking(true)` (polling every 100ms).
5. **Step 5**: Upon accepting a guest socket, reads `AUTH` header + 64-byte digest:
   - Wrong PIN → sends `AUTH_FAIL`, clears `active_socket_`, continues accept loop so guest can retry!
   - Correct PIN → stops `broadcast_thread`, clears `active_acceptor_`, sends `AUTH_OK`, records `info_.peer_ip` / `info_.peer_port`, and calls `run_message_loop(socket)`.
6. **Step 6**: When `run_message_loop` exits, clears `active_socket_` and `active_acceptor_` under `socket_mtx_` and returns.

### Guest Flow (`Session::join`, [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L349-L432))
1. **Step 1**: Sets `info_.role = GUEST`, `save_dir_ = save_dir`, resets flags, exposes `active_socket_` under `socket_mtx_`.
2. **Step 2**: Resolves `ip:port` via `tcp::resolver` and connects via `boost::asio::connect()`.
3. **Step 3**: Hashes `pin` with `security::hash_pin()`, transmits `AUTH` header + 64-byte hash, and awaits `receive_header()`.
4. **Step 4**: On `AUTH_FAIL` or unexpected opcode, fires `on_error`, clears `active_socket_`, and returns.
5. **Step 5**: On `AUTH_OK`, saves `info_.session_id = auth_response.session_id`, `peer_ip`, `peer_port`, ensures `save_dir_` exists, and enters `run_message_loop(socket)`.

### Orderly & Emergency Teardown (`disconnect()` / `stop()`, [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L941-L975))
1. Sets `stop_flag_ = true`.
2. Acquires `socket_mtx_`.
3. If `active_socket_` is non-null: attempts to send `SESSION_END (16)` (ignoring send errors) and calls `active_socket_->close(ec)`.
4. If `active_acceptor_` is non-null: calls `active_acceptor_->close(ec)`.
5. Any blocked I/O in `g_session_thread` wakes immediately and exits cleanly.

In the next module, we examine the **Concurrency Model, Threading, and Synchronization** rules across the entire engine.
