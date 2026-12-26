# Module 11: Computer Networks Concepts Encyclopedia (Complete Stack)

Every single line of networking code inside the FluxDrop Engine rests on foundational Computer Networks principles. This module is a **complete, first-principles encyclopedia** of **every single networking concept** used anywhere in `Engine/` — explaining *what it is*, *how the OS kernel and network wire execute it*, and *the exact file, function, and line number* where FluxDrop relies on it.

---

## 1. OSI 7-Layer & TCP/IP 4-Layer Encapsulation in FluxDrop

When FluxDrop transmits a single `FILE_CHUNK` over Wi-Fi/Ethernet, the payload is wrapped (encapsulated) down the sender's network stack and unwrapped (decapsulated) up the receiver's stack:

```mermaid
graph TD
    subgraph "Encapsulation of a 64KB FluxDrop FILE_CHUNK"
        L7["Application / Session / Presentation (FluxDrop Engine)<br/>16-byte Big-Endian PacketHeader + up to 65,536B File Data"]
        L4["Transport Layer (Kernel TCP)<br/>20-byte TCP Header (Src Port, Dst Port, Seq#, Ack#, rwnd, Flags)<br/>Segments 65,552B into ~45 TCP segments of ~1,460B MSS"]
        L3["Network Layer (Kernel IPv4)<br/>20-byte IPv4 Header (Src IP, Dst IP, TTL, Protocol=6 TCP)"]
        L2["Data Link Layer (NIC / Wi-Fi Driver)<br/>14-byte Ethernet / 802.11 Header (Src MAC, Dst MAC via ARP) + 4B FCS"]
        L1["Physical Layer (Radio / Cable)<br/>OFDM Wi-Fi Waves or Ethernet Electrical Signals"]
    end

    L7 --> L4 --> L3 --> L2 --> L1
```

And for a UDP discovery probe (`"FLUXDROP_DISCOVER"`, 17 bytes):
- **Application**: `"FLUXDROP_DISCOVER"` (17 bytes)
- **Transport (UDP)**: 8-byte UDP header (Src Port = ephemeral e.g. `51902`, Dst Port = `45454`, Length = `25`, Checksum)
- **Network (IPv4)**: 20-byte IPv4 header (Protocol = `17` UDP; Dst IP = `255.255.255.255` or `224.0.0.167` or `192.168.43.255` or `192.168.43.1`)
- **Data Link (Ethernet / 802.11)**: Dst MAC = `FF:FF:FF:FF:FF:FF` (broadcast), `01:00:5E:00:00:A7` (multicast), or gateway's unicast MAC (resolved via **ARP**!).

---

## 2. IPv4 Addressing, Private Subnets, Loopback & APIPA

### How It Works
An IPv4 address is a 32-bit number divided into a **network prefix** and a **host identifier**. Specific IPv4 ranges have reserved architectural meanings:

| IPv4 Range | Standard / Name | Meaning | How FluxDrop Treats It |
|---|---|---|---|
| `127.0.0.0/8` (`127.0.0.1`) | RFC 1122 Loopback | Internal host-only virtual interface; packets never leave the machine. | Skipped during interface enumeration ([networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L56), [L87](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L87), [L135](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L135)); used only as absolute last-resort fallback ([L293](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L293)). |
| `169.254.0.0/16` | RFC 3927 APIPA / Link-Local | Self-assigned address generated when no DHCP server responds (disconnected Ethernet/virtual NIC). | Explicitly filtered out (`ip_str.find("169.254.") == 0`) on both Windows ([L87](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L87)) and POSIX ([L151](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L151)). |
| `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` | RFC 1918 Private LAN | Local Wi-Fi, Ethernet, and Hotspot subnets (e.g., Android SoftAP `192.168.43.x` / `44.x` / `49.x`; Windows Hotspot `192.168.137.x`). | Prioritized for P2P sharing: Hotspot (`+2`) > Wi-Fi/Ethernet (`0`) > Cellular (`-2`) ([networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L274-L278)). |
| `0.0.0.0` | `INADDR_ANY` (Wildcard) | Means "all local IPv4 interfaces" when passed to `bind()`, or "default route" in routing tables. | Used by Host `tcp::acceptor` ([session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L110)) and UDP `45454` sockets so they listen on every NIC simultaneously. |
| `224.0.0.0/24` (`224.0.0.167`) | Class D Link-Local Multicast | Multi-receiver group strictly scoped to the local LAN (`TTL = 1`, routers never forward). | FluxDrop's discovery multicast group `MULTICAST_GROUP` ([networking.hpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/include/networking.hpp#L13)). |
| `255.255.255.255` | Limited Broadcast | Broadcast to all hosts on the immediate link; never routed. | Discovery Vector 1 ([networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L357), [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L150)). |

