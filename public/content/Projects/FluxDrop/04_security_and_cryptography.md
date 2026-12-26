# Module 04: Security, Threat Model & Cryptography (`libsodium`)

## 1. LAN Threat Model & Security Goals

Local-network file transfer frequently runs over shared, untrusted broadcast domains:
- Public Wi-Fi access points (cafes, campuses, conferences).
- Office or dormitory LANs shared by dozens of unknown hosts.
- Portable mobile hotspots.

In these environments, two primary network security threats arise:
1. **Unauthorized Peer Connection**: Because the Host advertises its IP and ephemeral TCP port via unauthenticated UDP broadcasts (`FLUXDROP_RESPONSE|...`), *any* device on the LAN can discover the port and open a TCP connection to it.
2. **Plaintext Credential Sniffing**: On an open Wi-Fi or ARP-spoofed LAN, a passive eavesdropper running Wireshark or `tcpdump` can inspect packets in transit. Transmitting a plaintext PIN would immediately reveal the code.

FluxDrop mitigates unauthorized access with a **Session PIN Authentication Handshake** backed by **libsodium** ([include/security.hpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/include/security.hpp), [src/security.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/security.cpp)):
- Every new hosted session generates a fresh, ephemeral 4-digit PIN (`1000`–`9999`) from a hardware-backed Cryptographically Secure Pseudo-Random Number Generator (CSPRNG).
- Only the **BLAKE2b cryptographic digest** of the PIN is transmitted over the wire inside an `AUTH` packet (`cmd = 7`).
- The Host refuses to enter `run_message_loop()` until a connecting peer proves knowledge of the PIN.

---

## 2. Why `libsodium`?

