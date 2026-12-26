# Module 01: System Architecture & Complete End-to-End Data Flow

## 1. What Is the Emplo AI Engine?

Emplo is an end-to-end automated technical screening platform split into two codebases:
*   **Backend (`emplo-backend-main/emplo-backend-main`)**: Node.js + Express REST API running a **LangGraph.js agentic AI engine** backed by Google Gemini, Deepgram voice APIs, MongoDB (+ GridFS), Clerk JWKS auth, and S3/Backblaze B2 storage.
*   **Frontend (`emplo-frontend-main/emplo-frontend-main`)**: React 18 + TypeScript + Vite SPA that acts as a real-time voice/video interview client, on-device WASM proctoring monitor, crash-resilient uploader, and employer hiring portal.

At its heart, the **Engine** is composed of **five coordinated pipelines**:

| Pipeline | Trigger | Sync / Async | Core Modules |
| :--- | :--- | :--- | :--- |
| **1. Resume Intelligence** | Candidate uploads PDF or Employer bulk-uploads PDFs | Sync (`/resume/parse`) & Async (`/employer/upload-resumes/:job_id`) | `utils/pdf_utils.js`, `agents/resume/index.js`, `routes/resume_parser.js`, `routes/resume_scorer.js`, `routes/employer_uploads.js` |
| **2. Live Agentic Interview** | Candidate starts & answers voice questions | Sync (`GET /interview/start`, `POST /interview/ask`) | `agents/interview/{state,nodes,graph}.js`, `routes/interview_routes.js`, `AIInterview.tsx`, `TranscriptPanel.tsx` |
| **3. Voice I/O (Ears & Mouth)** | Candidate speaks / AI replies | Sync (`POST /audio/stt`, `POST /audio/tts`) | `routes/audio/{stt,tts}.js`, `VideoPanel.tsx` |
| **4. Media Recording & Proctoring** | Runs continuously while interview is active | Async streaming & 10s batching | `useBackgroundUpload.ts`, `multipartUpload.ts`, `interviewCache.ts`, `hooks/proctoring/*`, `routes/proctoring.js` |
| **5. Post-Interview Parallel Evaluation** | Fires automatically when interview completes | Async fire-and-forget (+ manual trigger) | `agents/evaluator/{state,nodes,graph}.js`, `routes/interview_evaluator.js` |

---

## 2. Macro System Architecture Diagram

```mermaid
flowchart TB
    subgraph Client["Client Browser (React 18 + Vite + TypeScript)"]
        UI[Pages: AIInterview, Apply, JobDetail, Applicants]
        AuthHook[useAuthAdapter\nClerk JWT 45s refresh + getFreshToken]
        VoiceClient[VideoPanel Mic 45s Recorder\n& HTMLAudioElement Speaker]
        SessionRec[Session MediaRecorder\n500Kbps / 5s WebM chunks]
        Proctor[6 Proctoring Hooks\nMediaPipe BlazeFace WASM 1fps]
        IDB[(IndexedDB\nemplo_interview_cache)]
        B2Uploader[useBackgroundUpload & multipartUpload\n60s/5MB flush & 3-worker pool]
    end

    subgraph Server["Node.js + Express Backend (server.js)"]
        MW[Helmet -> CORS -> express.json -> res.on finish Logger]
        AuthMW[verifyClerkToken\nRS256 + jwks-rsa Cache]

        subgraph Routers["Mounted Express Routers"]
            R_Int["/interview/*"]
            R_Audio["/audio/stt & /audio/tts"]
            R_Eval["/interview-evaluator/*"]
            R_Resume["/resume/parse & /score/*"]
            R_Emp["/employer/* & /jobs & /applicants"]
            R_Proc["/proctoring/*"]
        end

        subgraph Engine["LangGraph.js & LangChain AI Engine (agents/)"]
            LLM[agents/llm.js\nChatGoogleGenerativeAI + Key Rotation + Zod]
            G_Int[agents/interview/\nPlanner Graph + Live Turn StateGraph]
            G_Eval[agents/evaluator/\nParallel Fan-Out Evaluation StateGraph]
            A_Res[agents/resume/\nStructured Parser & Scorer]
        end
    end

    subgraph Cloud["External Services & Storage"]
        Clerk[(Clerk Auth JWKS)]
        Gemini[(Google Gemini 2.5 Flash)]
        Deepgram[(Deepgram Nova-3 STT & Aura-2 TTS)]
        Mongo[(MongoDB + GridFS)]
        B2[(Backblaze B2 / S3 Bucket)]
    end

    UI --> AuthHook
    AuthHook <--> Clerk
    UI -->|Bearer JWT| MW
    VoiceClient -->|/audio/stt & /audio/tts| MW
    Proctor -->|10s Batched Events| MW
    SessionRec --> IDB
    SessionRec --> B2Uploader
    B2Uploader -->|Presign / Complete| MW
    B2Uploader -->|Direct HTTP PUT 5-6MB parts| B2

    MW --> AuthMW
    AuthMW <--> Clerk
    AuthMW --> Routers

    R_Int --> G_Int
    R_Eval --> G_Eval
    R_Resume --> A_Res
    R_Emp --> A_Res
    G_Int --> LLM
    G_Eval --> LLM
    A_Res --> LLM
    LLM <-->|Schema-Constrained JSON| Gemini
    R_Audio <--> Deepgram
    Routers <--> Mongo
```