---

## 3. CIDR Subnet Masks & Subnet-Directed Broadcast Math

### How It Works
In **Classless Inter-Domain Routing (CIDR)**, an IP like `192.168.137.1/24` specifies that the top 24 bits identify the network and the remaining $32 - 24 = 8$ bits identify hosts:
- **Subnet Mask**: $P$ leading `1` bits followed by $32 - P$ trailing `0` bits.
  - Formula: `mask = ~((1u << (32 - prefixLen)) - 1u)`
- **Network Address**: `ip & mask` (all host bits `0`).
- **Directed Broadcast Address**: `ip | (~mask)` (all host bits `1`).

### Why FluxDrop Computes Directed Broadcasts
On a multi-homed PC (say, corporate Ethernet `10.10.5.42/24` AND a Windows Mobile Hotspot `192.168.137.1/24`), sending a UDP packet to limited broadcast `255.255.255.255` causes the OS kernel to transmit it **only** out of the primary routing interface (Ethernet) — completely missing the phone on the hotspot!

By computing each adapter's **subnet-directed broadcast** (`10.10.5.255` and `192.168.137.255`) in [networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L91-L103) (Windows `OnLinkPrefixLength`) and [L155-L173](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L155-L173) (POSIX `ifa_broadaddr` / `ifa_netmask`), the kernel's routing table matches each directed broadcast IP to its exact NIC and transmits discovery packets on **every** subnet simultaneously.

---

## 4. IP Routing Tables (FIB), Default Gateway & The UDP `connect()` Trick

### How Kernel IP Routing Works
Every OS maintains a **Forwarding Information Base (FIB / Routing Table)** mapping destination prefixes to a next-hop gateway and egress network interface using **Longest Prefix Match (LPM)**. The catch-all entry is the **Default Route** `0.0.0.0/0`, pointing to the **Default Gateway** (your Wi-Fi router, or the phone hosting your Mobile Hotspot).

### How FluxDrop Uses Routing Tables in Two Clever Ways
1. **Extracting the Default Gateway (`get_default_gateway_ip`, [networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L204-L266))**:
   - **Linux/Android**: Reads `/proc/net/route`. Each row lists `Iface`, `Destination`, `Gateway` in hexadecimal. The default route has `Destination == "00000000"` (`0.0.0.0`) and a non-zero `Gateway` (e.g., `012BA8C0` in little-endian memory order = `192.168.43.1`).
   - **Windows**: Queries `GetAdaptersAddresses` with `GAA_FLAG_INCLUDE_GATEWAYS` and reads `FirstGatewayAddress`.
   - **Purpose**: Gives `DiscoveryListener` the exact IP of an Android Hotspot Host for unicast probing!
2. **Zero-Packet UDP `connect(8.8.8.8:53)` Route Query ([networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L287-L295))**:
   - Calling `connect()` on a UDP socket **does NOT perform a handshake and sends 0 bytes on the wire**.
   - Instead, it binds the socket's destination tuple inside the kernel, forcing the kernel to run an LPM lookup against its routing table to pick the local source IP for reaching `8.8.8.8`.
   - Calling `socket.local_endpoint().address()` immediately reads back the chosen local interface IP!

---

## 5. Unicast, Broadcast, Multicast, IGMP & Layer 2 MAC Mapping

