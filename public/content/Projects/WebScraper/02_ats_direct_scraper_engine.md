# Module 2: ATS Direct Scraper & Parser Engine

## 1. Overview and Rationale

The **ATS Direct Scraper Engine** ([`ats_scraper.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/scrapers/ats_scraper.py)) and its companion **ATS Parser** ([`ats_parser.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/scrapers/ats_parser.py)) constitute the primary high-velocity ingestion mechanism of the application.

### Why Direct ATS Scraping vs. Search Engine Scraping?
Traditional scrapers rely on search engine queries (e.g., Google or Bing search for `"site:boards.greenhouse.io intern"`). This approach suffers from critical limitations:
1. **Aggressive Bot Detection**: Search engines trigger Cloudflare or reCAPTCHA challenges after dozens of rapid queries.
2. **Artificial Truncation**: Search engines rarely display more than 100–200 search results per query, omitting thousands of active opportunities.
3. **Heavy Resource Footprint**: Running headless Chromium browsers uses 300–600 MB of RAM per instance and significant CPU cycles.

The Direct ATS Scraper completely bypasses search engines by querying company career board public REST and JSON endpoints directly. It queries 50+ companies in parallel across 13 distinct ATS architectures in seconds—**with zero browser overhead, zero CAPTCHAs, and zero rate limits.**

---

## 2. Ingestion Pipeline Architecture

```mermaid
flowchart TD
    DB[("SQLite: companies table\n(45+ seeded companies)")]
    Pool["ThreadPoolExecutor\n(15-25 concurrent worker threads)"]
    
    DB -->|Read saved companies| Pool
    
    subgraph Fetchers["Platform-Specific Fetchers (13 ATS Platforms)"]
        F1["fetch_greenhouse_jobs()"]
        F2["fetch_lever_jobs()"]
        F3["fetch_ashby_jobs()"]
        F4["fetch_smartrecruiters_jobs()"]
        F5["fetch_workday_jobs() (CXS API)"]
        F6["fetch_bamboohr_jobs()"]
        F7["fetch_breezy_jobs()"]
        F8["fetch_recruitee_jobs()"]
        F9["fetch_workable_jobs()"]
        F10["fetch_jobvite_jobs()"]
        F11["fetch_icims_jobs()"]
        F12["fetch_oraclecloud_jobs()"]
        F13["fetch_keka_jobs() (2-Stage API)"]
    end
    
    Pool --> Fetchers
    
    subgraph PostProcessing["In-Flight Processing"]
        TechFilter["Tech Keyword Filter\n(is_relevant_role)"]
        TierClassifier["0-Token Smart Tiering\n(categorize_job_tier)"]
        Deduplicator["In-Memory Set\n(known_urls + deleted_urls)"]
    end
    
    Fetchers --> TechFilter
    TechFilter --> Deduplicator
    Deduplicator --> TierClassifier
    TierClassifier -->|Atomic Batch INSERT| SQLiteWrite[("jobs_db.sqlite\njobs table")]
```

---

## 3. The 13 ATS Platforms & Endpoint Specifications

### 1. Greenhouse (`greenhouse`)
- **Public API**: `GET https://boards-api.greenhouse.io/v1/boards/{identifier}/jobs`
- **Payload Schema**:
  ```json
  {
    "jobs": [
      {
        "id": 54321,
        "title": "Software Engineer Intern",
        "absolute_url": "https://boards.greenhouse.io/stripe/jobs/54321",
        "location": { "name": "San Francisco, CA" }
      }
    ]
  }
  ```
- **Fallback**: HTML regex parser against `https://boards.greenhouse.io/{identifier}` if the JSON API is restricted.

---

### 2. Lever (`lever`)
- **Public API**: `GET https://api.lever.co/v0/postings/{identifier}`
- **Payload Schema**: Returns a JSON array of posting objects:
  ```json
  [
    {
      "id": "abc-123",
      "text": "Backend Engineer",
      "hostedUrl": "https://jobs.lever.co/spotify/abc-123",
      "categories": { "location": "Stockholm, Sweden" }
    }
  ]
  ```

---

### 3. Ashby (`ashby`)
- **Public API**: `GET https://api.ashbyhq.com/posting-api/job-board/{identifier}`
- **Payload Schema**:
  ```json
  {
    "jobs": [
      {
        "id": "uuid-here",
        "title": "Systems Engineer",
        "jobUrl": "https://jobs.ashbyhq.com/vercel/uuid-here",
        "location": "Remote - Worldwide"
      }
    ]
  }
  ```

---

### 4. SmartRecruiters (`smartrecruiters`)
- **Public API**: `GET https://api.smartrecruiters.com/v1/companies/{identifier}/postings`
- **Payload Schema**:
  ```json
  {
    "content": [
      {
        "id": "7439999",
        "name": "Software Developer Intern",
        "location": { "city": "Berlin" }
      }
    ]
  }
  ```

---

### 5. Workday CXS JSON API (`workday`)
- **Identifier Format**: Encodes triple components: `tenant|server|site` (e.g. `walmart|wd5|walmart_careers`).
- **Endpoint**: `POST https://{tenant}.{server}.myworkdayjobs.com/wday/cxs/{tenant}/{site}/jobs`
- **Request Headers**: `Content-Type: application/json`, `Accept: application/json`
- **Request Body**:
  ```json
  {
    "appliedFacets": {},
    "limit": 20,
    "offset": 0,
    "searchText": ""
  }
  ```
