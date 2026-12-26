# Module 03: LangChain Core, Google GenAI & Zod Structured Outputs

## 1. The Three Libraries Powering Every AI Call

All LLM reasoning in Emplo sits on a tiny, focused 3-package stack unified inside [agents/llm.js](../emplo-backend-main/emplo-backend-main/agents/llm.js):

1. **`@langchain/core` (`^1.5.7`)**: Provides provider-agnostic message primitives (`SystemMessage`, `HumanMessage`, `AIMessage`) and the `Runnable` interface (`invoke`, `pipe`, `withStructuredOutput`).
2. **`@langchain/google-genai` (`^2.3.12`)**: The official LangChain adapter (`ChatGoogleGenerativeAI`) connecting to Google Gemini (`gemini-2.5-flash` / `gemini-2.5-pro`).
3. **`zod` (`^3.25.76`)**: TypeScript-first schema declaration & runtime validation library.

---

## 2. How `.withStructuredOutput(zodSchema)` Works Under the Hood

Previously, Emplo sent raw text prompts saying *"Output ONLY valid JSON"*, stripped ` ```json ` markdown fences with regex, fixed trailing commas, ran `JSON.parse()`, and retried if Gemini added prose.

Now, `invokeStructured()` in `agents/llm.js` uses LangChain's native structured output pipeline:

```mermaid
flowchart LR
    ZodSchema[Zod Schema\ne.g. AnswerAnalysisSchema] -->|1. Convert to JSON Schema| Adapter[ChatGoogleGenerativeAI\nwithStructuredOutput]
    Messages[SystemMessage +\nHumanMessage] --> Adapter
    Adapter -->|2. Gemini Function / Schema-Constrained Decoding| Gemini[(Google Gemini 2.5 Flash)]
    Gemini -->|3. Raw Structured Object| Parser[Zod schema.parse\nRuntime Validation + Defaults]
    Parser -->|4. Guaranteed Valid JS Object| Node[LangGraph Node]
```

### Step-by-Step Internals
1. **Schema Conversion**: LangChain converts your Zod schema (including `.describe(...)` hints and `.enum([...])` constraints!) into an OpenAPI/JSON Schema specification understood by Gemini's API.
2. **Constrained Generation**: `@langchain/google-genai` instructs Gemini to return arguments matching that exact schema (via tool/function calling or structured JSON response schema) instead of freeform prose.
3. **Runtime Safety Parse**: `agents/llm.js` explicitly calls `schema.parse(result)` after `structured.invoke(messages)` — guaranteeing all required keys, enums, numeric bounds (`min(1).max(5)`), and `.default(...)` values are enforced before the data ever touches graph state or MongoDB!

### Example: Writing a Structured Output Call

```javascript
const { SystemMessage, HumanMessage } = require('@langchain/core/messages');
const { z } = require('zod');
const { invokeStructured } = require('./agents/llm');

const AnswerCheckSchema = z.object({
  signal: z.enum(['strong', 'vague', 'off_topic']),
  detected_gap: z.string().describe('Missing technical detail, or empty string'),
  key_takeaway: z.string().describe('1-sentence factual note under 25 words'),
});

