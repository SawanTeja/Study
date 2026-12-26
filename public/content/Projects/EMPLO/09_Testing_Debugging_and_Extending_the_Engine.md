# Module 09: Testing, Debugging, Extending & Operating the Engine

This module shows how to test the LangGraph engine offline in under half a second, debug graph transitions, extend the engine cleanly with new capabilities, tune latency, and deploy safely.

---

## 1. Deterministic Testing Without Burning API Credits (`tests/agents.test.js`)

Traditional LLM tests are slow, flaky, and require live API keys. Emplo solves this with **Dependency Injection via `llmOverride`** inside `agents/llm.js` and Node's built-in **`node:test`** runner (zero extra test frameworks needed!).

### How `createMockLlm` Tests Real Compiled LangGraph Graphs

```javascript
// tests/agents.test.js
const createMockLlm = (handlersByName, callLog = []) => ({
  withStructuredOutput(schema, opts = {}) {
    const name = opts?.name || 'default';
    return {
      async invoke(messages) {
        callLog.push({ name, messageCount: messages.length });
        const handler = handlersByName[name];
        if (!handler) throw new Error(`Unexpected LLM call: ${name}`);
        const value = typeof handler === 'function' ? await handler(messages) : handler;
        return schema.parse(value); // Still runs real Zod validation!
      },
    };
  },
});
```

Notice what this tests for real:
* Every **real compiled LangGraph `StateGraph`** (supersteps, reducers, `MemorySaver`, conditional routers, parallel fan-out/fan-in)
* Every **real Zod schema** (`InterviewPlanSchema`, `AnswerAnalysisSchema`, `QuestionOutputSchema`, `CompetencyRubricOutputSchema`, `PerAnswerOutputSchema`, `ParsedResumeSchema`, `ResumeScoreSchema`)
* **Zero LLM call guarantees** on deterministic guardrails (question limit, turn limit, time limit, jailbreak patterns, empty/insufficient transcripts) — if a guardrail accidentally invokes the LLM, `createMockLlm` throws immediately!

### Running the Test Suite
```bash
cd emplo-backend-main/emplo-backend-main
npm test
```
All 11 tests execute in **~500ms**:
1. Planner Graph structured seniority + topic roadmap + greeting
2. Planner Graph deterministic fallback when Gemini throws
3. Guardrails conclude on question limit (0 LLM calls)
4. Guardrails conclude on turn limit & time limit (0 LLM calls)
5. Guardrails block prompt injection & preserve `question_count` (0 LLM calls)
6. Assessor routes vague answer → `probe_followup` when `!wasLastFollowUp`
7. Graph router enforces max-1-follow-up cap → `ask_next_topic` when `wasLastFollowUp`
8. Evaluation Graph skips empty / marks insufficient transcripts (0 LLM calls)
9. Evaluation Graph parallel fan-out, filters hallucinated quotes (`5/6` verified), and computes exact deterministic weighted score (`82`, `Strong Hire`, `Hire`, `high` confidence)
10. Resume parser & scorer Zod structured outputs
11. Express `server.js` loads cleanly with `/interview`, `/audio`, and `/employer` mounts

---

## 2. How to Extend the LangGraph Engine Cleanly

### Pattern A: Add a Coding / Whiteboard Challenge Node to the Live Interview
1. Add a phase or flag in `agents/interview/state.js` (e.g., `codingPromptSchema`).
2. Write a small focused node `generateCodingChallengeNode(state)` in `agents/interview/nodes.js`.
3. Register it in `buildInterviewTurnGraph()` in `agents/interview/graph.js`:
   ```javascript
   .addNode('coding_challenge', generateCodingChallengeNode)
   .addConditionalEdges('analyze_answer', routeAfterAnalysis, {
     guardrail_redirect: 'guardrail_redirect',
     probe_followup: 'probe_followup',
     coding_challenge: 'coding_challenge',
     ask_next_topic: 'ask_next_topic',
   })
   .addEdge('coding_challenge', 'finalize_turn')
   ```
4. Add 1 unit test in `tests/agents.test.js` asserting the new branch routes and updates state!

### Pattern B: Swap `MemorySaver` to a Persistent LangGraph Checkpointer
`buildInterviewTurnGraph(customCheckpointer)` already accepts any LangGraph checkpointer! If you later want LangGraph time-travel debugging / checkpoint replay stored in MongoDB:
```javascript
const { MongoDBSaver } = require('@langchain/langgraph-checkpoint-mongodb');
const checkpointer = new MongoDBSaver({ client: mongoose.connection.getClient(), dbName: 'emplo_db' });
const persistentTurnGraph = buildInterviewTurnGraph(checkpointer);
```

