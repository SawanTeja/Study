# Emplo AI Engine — Complete In-Depth Study Guide

Welcome to the complete engineering study guide for the **Emplo AI Engine** — covering the end-to-end agentic AI interview pipeline, parallel evaluation engine, resume AI, real-time voice/video/proctoring runtime, concurrency patterns, and every library used across the backend and frontend.

---

## Module Roadmap

| # | Module | What You Will Master |
| :--- | :--- | :--- |
| **01** | [01_System_Architecture_and_Data_Flow.md](./01_System_Architecture_and_Data_Flow.md) | End-to-end system topology, full candidate-to-employer lifecycle trace, route contracts, and data flow across Browser, Express, LangGraph, Gemini, Deepgram, MongoDB, and Backblaze B2 |
| **02** | [02_LangGraph_JS_Deep_Dive.md](./02_LangGraph_JS_Deep_Dive.md) | Complete `@langchain/langgraph` masterclass: Pregel supersteps, `StateGraph`, `Annotation.Root` reducers, conditional routing, parallel fan-out/fan-in, `MemorySaver` vs MongoDB `agent_state` hydration, and runnable examples |
| **03** | [03_LangChain_Gemini_and_Structured_Outputs.md](./03_LangChain_Gemini_and_Structured_Outputs.md) | `@langchain/core`, `@langchain/google-genai`, and `zod`: how `withStructuredOutput()` works internally, API-key rotation, retry backoff, context budgeting (`trimText`), and `agents/llm.js` |
| **04** | [04_Live_Interview_Engine_Internals.md](./04_Live_Interview_Engine_Internals.md) | Line-by-line mastery of `agents/interview/{state,nodes,graph}.js` & `routes/interview_routes.js`: Planner Graph, Live Turn Graph, 5-phase progression, guardrails, follow-up cap, and turn-by-turn state traces |
| **05** | [05_Parallel_Evaluation_and_Resume_Agents.md](./05_Parallel_Evaluation_and_Resume_Agents.md) | `agents/evaluator/{state,nodes,graph}.js`, `routes/interview_evaluator.js`, `agents/resume/index.js`, and GridFS bulk uploads: parallel judge/auditor fan-out, anti-hallucination quote verification, and deterministic weighted scoring |
| **06** | [06_Voice_Media_Proctoring_and_Crash_Recovery.md](./06_Voice_Media_Proctoring_and_Crash_Recovery.md) | Deepgram Nova-3 STT & Aura-2 TTS, `MediaRecorder` chunking, direct-to-B2 multipart uploads, IndexedDB crash recovery, and `@mediapipe/tasks-vision` WASM face detection + 6 proctoring hooks |
| **07** | [07_Concurrency_Locking_and_Fault_Tolerance.md](./07_Concurrency_Locking_and_Fault_Tolerance.md) | Deep dive into concurrency across the full stack: Node.js Event Loop & `libuv`, MongoDB atomic `locked_at` turn locks (`409 Conflict`), LangGraph superstep parallelism, background workers, and browser worker pools/mutexes |
| **08** | [08_Backend_and_Frontend_Library_Encyclopedia.md](./08_Backend_and_Frontend_Library_Encyclopedia.md) | Complete reference for **every library** in both `package.json` files — what it is, how it works internally, why Emplo chose it, and concrete usage examples |
| **09** | [09_Testing_Debugging_and_Extending_the_Engine.md](./09_Testing_Debugging_and_Extending_the_Engine.md) | Testing LangGraph graphs deterministically with `node:test` & `llmOverride`, extending the engine (adding nodes, tools, Mongo/Postgres checkpointers), latency tuning, env vars, and deployment checklist |
| **10** | [10_Benchmarking_Performance_and_Interview_Defense.md](./10_Benchmarking_Performance_and_Interview_Defense.md) | Reproducible benchmark suite (`benchmark_engine.js`), throughput & `p95` latency measurements, atomic lock race tests, parallel eval & quote-verification telemetry, and senior-level interview defense Q&A |

---

## Recommended Study Paths

*   **Backend & AI Engineer Path**: Modules `01` → `02` → `03` → `04` → `05` → `07` → `09` → `10`
*   **Full-Stack / System Design Interview Prep Path**: Modules `01` → `04` → `05` → `06` → `07` → `08` → `10`
*   **Library Mastery Reference**: Keep Module `08` open alongside any other module when looking up internals of a package.

---

## Engine Quick-Glance Diagram

```mermaid
flowchart LR
    Candidate([Candidate Browser\nReact 18 + MediaRecorder + MediaPipe WASM])
    Express[Express REST API\nClerk RS256 + Zod]
    InterviewGraph[LangGraph\nInterview Engine\nPlanner + Turn Graph]
    EvalGraph["LangGraph\nParallel Evaluator\nJudge || Auditor -> Verifier"]
    ResumeAI[LangChain + Zod\nResume Parser & Scorer]
    Voice[Deepgram\nNova-3 STT / Aura-2 TTS]
    DB[(MongoDB + GridFS)]
    B2[(Backblaze B2 / S3)]

    Candidate <-->|Voice & Turn JSON| Express
    Candidate -->|Direct Presigned PUT| B2
    Express --> InterviewGraph
    Express --> EvalGraph
    Express --> ResumeAI
    Express <--> Voice
    InterviewGraph <--> DB
    EvalGraph <--> DB
    ResumeAI <--> DB
```