const result = await invokeStructured({
  schema: AnswerCheckSchema,
  name: 'answer_check',
  model: 'gemini-2.5-flash',
  temperature: 0.1,
  maxOutputTokens: 300,
  messages: [
    new SystemMessage('You are an impartial technical interview assessor.'),
    new HumanMessage('Question: How does Redis handle eviction?\nCandidate: It uses RAM.'),
  ],
});
// Guaranteed shape: { signal: 'vague', detected_gap: 'Did not mention LRU/LFU policies', key_takeaway: '...' }
```

> **Pro Tip on `.describe()`**: Every `.describe('...')` string in your Zod schema is sent directly inside the JSON Schema to Gemini! Writing crisp descriptions inside Zod schemas acts as precision prompt engineering right at the field level.

---

## 3. Deep Walkthrough of `agents/llm.js`

Let's examine every piece of `agents/llm.js` and why it exists:

### A. Smart Context Budgeting (`trimText`)
LLMs degrade and slow down when given unbounded resumes or 100KB transcripts. Naive `.substring(0, maxChars)` cuts off the end (losing the latest interview turns or most recent experience). `trimText()` preserves **both the opening head and the latest tail**:

```javascript
const trimText = (text, maxChars, label = 'context') => {
  const normalized = (text || '').trim();
  if (normalized.length <= maxChars) return normalized;

  const marker = `\n\n[${label} shortened; beginning and latest context preserved.]\n\n`;
  const available = Math.max(0, maxChars - marker.length);
  const headLen = Math.floor(available / 2);
  const tailLen = available - headLen;
  return `${normalized.substring(0, headLen).trimEnd()}${marker}${normalized.substring(normalized.length - tailLen).trimStart()}`;
};
```

### B. Multi-Key Rotation + Exponential Retry (`withKeyFallbackAndRetry`)
In production, Gemini free/paid tiers can hit transient 429 rate limits or single-key quota exhaustion. `.env.example` supports comma-separated `GEMINI_API_KEYS=key1,key2,key3`:

```javascript
const withKeyFallbackAndRetry = async (runner, { maxAttemptsPerKey = 2, llmOverride = null } = {}) => {
  if (llmOverride) return runner(llmOverride); // Zero-API-key test injection hook!

  const keys = getApiKeys();
  let lastError = null;
  for (let keyIdx = 0; keyIdx < keys.length; keyIdx++) {
    const apiKey = keys[keyIdx];
    for (let attempt = 1; attempt <= maxAttemptsPerKey; attempt++) {
      try {
        return await runner(null, apiKey);
      } catch (err) {
        lastError = err;
        logger.warn(`LangChain Gemini call failed (key ${keyIdx + 1}/${keys.length}, attempt ${attempt}/${maxAttemptsPerKey}): ${err.message}`);
        if (attempt < maxAttemptsPerKey) {
          await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
        }
      }
    }
  }
  throw new Error(`Gemini invocation failed after retries: ${lastError?.message || 'Unknown error'}`);
};
```

Look how clean the retry budget is:
* 2 attempts per key with short 400ms linear backoff (keeps voice latency tolerable while surviving transient blips).
* Automatically fails over to the next key in `GEMINI_API_KEYS` if key 1 is exhausted or rate-limited.
* If `llmOverride` is passed (used in `tests/agents.test.js`), it bypasses API keys and retries completely for instant deterministic tests.

### C. Temperature & Token Strategy Across Emplo Agents

| Agent / Node | Model Default | Temperature | Max Output Tokens | Why These Exact Settings? |
| :--- | :--- | :---: | :---: | :--- |
| **`planInterviewNode`** | `gemini-2.5-flash` | `0.3` | `900` | Mild creativity for natural greetings & tailored topic angles |
| **`analyzeAnswerNode`** | `gemini-2.5-flash` | `0.1` | `300` | Near-deterministic signal classification & concise 1-line note |
| **`probeFollowupNode`** | `gemini-2.5-flash` | `0.35` | `350` | Conversational phrasing while keeping questions short (1–3 sentences) |
| **`askNextTopicNode`** | `gemini-2.5-flash` | `0.4` | `350` | Natural transitions & varied question phrasing across 11 core questions |
| **`scoreCompetenciesNode`** | `gemini-2.5-flash` | `0.0` | `2800` | Maximum determinism & fairness for candidate rubric scoring |
| **`analyzeAnswersNode`** | `gemini-2.5-flash` | `0.0` | `2500` | Deterministic per-answer accuracy/relevance/depth scores |
| **`parseResumeWithAgent`** | `gemini-2.5-flash` | `0.1` | `3500` | Accurate extraction of structured fields without inventing details |
| **`scoreResumeWithAgent`** | `gemini-2.5-flash` | `0.1` | `4096` | Full 6-category JSON scorecard with detailed sub-analyses |

---

## 4. Compatibility Layer (`utils/gemini_utils.js`)

For backward compatibility with any script or utility expecting the older `generateContentAsync` / `generateJsonTextAsync` interface, [utils/gemini_utils.js](../emplo-backend-main/emplo-backend-main/utils/gemini_utils.js) wraps `invokeText()` from `agents/llm.js` — meaning the entire backend now uses **one single Gemini SDK (`@langchain/google-genai`)** instead of maintaining two competing SDKs (`@google/genai` was removed from `package.json`).

---

## 5. How to Swap Models or Providers in 1 Place

Because every agent calls `invokeStructured()` / `invokeText()` in `agents/llm.js` using `SystemMessage` and `HumanMessage` from `@langchain/core`:
* **Swap Gemini model**: Just set `INTERVIEW_MODEL=gemini-2.5-flash`, `INTERVIEW_JUDGE_MODEL=gemini-2.5-pro`, or `RESUME_MODEL=gemini-2.5-pro` in `.env` — zero code changes!
* **Swap provider (e.g., OpenAI or Anthropic)**: Install `@langchain/openai` or `@langchain/anthropic`, swap `new ChatGoogleGenerativeAI(...)` in `createChatModel()` inside `agents/llm.js`, and **every single graph and agent works unchanged** because `withStructuredOutput()` and `SystemMessage`/`HumanMessage` are standardized by `@langchain/core`!
