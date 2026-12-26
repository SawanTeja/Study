# Module 07: Concurrency, Locking & Fault Tolerance Across the Full Stack

Concurrency bugs are the #1 source of subtle failures in real-time AI interview apps (duplicate LLM turns, corrupted transcript ordering, race conditions in background video flushes, expired JWTs mid-upload, and event-loop starvation).

This module maps **every concurrency layer** in Emplo — from the Node.js Event Loop down to MongoDB atomic locks, LangGraph parallel supersteps, and browser async mutexes.

---

## 1. Concurrency Map Across Emplo

```mermaid
flowchart TB
    subgraph Browser["Layer 1: Browser Concurrency (Main Thread + WASM + Async I/O)"]
        B1[Ref Mutexes:\nisFlushing, flushingRef, finalizedRef, recoveryAttemptedRef]
        B2[Bounded Worker Pool:\nmultipartUpload MAX_CONCURRENCY=3]
        B3[AbortController + Timeouts:\n5m hard upload abort, 45s STT cap, 25m interview timer]
        B4[Token Refresh Race Guard:\n45s interval + on-demand getFreshToken]
    end

    subgraph Node["Layer 2: Node.js Process Concurrency"]
        N1[Single-Threaded Event Loop + libuv Async I/O]
        N2[Fire-and-Forget Background Workers:\nrunInterviewEvaluation & runBulkResumeProcessing]
        N3[In-Memory JWKS Public Key Cache]
    end

    subgraph Graph["Layer 3: LangGraph Superstep Parallelism"]
        G1["evaluationGraph Fan-Out:\nscore_competencies || analyze_answers"]
        G2["Fan-In Barrier:\nverify_and_aggregate waits for both"]
        G3["Isolated Output Channels:\nzero write-conflicts"]
    end

    subgraph DB["Layer 4: Distributed Database Concurrency (MongoDB)"]
        D1["Atomic Turn Lock:\nfindOneAndUpdate on Transcript.locked_at + 60s TTL -> 409"]
        D2["Atomic Operators:\n$push, $inc, $slice: -1000, $setOnInsert, upsert"]
    end

    Browser --> Node
    Node --> Graph
    Node --> DB
```

---

## 2. Layer 1 — Node.js Event Loop & `libuv` Concurrency

### How Node.js Handles 100 Simultaneous Live Interviews on 1 Thread
JavaScript executes on a **single main thread**, while network sockets, DNS lookups, TLS handshakes, and file I/O are multiplexed asynchronously by **`libuv`** (using `epoll` on Linux / `kqueue` on macOS / IOCP on Windows + a small OS thread pool for filesystem & crypto ops).

When 100 candidates call `POST /interview/ask` at the exact same second:
1. Request 1 enters `verifyClerkToken` (~0.3ms CPU using cached RSA key) → sends `findOneAndUpdate` to MongoDB → **yields the Event Loop immediately**.
2. While Request 1 waits 8ms for MongoDB and 700ms for Gemini, Requests 2–100 all execute their fast JS logic and dispatch their MongoDB/Gemini/Deepgram sockets concurrently.
3. As responses stream back from sockets, `libuv` enqueues their Promise microtasks/callbacks to resume cleanly on the Event Loop.

### What Would Break This Concurrency?
* **Blocking sync I/O** (`fs.readFileSync`, `JSON.parse` on 100MB blobs, synchronous bcrypt/FFmpeg). Emplo strictly uses `fs.promises`, offloads video uploads to direct-to-B2 presigned URLs, runs face detection in browser WASM, and caps JSON/PDF context via `trimText()`.

---

## 3. Layer 2 — Distributed Atomic Turn Locking (`routes/interview_routes.js`)

### The Race Condition Without a Lock
Imagine a candidate taps **Stop Recording**, their connection hiccups, and either a retry or double-click fires two simultaneous `POST /interview/ask` requests for the same `interview_id`:
* **Without locking**: Both requests read `question_count = 3`, both call Gemini simultaneously, both append duplicate user + assistant messages, and `question_count` / `agent_state` drift out of sync!