[libsodium](https://doc.libsodium.org/) is a portable, audited cryptographic library descended from DJB's NaCl (Networking and Cryptography library).

| Criterion | libsodium | OpenSSL |
|---|---|---|
| **Misuse Resistance** | Opinionated, high-level primitives (`randombytes_uniform`, `crypto_generichash`) with safe defaults. | Large legacy surface area (`EVP_*`, manual padding/IV setup) easy to misconfigure. |
| **Primitives** | Modern, fast, audited algorithms: BLAKE2b, ChaCha20-Poly1305, Ed25519, X25519, Argon2. | Retains deprecated algorithms (MD5, SHA-1, RC4, DES) for compatibility. |
| **Binary Footprint** | Compact (~300 KB), trivial to cross-compile for Android NDK (`arm64-v8a`, `armeabi-v7a`, `x86_64`). | Heavy multi-MB library with complex build tooling across mobile targets. |
| **Cross-Platform Entropy** | Automatically wraps Linux/Android `getrandom()`/`/dev/urandom` and Windows `BCryptGenRandom` (`bcrypt.lib`). | Requires platform-specific RNG seeding configuration. |

---

## 3. Unbiased CSPRNG PIN Generation (`generate_pin`)

### 3.1 Why `rand() % 9000` Is Broken
1. **Predictability**: Standard C `rand()` is a deterministic Linear Congruential Generator (LCG). Observing a single output (or knowing `time(NULL)`) lets an attacker predict future PINs.
2. **Modulo Bias**: When `RAND_MAX + 1` is not an exact integer multiple of `9000`, taking `x % 9000` maps more raw RNG outputs to the lower remainders than the upper remainders, skewing probability away from uniform.

### 3.2 FluxDrop's Implementation ([src/security.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/security.cpp#L10-L19))

```cpp
uint16_t generate_pin() {
    if (sodium_init() < 0) {
        FD_LOG_ERR("libsodium initialization failed!");
        std::random_device rd;
        std::mt19937 gen(rd());
        std::uniform_int_distribution<uint16_t> dist(1000, 9999);
        return dist(gen);
    }
    return 1000 + randombytes_uniform(9000); // Uniformly distributed in [1000, 9999]
}
```

**How `randombytes_uniform(9000)` eliminates modulo bias**:
- It draws a 32-bit cryptographically secure random integer from the OS kernel entropy pool (`getrandom` / `BCryptGenRandom`).
- It computes `min = (-upper_bound) % upper_bound` (in unsigned 32-bit arithmetic, equivalent to `2^32 mod 9000`).
- If the drawn sample is `< min`, it **discards and redraws** (rejection sampling). The remaining `[min, 2^32 - 1]` range has length cleanly divisible by `9000`, guaranteeing exact mathematical uniformity: every PIN in `[1000, 9999]` has exact probability $1 / 9000$.
- `sodium_init()` is idempotent and thread-safe: calling it multiple times returns `1` ("already initialized") instantly without reinitializing state, and `< 0` only on catastrophic entropy failure (triggering the `std::random_device` + `std::mt19937` fallback).

---

## 4. Cryptographic Hashing with BLAKE2b (`hash_pin`)

### 4.1 What Is BLAKE2b?
**BLAKE2b** (RFC 7693) is a modern cryptographic hash function built on the ChaCha quarter-round ARX (Add-Rotate-XOR) permutation:
- **Speed**: Faster than MD5, SHA-1, SHA-256, and SHA-3 in software on 64-bit CPUs (and natively vectorized with AVX2/NEON).
- **Security**: 256-bit default output (`crypto_generichash_BYTES == 32` bytes), preimage-resistant, collision-resistant, and structurally **immune to length-extension attacks** (unlike Merkle–Damgård hashes such as SHA-256).
- **Avalanche Effect**: Changing even 1 digit (`"1234"` vs `"1235"`, tested in [test_security.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/tests/test_security.cpp#L20-L22)) flips ~50% of all 256 output bits unpredictably.

### 4.2 Implementation in [src/security.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/security.cpp#L21-L39)

```cpp
std::string hash_pin(const std::string& pin) {
    if (sodium_init() < 0) {
        FD_LOG_ERR("libsodium initialization failed!");
        return "";
    }

    unsigned char hash[crypto_generichash_BYTES]; // 32 bytes = 256 bits
    crypto_generichash(hash, sizeof(hash),
                       reinterpret_cast<const unsigned char*>(pin.c_str()),
                       pin.size(),
                       nullptr, 0); // Unkeyed mode (key=nullptr, keylen=0)

    std::ostringstream oss;
    for (size_t i = 0; i < sizeof(hash); ++i) {
        oss << std::hex << std::setfill('0') << std::setw(2) << static_cast<int>(hash[i]);
    }
    return oss.str(); // 64 lowercase hexadecimal ASCII characters
}

bool verify_pin(const std::string& pin, const std::string& expected_hash) {
    return hash_pin(pin) == expected_hash;
}
```

---

## 5. Honest Security Architecture Audit (Current Capabilities & Boundaries)

A great systems guide states **both** what the codebase protects against and what its current security boundaries are:

1. **Hash Comparison (`std::string::operator==` vs `sodium_memcmp`)**:
   - Currently, `verify_pin()` ([security.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/security.cpp#L37-L39)) and `Session::host()` ([session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L259)) compare the 64-byte hex strings using `==` / `!=`, which short-circuits on the first differing byte.
   - In cryptographic engineering, secret comparisons should ideally use constant-time `sodium_memcmp()` to eliminate timing side-channels (even though LAN jitter already masks nanosecond string-compare differences).
2. **Unsalted 4-Digit Keyspace**:
   - There are only 9,000 possible 4-digit PINs (`1000`–`9999`). Because `hash_pin()` computes an unkeyed, unsalted `BLAKE2b(pin)` without a per-session random challenge nonce, an active sniffer capturing the `AUTH` hash can offline-bruteforce all 9,000 hashes in microseconds or replay the hash before the session ends.
   - Because each hosted session accepts only **one** authenticated guest and stops listening (`active_acceptor_ = nullptr`) immediately after `AUTH_OK`, replay after establishment is blocked.
3. **Transport Payload Encryption**:
   - Currently, the TCP data stream (`FILE_META` and `FILE_CHUNK`) is transmitted in plaintext over the LAN after `AUTH_OK` (prioritizing raw gigabit LAN throughput on trusted/WPA2/WPA3 Wi-Fi networks).
   - **Natural Future Hardening Path**: Adding a Host-generated 32-byte random nonce challenge (preventing offline rainbow-table lookups) or upgrading the post-auth TCP socket to an authenticated encrypted stream using libsodium's `crypto_kx` (X25519 key exchange) + `crypto_secretstream_xchacha20poly1305` (AEAD encryption for every 64KB chunk).

---

## 6. Step-by-Step Working of Module 04 (Authentication Handshake)

Here is the exact step-by-step execution across [security.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/security.cpp) and [session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L117-L295) during session pairing:

1. **Step 1 — Host Generates Ephemeral PIN & Digest** ([session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L117-L119)):
   - `pin_ = security::generate_pin();` calls `sodium_init()` then `1000 + randombytes_uniform(9000)` (e.g., `4829`).
   - `pin_hash = security::hash_pin("4829");` computes the 32-byte BLAKE2b digest and hex-encodes it into a 64-byte string.
   - Host displays `4829` on screen via `on_ready(ip_, port_, pin_)` — the user shares this PIN out-of-band (visually/verbally).
2. **Step 2 — Guest Connects & Hashes User-Entered PIN** ([session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L374-L380)):
   - After TCP 3-way handshake completes, Guest runs `hashed_pin = security::hash_pin(pin)` locally.
   - Guest constructs `PacketHeader{CommandType::AUTH (7), 64, 0, 0}`, calls `MessageSender::send_header()`, and writes the 64-byte hex string via `boost::asio::write()`.
3. **Step 3 — Host Validates Command & Reads Digest** ([session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L246-L258)):
   - Host reads the 16-byte header via `MessageReceiver::receive_header(socket)`.
   - If `auth_header.command != AUTH (7)`, Host fires `on_error`, drops this socket, and continues waiting in its `accept()` loop.
   - Otherwise Host reads `auth_header.payload_size` (64) bytes into `received_hash`.
4. **Step 4 — Branch on Match vs Mismatch**:
   - **Wrong PIN (`received_hash != pin_hash`)** ([session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L259-L273)):
     - Host sends `PacketHeader{CommandType::AUTH_FAIL (9), 0, session_id, 0}` and closes the guest's socket by letting the loop variable go out of scope, then **stays in the accept loop** waiting for a retry (keeping the same PIN and UDP discovery active!).
     - Guest reads `AUTH_FAIL`, calls `on_error("Authentication failed. Wrong PIN.")`, and exits `Session::join()`.
   - **Correct PIN (`received_hash == pin_hash`)** ([session.cpp](file:///home/sawan/Tejashvi/FluxDrop/Engine/src/session.cpp#L276-L310)):
     - Host stops UDP discovery (`broadcasting = false; broadcast_thread.join();`), clears `active_acceptor_`, and sends `PacketHeader{CommandType::AUTH_OK (8), 0, 482913, 0}`.
     - Guest reads `AUTH_OK`, stores `info_.session_id = auth_response.session_id` (`482913`), creates `save_dir_`, and both peers immediately enter `run_message_loop(socket)`.

```mermaid
sequenceDiagram
    autonumber
    actor HostUser as Host User
    participant Host as Host Session
    participant Guest as Guest Session
    actor GuestUser as Guest User

    Host->>Host: pin_ = generate_pin() -> 4829
    Host->>Host: pin_hash = hash_pin("4829") [64-char BLAKE2b hex]
    Host->>HostUser: on_ready(ip, port, 4829)

    GuestUser->>Guest: Enter PIN "0000" (Wrong)
    Guest->>Host: TCP Connect + AUTH (64-byte BLAKE2b("0000"))
    Host->>Host: received_hash != pin_hash
    Host-->>Guest: AUTH_FAIL (cmd=9)
    Note over Host: Host keeps accepting & broadcasting!
    Guest->>GuestUser: on_error("Authentication failed. Wrong PIN.")

    GuestUser->>Guest: Retry with PIN "4829" (Correct)
    Guest->>Host: TCP Connect + AUTH (64-byte BLAKE2b("4829"))
    Host->>Host: received_hash == pin_hash
    Host->>Host: Stop UDP broadcast_thread
    Host-->>Guest: AUTH_OK (cmd=8, session_id=482913)
    Note over Host,Guest: Both Enter Symmetric run_message_loop()!
```

In the next module, we dive deep into **Boost.Asio, TCP/UDP Socket Tuning, and Cross-Platform OS Network Interfaces**.
