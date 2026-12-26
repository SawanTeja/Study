# Module 05: Boost.Asio, Sockets & OS Network Interface Layer

## 1. Cross-Platform Socket Abstraction with Boost.Asio

Writing portable low-level networking in C++ requires bridging two incompatible kernel APIs:
- **Linux / Android (POSIX BSD Sockets)**: File descriptors (`int fd`), `sys/socket.h`, `netinet/tcp.h`, `errno`, `ioctl`, `getifaddrs()`.
- **Windows (Winsock2 & IP Helper)**: `SOCKET` handles, `winsock2.h`, `ws2tcpip.h`, `iphlpapi.h`, `WSAStartup()`, `WSAGetLastError()`, `GetAdaptersAddresses()`.

**Boost.Asio** unifies socket lifecycle, address formatting, DNS/endpoint resolution, and buffer management across all platforms while exposing `socket.native_handle()` whenever OS-specific `setsockopt()` / `getsockopt()` tuning is required.

```mermaid
graph LR
    subgraph "FluxDrop C++ Code"
        Session["networking::Session"]
        Transfer["MessageSender / MessageReceiver"]
        Discovery["DiscoveryListener"]
    end

    subgraph "Boost.Asio Primitives"
        IO["boost::asio::io_context"]
        TCP_Acc["ip::tcp::acceptor"]
        TCP_Sock["ip::tcp::socket"]
        TCP_Res["ip::tcp::resolver"]
        UDP_Sock["ip::udp::socket"]
        Buf["boost::asio::buffer"]
    end

    subgraph "OS Kernel Network Stack"
        Kernel["POSIX BSD Sockets / Winsock2"]
    end

    Session --> TCP_Acc & TCP_Sock & TCP_Res & UDP_Sock
    Transfer --> TCP_Sock & Buf
    Discovery --> UDP_Sock & Buf
    TCP_Acc & TCP_Sock & TCP_Res & UDP_Sock --> IO --> Kernel
```

### Core Boost.Asio Primitives Used in FluxDrop
1. **`boost::asio::io_context`**: Required execution handle for every Asio I/O object (on Windows, also automatically manages `WSAStartup` / `WSACleanup` reference counting!).
2. **`boost::asio::ip::tcp::acceptor`** ([session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L110-L116)):
   ```cpp
   boost::asio::ip::tcp::acceptor acceptor(
       io_context,
       boost::asio::ip::tcp::endpoint(boost::asio::ip::tcp::v4(), 0));
   port_ = acceptor.local_endpoint().port();
   ```
   - **Computer Network Concept — Ephemeral Port Binding (`port 0`)**: Passing port `0` asks the OS kernel to dynamically allocate a guaranteed-free port from the ephemeral range (IANA `49152–65535`, Linux default `32768–60999`). This eliminates `EADDRINUSE` port collisions with other applications; the dynamically chosen port is immediately announced over UDP discovery and `on_ready`.
   - Binding to `tcp::v4()` binds to wildcard address `0.0.0.0` (`INADDR_ANY`), meaning the Host accepts TCP connections arriving on **any** local interface (Wi-Fi, Ethernet, or Hotspot simultaneously!).
3. **`boost::asio::ip::tcp::resolver`** ([session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L367-L368)):
   Resolves an IP string or hostname + port string into connectable `tcp::endpoint` candidates and drives `boost::asio::connect()`, which executes the TCP **3-way handshake** (`SYN` → `SYN-ACK` → `ACK`).
4. **`boost::asio::read()` vs `socket.read_some()`**:
   A raw POSIX `recv()` / `read_some()` is allowed to return a **short read** (e.g., returning 10 bytes when you asked for 16). FluxDrop always uses free functions `boost::asio::read()` and `boost::asio::write()`, which loop internally until the **entire buffer** is transferred or an error/EOF occurs.

---

## 2. Socket Tuning & Computer Network Options in FluxDrop

Default OS socket settings are tuned for 1980s telnet terminals and long-lived idle servers — NOT low-latency interactive LAN file sharing. FluxDrop deliberately configures **six critical socket options**:

### 2.1 `TCP_NODELAY` — Defeating Nagle + Delayed ACK Deadlock
Configured in [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L452-L453):
```cpp
boost::asio::ip::tcp::no_delay no_delay_opt(true);
socket.set_option(no_delay_opt);
```
- **How Nagle's Algorithm Works**: If a TCP socket has unacknowledged data in flight, Nagle buffers small outgoing writes (< 1 MSS, ~1460 bytes) waiting either for the previous segment's ACK or enough bytes to fill an MSS.
- **How Delayed ACK Works**: The receiver's TCP stack delays sending an ACK by **40ms–200ms** hoping to piggyback it on a reply packet.
- **The Interaction Problem**: When FluxDrop writes a 16-byte `FILE_META` header followed by a small JSON payload (two sequential `write()` calls!), or sends a 16-byte `PONG` / `PING`, Nagle + Delayed ACK stalls every control exchange by **40ms–200ms**. For a folder containing 1,000 small files, that wastes up to **200 seconds** doing nothing!
- **Effect of `TCP_NODELAY`**: Disables Nagle's algorithm so every 16-byte control header and metadata frame is transmitted onto the wire immediately.

### 2.2 Aggressive TCP Keepalive — Detecting Half-Open Connections in 5 Seconds
Configured in [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L450-L461):
```cpp
boost::asio::socket_base::keep_alive keep_alive_opt(true);
socket.set_option(keep_alive_opt);
#if defined(__linux__) || defined(__ANDROID__)
int fd = socket.native_handle();
int idle = 2;     // Start probing after 2s of silence
int interval = 1; // Send 1 probe per second
int count = 3;    // Declare connection dead after 3 missed probes
setsockopt(fd, IPPROTO_TCP, TCP_KEEPIDLE, &idle, sizeof(idle));
setsockopt(fd, IPPROTO_TCP, TCP_KEEPINTVL, &interval, sizeof(interval));
setsockopt(fd, IPPROTO_TCP, TCP_KEEPCNT, &count, sizeof(count));
#endif
```
- **Computer Network Concept — Half-Open TCP Connections**: If a phone walks out of Wi-Fi range or crashes, it never sends a TCP `FIN` or `RST` packet. An idle TCP connection stays in `ESTABLISHED` state forever unless probed!
- Standard OS defaults wait **7,200 seconds (2 hours)** before sending the first keepalive probe.
- With `idle=2, interval=1, count=3`, Linux and Android detect a silently vanished peer in **$2 + (1 \times 3) = 5\text{ seconds}$**, failing the socket with `ETIMEDOUT`. (On Windows, where `TCP_KEEPIDLE` isn't set in `session.cpp`, FluxDrop's 5-second application-level `PING` loop provides equivalent dead-peer detection!)