### Emplo's Atomic MongoDB Lock Pattern
Emplo solves this without needing Redis by leveraging MongoDB's **single-document atomicity** on `Transcript.locked_at`:

```javascript
// routes/interview_routes.js
const TURN_LOCK_TTL_MS = 60 * 1000; // Stale lock auto-recovery window

let lockAcquiredId = null;
try {
  const staleBefore = new Date(Date.now() - TURN_LOCK_TTL_MS);

  // Atomic check-and-set: ONLY ONE concurrent request can match and acquire locked_at!
  const locked = await Transcript.findOneAndUpdate(
    {
      _id: transcript._id,
      $or: [
        { locked_at: null },
        { locked_at: { $exists: false } },
        { locked_at: { $lt: staleBefore } }, // Dead-process self-healing!
      ],
    },
    { $set: { locked_at: new Date() } },
    { new: true }
  ).lean();

  if (!locked) {
    return res.status(409).json({ detail: 'Previous response is still being processed.' });
  }
  lockAcquiredId = transcript._id;

  // ... run LangGraph turn & persist messages + agent_state + locked_at: null ...
} finally {
  // Always release lock even if Gemini or MongoDB throws!
  if (lockAcquiredId) {
    await Transcript.updateOne({ _id: lockAcquiredId }, { $set: { locked_at: null } }).catch(() => {});
  }
}
```

### Why This Lock Design Is Production-Grade
1. **Works Across Multiple Node Instances**: Because the lock lives in MongoDB (not an in-memory `Set`), 5 load-balanced Node containers still serialize turns for the same `interview_id`.
2. **Self-Healing TTL (`staleBefore`)**: If a Node container is OOM-killed mid-turn before `finally` runs, the lock automatically expires after 60 seconds so the candidate is never permanently locked out.
3. **Graceful Frontend Handling (`AIInterview.tsx`)**: On HTTP `409`, the UI displays a friendly `"Please Wait — Your previous response is still being processed"` toast instead of an error crash.

---

## 4. Layer 3 — LangGraph Parallel Supersteps (`agents/evaluator/graph.js`)

In the Evaluation Graph, two independent Gemini calls must run on the same transcript:
* Branch A (`score_competencies`): ~3–5 seconds
* Branch B (`analyze_answers`): ~3–5 seconds

Running them sequentially takes **~8–10 seconds**. By returning `['score_competencies', 'analyze_answers']` from `routeAfterValidation`:
* LangGraph schedules both nodes in **Superstep 2** and awaits them concurrently (`Promise.all` semantics inside Pregel).
* Wall-clock latency drops to **max(A, B) ≈ ~4–5 seconds** (~2x faster).
* **Channel Isolation Prevents Race Conditions**:
  * `score_competencies` returns ONLY `{ competencyOutput }`.
  * `analyze_answers` returns ONLY `{ perAnswerOutput }`.
  * `verify_and_aggregate` does not start until **both** incoming edges settle (automatic fan-in barrier).
* **Partial Fault Tolerance**: If `analyze_answers` throws a transient error, its internal `try/catch` returns `{ perAnswerOutput: { per_answer: [] } }` so the rubric evaluation still succeeds!

---

## 5. Layer 4 — Asynchronous Background Pipelines (Decoupled Execution)

Two heavy workloads run asynchronously off the request path:

1. **Post-Interview Evaluation (`completeInterview` → `runInterviewEvaluation`)**:
   ```javascript
   runInterviewEvaluation(interviewId.toString()).catch((err) => {
     logger.error(`Background evaluation failed for ${interviewId}: ${err.message}`);
   });
   return { question: thankYou, ... }; // Sent to browser immediately!
   ```
   * Candidate gets `200 OK` in `< 50ms` instead of waiting 10–15 seconds for evaluation.
   * If evaluation fails, `InterviewScore` records `status: 'failed'` and employers/admins can re-trigger via `POST /interview-evaluator/:interview_id`.