| Delivery Mode | IPv4 Destination | Layer 2 Ethernet/Wi-Fi MAC | Who Receives It? | FluxDrop Role |
|---|---|---|---|---|
| **Unicast** | Specific host IP (e.g., `192.168.43.1`) | Peer's hardware MAC (via ARP) | Exactly 1 target NIC. | Gateway discovery probe, Host dual-port discovery reply, and **all TCP session traffic**. |
| **Limited Broadcast** | `255.255.255.255` | `FF:FF:FF:FF:FF:FF` | Every NIC on default LAN segment (CPU interrupt on every host). | Discovery Vector 1 (UDP `45454`). |
| **Directed Broadcast** | Subnet broadcast (e.g., `192.168.43.255`) | `FF:FF:FF:FF:FF:FF` (on that specific subnet NIC) | Every NIC on that specific interface's subnet. | Discovery Vector 3 (multi-homed LAN + Hotspot). |
| **Link-Local Multicast** | `224.0.0.167` (`224.0.0.0/24`) | `01:00:5E:00:00:A7` | Only NICs whose OS joined group `224.0.0.167` via **IGMP**. | Discovery Vector 2 (UDP `45454`). |

### How IGMP (Internet Group Management Protocol) Works Here
When FluxDrop runs:
```cpp
socket.set_option(boost::asio::ip::multicast::join_group(
    boost::asio::ip::make_address("224.0.0.167").to_v4(),
    boost::asio::ip::make_address(ip).to_v4()));
```
1. The OS kernel programs the NIC's hardware multicast filter to accept frames destined for MAC `01:00:5E:00:00:A7`.
2. The OS emits an **IGMP Membership Report** packet onto that interface so smart switches/routers running **IGMP Snooping** forward `224.0.0.167` frames to this port.
3. Because FluxDrop joins on *every* active interface IP ([networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L341-L348), [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L134-L140)), multicast works even on multi-NIC desktops.

### Why AP Isolation / Android SoftAP Breaks Broadcast & Multicast
Wireless Access Points must transmit broadcast/multicast frames at the **lowest basic Wi-Fi bitrate** (often 1–6 Mbps) with zero 802.11 MAC-level ACKs, and wake up every sleeping mobile client (DTIM beacon buffering). To preserve battery and security ("Client/AP Isolation"), Android hotspots frequently drop broadcast/multicast frames — which is why FluxDrop's **Unicast Default Gateway Probe** (Vector 4) is essential.

---

## 6. Transport Layer: Why Both UDP and TCP?

| Property | UDP (User Datagram Protocol, RFC 768) | TCP (Transmission Control Protocol, RFC 9293) |
|---|---|---|
| **Header Size** | 8 bytes | 20 bytes (+ options) |
| **Connection Model** | Connectionless (instant 1-packet send) | Connection-oriented (3-way handshake required) |
| **Message Boundaries** | **Preserved** (1 `send_to` = 1 `receive_from`) | **Not preserved** (continuous byte stream → needs 16-byte header framing!) |
| **Reliability & Ordering** | Best-effort (packets may drop, duplicate, or reorder) | Guaranteed delivery, strict in-order byte stream, checksum + automatic ARQ retransmission |
| **Flow & Congestion Control** | None | Sliding window (`rwnd`) + congestion control (CUBIC / BBR) |
| **Multicast / Broadcast** | **Supported** (one-to-many) | **Unsupported** (strictly point-to-point unicast) |
| **FluxDrop Usage** | **Device Discovery** (port `45454`) — lost probes simply retry 1 second later! | **Authenticated Bidirectional Session & File Transfer** — zero corrupted or missing file bytes! |

---

## 7. Port Numbers, Ephemeral Binding & Source-vs-Destination Ports

Transport protocols identify applications on the same IP using 16-bit **port numbers (`0–65535`)**:
- **Well-Known (`0–1023`)**: Privileged OS/standard services (HTTP `80`, DNS `53`, HTTPS `443`).
- **Registered (`1024–49151`)**: Application services — FluxDrop uses fixed UDP port **`45454`** (`DISCOVERY_PORT`) so Guests know where to shout without prior coordination.
- **Dynamic / Ephemeral (`49152–65535`, Linux `32768–60999`)**: Temporary OS-assigned ports obtained by binding to **port `0`**:
  - Host's TCP `acceptor` binds to port `0` ([session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L110)) so multiple services never collide; the OS-chosen port is announced in `FLUXDROP_RESPONSE|<session_id>|<port>|<instance_id>`.
  - Guest and Host UDP `prober` sockets bind to port `0` ([networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L354), [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L147)) — which is why Host's UDP responder replies to **both** `(sender_ip, 45454)` AND `sender_endpoint` (the prober's ephemeral source port) in [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L195-L200)!

