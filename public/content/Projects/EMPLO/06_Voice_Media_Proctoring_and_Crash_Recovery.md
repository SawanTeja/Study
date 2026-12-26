# Module 06: Voice Pipeline, Direct-to-B2 Video Streaming, Proctoring & Crash Recovery

The AI Engine isn't just LangGraph on the backend — it relies on a tightly engineered **real-time browser runtime** for voice I/O, low-memory 720p video recording, crash recovery, and on-device ML proctoring.

---

## 1. Voice Pipeline: Deepgram Nova-3 STT & Aura-2 TTS

Emplo achieves hands-free spoken interviews by piping browser audio through two thin Express proxy routes (`routes/audio/stt.js`, `routes/audio/tts.js`):

### Speech-to-Text (`VideoPanel.tsx` → `POST /audio/stt`)
1. Candidate clicks **Tap to Speak**. `VideoPanel.tsx` calls `navigator.mediaDevices.getUserMedia({ audio: true })`, starts a `MediaRecorder`, and starts a **45-second auto-stop countdown** (`MAX_RECORDING_TIME_MS = 45_000`) to prevent unbounded recordings or Deepgram timeouts.
2. On stop, recorded chunks become `new Blob(chunks, { type: 'audio/webm' })` and are sent via `FormData` (`file`) to `POST /audio/stt`.
3. `routes/audio/stt.js`:
   * `multer` accepts files up to `10MB` into `uploads/`.
   * Reads buffer into RAM and **immediately unlinks** the temp file (`fs.unlink`).
   * Posts raw audio bytes to Deepgram:
     ```
     POST https://api.deepgram.com/v1/listen?model=nova-3&language=en&smart_format=true&punctuate=true
     ```
   * Extracts `data.results.channels[0].alternatives[0].transcript` and returns `{ transcript }`.

### Text-to-Speech (`AIInterview.tsx` → `POST /audio/tts`)
1. When `/interview/start` or `/interview/ask` returns a question, `playAudio(text)` posts `{ text }` to `POST /audio/tts`.
2. `routes/audio/tts.js` validates `1 <= text.length <= 2000` and calls Deepgram Aura-2:
   ```
   POST https://api.deepgram.com/v1/speak?model=aura-2-athena-en&encoding=mp3&bit_rate=48000
   ```
   with `responseType: 'arraybuffer'`, returning `Content-Type: audio/mpeg`.
3. Browser wraps the blob in `URL.createObjectURL(audioBlob)`, revokes any previous object URL (preventing memory leaks!), plays via `new Audio(audioUrl)`, and disables the mic button while `isAudioPlaying === true` so Alex doesn't record its own voice!

---

## 2. Continuous Video Recording & Direct-to-B2 Multipart Uploads

Routing a 100MB interview video through a 1GB RAM Express server would OOM-crash the server when just 10 candidates finish simultaneously. Emplo bypasses the backend completely using **S3-compatible Multipart Presigned URLs** (Backblaze B2):

### Stage 1: Bounded Bitrate & Chunked Recording (`AIInterview.tsx`)
```typescript
const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
const recorder = new MediaRecorder(stream, {
  videoBitsPerSecond: 500_000, // 500 Kbps -> ~3.75MB/min -> <100MB for 25-min interview
  mimeType: pickRecorderMime(), // vp9,opus -> vp8,opus -> webm -> mp4
});
recorder.ondataavailable = (e) => {
  if (e.data.size > 0) {
    videoChunksRef.current.push(e.data);
    if (bgUploadStarted) bgUpload.addChunk(e.data); // Streams to IndexedDB & B2 queue
  }
};
recorder.start(5000); // Emit 1 Blob every 5s (5x fewer JS objects than 1s timeslice)
```

