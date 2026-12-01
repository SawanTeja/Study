# Module 07: Dual-Provider AI Extraction, Candidate Ranking & Quota Engine

Once deterministic filters strip away Senior, Non-Tech, and ineligible regional postings, the **AI Subsystem** (`src/ranking/rank_internships.py`, `gemini_manager.py`, `groq_limits.py`, `groq_tracker.py`, `reset_ranks.py`) performs two distinct LLM tasks:
1. **Stage 1 — Structured JD Extraction**: Converts raw webpage text (`<= 2800` chars) into a standardized **12-field JSON schema** using **Google Gemini** (`GeminiManager`) with automatic fallback to **Groq** (`GroqManager`).
2. **Stage 3 — Candidate Fit Ranking**: Evaluates the clean extracted JSON against `CANDIDATE_PROFILE` purely in Python + `AsyncGroq` (**0 browser overhead**), assigning `HIGH`, `MEDIUM`, `LOW`, or `IGNORE`.

---

## 1. Dual-Provider Extraction & Routing (`extract_job_details_with_llm`)

Three provider strategies are selectable via CLI `--extractor`, GUI dropdown, or `SCRAPER_EXTRACTOR` env var (`rank_internships.py:350-392`):

| Mode | Behavior | When to Use |
| :--- | :--- | :--- |
| **`auto`** (default) | Uses `GeminiManager` first (**0 Groq tokens spent**). Falls back to `GroqManager` only if all Gemini keys/models are unavailable or exhausted. | Normal daily runs—saves Groq's 200k TPD budget for Stage 3 ranking. |
| **`groq`** | Bypasses Gemini completely and calls `extract_job_details_with_groq()`. | When Gemini experiences 503 / high-demand spikes. |
| **`gemini`** | Strictly uses Gemini; returns `None` if exhausted (no Groq token spend). | Strict Groq token conservation. |

### 1.1 `GeminiManager` (`src/ranking/gemini_manager.py`)
- **Key Loading (`get_all_gemini_keys`, lines 25–49)**: Collects up to `100` keys from `GEMINI_API_KEY_1..100`, `GEMINI_API_KEYS` (comma-separated), and `GEMINI_API_KEY`.
- **Model Fallback Ring (`GEMINI_MODELS`, lines 53–56)**:
  1. Primary: `"gemini-3.5-flash-lite"` (500 RPD, 250k TPM)
  2. Secondary: `"gemini-3.1-flash-lite"` (500 RPD, 250k TPM)
- **Native JSON Mode (`lines 207-215`)**:
  ```python
  config = types.GenerateContentConfig(response_mime_type="application/json", temperature=0.0)
  res = await client.aio.models.generate_content(model=target_model, contents=prompt, config=config)
  ```
- **Error Discrimination (`lines 230-253`)**:
  - **429 / Quota / `resource_exhausted`**: Calls `mark_key_exhausted(key_num)`. Rotates to the next key; only calls `switch_to_next_model()` when `len(daily_exhausted_keys) >= len(clients)` (clearing `daily_exhausted_keys` for the fresh model).
  - **503 / Overloaded / High Demand**: Rotates key if multiple keys exist, or immediately switches to the fallback Gemini model if on the last/only key.

### 1.2 The 12-Field Structured JD Schema (`validate_job_json`)
Both Gemini and Groq enforce the exact 12 keys (`rank_internships.py:269-292`):
`job_name`, `company`, `location`, `salary`, `job_type`, `experience_required`, `skills_required`, `skills_preferred`, `about_job`, `responsibilities`, `requirements`, `nice_to_have`.

---

## 2. `GroqManager`: Circular Key Ring & TPM vs. TPD Discrimination

`GroqManager` (`src/ranking/rank_internships.py:45-189`) solves Groq Free Tier's two orthogonal bottlenecks on `qwen/qwen3.8-27b` (Primary) and `openai/gpt-oss-20b` (Fallback):
- **Rolling Per-Minute Limit (TPM / RPM)**: `8,000` tokens/minute rolling window per key (clears in ≤ 60 seconds).
- **Hard Daily Limit (TPD / RPD)**: `200,000` tokens/day & `1,000` requests/day per key (resets at `00:00 UTC`).

```mermaid
flowchart TD
    Call["groq_manager.chat_completion(messages)"] --> GetClient["get_client(): skip keys in daily_exhausted_keys"]
    GetClient --> Request["await client.chat.completions.create(model=active_model)"]
    Request -->|200 OK| Track["record_usage(key, total_tokens, model)\n-> groq_daily_usage.json"]
    Track --> Advance["current_idx = (current_idx + 1) % total_keys\nReturn response"]

    Request -->|RateLimitError 429| Classify{"Check Daily Keywords FIRST:\ntokens_per_day / tpd / rpd / daily?"}
    Classify -->|Yes (Daily TPD/RPD)| MarkExh["mark_key_exhausted(key)\nAdd key_num to daily_exhausted_keys"]
    MarkExh --> AllExh{"exhausted_count >= total_keys?"}
    AllExh -->|No| Rotate["rotate('daily-limit-rotate') + sleep(1s)"]
    AllExh -->|Yes & Primary| Switch["active_model = 'openai/gpt-oss-20b'\ndaily_exhausted_keys.clear()\n(+200k tokens/key!)"]
    AllExh -->|Yes & Fallback| Fail["Return None (All models exhausted)"]

    Classify -->|No (Rolling TPM/RPM)| RotateTPM["rotate('rate-limit')\nNEVER switch model!"]
    RotateTPM --> FullCycle{"Tried all active keys\nin this minute?"}
    FullCycle -->|Yes| Wait60["await asyncio.sleep(60)"]
    FullCycle -->|No| Wait1["await asyncio.sleep(1)"]

    Request -->|413 Request Too Large| Abort["Return None immediately (no retry)"]
```

