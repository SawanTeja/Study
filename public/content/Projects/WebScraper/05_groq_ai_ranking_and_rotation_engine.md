# Module 5: Groq AI Ranking, Multi-Key Rotation & Rate Limit Engine

## 1. Overview & Hardware Acceleration

The **Groq AI Ranking Subsystem** ([`rank_internships.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/ranking/rank_internships.py), [`groq_limits.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/ranking/groq_limits.py), and [`groq_tracker.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/ranking/groq_tracker.py)) powers the structured extraction and semantic evaluation of job postings against the candidate's engineering profile.

### Why Groq LPU (Language Processing Unit)?
Unlike conventional GPU clusters (NVIDIA H100/A100) that rely on high-bandwidth memory (HBM) and dynamic batching, Groq's Tensor Streaming Processor (LPU) architecture executes sequential tensor operations deterministically in SRAM.
- **Inference Speed**: 500 to 1,000+ tokens per second.
- **Latency**: End-to-end evaluation completes in **300 to 600 milliseconds** per job description (compared to 5–15 seconds with local Ollama or OpenAI GPT-4).
- **Cost**: High-tier open models (`qwen/qwen3.8-27b` and `openai/gpt-oss-20b`) available on generous free tiers.

---

## 2. Multi-Key Circular Ring Rotation Architecture

To overcome per-key free-tier rate limits, the system implements a circular rotation manager (`GroqManager`) that pools arbitrary numbers of Groq API keys:

```mermaid
flowchart TD
    subgraph EnvConfig[".env Configuration"]
        K1["GROQ_API_KEY_1"]
        K2["GROQ_API_KEY_2"]
        K3["GROQ_API_KEY_3"]
        KN["GROQ_API_KEY_N..."]
    end

    subgraph Ring["GroqManager Circular Ring"]
        Pointer["Current Index Pointer (i)"]
        ActiveModel["Active Model: qwen/qwen3.8-27b"]
    end

    EnvConfig --> Ring

    subgraph Dispatch["Request Dispatching"]
        Req["Inference Request"] --> Call["client[i].chat.completions.create()"]
        Call -->|Success: Advance i = (i+1)%N| Next["Next Key in Ring"]
        Call -->|HTTP 429: RateLimitError| ErrorClassifier{"Error Type Classifier"}
    end

    Ring --> Dispatch

    ErrorClassifier -->|Rolling TPM Cooldown| RotateKey["Rotate to (i+1)%N\nPause 60s if all keys in cooldown\n(DO NOT SWITCH MODEL)"]
    ErrorClassifier -->|Daily TPD Exhausted| MarkExhausted["Add Key to daily_exhausted_keys\nMark in groq_daily_usage.json"]

    MarkExhausted --> CheckAll{"Are ALL N Keys Exhausted?"}
    CheckAll -->|No| RotateUnexhausted["Rotate to next key with daily quota"]
    CheckAll -->|Yes| Fallback["Switch Active Model to Fallback:\nopenai/gpt-oss-20b\n(Fresh 200,000 daily tokens per key!)"]
```

---

## 3. Dissecting Rate Limits: TPM vs. TPD Discrimination

A critical engineering failure in naive multi-key rotation systems is treating all HTTP 429 errors identically. In Groq's API, two completely different rate limit regimes produce HTTP 429 errors:

| Metric | Full Name | Reset Period | Error Signature | System Reaction |
| :--- | :--- | :--- | :--- | :--- |
| **TPM** | Tokens Per Minute | Rolling 60 seconds (Sliding Window) | `"tokens per minute"`, `"tpm"`, `"please try again in Xs"` | **Rotate to next key**. Pause 60s if all keys are busy. **Never switch models!** |
| **TPD** | Tokens Per Day | Daily at 00:00 UTC | `"tokens_per_day"`, `"tpd"`, `"requests_per_day"` | **Mark key exhausted**. Only switch model when **all keys** hit TPD. |

### Code Implementation in `rank_internships.py`:
```python
except groq.RateLimitError as e:
    err_str = str(e).lower()
    
    # 1. Distinguish between rolling per-minute limits and genuine DAILY limits
    is_daily = any(x in err_str for x in ["tokens_per_day", "tokens per day", "tpd", "requests_per_day", "daily"])
    is_per_minute = not is_daily and (any(x in err_str for x in ["tokens per minute", "tpm", "rpm"]) or "please try again in" in err_str)

    if is_daily:
        self.daily_exhausted_keys.add(key_num)
        mark_key_exhausted(current_key, self.active_model)
        
        # STRICT RULE: ONLY switch to fallback when ALL keys hit daily rate limit
        if len(self.daily_exhausted_keys) >= self.total_keys:
            if self.active_model == self.primary_model:
                self.active_model = self.fallback_model
                self.daily_exhausted_keys.clear() # Reset set for fallback model
                print("🔄 Switched to Fallback Model: openai/gpt-oss-20b")
```

---

## 4. The 3-Stage Pipeline Implementation

```mermaid
sequenceDiagram
    autonumber
    participant DB as SQLite DB
    participant S1 as Stage 1 (Extract JD)
    participant PW as Playwright Browser
    participant Guard as Deep JD Guard (0 Tokens)
    participant S3 as Stage 3 (AI Fit Rank)
    participant Groq as Groq LPU API

    DB->>S1: Query Jobs with status='New' & details IS NULL
    S1->>PW: Fetch Job URL HTML (DOM + Child Iframes)
    PW-->>S1: Clean Raw Text (up to 2,800 chars)
    S1->>Guard: Pre-Extraction Guard (Raw Text)
    
    alt Disqualified by Raw Text
        Guard-->>DB: UPDATE rank='IGNORE', status='NA'
    else Passes Raw Text
        S1->>Groq: Prompt: Extract Structured JSON Schema
        Groq-->>S1: Valid JSON Object
        S1->>Guard: Post-Extraction Guard (JSON Details)
        alt Disqualified by Experience / Clearance
            Guard-->>DB: UPDATE rank='IGNORE', status='NA', details=JSON
        else Clean Candidate Job
            S1->>DB: Save Structured details JSON
            Note over S3: Stage 3: Pure AsyncGroq (0 Browser Overhead)
            S3->>Groq: Prompt: Score Candidate Resume Fit
            Groq-->>S3: RANK: HIGH|MED|LOW + REASON
            S3->>DB: UPDATE rank, reason, status='New'
        end
    end
```

### 4.1. Stage 1: Extraction Schema
The system requires an exact JSON schema:
```json
{
  "job_name": "Distributed Systems Intern",
  "company": "Databricks",
  "location": "Amsterdam, Netherlands",
  "salary": null,
  "job_type": "Internship",
  "experience_required": "0-1 years",
  "skills_required": ["Python", "Backend Engineering", "Linux"],
  "skills_preferred": ["FastAPI", "Docker", "PostgreSQL"],
  "about_job": "...",
  "responsibilities": ["..."],
  "requirements": ["..."],
  "nice_to_have": ["..."]
}
```

### 4.2. Stage 3: Candidate Scoring Prompt
The candidate evaluation prompt matches the candidate's exact background (from [`rank_internships.py#L204-L233`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/ranking/rank_internships.py#L204-L233)):
- **Integrated M.Sc. Mathematics and Computing**.
- **Core Skills**: Python, JavaScript, TypeScript, Node.js, React, SQL, REST APIs.
- **Scoring Hierarchy**:
  - `HIGH`: Software Engineering, Systems Programming, Backend, Node.js, Python, Mobile.
  - `MEDIUM`: General Web, DevOps, Platform, AI/ML engineering.
  - `LOW`: Data Analyst, IT / Cloud operations.
  - `IGNORE`: Disqualified by experience (>= 1 yr), non-software, or ineligible geography.

---

## 5. Live Quota Inspection & Local Persistence

### 5.1. Parallel 1-Token Health Probing ([`groq_limits.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/ranking/groq_limits.py))
Running `python main.py --limits` dispatches concurrent 1-token health queries across all keys using `client.chat.completions.with_raw_response.create()` with `ThreadPoolExecutor`:
- Extracts real-time rate limit headers returned by Groq:
  - `x-ratelimit-remaining-tokens`: Live rolling minute token buffer (0 to 8,000 TPM).
  - `x-ratelimit-remaining-requests`: Daily remaining requests (0 to 1,000 RPD).
  - `x-ratelimit-reset-tokens`: Seconds until sliding window resets.

### 5.2. Atomic File Persistence ([`groq_tracker.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/ranking/groq_tracker.py))
To prevent race conditions when multiple worker processes record token usage simultaneously, `groq_tracker.py` writes to a temporary file before performing an atomic filesystem rename:
```python
temp_file = USAGE_FILE.with_suffix(".tmp")
with open(temp_file, "w", encoding="utf-8") as f:
    json.dump(data, f, indent=2)
temp_file.replace(USAGE_FILE) # Atomic POSIX rename
```
Quotas automatically reset at **00:00 UTC** daily.
