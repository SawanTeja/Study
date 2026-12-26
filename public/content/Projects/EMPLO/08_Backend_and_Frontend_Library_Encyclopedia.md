# Module 08: Complete Backend & Frontend Library Encyclopedia

This reference documents **every library** installed across both `emplo-backend-main/package.json` and `emplo-frontend-main/package.json`: what it is, how it works internally, why Emplo uses it, and concrete usage examples from the codebase.

---

## Part A: Backend Libraries (`emplo-backend-main/package.json`)

### 1. AI & Agentic Orchestration

#### `@langchain/langgraph` (`^1.8.2`)
* **What it is**: Stateful graph orchestration framework for AI agents.
* **How it works**: Runs a Pregel-inspired superstep loop over typed state channels (`Annotation.Root`), executing node functions concurrently per superstep, merging outputs via channel reducers, routing via static/conditional edges, and snapshotting state via checkpointers (`MemorySaver`).
* **Why Emplo uses it**: Enforces interview guardrails, follow-up limits, topic memory, and parallel rubric/answer evaluation deterministically in code instead of brittle mega-prompts.
* **Used in**: `agents/interview/{state,nodes,graph}.js`, `agents/evaluator/{state,nodes,graph}.js`.

#### `@langchain/core` (`^1.5.7`)
* **What it is**: Base abstractions for LangChain/LangGraph (`SystemMessage`, `HumanMessage`, `AIMessage`, `Runnable`).
* **How it works**: Normalizes chat messages, structured output wrappers, and runnable pipelines so model providers are interchangeable.
* **Why Emplo uses it**: Decouples all Emplo agent prompts and nodes from vendor-specific SDK payload formats.
* **Used in**: `agents/interview/nodes.js`, `agents/evaluator/nodes.js`, `agents/resume/index.js`, `utils/gemini_utils.js`.

#### `@langchain/google-genai` (`^2.3.12`)
* **What it is**: Official LangChain chat model integration (`ChatGoogleGenerativeAI`) for Google Gemini.
* **How it works**: Translates LangChain messages & Zod schemas (via `.withStructuredOutput()`) into Gemini REST API calls with schema-constrained output decoding.
* **Why Emplo uses it**: Powers fast `gemini-2.5-flash` live turns and temperature-0 evaluation with guaranteed structured JSON outputs and API-key rotation (`agents/llm.js`).

---

### 2. Core Web Server, Validation & Security

#### `express` (`^4.19.0`)
* **What it is**: Minimalist Node.js HTTP web framework.
* **How it works**: Chains middleware functions `(req, res, next)` and mounts modular `express.Router()` instances onto URL prefixes (`/interview`, `/audio`, `/employer`).
* **Why Emplo uses it**: Low latency overhead, clean router modularity, trivial integration with `multer`, `helmet`, `cors`, and async handlers.

#### `zod` (`^3.25.76` backend / `^3.23.8` frontend)
* **What it is**: Schema declaration and runtime validation library.
* **How it works**: Builds composable AST validators (`z.object`, `z.enum`, `z.array`, `.min()`, `.default()`); `.parse()` throws structured `ZodError` objects on mismatch or returns clean typed values.
* **Why Emplo uses it**: Powers **both** HTTP request boundary validation (`models/validators.js`) **and** every LangChain `.withStructuredOutput(schema)` LLM contract!
* **Example**:
  ```javascript
  const AskRequestSchema = z.object({
    interview_id: z.string(),
    user_response: z.string().min(1),
    violations: z.array(ViolationSchema).optional(),
  });
  const parsed = AskRequestSchema.parse(req.body);
  ```

