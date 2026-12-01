# Module 06: Deterministic Zero-Token Filtering Engine

Every LLM call costs precious rate-limited quota (`200,000` tokens/day per Groq key) and browser time. `src/ranking/job_filter.py` (1,410 lines) eliminates 60–80% of irrelevant postings in milliseconds using **0 AI tokens** through two deterministic regex & Unicode normalization phases.

---

## 1. Two-Phase Filtering Architecture

| Phase | Entrypoints | Data Inspected | Purpose |
| :--- | :--- | :--- | :--- |
| **Phase 1: Pre-Filter** | `categorize_job_tier()`, `evaluate_deterministic_ignore()`, `apply_deterministic_filter_to_db()` | Job `title`, `location`, `about_job` (if present) | Sort `New` jobs into **Tier 1 (Early Career)**, **Tier 2 (General SWE)**, or **Tier 3 (IGNORE → NA)** before launching Playwright or LLMs. |
| **Phase 2: Deep JD Guard** | `evaluate_deep_jd_filter()`, `apply_deep_jd_filter_to_db()` | Extracted 12-field `details` JSON + raw `jd_text` | Catch disqualifiers hidden inside the job body (`experience >= 1 year`, US/CA/UK/Paris office, security clearances, trade duties) **before** Stage 3 AI ranking. |

```mermaid
flowchart LR
    Raw["New Job\n(title, location)"] --> Norm["normalize_text()\nUnicode NFKD + Strip Combining Marks"]
    Norm --> T3A{"1. Senior/Lead/Mid?\n2. Non-Tech?\n3. US / CA / UK / Paris?\n4. Career Hub?"}
    T3A -->|Yes| Tier3["Tier 3\nrank='IGNORE', status='NA'"]
    T3A -->|No| T1{"is_early_career()?\n(intern, junior, grad, SDE 1)"}
    T1 -->|Yes| Tier1["Tier 1 Priority\nrank='UNKNOWN', status='New'\nreason='[Tier 1: Early Career]'"]
    T1 -->|No| Tier2["Tier 2 General SWE\nrank='UNKNOWN', status='New'\nreason='[Tier 2: Tech / SWE Role]'"]

    Tier1 --> Stage1["Stage 1: Playwright + LLM Extract"]
    Tier2 --> Stage1
    Stage1 --> Deep{"Phase 2: evaluate_deep_jd_filter()\nExp >= 1yr? Clearance? Geo? Hard Non-Tech?"}
    Deep -->|Yes| DeepDrop["rank='IGNORE', status='NA'\nreason='[Deep JD Filter] ...'"]
    Deep -->|No| Stage3["Stage 3: AsyncGroq Candidate Fit Rank"]
```

---

## 2. Unicode Normalization (`normalize_text`, lines 32–38)

International ATS boards contain accented characters (`Québec`, `Montréal`, `Île-de-France`, `estagiário`, `secrétaire`, `caissière`) and separator noise (`Software_Engineer/Backend`). `normalize_text()` converts them cleanly:

```python
def normalize_text(text: str) -> str:
    if not text:
        return ""
    nfkd = unicodedata.normalize("NFKD", text)
    stripped = "".join(c for c in nfkd if unicodedata.category(c) != "Mn")
    return re.sub(r"[_/\\]+", " ", stripped).strip()
```
- **`NFKD` decomposition** splits `é` into `e` + `\u0301` (combining acute accent).
- Filtering out Unicode category `"Mn"` (*Mark, Nonspacing*) leaves pure ASCII base letters (`Quebec`, `Ile-de-France`, `estagiario`, `secretaire`) so regexes match both accented and unaccented spellings.

---

## 3. Phase 1 Rules: Seniority, Non-Tech, Career Hubs & Tiers