### Critical Implementation Subtlety (`lines 135-137`)
Groq's daily TPD error messages **also** include `"please try again in XmYs"`. Therefore `GroqManager` checks `is_daily` keywords (`tokens_per_day`, `tpd`, `requests_per_day`, `rpd`, `daily`) **before** checking `is_per_minute`. This prevents a daily-exhausted key from triggering useless 60-second sleeps, and prevents a temporary 60-second TPM burst from prematurely burning the fallback model (`openai/gpt-oss-20b`).

---

## 3. Pipeline Modes & Priority Queueing (`rank_internships.py`)

`process_and_rank_jobs(mode)` exposes 3 execution modes:

| Mode | Function | Browser? | Description |
| :--- | :--- | :--- | :--- |
| **`"extract"`** (`--extract`) | `extract_structured_jds(auto_rank=False)` | Yes (Playwright) | Phase-1 pre-filter → fetch JD text → extract 12-field JSON → Phase-2 deep filter → save with `rank='UNKNOWN'` (`[JD Extracted]`). |
| **`"rank"`** (`--ai-rank`) | `rank_clean_jobs()` | **No (0 Browser)** | Loads `status='New'` jobs that already have `has_structured_jd(details)` → runs `evaluate_deep_jd_filter()` guard → calls `evaluate_job_with_llm()` → updates `rank` + `details['ai_evaluated'] = True`. |
| **`"full"`** (`--rank`) | `process_stream_pipeline()` | Conditional (`if need_extract > 0`) | Real-time stream per job: uses cached JSON if already extracted, otherwise fetches via Playwright + LLM, runs `evaluate_deep_jd_filter()` immediately, and AI-ranks survivors on the spot. |

### Priority Sorting & Scope Filtering
- **Tier 1 First**: Candidates with `"[Tier 1:" in reason` or `rank == "HIGH"` get `prio = 0`; Tier 2 gets `prio = 1`. `candidate_items.sort(key=lambda x: x[0])` ensures internships and junior roles always consume quota first.
- **`SCRAPER_TIER_MODE="tier1"` (`--tier1-only`)**: Skips Tier 2 entirely to conserve tokens.
- **Safety Cap & Audit Log**: `evaluate_job_with_llm()` truncates serialized job details to `4000` chars (`line 404`), assigns `HIGH` / `MEDIUM` / `LOW` / `IGNORE`, prefixes `reason` with `"[AI Verified] "`, sets `details["ai_evaluated"] = True`, and appends every prompt/response pair to `prompts.json` via `log_prompt_to_file()`.

---

## 4. Live Quota Inspector (`groq_limits.py`) & Atomic Tracker (`groq_tracker.py`)

### 4.1 `groq_tracker.py` — Persistent UTC Token Ledger
- Groq quotas reset at **00:00 UTC**, so `_get_utc_today_str()` keys usage by UTC date and prunes entries older than 7 days (`line 46`).
- Keys are stored by their last 16 characters (`api_key[-16:]`) inside `groq_daily_usage.json`.
- **Crash-Safe Atomic Writes (`_save_data`, lines 26–33)**: Writes to `groq_daily_usage.tmp` and calls `temp_file.replace(USAGE_FILE)` so a mid-write `Ctrl+C` never corrupts JSON.

### 4.2 `groq_limits.py` — Parallel 1-Token Header Probe
`check_all_groq_limits(model="qwen/qwen3.8-27b", max_workers=10)`:
1. Spawns `ThreadPoolExecutor(max_workers=min(len(keys), 10))`.
2. Each worker calls `Groq(api_key=key, timeout=6.0).chat.completions.with_raw_response.create(..., messages=[{"role": "user", "content": "ping"}], max_tokens=1)`.
3. Parses HTTP response headers (`x-ratelimit-remaining-tokens`, `x-ratelimit-remaining-requests`, `x-ratelimit-reset-tokens`, `x-ratelimit-reset-requests`).
4. Merges header-estimated consumption (`used_req * 900`) with `get_key_daily_usage(key)` via `max(header_used_tokens, local_used_tokens)`.
5. Evaluates health **strictly by token capacity** (`DAILY_TOKENS_PER_KEY = 200_000`, `TOKENS_PER_JOB = 1_800`, `MIN_TPM_BUFFER_JOB = 1_500`), classifying each key as `HEALTHY`, `TPM_LOW`, `TPM_BUSY`, `TPD_LOW`, `TPD_EXHAUSTED`, or `ERROR`, and computes remaining job capacity across both primary and fallback models.

---

## 5. Reset Utility (`src/ranking/reset_ranks.py`)
`reset_ranks()` executes:
```sql
UPDATE jobs SET rank='UNKNOWN', reason='Reset for re-evaluation' WHERE status != 'Applied'
```
Allowing re-evaluation after editing `CANDIDATE_PROFILE` or prompt instructions without losing track of already-applied jobs.