### 2.3 Pending Kernel Error Check — `SO_ERROR` via `getsockopt()`
Implemented in `check_socket_open()` ([transfer.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/transfer.cpp#L30-L47)):
```cpp
bool check_socket_open(boost::asio::ip::tcp::socket& socket, const char* caller) {
    if (!socket.is_open()) return false;
    int err = 0;
#if defined(_WIN32)
    int len = sizeof(err);
    if (getsockopt(socket.native_handle(), SOL_SOCKET, SO_ERROR, reinterpret_cast<char*>(&err), &len) == 0 && err != 0)
#else
    socklen_t len = sizeof(err);
    if (getsockopt(socket.native_handle(), SOL_SOCKET, SO_ERROR, &err, &len) == 0 && err != 0)
#endif
        return false;
    return true;
}
```
- **How `SO_ERROR` Works**: When the kernel receives an asynchronous ICMP unreachable, TCP `RST`, or keepalive timeout (`ETIMEDOUT`) while the application isn't inside a `read`/`write` syscall, the kernel records the error code in the socket's `SO_ERROR` slot. Inspecting `SO_ERROR` before every send/receive catches dead sockets early with clear diagnostic error strings (`strerror(err)`).

### 2.4 `SO_REUSEADDR` & `SO_BROADCAST` (UDP Discovery Sockets)
- `socket.set_option(boost::asio::socket_base::reuse_address(true))`: Allows both the Host's UDP responder (`session.cpp:131`) and a Guest's `DiscoveryListener` (`networking.cpp:339`) — or quick restarts on the same machine — to bind UDP port `45454` without failing with `EADDRINUSE`.
- `probe_socket.set_option(boost::asio::socket_base::broadcast(true))`: By default, OS kernels forbid sending packets to `255.255.255.255` or subnet broadcast addresses (`EACCES`) to prevent accidental broadcast storms. Enabling `SO_BROADCAST` explicitly grants permission.

### 2.5 Exact Blocking vs Non-Blocking I/O Strategy in FluxDrop
Notice how FluxDrop intentionally mixes **non-blocking** and **blocking + `FIONREAD`** modes depending on the socket's role:

| Socket | Mode Set | How FluxDrop Polls / Unblocks It | Location |
|---|---|---|---|
| Host `tcp::acceptor` | **`non_blocking(true)`** | Polls `acceptor.accept(socket, ec)` every **100ms** on `would_block`/`try_again` while checking `stop_flag_`. | [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L221-L234) |
| Active Session `tcp::socket` | **Blocking (default)** | In `run_message_loop()`, queries **`socket.available(ec)`** (`ioctl(FIONREAD)` / `ioctlsocket(FIONREAD)`) to peek kernel receive buffer byte count without blocking; only invokes blocking `receive_header()` when `available >= 16`! Interrupted externally via `active_socket_->close()`. | [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L492-L505) |
| Host & Guest UDP `45454` sockets | **`non_blocking(true)`** | Polls `receive_from()` every **100ms** on `would_block`, exiting cleanly within 100ms when `broadcasting` or `running_` becomes `false`. | [networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L350-L416), [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L142-L187) |

---

## 3. Cross-Platform Network Interface Enumeration & CIDR Math

To display the right LAN IP to the user, join multicast on every physical interface, and send subnet-directed broadcasts, FluxDrop implements platform-native interface discovery in [src/networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L33-L297).

### 3.1 Filtering Non-Routable Addresses
Both Windows and POSIX implementations skip:
- **Down interfaces** (`OperStatus != IfOperStatusUp` / `!(ifa_flags & IFF_UP)`).
- **Loopback interfaces** (`127.0.0.1` / `IFF_LOOPBACK` / `lo*` / `dummy*`).
- **APIPA / Link-Local IPv4 (`169.254.0.0/16`, RFC 3927)**: Self-assigned addresses used when DHCP fails; filtering `ip_str.find("169.254.") == 0` avoids advertising unroutable adapters.

### 3.2 Computing Subnet-Directed Broadcast IP via Bitwise CIDR Math
On **Windows** (`GetAdaptersAddresses`, [networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L91-L103)), Windows gives the IPv4 address and CIDR prefix length (`OnLinkPrefixLength`, e.g., `24`), NOT the broadcast address directly. FluxDrop calculates it using bitwise networking math:

```cpp
UINT8 prefixLen = pUnicast->OnLinkPrefixLength;           // e.g., 24 for /24
uint32_t ip_host = ntohl(sa_in->sin_addr.s_addr);         // Convert IP to host order for bit ops
uint32_t mask_host = 0xFFFFFFFFu;
if (prefixLen == 0) {
    mask_host = 0;
} else if (prefixLen < 32) {
    mask_host = ~((1u << (32 - prefixLen)) - 1u);         // e.g., /24 -> 0xFFFFFF00 (255.255.255.0)
}
uint32_t bcast_host = ip_host | (~mask_host);             // Set all host bits to 1!
struct in_addr bcast_addr;
bcast_addr.s_addr = htonl(bcast_host);                    // Convert back to network byte order
```

**Worked Example**: IP = `192.168.43.55/24` (`0xC0A82B37`):
- `mask_host` = `~((1u << 8) - 1)` = `~0x000000FF` = `0xFFFFFF00` (`255.255.255.0`)
- `~mask_host` = `0x000000FF`
- `bcast_host` = `0xC0A82B37 | 0x000000FF` = `0xC0A82BFF` → **`192.168.43.255`**!

On **Linux / Android** (`getifaddrs`, [networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L155-L173)), FluxDrop reads `ifa->ifa_broadaddr` directly if `IFF_BROADCAST` is set, and falls back to the exact same `ip_h | (~nm_h)` computation using `ifa->ifa_netmask`.

### 3.3 Interface Classification & Priority Heuristic
Devices frequently have multiple active adapters simultaneously (e.g., Android with `rmnet_data0` 5G cellular + `wlan0` Wi-Fi + `ap0` Hotspot). FluxDrop classifies each interface:
- **Hotspot (`is_hotspot = true`, +2 points)**:
  - Windows: description contains `"Wi-Fi Direct"` or `"Virtual"`, friendly name contains `"Hotspot"`, or IP starts with `192.168.137.` (Windows ICS / Mobile Hotspot subnet).
  - Linux/Android: interface name starts with `ap`, `swlan`, contains `softap`/`tether`, or IP starts with `192.168.43.`, `192.168.44.`, or `192.168.49.` (Android SoftAP / Wi-Fi Direct subnets).
- **Standard Wi-Fi / Ethernet (`0` points)**.
- **Cellular (`is_cellular = true`, -2 points)**:
  - Windows: `IfType == 243` (`IF_TYPE_WWANPP`) / `244` (`IF_TYPE_WWANPP2`), or `"Cellular"` / `"Mobile Broadband"`.
  - Linux/Android: interface starts with `rmnet`, `ccmni`, `pdp`, `wwan`, or `seth`.

`get_network_interfaces()` ([networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L268-L297)) runs `std::stable_sort` with `score = (is_hotspot ? 2 : 0) - (is_cellular ? 2 : 0)`, guaranteeing **Hotspot (+2) → Wi-Fi/Ethernet (0) → Cellular (-2)**.

### 3.4 Default Gateway Lookup & The UDP `connect(8.8.8.8:53)` Routing Trick

1. **Default Gateway (`get_default_gateway_ip`, [networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L204-L266))**:
   - **Windows**: Calls `GetAdaptersAddresses` with `GAA_FLAG_INCLUDE_GATEWAYS` and reads `FirstGatewayAddress` from the first active adapter.
   - **Linux / Android**: Opens kernel pseudo-file `/proc/net/route`, skips the header line, and searches for the **default route** where destination hex equals `"00000000"` (`0.0.0.0/0`) and gateway hex is non-zero. Because Linux prints `/proc/net/route` IPv4 addresses as 32-bit hex in host-endian representation of `in_addr.s_addr`, `std::stoul(gw_hex, nullptr, 16)` converts directly into `struct in_addr` and `inet_ntop()` produces e.g. `"192.168.43.1"`.
2. **Fallback Primary IP — The Zero-Packet UDP `connect()` Trick** ([networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L287-L295)):
   ```cpp
   boost::asio::ip::udp::socket socket(io_context);
   socket.connect(boost::asio::ip::udp::endpoint(boost::asio::ip::make_address("8.8.8.8"), 53));
   interfaces.push_back(socket.local_endpoint().address().to_string());
   ```
   **How this works in the OS kernel**: Because UDP is connectionless, calling `connect()` on a UDP socket transmits **zero packets** over the wire! Instead, it asks the kernel's IP routing table (FIB) *"if I were to send a packet to `8.8.8.8`, which local interface IP would you bind as the source?"* Reading `socket.local_endpoint()` immediately returns the device's primary egress IPv4 address.

---

## 4. Step-by-Step Working of Module 05 (`networking.cpp` Interface Helpers + Socket Tuning)

1. **Step 1 — Host Requests Local Interfaces**: `Session::host()` calls `get_network_interfaces(io_context)`.
2. **Step 2 — OS Adapter Enumeration**: `get_detailed_network_interfaces()` invokes `GetAdaptersAddresses` (Windows) or `getifaddrs` (Linux/Android), skips down/loopback/APIPA adapters, computes each adapter's directed broadcast IP (`ip | ~mask`), and tags `is_hotspot` / `is_cellular`.
3. **Step 3 — Priority Ranking & Fallback**: `std::stable_sort` ranks Hotspot → Wi-Fi/Ethernet → Cellular. If empty, the zero-packet UDP `connect(8.8.8.8:53)` fallback queries the kernel routing table (or falls back to `"127.0.0.1"`).
4. **Step 4 — Ephemeral Port & Multicast Binding**: Host binds TCP `acceptor` to `0.0.0.0:0` and UDP responder to `0.0.0.0:45454` with `SO_REUSEADDR` and `SO_BROADCAST`, joining multicast `224.0.0.167` on every enumerated interface IP.
5. **Step 5 — Post-Authentication Socket Tuning**: Once `AUTH_OK` completes, `run_message_loop()` enables `SO_KEEPALIVE`, `TCP_NODELAY`, and (on Linux/Android) `TCP_KEEPIDLE=2`, `TCP_KEEPINTVL=1`, `TCP_KEEPCNT=3`.
6. **Step 6 — Continuous Health Verification**: Every `MessageSender` / `MessageReceiver` operation runs `check_socket_open()` (`SO_ERROR`), and `run_message_loop()` checks `socket.available(ec)` before every read so dead sockets and incoming packets are handled without blocking outgoing sends.

In the next module, we trace the **Device Discovery Subsystem & Multi-Tier UDP Probing** in full detail.