2. **Bulk Employer PDF Screening (`POST /employer/upload-resumes/:job_id`)**:
   * Streams PDFs to GridFS, creates an `EmployerUploads` tracking document, returns `{ upload_id, status: 'processing' }` immediately, and processes files sequentially in `runBulkResumeProcessing(doc._id)` while updating `processed_files` / `failed_files` after each file (preventing Gemini rate-limit spikes that would happen if 50 PDFs fired in `Promise.all`!).

> **Scaling Upgrade Path**: In single-container/small-scale deployments, in-process background promises work cleanly and require zero extra infrastructure. At high scale (hundreds of concurrent completions or rolling deploys that terminate pods mid-eval), swap these two fire-and-forget calls to enqueue jobs into **BullMQ (Redis)** or **Cloud Tasks** while keeping the exact same `runEvaluationGraph()` and `processSingleResume()` functions!

---

## 6. Layer 5 — Frontend Browser Concurrency Patterns

Look closely at the subtle concurrency guards inside `emplo-frontend-main/src/`:

### A. Ref-Based Async Mutexes (Preventing Overlapping Flushes)
Because `setInterval`, `visibilitychange`, `pagehide`, and unmount effects can all trigger a flush at the exact same millisecond, Emplo uses mutable `useRef` boolean locks (since React `useState` updates are asynchronous and cannot guard synchronous race windows!):

| Hook / Component | Ref Mutex | What Race It Prevents |
| :--- | :--- | :--- |
| `useBackgroundUpload.ts` | `isFlushing.current` | Prevents two 60s/finalize flushes from consuming `pendingChunksRef` simultaneously and creating duplicate S3 part numbers |
| `useProctoringEvents.ts` | `flushingRef.current` | Prevents `setInterval` + `visibilitychange` from sending overlapping `/proctoring/events` batches |
| `AIInterview.tsx` | `finalizedRef.current` | Prevents double-stopping `MediaRecorder` and double-uploading video when `isComplete` re-renders |
| `AIInterview.tsx` | `recoveryAttemptedRef.current` | Ensures IndexedDB crash recovery runs strictly once per mount (even under React 18 StrictMode double-effects!) |

### B. Bounded Worker Pool in `src/api/multipartUpload.ts`
Uploading 20 six-megabyte video parts with naive `Promise.all(parts.map(upload))` would saturate browser HTTP connection limits (6 sockets/host) and cause timeouts. Sequential uploading wastes bandwidth. Emplo uses a **classic 3-worker bounded concurrency pool**:

```typescript
// src/api/multipartUpload.ts
const MAX_CONCURRENCY = 3;
let partIndex = 0;

const uploadNextPart = async (): Promise<void> => {
  while (partIndex < totalParts) {
    if (aborted) return;
    const currentIndex = partIndex++; // Synchronous increment before await -> atomic in JS!
    const etag = await uploadPartWithRetry(presignedParts[currentIndex].url, parts[currentIndex], abortController.signal);
    completedParts.push({ PartNumber: presignedParts[currentIndex].part_number, ETag: etag });
    partBytesUploaded[currentIndex] = parts[currentIndex].size;
    reportProgress();
  }
};

// Launch at most 3 concurrent worker loops
const workers = Array.from({ length: Math.min(MAX_CONCURRENCY, totalParts) }, () => uploadNextPart());
await Promise.all(workers);
```
Because JavaScript is single-threaded between `await` points, `const currentIndex = partIndex++` is guaranteed race-free — each worker grabs the next part index, uploads it with 3 retries + exponential backoff, and stops cleanly when `aborted` is tripped via `AbortController`.

### C. Atomic MongoDB Proctoring Counters (`routes/proctoring.js`)
Multiple batches or late keepalive flushes never lose counts because the backend avoids read-modify-write and uses MongoDB atomic operators in a single command:
```javascript
await ProctoringSession.updateOne(
  { interview_id: batch.interview_id },
  {
    $setOnInsert: setOnInsert,
    $set: { updated_at: new Date() },
    $inc: increments,                                         // Atomic counter increments!
    $push: { events: { $each: eventDocs, $slice: -1000 } },   // Atomic append + ring-buffer cap!
  },
  { upsert: true }
);
```