- **Response**: `data["jobPostings"]` contains `title`, `externalPath`, and `locationsText`. Constructing the destination URL: `https://{tenant}.{server}.myworkdayjobs.com/en-US/{site}{externalPath}`.

---

### 6. BambooHR (`bamboohr`)
- **Endpoint**: `GET https://{identifier}.bamboohr.com/careers/list`
- **Headers**: `Accept: application/json`
- **Response Format**: `{"result": [{"id": 101, "jobOpeningName": "Junior Python Developer"}]}`

---

### 7. Breezy HR (`breezy`)
- **Endpoint**: `GET https://{identifier}.breezy.hr/json`
- **Response**: Array of job objects with `id`, `name`, and nested `location` dict. Target URL: `https://{identifier}.breezy.hr/p/{id}`.

---

### 8. Recruitee (`recruitee`)
- **Endpoint**: `GET https://{identifier}.recruitee.com/api/offers/`
- **Response**: `data["offers"]` array with `title`, `careers_url`, and `location`.

---

### 9. Workable (`workable`)
- **Endpoint**: `POST https://apply.workable.com/api/v3/accounts/{identifier}/jobs`
- **Payload**: `{}`
- **Response**: `data["results"]` containing `title`, `shortcode`, `city`, and `country`. Direct URL: `https://apply.workable.com/{identifier}/j/{shortcode}/`.

---

### 10. Jobvite (`jobvite`)
- **Endpoint**: `GET https://jobs.jobvite.com/{identifier}`
- **Parser**: Regular expression pattern extracting job URLs and clean titles:
  ```python
  re.findall(r'href=[\"\'](/[^/]+/job/([a-zA-Z0-9]+))[\"\'][^>]*>([^<]+)</a>', html)
  ```

---

### 11. iCIMS (`icims`)
- **Endpoint**: `GET https://{identifier}.icims.com/jobs/search?pr=0&in_iframe=1`
- **Parser**: Regex parsing of the iframe search results DOM:
  ```python
  re.findall(r'href=[\"\'](https?://[^\s\"\']+/jobs/(\d+)/[^\s\"\']+)[\"\'][^>]*title=[\"\']([^\"]+)[\"\']', html)
  ```

---

### 12. Oracle Cloud HCM (`oraclecloud`)
- **Identifier Format**: `tenant|region|site`
- **Endpoint**: `GET https://{tenant}.fa.{region}.oraclecloud.com/hcmRestApi/resources/latest/recruitingCEJobRequisitions?onlyData=true&expand=requisitionList.secondaryLocations&finder=findReqs;siteNumber={site}`
- **Response**: `requisitionList` array containing `Id`, `Title`, and `PrimaryLocation`.

---

### 13. Keka Hire (`keka`)
- **Architecture**: Two-step asynchronous embedding API:
  1. Fetch `https://{identifier}.keka.com/careers` and extract embedding GUID via regex:
     ```python
     guids = re.findall(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', html)
     ```
  2. Query live active jobs endpoint using extracted GUID:
     `GET https://{identifier}.keka.com/careers/api/embedjobs/default/active/{guid}`
  3. Extract list of jobs with ID, Title, and city locations.

---

## 4. ATS Parser & Zero-Download Redirect Resolution

In [`ats_parser.py`](file:///home/sawan/Tejashvi/web-scraper-job-search/src/scrapers/ats_parser.py), URLs discovered via web scraping or manual input are resolved into structured company records.

### Fast HTTP Redirect Unwrapping without Body Download
When jobs are scraped from Google Search, they frequently appear as redirects (e.g., `google.com/url?q=...` or encrypted `google.com/goto?...`). Downloading the entire target web page to inspect the final URL wastes network bandwidth and introduces latency.

The system implements a custom `urllib.request.HTTPRedirectHandler`:

```python
class _NoFollowRedirect(urllib.request.HTTPRedirectHandler):
    """Captures the Location header on redirect without downloading the destination body."""
    def __init__(self):
        super().__init__()
        self.location = None

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        self.location = newurl
        return None  # Halts automatic redirect following!
```

By intercepting HTTP 301/302 responses and returning `None`, the connection is closed immediately upon receiving the `Location` header, resolving URLs in **under 50 milliseconds**.

---

## 5. Multi-Threaded Concurrency Pattern

The scraper utilizes Python's `concurrent.futures.ThreadPoolExecutor`:

```python
with ThreadPoolExecutor(max_workers=max_workers) as executor:
    # Submit all companies to the pool
    future_to_company = {
        executor.submit(scrape_company_ats, comp, filter_tech): comp
        for comp in companies
    }

    # Consume results as they complete (asynchronous completion order)
    for future in as_completed(future_to_company):
        comp = future_to_company[future]
        comp_name = comp.get("name")
        platform = comp.get("ats_platform")
        
        try:
            _, jobs = future.result()
        except Exception as e:
            continue

        # In-memory deduplication & batch writing to SQLite
        for job in jobs:
            url = job.get("url", "").strip()
            if not url or url in known_urls:
                continue
            known_urls.add(url)
            # Insert into database...
```

### Why `as_completed()`?
Rather than waiting for slow APIs (like a heavily loaded Workday server) to finish before processing other companies, `as_completed()` yields futures the instant their network socket closes. Fast APIs (Greenhouse, Lever) complete in ~200ms and are committed to SQLite immediately while slower requests continue in the background.
