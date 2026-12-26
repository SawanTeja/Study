# Module 05: Parallel Evaluation Engine & Resume AI Agents

This module covers the asynchronous evaluation graph and structured resume pipelines:
* [agents/evaluator/state.js](../emplo-backend-main/emplo-backend-main/agents/evaluator/state.js)
* [agents/evaluator/nodes.js](../emplo-backend-main/emplo-backend-main/agents/evaluator/nodes.js)
* [agents/evaluator/graph.js](../emplo-backend-main/emplo-backend-main/agents/evaluator/graph.js)
* [routes/interview_evaluator.js](../emplo-backend-main/emplo-backend-main/routes/interview_evaluator.js)
* [agents/resume/index.js](../emplo-backend-main/emplo-backend-main/agents/resume/index.js)
* [routes/resume_parser.js](../emplo-backend-main/emplo-backend-main/routes/resume_parser.js), [routes/resume_scorer.js](../emplo-backend-main/emplo-backend-main/routes/resume_scorer.js), [routes/employer_uploads.js](../emplo-backend-main/emplo-backend-main/routes/employer_uploads.js)

---

## 1. Why a Parallel LangGraph Evaluator?

Grading a full 16-turn technical interview requires two different analytical tasks:
1. **Holistic Rubric Synthesis** — weighing 5 competencies across the entire conversation, extracting verbatim evidence quotes, spotting contradictions/fabrication flags, and writing a hiring summary.
2. **Granular Turn-by-Turn Audit** — scoring every individual Q&A pair on `relevance`, `correctness`, `depth`, and `answered`.

When both were crammed into a single prompt:
* Output token counts regularly hit truncation limits.
* Latency was higher because one huge completion generated everything sequentially.
* Evidence quotes were never verified — LLMs could subtly paraphrase or invent quotes.

With **LangGraph Parallel Fan-Out / Fan-In**, both specialized agents run **concurrently in the same superstep**, and a deterministic JS verifier node checks every quote and computes every number!

```mermaid
flowchart TD
    START([START]) --> Gate[1. validate_transcript\nCount answers, words, extract candidateUtterances]

    Gate -->|answerCount == 0| Skip[build_insufficient\nstatus = 'skipped'\nevaluation = null]
    Gate -->|answers < 3 OR words < 50| Insuff[build_insufficient\nstatus = 'insufficient'\nband = 'Insufficient']

    Gate -->|ready: Parallel Fan-Out| Branch1[2a. score_competencies\n5-Competency Rubric Judge\nTemp 0.0 · 2800 tokens]
    Gate -->|ready: Parallel Fan-Out| Branch2[2b. analyze_answers\nPer-Answer Auditor\nTemp 0.0 · 2500 tokens]

    Branch1 --> FanIn[3. verify_and_aggregate\nFan-In Barrier\nQuote Verification + Weighted Math + Confidence + Advisory]
    Branch2 --> FanIn

    FanIn --> END([END])
    Skip --> END
    Insuff --> END
```

---

## 2. Anti-Hallucination Verbatim Quote Verification

LLMs sometimes "hallucinate" plausible-sounding candidate quotes that were never spoken. `verifyAndAggregateNode` in `agents/evaluator/nodes.js` enforces grounding deterministically:

```javascript
const normalizeForQuoteMatch = (text) =>
  (text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const isQuoteInTranscript = (quote, normalizedCandidateText) => {
  const normQuote = normalizeForQuoteMatch(quote);
  if (!normQuote || normQuote.length < 6) return false;

  // Fast path: exact normalized substring match
  if (normalizedCandidateText.includes(normQuote)) return true;

  // Tolerant path: allow minor punctuation/ellipsis differences (>= 75% word overlap)
  const quoteWords = normQuote.split(' ').filter((w) => w.length > 2);
  if (quoteWords.length === 0) return false;
  const matched = quoteWords.filter((w) => normalizedCandidateText.includes(w)).length;
  return matched / quoteWords.length >= 0.75;
};
```

* Every quote returned by `score_competencies` is checked against the concatenated `candidateUtterances` (NOT interviewer text!).
* Ungrounded quotes are dropped from `competency.evidence`.
* The scorecard transparently logs `evidence_verification: { verified_quotes, total_quotes }` so employers and QA can monitor faithfulness over time.

---

## 3. Deterministic Weighted Scoring Math

**Rule**: Never ask an LLM to do arithmetic or decide final hiring bands. `verifyAndAggregateNode` computes all aggregates in pure JavaScript:

### Competency Weights (Sum = 1.00)
| Canonical Competency Name | Weight | Formula per Competency |
| :--- | :---: | :--- |
| `Technical / Domain Knowledge` | `0.35` | `(clampedScore / 5.0) * 0.35 * 100` |
| `Problem-Solving & Reasoning` | `0.25` | `(clampedScore / 5.0) * 0.25 * 100` |
| `Role & JD Relevance` | `0.15` | `(clampedScore / 5.0) * 0.15 * 100` |
| `Depth & Specificity` | `0.15` | `(clampedScore / 5.0) * 0.15 * 100` |
| `Communication & Clarity` | `0.10` | `(clampedScore / 5.0) * 0.10 * 100` |

