# Module 06: Device Discovery Subsystem & Multi-Tier UDP Probing

## 1. The Zero-Configuration Discovery Problem on Real Networks

Expecting users to look up local IP addresses (`192.168.43.1:54812`) manually destroys usability. Yet automatic LAN discovery faces three notorious real-world networking roadblocks:

1. **Limited Broadcast Drops (`255.255.255.255`)**: Many consumer routers and Wi-Fi access points rate-limit, drop, or refuse to forward Layer 2/3 limited broadcasts across wireless bands (2.4 GHz ↔ 5 GHz).
2. **IGMP Snooping & Multicast Blocking**: Enterprise, campus, and mesh Wi-Fi networks frequently drop multicast frames unless clients explicitly maintain IGMP group memberships (or disable multicast altogether to conserve Wi-Fi airtime).
3. **The Android / Mobile Hotspot Broadcast Blackhole**: When an Android phone hosts a Portable Wi-Fi Hotspot (SoftAP), the phone's Wi-Fi driver and Linux kernel frequently **block broadcast and multicast packets** between tethered clients and the hotspot host (`ap0` / `swlan0` / `192.168.43.1`) to save battery and prevent broadcast storms.

FluxDrop overcomes all three simultaneously using a **Two-Way, Four-Vector Hybrid UDP Discovery Engine** on port **`45454`** ([include/networking.hpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/include/networking.hpp#L13-L55), [src/networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L328-L461), [src/session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L125-L209)).

---

## 2. The Four-Vector Hybrid Discovery Architecture

```mermaid
graph TD
    subgraph "Guest Side: DiscoveryListener (UDP 45454 + Ephemeral Prober)"
        GProber["Guest Prober Thread (1s loop)<br/>Sends: FLUXDROP_DISCOVER"]
        GRecv["Guest Listener Thread (UDP 45454)<br/>Parses: FLUXDROP_RESPONSE|..."]
    end

    subgraph "Four Network Delivery Vectors"
        V1["Vector 1: Limited Broadcast<br/>255.255.255.255:45454"]
        V2["Vector 2: Link-Local Multicast<br/>224.0.0.167:45454 (IGMP)"]
        V3["Vector 3: Subnet-Directed Broadcast<br/>e.g. 192.168.1.255 / 192.168.43.255"]
        V4["Vector 4: Unicast Default Gateway<br/>e.g. 192.168.43.1:45454 (Hotspot Fastpath)"]
    end

    subgraph "Host Side: Session::host() Discovery (UDP 45454 + Ephemeral Prober)"
        HProber["Host Prober Thread (1s loop)<br/>Sends: FLUXDROP_RESPONSE|room|port|id"]
        HRecv["Host Responder Thread (UDP 45454)<br/>Receives FLUXDROP_DISCOVER -> Dual-Port Unicast Reply"]
    end

    GProber --> V1 & V2 & V3 & V4
    V1 & V2 & V3 & V4 --> HRecv
    HRecv -->|"Unicast to sender_ip:45454 & sender_ip:ephemeral"| GRecv

    HProber --> V1 & V2 & V3
    V1 & V2 & V3 --> GRecv
```

### How Each Computer Network Vector Works

1. **Vector 1 — Limited Broadcast (`255.255.255.255:45454`)**:
   - Encapsulated in an Ethernet/Wi-Fi frame with destination MAC `FF:FF:FF:FF:FF:FF`.
   - Every NIC on the local broadcast domain receives it (never routed past a Layer 3 router).
   - Works out-of-the-box on simple home routers and unmanaged switches.
2. **Vector 2 — Link-Local IPv4 Multicast (`224.0.0.167:45454`)**:
   - `224.0.0.167` belongs to the IANA **Local Network Control Block (`224.0.0.0/24`)** — Class D multicast addresses with `TTL = 1` that routers strictly keep on the local link.
   - Mapped to Layer 2 Multicast MAC `01:00:5E:00:00:A7` (lower 23 bits of IPv4 address placed into `01:00:5E:...`).
   - Both Host and Guest explicitly issue an **IGMP Join** (`boost::asio::ip::multicast::join_group`) on **every** enumerated active network interface IP so multi-homed machines (Wi-Fi + Ethernet + Hotspot) receive multicast traffic on all interfaces.
3. **Vector 3 — Per-Interface Subnet-Directed Broadcast (`iface.broadcast_ip:45454`)**:
   - When a machine has multiple interfaces (e.g., Ethernet `10.0.0.5/24` + Hotspot `192.168.137.1/24`), the OS kernel typically routes `255.255.255.255` out of only **one** default interface!
   - By iterating `get_detailed_network_interfaces()` and sending explicitly to each adapter's computed directed broadcast IP (e.g., `192.168.137.255` AND `10.0.0.255`), FluxDrop forces the kernel to transmit discovery packets out of **every** active subnet simultaneously!
4. **Vector 4 — Unicast Default Gateway Fastpath (The Android Hotspot Breakthrough)**:
   - When a laptop connects to an Android phone's Portable Hotspot, the Android phone IS the network's **Default Gateway** (e.g., `192.168.43.1`).
   - Even when the Android SoftAP drops 100% of broadcast and multicast packets, it **must** route unicast IP packets addressed directly to its own gateway IP.
   - The Guest calls `get_default_gateway_ip()` (`/proc/net/route` on Linux, `GAA_FLAG_INCLUDE_GATEWAYS` on Windows) and sends a **unicast UDP packet** `FLUXDROP_DISCOVER` straight to `192.168.43.1:45454`.
   - The Host receives it and fires a **unicast UDP reply** `FLUXDROP_RESPONSE|...` back to the Guest's IP — completing two-way discovery in milliseconds!

---

## 3. Exact Wire Protocol Grammar (Current Session-Only Architecture)

FluxDrop discovery uses two concise, pipe-delimited UTF-8 UDP datagram formats:

| Direction | Wire String Format | Example |
|---|---|---|
| **Guest → Host (Active Probe)** | `FLUXDROP_DISCOVER` | `FLUXDROP_DISCOVER` |
| **Host → Guest (Periodic Push & Direct Reply)** | `FLUXDROP_RESPONSE\|<session_id>\|<tcp_port>\|<instance_id>` | `FLUXDROP_RESPONSE\|482913\|54321\|X8j92La0Pq1Zm4Kr` |

> [!NOTE]
> **Two-Way Discovery Synergy**: The Host **both** passively broadcasts `FLUXDROP_RESPONSE|...` every 1 second (so Guests listening on `45454` find the Host even if Guest probes are blocked) **and** actively listens for `FLUXDROP_DISCOVER` to send an instant unicast `FLUXDROP_RESPONSE|...` back (so Guests find Hotspot Hosts even when Host broadcasts are dropped!).

---

## 4. The Dual-Port Unicast Reply Trick

Look closely at [src/session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L189-L201):

```cpp
if (message == "FLUXDROP_DISCOVER") {
    std::string resp = "FLUXDROP_RESPONSE|" + std::to_string(info_.session_id) + "|" +
                       std::to_string(port_) + "|" + get_instance_id();
    boost::system::error_code send_ec;
    // 1. Always send directly to DISCOVERY_PORT (45454) where DiscoveryListener listens
    boost::asio::ip::udp::endpoint target_ep(sender_endpoint.address(), DISCOVERY_PORT);
    udp_socket.send_to(boost::asio::buffer(resp), target_ep, 0, send_ec);
    // 2. Also reply to the sender's ephemeral source port if different
    if (sender_endpoint.port() != DISCOVERY_PORT) {
        udp_socket.send_to(boost::asio::buffer(resp), sender_endpoint, 0, send_ec);
    }
}
```

**Why is this networking detail so clever?**
- The Guest's `prober` thread creates an ephemeral UDP socket bound to port `0` (e.g., port `51902`), while the Guest's `DiscoveryListener` receiver socket is bound to `DISCOVERY_PORT` (`45454`).
- Therefore, when `FLUXDROP_DISCOVER` arrives at the Host, `sender_endpoint` is `(guest_ip, 51902)` — NOT `45454`!
- If the Host replied *only* to `sender_endpoint`, the Guest's listener on `45454` would never see it (because `prober` never calls `receive_from`).
- By replying to `(sender_endpoint.address(), 45454)` **and** (when different) `sender_endpoint`, FluxDrop guarantees delivery to `DiscoveryListener` while also punching through stateful NAT/firewall rules that expect a reply on the originating ephemeral port.

---

## 5. Self-Discovery Loop Suppression & Room Filtering

Because discovery packets hit multicast groups and every local broadcast interface, a machine running both Host and Guest (or receiving its own multicast loopback) will receive its own `FLUXDROP_RESPONSE` datagrams.

### 5.1 16-Character Alphanumeric `instance_id` ([src/networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L312-L324))
Once per process lifetime, `get_instance_id()` generates a random 16-character ID from 62 alphanumeric characters ($62^{16} \approx 4.76 \times 10^{28}$ possibilities) using `std::random_device` + `std::mt19937`:
```cpp
if (instance_id == get_instance_id())
    continue; // Ignore our own process's broadcasts!
```

### 5.2 Room ID Filtering & Peer IP Extraction ([src/networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L439-L445))
```cpp
if (device.session_id != room_id && room_id != 0)
    continue; // Room filter (default room = 482913; 0 = accept any room)

device.ip = sender_ip; // Taken directly from UDP IP header (sender_endpoint.address())!
```
Notice that the Host **never embeds its own IP address inside the UDP payload**! Instead, the Guest reads `sender_endpoint.address().to_string()` directly from the incoming IPv4 packet's source IP header. Why? On a multi-homed Host (e.g., Ethernet `10.0.0.5` + Wi-Fi `192.168.1.20`), the source IP of the packet that actually reached the Guest is **guaranteed** to be on the exact subnet reachable by the Guest!

---

## 6. Step-by-Step Working of Module 06 (Host & Guest Side by Side)

### Part A — Host Discovery Responder & Broadcaster ([session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L125-L209))
1. **Step 1**: Immediately after binding its TCP port and generating its PIN, `Session::host()` sets `std::atomic<bool> broadcasting{true}` and spawns `broadcast_thread`.
2. **Step 2**: `broadcast_thread` binds `udp_socket` to `0.0.0.0:45454` with `reuse_address(true)`, `broadcast(true)`, joins multicast `224.0.0.167` on every interface returned by `get_network_interfaces()`, and sets `udp_socket.non_blocking(true)`.
3. **Step 3**: `broadcast_thread` spawns an inner `prober` thread with an ephemeral UDP socket (`port 0`, `broadcast(true)`). Every **1 second** while `broadcasting == true`, `prober` transmits `FLUXDROP_RESPONSE|<session_id>|<port>|<instance_id>` to:
   - `255.255.255.255:45454`
   - `224.0.0.167:45454`
   - every active interface's `iface.broadcast_ip:45454` (when not `255.255.255.255`).
4. **Step 4**: Meanwhile, `broadcast_thread` polls `udp_socket.receive_from()` (sleeping 100ms on `would_block`). Whenever `"FLUXDROP_DISCOVER"` arrives, it immediately sends a unicast `FLUXDROP_RESPONSE|...` to `(sender_ip, 45454)` (and to `sender_endpoint` if its port differs).
5. **Step 5**: The instant a Guest authenticates (`AUTH_OK`) or the Host cancels, `Session::host()` sets `broadcasting = false` and joins `broadcast_thread` (which joins `prober`), stopping all UDP traffic completely.

### Part B — Guest `DiscoveryListener` ([networking.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/networking.cpp#L332-L461))
1. **Step 1**: `fd_start_discovery(room_id, found_cb)` calls `DiscoveryListener::start(room_id, callback)`. If `running_` is already `true`, it returns immediately (idempotent).
2. **Step 2**: Spawns `thread_`, binds a non-blocking UDP socket to `0.0.0.0:45454` (`reuse_address(true)`), and joins multicast `224.0.0.167` across all local interfaces.
3. **Step 3**: Spawns an inner `prober` thread (`port 0`, `broadcast(true)`). Every **1 second** while `running_ == true`, `prober` sends `"FLUXDROP_DISCOVER"` to all 4 vectors:
   - `255.255.255.255:45454`
   - `224.0.0.167:45454`
   - every active interface's directed `iface.broadcast_ip:45454`
   - the OS default gateway IP from `get_default_gateway_ip()` on port `45454`.
4. **Step 4**: `thread_` polls `socket.receive_from()` (sleeping 100ms on `would_block`). When a packet begins with `"FLUXDROP_RESPONSE|"`, it splits on the three `|` delimiters to extract `session_id`, `port`, and `instance_id`.
5. **Step 5**: Drops self packets (`instance_id == get_instance_id()`) and mismatched rooms (`session_id != room_id && room_id != 0`). Sets `device.ip = sender_endpoint.address().to_string()` and fires `callback(device)`.
6. **Step 6**: When `fd_stop_discovery()` is called, `DiscoveryListener::stop()` sets `running_ = false` and joins `thread_` (which joins `prober`), cleanly closing both UDP sockets.

```mermaid
sequenceDiagram
    autonumber
    participant Host as Android Hotspot Host (192.168.43.1)
    participant Guest as Laptop Guest (192.168.43.55)

    Note over Host: Session::host() binds TCP 54321<br/>broadcast_thread listens on UDP 45454
    Note over Guest: DiscoveryListener binds UDP 45454<br/>get_default_gateway_ip() -> 192.168.43.1

    Guest->>Host: UDP Unicast (51902 -> 192.168.43.1:45454)<br/>"FLUXDROP_DISCOVER"
    Note over Host: Unicast bypasses Android SoftAP broadcast block!<br/>Extracts sender IP 192.168.43.55
    Host-->>Guest: UDP Unicast (45454 -> 192.168.43.55:45454)<br/>"FLUXDROP_RESPONSE|482913|54321|X8j92La0Pq1Zm4Kr"
    Host-->>Guest: UDP Unicast (45454 -> 192.168.43.55:51902)<br/>(Ephemeral port reply)
    Note over Guest: Verifies instance_id != self & room_id == 482913<br/>Sets device.ip = 192.168.43.1 (from IP header!)
    Guest->>Guest: found_cb({482913, 54321, "192.168.43.1"})
```

In the next module, we explore the **File Transfer Engine, 64KB Chunk Streaming, and Resumption Pipeline**.