---

## 3. Complete End-to-End Lifecycle Walkthrough

Follow one candidate (**Priya**) and one employer (**VedaAI**) through every single hop in the codebase:

### Stage A: Job Setup & Resume Screening
1. **Employer creates a job** (`POST /jobs` in `routes/jobs.js`):
   * `JobCreateSchema.parse(req.body)` validates title, description, `skills_required`, optional `assignment_context`, and custom `question_weights` (e.g., `{ jd: 45, resume: 35, assignment: 20 }`).
   * Saved to MongoDB `jobs` with `clerk_user_id: req.clerkUserId`.
2. **Candidate uploads PDF resume** (`POST /resume/parse` in `routes/resume_parser.js`):
   * `multer` receives the PDF file; `utils/pdf_utils.js` runs `pdf-parse` to extract raw text + regex URLs and caps at 15,000 chars.
   * `parseResumeWithAgent()` (`agents/resume/index.js`) calls Gemini via LangChain `.withStructuredOutput(ParsedResumeSchema)`.
   * Result is upserted into `Resume` collection, temp file deleted in `finally`, and clean JSON returned to pre-fill the candidate profile.
3. **Resume Scoring** (`POST /score-resume/:job_id` or employer `POST /score/:email/:job_id` or bulk `/employer/upload-resumes/:job_id`):
   * `scoreResumeWithAgent()` produces a 6-category weighted breakdown (`overallScore`, `Skill Match`, `Work Experience`, `Semantic Scoring`, `Project Relevancy`, `Educational Background`, `Interpersonal Skills`).
   * Saved to `Scorer` and synced to `Application.resume_score` & `Application.composite_score`.

### Stage B: Interview Kickoff (`GET /interview/start?job_id=...`)
1. Candidate passes `<ProctoringGate variant="prestart" />` (grants fullscreen).
2. `AIInterview.tsx` fetches a fresh Clerk JWT via `getFreshToken()` and calls `GET /interview/start?job_id=<id>`.
3. `routes/interview_routes.js`:
   * Checks if already completed (`400`) or if an active session exists (resumes seamlessly unless 25-min window expired).
   * Loads `Profile`, `Job`, and parsed `Resume`.
   * Invokes **`runStartInterview()`** (`agents/interview/graph.js`) — the LangGraph **Planner Graph** infers `candidate_seniority`, creates a 10-topic roadmap (`planned_topics`), and crafts a personalized spoken greeting.
   * Persists a new `Transcript` document with `messages: [greeting]`, `question_count: 1`, `status: 'in_progress'`, and `agent_state`.
   * Sets `Application.status = 'interviewing'`.
4. Browser starts:
   * Session video recording (`MediaRecorder` at 500 Kbps, 5s timeslices) → `useBackgroundUpload` (B2 multipart) + IndexedDB crash cache.
   * 6 proctoring hooks (including MediaPipe BlazeFace WASM face detector at 1 FPS).
   * TTS playback: `POST /audio/tts` → Deepgram Aura-2 MP3 → played aloud.

### Stage C: Live Conversational Turn Loop (`POST /interview/ask`)
Repeats until `question_count >= 11`, `turn_count >= 16`, or 25 minutes elapse:
1. Candidate taps **Tap to Speak** (`VideoPanel.tsx`); browser records microphone audio (auto-stops at 45s max) and sends `audio/webm` to `POST /audio/stt` (Deepgram Nova-3).
2. Transcript string + any local `violations` are posted to `POST /interview/ask`.
3. `routes/interview_routes.js` atomically acquires `Transcript.locked_at` (returning `409 Conflict` if another turn is in progress).
4. Appends candidate's message to `Transcript.messages` and invokes **`runInterviewTurn()`** (`agents/interview/graph.js`):
   * `guardrails_check` checks limits, timeout, and prompt-injection patterns (0ms).
   * `analyze_answer` classifies answer signal (`strong` / `adequate` / `vague` / `evasive` / `off_topic` / `clarification_request` / `manipulation`) and extracts a 1-line `key_takeaway`.
   * Conditional router picks **`probe_followup`** (only if `!wasLastFollowUp`), **`ask_next_topic`** (picking next uncovered planned topic), or **`guardrail_redirect`**.
   * `finalize_turn` trims the question, updates `covered_topics`, `running_notes`, `question_count`, and `current_phase`.