### 3.1 Seniority & Mid-Level Exclusion (`SENIOR_TITLE_REGEX`, lines 44–89)
Disqualifies any title matching:
- **Leadership / Senior**: `senior`, `sr.`, `lead`, `principal`, `staff`, `expert`, `chief`, `architect`, `director`, `vp`, `manager`, `consultant`, `supervisor`, `coordinator`.
- **International Mid-Level**: `pleno`/`plena` (Brazil/LATAM), `semi-senior`/`ssr` (Spanish LATAM), `medior` (Europe), `mid-level`, `experienced`.
- **Numerical Levels**: `sde ii`, `swe 2`, `engineer iii`, `level 3`, `l4`, `e5`.
- **Experience in Title**: `3+ years`, `2-5 yrs`.

### 3.2 Non-Tech Exclusion with Dual Safeguards (`is_non_tech`, lines 143–214, 499–517)
Matches 14 categories of non-software roles (Sales/BDR, HR/Recruiting, Marketing/PR, Finance/Buchhaltung, Legal, Medical/Nursing, Teaching, Helpdesk/IT Support, Admin/Clerk, Retail/Warehouse/French `caissier`/`magasinier`, Civil/Mechanical/Nuclear/Maritime/Geologist/Safety trades, Manufacturing/Assembly, Graphic/Fashion design, Supply Chain/Logistics).
- **Nuanced Safeguard Logic**:
  1. `HARD_NON_TECH_REGEX` (`caissier`, `mechanic`, `sewage`, `wastewater`, `sourcing buyer`, `quotation specialist`) **never** gets exempted even if a tech keyword appears.
  2. Otherwise, if `NON_TECH_REGEX` matches, `TECH_SAFEGUARD_REGEX` (`software`, `developer`, `full stack`, `devops`, `sdet`, `firmware`, etc.) overrides and **keeps** roles like `"Sales Software Engineer"` or `"Marketing Web Developer"`.

### 3.3 Career Hub Detection (`is_career_hub`, lines 220–232, 520–531)
Rejects generic landing pages (`"Duolingo Careers"`, `"Join Our Team"`, `"Current Openings"`), **unless** `TECH_ROLE_KEYWORDS` (`engineer`, `developer`, `intern`, `analyst`, etc.) appears in the title.

### 3.4 Early Career Tier 1 Identification (`EARLY_CAREER_REGEX`, lines 238–268)
Identifies high-priority roles across multiple languages:
- Internships: `intern`, `internship`, `stagiaire` (FR), `praktikant` (DE), `estagiario` (PT), `pasante` (ES), `co-op`, `apprentice`, `werkstudent`, `working student`.
- Entry-Level: `junior`, `jr.`, `entry-level`, `sde 1`, `swe i`, `l1`, `e1`, `new grad`, `campus hire`, `trainee`, `associate software engineer`.

> **Note on Tier 1 DB state**: `categorize_job_tier()` sets `tier=1, rank='UNKNOWN', status='New', reason='[Tier 1: Early Career] ...'` (the `rank` stays `'UNKNOWN'` until AI verifies it, while `[Tier 1:` in `reason` gives it Priority `0` in `rank_internships.py`!).

---

## 4. Multi-Region Geographic Filtering & Disambiguation

Geographic filtering must eliminate **USA, Canada, UK, and Paris**, while **never** false-firing on Indian or European tech hubs. `job_filter.py` achieves high precision using explicit override rules:

| Country / Region | Function | Covered Signals | False-Positive Disambiguation Guard |
| :--- | :--- | :--- | :--- |
| **United States** | `is_us_based()` (`593–654`) | `USA`, `US Remote`, 50 states, `SAFE_US_STATE_ABBRS` (47 codes), 70+ US tech cities | **`NON_US_REGEX` override** + omitting `"IN"` (India: `Bangalore, IN`), `"CA"` (Canada: `Toronto, CA`), `"DE"` (Germany: `Berlin, DE`) from `SAFE_US_STATE_ABBRS`. |
| **Canada** | `is_canada_based()` (`657–715`) | `Canada`, `CA Remote`, 14 provinces + 12 postal abbrs (`ON`, `QC`, `BC`...), 40+ cities, `Victoria, BC` | Skips if `NON_US_REGEX` matches (e.g. `London, UK`) without a Canadian city/country. |
| **United Kingdom** | `is_uk_based()` (`718–784`) | `UK`, `Great Britain`, `Scotland`, 40+ UK cities + `UK_SPECIAL_CITIES` | Guards `"London, ON/Ontario/Canada"`; guards `Cambridge`, `Reading`, `Bath`, `York` (`(?<!New\s)\bYork,\s*UK` vs `New York`, `Cambridge, MA`, verb `"reading"`). |
| **Paris / Île-de-France** | `is_paris_based()` (`787–822`) | `Paris`, `Île-de-France`, `La Défense`, 11 Paris business suburbs (`Boulogne-Billancourt`, `Saclay`, `Massy`, `Courbevoie`...) | Guards **`Paris, TX`** and **`Paris, Texas`**. |

Notice also how `is_us_based()`, `is_canada_based()`, `is_uk_based()`, and `is_paris_based()` limit body scanning to **`jd_text[:800]`** (the JD header)—avoiding false positives from global EEO statements or headquarters mentions in the company footer!

---

## 5. Phase 2 Deep JD Guard (`evaluate_deep_jd_filter`, lines 1175–1269)

Once Stage 1 extracts the 12-field JSON `details` (or raw `jd_text`), `evaluate_deep_jd_filter()` enforces 7 checks in strict priority order:

1. **Structured Experience Check (`is_experience_exceeded(details['experience_required'])`, lines 534–565)**:
   - Permits `None`, `0`, `0-1 years`, `fresher`, `student`, `intern`.
   - Rejects `1+ years`, `2+ yrs`, `1-2 years`, `at least 1 year`, `min 1 yr`, textual numbers (`one+ years`, `two years`), and `1 year`.
2. **Raw JD Experience Fallback (`lines 1195-1205`)**:
   - Runs **only** if `details['experience_required']` is missing/null.
   - Extracts a ±25-character context window around the regex match and ignores false matches against `EXPERIENCE_AGE_OR_HISTORY_REGEX` (`"18 years of age"`, `"40 years in business"`, `"2 years contract/program"`).
3. **Title & Extracted `job_name` Seniority (`lines 1208-1214`)**: Re-checks `is_senior_or_lead()` on `details["job_name"]` (often an ATS board's title is truncated as `"Software Engineer"` while the page `job_name` says `"Senior Software Engineer"`).
4. **Structured Location / JD Header Geo Checks (`lines 1217-1243`)**: Runs `is_us_based`, `is_canada_based`, `is_uk_based`, `is_paris_based` on `details["location"]` (normalized via `clean_location_input()` for strings, lists, or dicts) or `jd_text[:800]`.
5. **Title Non-Tech Check (`lines 1246-1248`)**.
6. **Structured Skills & Responsibilities Non-Tech Check (`lines 1251-1260`)**: Checks `HARD_NON_TECH_REGEX` against `skills_required + responsibilities` unless `TECH_SAFEGUARD_REGEX` is present.
7. **Security Clearance / Citizenship (`lines 1263-1267`)**: Rejects `"secret / top secret / ts/sci / polygraph clearance"` and `"must be a US / United States citizen"`.

---

## 6. Protecting AI Decisions & Location Backfill

- **Immutability of AI Decisions (`lines 1124, 1324`)**: Both `apply_deterministic_filter_to_db()` and `apply_deep_jd_filter_to_db()` explicitly skip rows whose `reason` starts with `"[AI Verified]"`, `"[AI-Evaluated]"`, or `"AI:"` so re-running deterministic filters never overwrites prior LLM rankings.
- **`sync_ats_locations_to_db()` (`lines 952-1015`)**: When `sync_locations=True`, checks if any `New` jobs lack `location` in `details`; if so, polls `PLATFORM_FETCHERS` across saved companies using `ThreadPoolExecutor(max_workers=25)` and backfills `details = {"location": ...}` before filtering.