### Pattern C: Add a Reflection / Self-Critique Loop to the Evaluator
If you ever want the Judge to double-check borderline candidates (`45 <= overall_score <= 65`):
* Add a conditional edge after `verify_and_aggregate`:
  * If `band === 'Borderline'` AND `reviewCount < 1` → route to `borderline_second_opinion` node (using `gemini-2.5-pro`) → back to `verify_and_aggregate`!
  * Otherwise → `END`.
* Because LangGraph natively supports cycles, adding a bounded reflection loop takes ~20 lines without touching `routes/interview_evaluator.js`.

### Pattern D: Lower Live Voice Latency Even Further (Optional Tuning)
Currently a normal turn runs 2 small `gemini-2.5-flash` calls (`analyze_answer` ~250ms + `probe_followup`/`ask_next_topic` ~350ms). If you ever want ultra-low <400ms total turn latency:
* Keep `guardrails_check`, `plan_interview`, `finalize_turn`, and the parallel evaluator graph exactly as they are.
* Merge `AnswerAnalysisSchema` + `QuestionOutputSchema` into a single structured call (`singlePassInterviewerNode`) — trading slight prompt specialization for half the network roundtrips.

---

## 3. Complete Environment Variable Reference

| Variable | Default | Used By |
| :--- | :--- | :--- |
| `PORT` | `8000` | `server.js` |
| `MONGODB_URI` / `MONGO_URI` | `mongodb://localhost:27017/emplo` | `utils/database.js` |
| `CORS_ORIGINS` | `http://localhost:3000,http://localhost:3001` | `server.js` |
| `CLERK_JWKS_URL` | `https://api.clerk.com/v1/jwks` | `middlewares/auth.js` |
| `GEMINI_API_KEYS` / `GEMINI_API_KEY` | *(required for live AI)* | `agents/llm.js` (supports comma-separated fallback keys) |
| `INTERVIEW_MODEL` | `gemini-2.5-flash` | `agents/interview/nodes.js` |
| `INTERVIEW_JUDGE_MODEL` | `gemini-2.5-flash` | `agents/evaluator/nodes.js` |
| `RESUME_MODEL` | `gemini-2.5-flash` | `agents/resume/index.js` |
| `INTERVIEW_JUDGE_TEMPERATURE` | `0.0` | `agents/evaluator/nodes.js` |
| `INTERVIEW_TOTAL_QUESTIONS` | `11` | `routes/interview_routes.js`, `agents/interview/` |
| `INTERVIEW_MAX_TURNS` | `16` | `routes/interview_routes.js`, `agents/interview/` |
| `INTERVIEW_MAX_DURATION_SECONDS` | `1500` (25 min) | `routes/interview_routes.js` |
| `MIN_ANSWERS_FOR_EVAL` / `MIN_CANDIDATE_WORDS_FOR_EVAL` | `3` / `50` | `agents/evaluator/` |
| `DEEPGRAM_API_KEY` | *(required for voice)* | `routes/audio/{stt,tts}.js` |
| `S3_ENDPOINT_URL`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_BUCKET` | *(for video storage)* | `config/index.js` |
| `VITE_API_BASE_URL` (frontend) | `http://localhost:8000` | `src/api/client.ts` |
| `VITE_CLERK_PUBLISHABLE_KEY` (frontend) | *(required)* | `src/App.tsx` |

---

## 4. Production Readiness & Debugging Checklist

1. **Startup Smoke Check**:
   * `GET /` returns `{ message: "Emplo AI Node.js Backend is running", engine: "LangGraph.js Agentic Pipeline" }`.
   * `GET /health` returns `200 { status: "ok", database: "connected", engine: "langgraph" }`.
2. **Inspecting a Live Interview's Agentic Decisions**:
   * Open MongoDB Compass → `transcripts` collection → inspect `agent_state` (`candidate_seniority`, `planned_topics`, `covered_topics`, `running_notes`, `current_phase`, `last_signal`) and `locked_at`.
3. **Inspecting Quote Grounding & Proctoring Advisory**:
   * Open `interview_scores` collection → check `evaluation.evidence_verification` (`verified_quotes / total_quotes`) and `evaluation.proctoring_advisory`.
4. **Local Development Workflow**:
   ```bash
   # 1. Start MongoDB locally
   cd emplo-backend-main/emplo-backend-main && docker compose up -d

   # 2. Run automated LangGraph tests
   npm test

   # 3. Start backend
   npm run dev

   # 4. Start frontend (in second terminal)
   cd emplo-frontend-main/emplo-frontend-main && npm install && npm run dev
   ```