5. Backend persists assistant message + updated `agent_state`, releases `locked_at`, and responds with `{ question, topic, is_follow_up, state }`.
6. Frontend updates `TranscriptPanel` (including live `Question X of 11 · Phase` badge) and calls `/audio/tts` to speak the next question.

### Stage D: Completion, Video Finalization & Asynchronous Evaluation
1. When `runInterviewTurn()` returns `is_complete: true` (or `POST /interview/timeout` fires):
   * `completeInterview()` marks `Transcript.status = 'completed'`, appends the closing thank-you, sets `Application.status = 'interview_completed'`, and triggers **`runInterviewEvaluation(interviewId)`** asynchronously (non-blocking).
2. **Candidate Browser** immediately finishes recording, flushes final video chunk to Backblaze B2 (`useBackgroundUpload.finalize()`), clears IndexedDB, and displays the 1–5 star candidate feedback form (`POST /interview/feedback`).
3. **Background Evaluator (`agents/evaluator/graph.js`)** runs independently:
   * `validate_transcript` checks minimum answers/words.
   * **Parallel fan-out** executes `score_competencies` and `analyze_answers` simultaneously in one LangGraph superstep.
   * `verify_and_aggregate` verifies verbatim quotes against candidate utterances, computes deterministic weighted score (0–100), band, recommendation, confidence, and attaches optional non-penalizing `proctoring_advisory`.
   * Saves `InterviewScore` and updates `Application.interview_score` & `Application.composite_score = 0.4 * resume + 0.6 * interview`.

---

## 4. End-to-End Lifecycle Sequence Diagram

```mermaid
sequenceDiagram
    autonumber
    participant Cand as Candidate Browser
    participant API as Express Backend
    participant IntG as LangGraph Interview
    participant EvalG as LangGraph Evaluator
    participant DG as Deepgram STT/TTS
    participant DB as MongoDB
    participant B2 as Backblaze B2

    Cand->>API: GET /interview/start?job_id=J1
    API->>IntG: runStartInterview (Planner Graph)
    IntG-->>API: { greeting, agentState(seniority, planned_topics) }
    API->>DB: Create Transcript + agent_state
    API-->>Cand: { greeting, state }

    par Live Session Background Tasks
        Cand->>B2: Stream 5MB+ WebM parts via Presigned PUT (every 60s)
        Cand->>API: POST /proctoring/events (batched every 10s)
    and Voice Interview Loop (up to 11 Core Qs / 16 Turns / 25m)
        Cand->>DG: POST /audio/tts -> Play Alex greeting
        Cand->>DG: POST /audio/stt -> Transcribe candidate audio
        Cand->>API: POST /interview/ask { interview_id, user_response }
        API->>DB: Acquire atomic locked_at + push user message
        API->>IntG: runInterviewTurn (Guardrails -> Assessor -> Branch -> Finalize)
        IntG-->>API: { question, topic, is_follow_up, agentState }
        API->>DB: Save assistant message + agent_state + release lock
        API-->>Cand: { question, state }
    end

    Note over API, EvalG: Limit/Time Reached -> completeInterview()
    API->>DB: Transcript.status = 'completed'
    API-->>Cand: Closing thank-you (Immediate 200 OK)
    Cand->>B2: Finalize remaining video part + Clear IndexedDB

    API-)EvalG: Async runEvaluationGraph(interviewId)
    par Parallel Evaluator Superstep
        EvalG->>EvalG: score_competencies (5 rubrics + quotes)
    and
        EvalG->>EvalG: analyze_answers (per-Q&A audit)
    end
    EvalG->>EvalG: verify_and_aggregate (quote check + deterministic math)
    EvalG->>DB: Upsert InterviewScore + Sync Application.composite_score
```

---

## 5. Key Architectural Design Principles in Emplo

1. **Decouple Latency-Sensitive Loops from Heavy Analytics**: Live turns stay fast (`gemini-2.5-flash`, 4-message window + compact memory) while full-transcript evaluation runs asynchronously after the candidate exits.
2. **Keep Media Off the API Server**: Video recordings stream directly from browser to S3/B2 via presigned URLs so a small 1GB RAM Node server can handle many simultaneous video interviews.
3. **Graph Topology Over Prompt Praying**: Limits, prompt-injection checks, follow-up caps, and scoring math live in deterministic JavaScript/LangGraph edges — LLMs handle *reasoning*, code handles *invariants*.
4. **Stateless API + Restart-Safe State**: Every turn hydrates `Transcript.agent_state` from MongoDB, making horizontal scaling effortless.