#### `helmet` (`^7.1.0`)
* **What it is**: Express security header middleware collection.
* **How it works**: Automatically sets 15+ HTTP response headers (`Content-Security-Policy`, `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `X-Frame-Options`, removes `X-Powered-By`).
* **Why Emplo uses it**: One-line defense against XSS, clickjacking, MIME sniffing, and downgrade attacks in `server.js`.

#### `cors` (`^2.8.5`)
* **What it is**: Cross-Origin Resource Sharing middleware.
* **How it works**: Handles browser `OPTIONS` preflight requests and emits `Access-Control-Allow-Origin` and `Access-Control-Allow-Credentials: true` headers only for origins listed in `config.corsOrigins`.
* **Why Emplo uses it**: Lets the Vite/Vercel frontend call the Express API securely with `Authorization: Bearer` headers without exposing endpoints to wildcard `*` origins.

#### `jsonwebtoken` (`^9.0.2`) & `jwks-rsa` (`^3.1.0`) & `@clerk/clerk-sdk-node` (`^5.0.0`)
* **What they are**: JWT cryptographic verification (`jsonwebtoken`), remote JWKS public key fetcher with LRU caching (`jwks-rsa`), and Clerk server SDK.
* **How they work**: `jwks-rsa` fetches Clerk's RSA public keys by header `kid` and caches them in memory; `jwt.verify(token, getKey, { algorithms: ['RS256'] })` verifies the RSA signature and `exp` timestamp locally in <1ms.
* **Why Emplo uses them**: Stateless, zero-secret authentication (`middlewares/auth.js`) with zero per-request auth DB overhead.

---

### 3. Database, Storage, Files, Audio & Ops

#### `mongoose` (`^8.4.0`)
* **What it is**: MongoDB Object Data Modeling (ODM) library built over the official MongoDB Node driver.
* **How it works**: Compiles Schemas into Models with type casting, validation, timestamps, `.lean()` plain-object reads (skipping heavy hydration for read-heavy routes), atomic operators (`findOneAndUpdate`, `$push`, `$inc`, `$slice`), and native `mongoose.mongo.GridFSBucket` streaming for PDFs.
* **Why Emplo uses it**: Clean schema invariants across all 10 collections (`models/index.js`) plus flexible `Mixed` fields for `agent_state` and `question_weights`.

#### `axios` (`^1.7.0` backend / `^1.9.0` frontend)
* **What it is**: Promise-based HTTP client for Node.js and browsers.
* **How it works**: Uses Node `http`/`https` adapters on server and `XMLHttpRequest` in browser; auto-parses JSON, rejects on 4xx/5xx, supports `responseType: 'arraybuffer' | 'blob'` and `onUploadProgress`.
* **Why Emplo uses it**: Calls Deepgram STT/TTS REST APIs cleanly on the backend (`routes/audio/{stt,tts}.js`) and powers `getAuthClient(token)` on the frontend (`src/api/client.ts`).

#### `@deepgram/sdk` (`^3.0.0`) (paired with Deepgram REST API via `axios`)
* **What it is**: Deepgram voice AI platform (Nova-3 STT & Aura-2 TTS).
* **How it works**: Neural acoustic/language models transcribe WebM/Opus audio with `smart_format=true&punctuate=true` in sub-second latency, and synthesize natural 48kbps MP3 voice audio from text.
* **Why Emplo uses it**: Low latency and high accuracy on technical jargon & diverse accents.

#### `@aws-sdk/client-s3` (`^3.0.0`)
* **What it is**: Modular AWS SDK v3 S3 client (compatible with Backblaze B2 via `S3_ENDPOINT_URL`).
* **How it works**: Signs SigV4 requests and presigned URLs for `CreateMultipartUpload`, `UploadPart`, `CompleteMultipartUpload`, `AbortMultipartUpload`, and `GetObject`.
* **Why Emplo uses it**: Enables direct browser-to-B2 video streaming so multi-hundred-MB recordings never touch the Express server's RAM.

#### `multer` (`^1.4.5-lts.1`)
* **What it is**: Express `multipart/form-data` file upload middleware.
* **How it works**: Streams binary uploads to temp disk storage (`uploads/`) and populates `req.file` / `req.files` with path, originalname, mimetype, and size.
* **Why Emplo uses it**: Handles audio chunks in `routes/audio/stt.js` (10MB cap), single PDFs in `routes/resume_parser.js`, and bulk PDFs in `routes/employer_uploads.js`.

#### `pdf-parse` (`^1.1.1`)
* **What it is**: Pure-JS PDF text extractor built on PDF.js.
* **How it works**: Parses PDF object streams from a `Buffer` and extracts readable plain text (`data.text`).
* **Why Emplo uses it**: Turns uploaded candidate & employer PDF resumes into text for `parseResumeWithAgent()` (`utils/pdf_utils.js`).

#### `winston` (`^3.13.0`)
* **What it is**: Production structured logging library.
* **How it works**: Pipes log events (`info`, `warn`, `error`) through composable formats (`timestamp`, `errors({ stack: true })`, custom `printf`) to transports (`Console`).
* **Why Emplo uses it**: Consistent timestamped request latency logs and stack traces (`utils/logger.js`).

#### `dotenv` (`^16.4.5`) & `nodemon` (`^3.1.0` dev)
* **`dotenv`**: Loads `.env` key-value pairs into `process.env` at boot (`config/index.js`).
* **`nodemon`**: Watches backend `.js` files and auto-restarts `server.js` during local development (`npm run dev`).

---

## Part B: Frontend Libraries (`emplo-frontend-main/package.json`)

### 1. Core Framework, Build & Routing

| Library | What It Is & How It Works | Why & Where Used in Emplo |
| :--- | :--- | :--- |
| **`react` & `react-dom` (`^18.3.1`)** | Component UI engine with Fiber reconciler, automatic async batching, and concurrent rendering (`createRoot`). | Entire SPA UI; automatic batching keeps rapid interview state + proctoring updates smooth. |
| **`vite` (`^5.4.18`) + `@vitejs/plugin-react-swc` (`^3.5.0`)** | Native-ESM dev server + Rollup prod bundler; uses Go `esbuild` for dep pre-bundling and Rust **SWC** for instant TSX transforms & Fast Refresh. | Sub-second dev boot and instant HMR while iterating on `AIInterview.tsx` & employer dashboards. |
| **`typescript` (`^5.5.3`)** | Static structural type checker compiled away before runtime. | Catches API contract mismatches across `src/types/{interview,employer,proctoring}.ts`. |
| **`react-router-dom` (`^6.26.2`)** | Declarative SPA client router (`BrowserRouter`, `Routes`, `Route`, `useParams`, `useNavigate`, `useLocation`). | Maps all public, candidate, interview (`/ai-interview/:id`), and employer routes in `src/App.tsx`. |

### 2. Auth, Server State & Forms

| Library | What It Is & How It Works | Why & Where Used in Emplo |
| :--- | :--- | :--- |
| **`@clerk/clerk-react` (`^5.59.5`)** | React auth provider & hooks (`ClerkProvider`, `useAuth`, `useUser`, `<SignIn />`, `<SignUp />`). Keeps JWTs in memory with silent refresh. | Powers `ProtectedRoute.tsx` and `useAuthAdapter.ts` (45s refresh + `getFreshToken()`). |
| **`@tanstack/react-query` (`^5.56.2`)** | Async server-state manager implementing `stale-while-revalidate` caching, request deduplication, and background refetching. | Initialized at app root (`QueryClientProvider` in `App.tsx`) for reactive employer/candidate data fetching. |
| **`react-hook-form` (`^7.53.0`) + `@hookform/resolvers` (`^3.9.0`)** | Uncontrolled ref-based form state manager bridging directly to Zod schemas via `zodResolver`. | Zero-lag typing in multi-field forms (`CreateJob.tsx`, `ProfileForm.tsx`, `EmployerQuestionnaire.tsx`). |

### 3. On-Device ML Proctoring & Browser APIs

#### `@mediapipe/tasks-vision` (`^0.10.35`)
* **What it is**: Google's client-side computer vision SDK running TFLite neural networks in **WebAssembly (WASM)** + optional WebGL acceleration.
* **How it works**: `FilesetResolver.forVisionTasks()` loads the WASM binary once; `FaceDetector.createFromOptions()` loads the ~230KB `blaze_face_short_range.tflite` model and executes `detectForVideo(videoEl, performance.now())` synchronously at 1 FPS.
* **Why Emplo uses it**: Detects `no_face` and `multiple_faces` privately on-device (`src/hooks/proctoring/useFaceDetection.ts`) with zero server GPU cost and zero image transmission.

### 4. Styling, Headless UI, Charts & Motion

| Library | What It Is & How It Works | Why & Where Used in Emplo |
| :--- | :--- | :--- |
| **`tailwindcss` (`^3.4.11`), `postcss`, `autoprefixer`, `tailwindcss-animate`, `@tailwindcss/typography`** | Build-time utility CSS generator that scans TSX files and emits one tiny purged static CSS bundle. | Entire visual design system (`tailwind.config.ts`) with zero runtime CSS-in-JS overhead. |
| **`@radix-ui/react-*` (27 primitives)** | Unstyled, WAI-ARIA compliant accessible UI primitives (Dialog, Select, Tabs, ScrollArea, Progress, Toast, Tooltip, DropdownMenu, etc.). | Foundation of every `src/components/ui/*` shadcn component (`TranscriptPanel` ScrollArea, modals, progress bars). |
| **`clsx` (`^2.1.1`) + `tailwind-merge` (`^2.5.2`) + `class-variance-authority` (`^0.7.1`)** | Conditional class joining (`clsx`), conflict-resolving Tailwind merger (`tailwind-merge`), and typed variant builder (`cva`). | Powers `cn()` in `src/lib/utils.ts` and every shadcn button/badge variant cleanly. |
| **`lucide-react` (`^0.462.0`)** | Tree-shakeable crisp SVG icon library. | All UI icons (`Mic`, `Video`, `Target`, `Brain`, `Briefcase`, `AlertCircle`, etc.). |
| **`sonner` (`^1.5.0`)** | Lightweight stacked toast notification manager. | Resume parsing errors and status feedback (`src/api/resume.ts`, `App.tsx`). |
| **`framer-motion` (`^12.40.0`) & `aos` (`^2.3.4`)** | Declarative physics-based React animations (`framer-motion`) and scroll-reveal animations (`aos`). | Landing page sections, hero beams, and smooth card/panel transitions. |
| **`recharts` (`^2.12.7`) & `react-circular-progressbar` (`^2.2.0`)** | Composable React SVG charting (`recharts`) and circular radial progress rings. | Employer KPI analytics and `OverallMatchScore` (`src/components/theCircle.tsx`). |
| **`react-dropzone` (`^14.3.8`)** | Accessible drag-and-drop file selector hook with MIME & size filters. | Candidate `ResumeUpload.tsx` and Employer bulk `ResumeUploadZone.tsx`. |
| **`cmdk`, `vaul`, `embla-carousel-react`, `input-otp`, `react-day-picker`, `react-resizable-panels`, `date-fns`, `next-themes`** | Supporting shadcn/ui primitives (command palette, mobile drawers, carousels, OTP inputs, date pickers, resizable panels, date formatting, theming). | Installed as part of the shadcn/ui component toolkit in `src/components/ui/`. |
| **`eslint` (`^9.9`), `typescript-eslint`, `husky` (`^9.1`), `lint-staged` (`^16.4`)** | Static linting and Git pre-commit hook automation. | Automatically lints modified TS/TSX files before commits. |