* Each score is clamped to `[1.0, 5.0]`.
* `overall_score` = sum of all 5 `weighted_points` (range `20.0` to `100.0`, rounded to 2 decimals).
* `overall_5` = `(overall_score / 20.0)` (range `1.0` to `5.0`).
* **Hiring Bands**:
  * $\ge 90$: `Exceptional`
  * $\ge 75$: `Strong Hire`
  * $\ge 60$: `Hire`
  * $\ge 45$: `Borderline`
  * $< 45$: `No Hire`
* **Recommendation**: $\ge 60 \rightarrow$ `Hire`, $< 60 \rightarrow$ `No Hire` (forced to `Insufficient` / `No Hire` if `validity.insufficient_content === true`).
* **Confidence Level (`computeConfidence`)**:
  * `low`: `insufficient_content` true, OR `< minAnswers`, OR `< minWords`, OR $\ge 2$ validity flags raised.
  * `medium`: exactly 1 validity flag raised, OR `< 4` answers, OR `< 150` candidate words.
  * `high`: 0 validity flags AND $\ge 4$ answers AND $\ge 150$ candidate words.

### Graceful Degradation of Parallel Branch 2
In `analyzeAnswersNode`, any unexpected LLM failure is caught and returns `{ perAnswerOutput: { per_answer: [] } }`. That way a transient error in the per-answer breakdown never discards a completed 5-competency rubric scorecard!

---

## 4. Proctoring Advisory & Composite Score Sync (`routes/interview_evaluator.js`)

1. **Non-Penalizing Proctoring Advisory**: Before invoking `runEvaluationGraph`, `loadProctoringAdvisory(interviewId)` reads `ProctoringSession.counters` and calculates risk score (`tab_switch*2 + window_blur*1 + face_missing*3 + multiple_faces*5 + speech_detected*4 + screen_unshared*10` → `Low < 15`, `Medium 15–29`, `High >= 30`). It attaches `{ severity, total_violation_score }` as `evaluation.proctoring_advisory` **without modifying competency scores**, keeping technical evaluation strictly content-based while surfacing integrity warnings to recruiters.
2. **Application Composite Score Sync**: When `storeResult()` upserts `InterviewScore`, it also updates the matching `Application` document:
   * `interview_score = evaluation.overall_score`
   * `composite_score = (resume_score * 0.4) + (interview_score * 0.6)` (if `resume_score` exists; otherwise `interview_score`).

---

## 5. Resume Parsing, Scoring & GridFS Bulk Pipeline

### Structured Resume Agents (`agents/resume/index.js`)
Why aren't Resume Parser & Resume Scorer full multi-node LangGraphs?
Because they are **single-step extraction/scoring transformations** with no branching or loops! Following the "don't over-engineer" principle, they are clean `@langchain/google-genai` + Zod structured runnables sharing `agents/llm.js`:
* **`parseResumeWithAgent(prompt)`** → validates against `ParsedResumeSchema` (contact info, social/coding links, skills, education, experience, projects, awards, publications, misc).
* **`scoreResumeWithAgent(parsedResume, jd, name)`** → validates against `ResumeScoreSchema` (`overallScore` 0–100 + `candidateData` + 6-item `evaluation[]`).

### Single vs. Bulk Employer Resume Flow

```mermaid
flowchart TD
    subgraph CandidateFlow["Single Candidate Upload (POST /resume/parse)"]
        C_PDF[Uploaded PDF via multer] --> C_Extract[pdf-parse + URL regex\nutils/pdf_utils.js]
        C_Extract --> C_Parse[parseResumeWithAgent\nZod ParsedResumeSchema]
        C_Parse --> C_DB[(Upsert Resume collection)]
        C_PDF -.->|finally| C_Clean[fs.unlink temp file]
    end

    subgraph EmployerFlow["Bulk Employer Upload (POST /employer/upload-resumes/:job_id)"]
        E_PDFs[Multiple PDFs via multer] --> GridFS[(MongoDB GridFSBucket)]
        GridFS --> Track[(Create EmployerUploads\nstatus: 'processing')]
        Track --> Resp[Return 200 immediately\nwith upload_id for polling]
        Track -.->|Async Background Loop| Worker[runBulkResumeProcessing]
        Worker --> W1[Download PDF from GridFS to os.tmpdir]
        W1 --> W2[pdf-parse -> parseResumeWithAgent]
        W2 --> W3[Match/Create Profile + Upsert Resume]
        W3 --> W4[scoreResumeAgainstJd -> Upsert Scorer + Application]
        W4 --> W5[Update processed_files / failed_files\nrm -rf tmpdir in finally]
    end
```

### Employer Polling & On-Demand Scoring Endpoints
* `GET /employer/upload-status/:upload_id` — Frontend polls this to render real-time progress in `UploadProgressTracker.tsx`.
* `GET /score/user/:user_id/:job_id` — Fetches the stored `Scorer` scorecard for `Applicants.tsx` and `JobDetail.tsx`.
* `POST /score/:user_email/:job_id` — Lets an employer trigger on-demand AI scoring for any applicant who hasn't been scored yet.