### Stage 2: Live Background Streaming (`src/hooks/useBackgroundUpload.ts`)
1. **At Interview Start (`bgUpload.start()`)**: Calls `/interview/upload/initiate` to receive `{ upload_id, key }` from S3/B2, initializes an IndexedDB record, and starts a **60-second flush timer** (`FLUSH_INTERVAL_MS = 60_000`).
2. **During the Interview (`flushChunks()`)**:
   * Checks `totalSize >= MIN_FLUSH_SIZE` (`5MB` — S3/B2's strict minimum part size for all non-final parts).
   * Snapshots pending chunks, merges them into one `Blob`, requests a presigned `PUT` URL via `/interview/upload/presign-parts`, and `PUT`s directly to B2.
   * Captures the returned `ETag` header (required by S3 `CompleteMultipartUpload`) and saves `{ PartNumber, ETag }` to IndexedDB.
3. **At Interview End (`bgUpload.finalize()`)**: Stops timer, forces a final flush (`force = true`, bypassing the 5MB minimum since S3 allows a small final part), sorts all parts by `PartNumber`, calls `/interview/upload/complete`, and deletes the IndexedDB record. Result: **post-interview upload wait drops from minutes to ~3–5 seconds!**

### Stage 3: Fallback Parallel Multipart Uploader (`src/api/multipartUpload.ts`)
If background upload fails to initialize, `AIInterview.tsx` falls back to `createMultipartUpload()` after stopping the recorder:
* Slices the full blob into `6MB` parts (`DEFAULT_PART_SIZE`).
* Launches **3 concurrent worker loops** (`MAX_CONCURRENCY = 3`) sharing a `partIndex` counter.
* Retries each failed part up to **3 times** with exponential backoff (`1s`, `2s`, `4s`) and supports immediate cancellation via `AbortController`.
* If B2 itself is unconfigured, falls back one final time to legacy XHR upload (`/interview/upload-video`).

---

## 3. IndexedDB Crash Recovery (`src/api/interviewCache.ts` & `AIInterview.tsx`)

IndexedDB (`emplo_interview_cache`, store `recordings`, keyed by `interviewId`) persists:
```typescript
interface CachedRecording {
  interviewId: string;
  jobId?: string;
  pendingChunks: Blob[];          // Unflushed 5s chunks
  mimeType: string;
  uploadState: {
    uploadId: string;
    key: string;
    uploadedParts: Array<{ PartNumber: number; ETag: string }>;
    nextPartNumber: number;
  } | null;
  updatedAt: number;
  isComplete?: boolean;           // Set true right before finalization
}
```

### Recovery Decision Tree (Runs Once on Mount in `AIInterview.tsx`)

```mermaid
flowchart TD
    Mount[AIInterview Mounts] --> Scan[Scan IndexedDB getAllCachedInterviewIds]
    Scan --> FilterJob{Matches current jobId?}
    FilterJob -- No --> Next[Skip entry]
    FilterJob -- Yes --> Age{Entry Age?}
    Age -->|> 24 hours| Purge[Delete stale entry\npresigned session expired]
    Age -->|< 30 seconds| Current[Skip — belongs to current session]
    Age -->|30s to 24h| DoneCheck{isComplete === true?}
    DoneCheck -- No (crashed mid-interview) --> AbortB2[POST /interview/upload/abort\n+ delete cache so user restarts fresh]
    DoneCheck -- Yes (crashed during final upload) --> Recover[Upload remaining pendingChunks as nextPartNumber\n-> Sort ETags -> POST /interview/upload/complete\n-> Delete cache -> Toast Success!]
```

---

## 4. On-Device ML Proctoring & Batched Event Delivery

### MediaPipe BlazeFace WASM Face Detection (`src/hooks/proctoring/useFaceDetection.ts`)
Instead of streaming webcam frames to a GPU backend (expensive + privacy invasive), Emplo runs Google's **BlazeFace short-range TFLite model (~230KB)** directly inside the browser via **WebAssembly** (`@mediapipe/tasks-vision`):

1. Lazily imports `@mediapipe/tasks-vision` dynamically (`await import(...)`) so the WASM loader doesn't bloat the main bundle for non-interview pages!
2. Loads the WASM runtime & `blaze_face_short_range.tflite` model once from CDN.
3. Attaches the existing `MediaStream` to a **detached, muted hidden `<video>`** element (`document.createElement('video')`) — no extra webcam capture required.
4. Samples frames at **1 FPS** (`SAMPLE_INTERVAL_MS = 1000`), guarding monotonic timestamps (`video.currentTime !== lastVideoTime`).
5. **Anti-False-Positive State Machine**:
   * **0 faces**: starts `noFaceSince` timer; emits `no_face` **once** only if absent for $\ge 10\text{s}$. When a face returns, emits `face_restored` with `absent_for_ms`.
   * **2+ faces**: increments `multiFaceStreak`; emits `multiple_faces` **once** only after **3 consecutive 1-second frames** (`MULTI_FACE_CONFIRM = 3`), eliminating single-frame reflections/shadows.
   * **Graceful degradation**: If CDN or WebGL/WASM fails, sets `faceStatus = 'unavailable'` and lets the interview continue cleanly.

### Batched, Offline-Resilient Telemetry (`useProctoringEvents.ts` → `routes/proctoring.js`)
* All 6 proctoring hooks (`useFaceDetection`, `useFullscreenMonitor`, `useTabMonitor`, `useCameraMonitor`, `useIntegrityGuards`) call `report(type, meta)`.
* Events buffer in `queueRef` (capped at `MAX_QUEUE_SIZE = 1000` to protect RAM).
* `flush()` sends batches every **10 seconds** (`FLUSH_INTERVAL_MS`), on `visibilitychange`, on `pagehide`, and on unmount.
* **Offline resilience**: If `!navigator.onLine`, `flush()` simply pauses and keeps buffering. If a POST fails, `queueRef.current = [...events, ...queueRef.current]` puts the batch back at the **front** so chronological order is preserved when the connection returns!
* **Backend ingestion (`routes/proctoring.js`)**: Atomically increments `counters.<type>` via MongoDB `$inc` and appends events with `$slice: -1000` in a single `updateOne(..., { upsert: true })`.