---

## 8. TCP Connection Lifecycle: 3-Way Handshake, `FIN` vs `RST`, and `SO_REUSEADDR`

```mermaid
sequenceDiagram
    participant Guest as Guest Kernel (Client)
    participant Host as Host Kernel (Listener)

    Note over Guest,Host: 1. TCP 3-Way Handshake (boost::asio::connect <-> acceptor.accept)
    Guest->>Host: SYN (seq = x)
    Host-->>Guest: SYN-ACK (seq = y, ack = x + 1)
    Guest->>Host: ACK (ack = y + 1)
    Note over Guest,Host: State: ESTABLISHED (Full-Duplex Byte Stream Open)

    Note over Guest,Host: 2. FluxDrop Application Session (AUTH -> FILE_META/CHUNK -> PING/PONG)
    Guest<<->>Host: Bidirectional Data & Control Frames

    Note over Guest,Host: 3a. Graceful Close (SESSION_END + close)
    Guest->>Host: SESSION_END (App) + FIN (TCP)
    Note over Host: receive_header() gets EOF -> returns {0,0,0,0}
    Host-->>Guest: ACK + FIN
    Guest->>Host: ACK (enters TIME_WAIT on active closer)
```

- **3-Way Handshake**: Synchronizes initial sequence numbers (`ISN`) and negotiates MSS and Window Scaling (`RFC 7323`) before a single byte of `AUTH` is transmitted.
- **Graceful Teardown (`FIN`)**: When a peer cleanly closes its socket, TCP sends a `FIN` segment. The remote `boost::asio::read()` returns `boost::asio::error::eof`, which `MessageReceiver::receive_header()` ([transfer.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/transfer.cpp#L189-L191)) translates cleanly into `{0, 0, 0, 0}`.
- **Abortive Teardown (`RST`)**: If a peer crashes and reboots (or has unread data in its receive buffer when force-closed), TCP sends an immediate `RST` segment, surfacing as `ECONNRESET` ("Connection reset by peer") in `boost::system::system_error` or `SO_ERROR`.
- **`SO_REUSEADDR` (`reuse_address(true)`)**: Prevents `EADDRINUSE` when multiple sockets or fast process restarts bind UDP `45454` (or a TCP socket in `TIME_WAIT`).

---

## 9. TCP Latency Physics: Nagle's Algorithm, Delayed ACK & `TCP_NODELAY`

### The Classic Latency Trap
- **Nagle's Algorithm (RFC 896)** tries to eliminate "tinygram" overhead by refusing to send a small segment if any earlier segment is still unacknowledged.
- **Delayed ACK (RFC 1122)** tells the receiver to wait **40ms (Linux) to 200ms (Windows)** before sending a standalone `ACK`, hoping to piggyback it on return application data.
- **Deadlock Interaction on `write()` + `write()` → `read()`**:
  1. FluxDrop calls `send_header(FILE_META)` (16 bytes) → sent immediately.
  2. FluxDrop calls `write(json_payload)` (80 bytes) → **Nagle holds it** waiting for the ACK of the 16-byte header!
  3. Receiver got only 16 bytes, waits for the 80-byte JSON before replying `PONG`, and **Delayed ACK waits 40–200ms** before ACKing the 16 bytes!
  4. Result: **40ms–200ms artificial stall on every single file offer!**

### The Fix
Setting `boost::asio::ip::tcp::no_delay(true)` (`TCP_NODELAY`) in [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L452-L453) disables Nagle completely, dropping small-file handshake latency from ~40–200ms down to **< 1ms** on LAN!

---

## 10. MTU, MSS, 64KB Chunking, Sliding Window & Backpressure

1. **MTU (Maximum Transmission Unit)** on standard Ethernet/Wi-Fi is **1,500 bytes**.
2. Subtracting 20B IPv4 + 20B TCP headers leaves an **MSS (Maximum Segment Size)** of **1,460 bytes** (1,448B with TCP timestamps).
3. When `MessageSender::send_file()` writes a **65,536-byte (`64KB`)** buffer into the TCP socket, the kernel (or NIC hardware via **TSO — TCP Segmentation Offload**) automatically slices it into ~45 back-to-back full-MSS segments without any extra application syscalls.
4. **TCP Sliding Window Flow Control (`rwnd`)**:
   - The receiver's kernel advertises its free `SO_RCVBUF` space in every TCP ACK header (`Window Size` × `Window Scale`).
   - If the receiver's disk slows down, `SO_RCVBUF` fills, `rwnd` shrinks to `0`, the sender's kernel pauses sending, `SO_SNDBUF` fills, and `boost::asio::write()` automatically blocks until the receiver drains disk writes.
   - This gives FluxDrop **lossless, automatic, end-to-end backpressure** with zero application-level per-chunk ACK overhead!

---

## 11. Half-Open Connections, Dual-Layer Keepalives & `SO_ERROR`

### The Half-Open TCP Problem
TCP only exchanges packets when data is sent. If a peer's battery dies or Wi-Fi drops silently during idle time, **no `FIN` and no `RST` ever arrives** — the surviving peer thinks the session is still healthy indefinitely!

FluxDrop defends against half-open connections with **three stacked mechanisms**:

| Defense Layer | Mechanism | Exact Parameters / Code | Detection Time |
|---|---|---|---|
| **Layer 1: OS Transport Keepalive** | `SO_KEEPALIVE` + Linux/Android `TCP_KEEPIDLE`, `TCP_KEEPINTVL`, `TCP_KEEPCNT` | `idle = 2s`, `interval = 1s`, `count = 3` ([session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L450-L461)) | **$2 + (1 \times 3) = 5\text{ seconds}$** (Linux/Android). |
| **Layer 2: App-Layer Heartbeat** | Periodic `PING (4)` → `PONG (5)` packets | Sent every **5 seconds** while idle ([session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L539-L553)) | **5–10 seconds** on **all platforms** (including Windows!) + refreshes stateful router/NAT timeout tables. |
| **Layer 3: Kernel Error Inspection** | `getsockopt(fd, SOL_SOCKET, SO_ERROR)` | `check_socket_open()` before every send/receive ([transfer.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/transfer.cpp#L30-L47)) | **Immediate** on next I/O call once kernel flags an async `RST`/`ETIMEDOUT`. |

---

## 12. Socket I/O Modes: Blocking, Non-Blocking (`EWOULDBLOCK`) & `FIONREAD`

1. **Blocking I/O with Exact-Length Loops (`boost::asio::read` / `write`)**:
   - The session TCP socket stays in **blocking** mode so high-speed 64KB chunk transfers sleep efficiently inside the kernel instead of spinning CPU.
   - `boost::asio::read()` handles TCP short reads automatically (looping until all 16 header bytes or all 65,536 chunk bytes arrive).
2. **Non-Blocking I/O (`socket.non_blocking(true)` → `EWOULDBLOCK` / `EAGAIN`)**:
   - Used on Host's `tcp::acceptor` ([session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L221)) and both UDP `45454` sockets ([networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L350), [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L142)) so threads wake every 100ms to check `stop_flag_` / `running_` / `broadcasting`.
3. **Kernel Buffer Peeking via `FIONREAD` (`socket.available(ec)`)**:
   - In `run_message_loop()` ([session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L493)), `socket.available(ec)` calls `ioctl(fd, FIONREAD, &bytes)` (POSIX) or `ioctlsocket(s, FIONREAD, &bytes)` (Windows) to ask the kernel how many unread bytes are sitting in `SO_RCVBUF` without blocking.
   - Only when `bytes >= 16` does it invoke blocking `receive_header()`, allowing a single thread to service both `send_queue_` and incoming packets cleanly!

---

## 13. Network Byte Order, Binary Framing & Endpoint Resolution

- **Network Byte Order (`htonl`/`ntohl`)**: Standardizes 32-bit integers to Big-Endian on the wire so x86_64, ARM64, and big-endian systems interoperate cleanly ([packet.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/packet.cpp#L12-L42)).
- **Length-Prefixed Binary Framing**: Solves TCP stream boundaries with a 16-byte fixed header + `payload_size` ([packet.hpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/include/protocol/packet.hpp#L27-L32)).
- **64-Bit Split Encoding**: Packs 64-bit file resume offsets across two 32-bit network-ordered header fields (`reserved << 32 | payload_size`) for > 4 GiB files ([session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L27-L34)).
- **Endpoint / DNS Resolution (`tcp::resolver`)**: Converts `"192.168.43.1"` or a local hostname (mDNS/DNS) + port string into kernel `sockaddr_in` structures before `boost::asio::connect()` ([session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L367-L368)).

---

## 14. Master Summary Cheat Sheet (Concept → Code)

| # | Computer Network Concept | Exact Codebase Reference |
|---:|---|---|
| 1 | IPv4 Loopback & APIPA (`169.254.0.0/16`) Filtering | [networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L87), [L151](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L151) |
| 2 | CIDR Prefix Length & Subnet Broadcast Bitwise Math | [networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L91-L103), [L162-L172](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L162-L172) |
| 3 | Kernel Routing Table (`/proc/net/route`) & Default Gateway | [networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L204-L266) |
| 4 | Zero-Packet UDP `connect(8.8.8.8:53)` Egress IP Trick | [networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L287-L295) |
| 5 | UDP Limited Broadcast (`255.255.255.255`) + `SO_BROADCAST` | [networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L355-L366), [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L148-L157) |
| 6 | Class D Link-Local Multicast (`224.0.0.167`) & IGMP Join | [networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L341-L348), [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L134-L140) |
| 7 | Unicast Gateway Probing & Dual-Port UDP Reply | [networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L381-L390), [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L189-L201) |
| 8 | Ephemeral Port Binding (`port 0`) & `0.0.0.0` (`INADDR_ANY`) | [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L110-L115) |
| 9 | `SO_REUSEADDR` (Shared UDP `45454` Port Reuse) | [networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L339), [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L131) |
| 10 | TCP 3-Way Handshake & Endpoint Resolution (`tcp::resolver`) | [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L226-L234), [L367-L368](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L367-L368) |
| 11 | Nagle's Algorithm & Delayed ACK Defeat (`TCP_NODELAY`) | [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L452-L453) |
| 12 | Half-Open Detection (`SO_KEEPALIVE`, `TCP_KEEPIDLE`/`INTVL`/`CNT`) | [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L450-L461) |
| 13 | App-Layer Keepalive Heartbeat (`PING` / `PONG`, 5s) | [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L517-L553) |
| 14 | Asynchronous Kernel Error Check (`SO_ERROR`) | [transfer.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/transfer.cpp#L30-L47) |
| 15 | Non-Blocking `EWOULDBLOCK` Polling & `FIONREAD` (`available()`) | [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L221-L234), [L492-L505](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L492-L505) |
| 16 | Big-Endian Network Byte Order (`htonl` / `ntohl`) & Framing | [packet.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/packet.cpp#L12-L42) |
| 17 | 64KB Chunking, MTU/MSS Segmentation & TCP Sliding Window | [transfer.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/transfer.cpp#L251-L270), [L339-L343](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/transfer.cpp#L339-L343) |
| 18 | Graceful `FIN` (EOF → `{0,0,0,0}`) vs Force `close()` Interrupt | [transfer.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/transfer.cpp#L189-L191), [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L941-L975) |
| 19 | Cryptographic PIN Hashing (BLAKE2b) & Path Traversal Defense | [security.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/security.cpp#L10-L39), [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L36-L62) |

In the final module (**Module 12**), we bring every module and networking concept together into **chronological end-to-end step-by-step system and wire-packet walkthroughs**!
