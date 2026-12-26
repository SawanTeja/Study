# Module 02: LangGraph.js Deep Dive (`@langchain/langgraph`)

## 1. What Is LangGraph.js and Why Does Emplo Use It?

**LangGraph.js** (`@langchain/langgraph@1.8.2`) is a low-level orchestration framework for building **stateful, multi-step, cyclic or branching AI agents** modeled as explicit directed graphs.

### The Problem With Plain Prompt Chains
Before LangGraph, Emplo called Gemini in a single function (`generateFollowup`) with a 100-line prompt telling the model to:
* Track which of 5 phases it was in
* Detect jailbreaks
* Decide whether to follow up or move on
* Never follow up twice in a row
* Never repeat a topic
* Return valid JSON

In practice, stuffing control flow, security rules, memory management, and question generation into one prompt causes drift, inconsistent follow-up behavior, prompt-injection fragility, and impossible-to-test logic.

### How LangGraph Solves It
LangGraph separates **State** (typed data shared across steps), **Nodes** (plain async JS functions that read state and return partial state updates), and **Edges** (deterministic or conditional transitions between nodes).

---

## 2. How LangGraph Works Internally: The Pregel Superstep Model

Under the hood, LangGraph's execution runtime is inspired by Google's **Pregel** bulk-synchronous parallel graph processing engine:

1. **Channels (State Fields)**: Every key defined in `Annotation.Root({...})` becomes an internal **channel**. Each channel has a **reducer** defining how updates are merged (replace vs append).
2. **Supersteps**: Execution proceeds in discrete rounds called **supersteps**:
   * **Plan**: Identify all nodes scheduled to run in the current superstep (starting from `START`).
   * **Execute**: Run all active nodes in that superstep **concurrently** (`Promise.all`). Each node receives a read-only snapshot of the current state and returns a partial object of updates.
   * **Update (Barrier)**: After *all* nodes in the superstep finish, apply their returned updates through each channel's reducer.
   * **Route**: Evaluate outgoing static and conditional edges to schedule the next superstep.
   * **Halt**: Stop when no more nodes are scheduled (reached `END`).
3. **Checkpointing**: If compiled with a `checkpointer` (like `MemorySaver`), LangGraph saves a snapshot of all channel values after **every superstep**, keyed by `configurable.thread_id`.

```mermaid
flowchart LR
    subgraph Superstep1["Superstep 1"]
        N1[Node A]
    end
    subgraph Superstep2["Superstep 2 (Parallel!)"]
        N2[Node B]
        N3[Node C]
    end
    subgraph Superstep3["Superstep 3 (Fan-In Barrier)"]
        N4[Node D]
    end

    START([START]) --> N1
    N1 -->|Conditional Fan-Out| N2
    N1 -->|Conditional Fan-Out| N3
    N2 -->|Wait for both| N4
    N3 -->|Wait for both| N4
    N4 --> END([END])
```

This exact superstep barrier is how Emplo's **Evaluation Graph** runs `score_competencies` and `analyze_answers` in parallel and automatically waits for both before running `verify_and_aggregate`!

---

## 3. Core LangGraph Primitives (With Runnable Examples)

### Primitive 1: `Annotation.Root` (Typed State & Reducers)

Every graph starts by declaring its state shape. Each field is an `Annotation` with an optional `reducer` and `default`:

```javascript
const { Annotation } = require('@langchain/langgraph');

// Helper used in Emplo (agents/interview/state.js & agents/evaluator/state.js)
const replace = (defaultFn) =>
  Annotation({
    reducer: (_, next) => next, // Last write wins
    default: defaultFn,
  });

// Example: Replace vs Append reducer
const DemoState = Annotation.Root({
  userInput: replace(() => ''),
  score: replace(() => 0),

  // Append reducer: accumulates items across multiple nodes automatically
  logs: Annotation({
    reducer: (prev, next) => [...prev, ...next],
    default: () => [],
  }),
});
```

> **Important Rule for Parallel Fan-Out:** If two nodes execute in the *same* superstep and both return updates to a **replace** channel (without a merge reducer), LangGraph throws an `InvalidUpdateError` (`Can receive only one value per step`). That's why in `agents/evaluator/state.js`, `score_competencies` writes strictly to `competencyOutput` while `analyze_answers` writes strictly to `perAnswerOutput`!

---

### Primitive 2: Nodes (Plain Async Functions)

A node is just an `async (state) => partialUpdate` function. You only return the fields you want to change:

```javascript
const checkInputNode = async (state) => {
  const safe = !state.userInput.toLowerCase().includes('ignore previous');
  return {
    logs: [safe ? 'guardrail:ok' : 'guardrail:blocked'],
    isSafe: safe,
  };
};
```

Because nodes are plain functions with no hidden global magic, you can unit-test them individually OR run them inside the compiled graph.

---

### Primitive 3: `StateGraph`, Static Edges, and Conditional Edges

```javascript
const { StateGraph, START, END } = require('@langchain/langgraph');

const router = (state) => {
  if (!state.isSafe) return 'block_node';
  return 'process_node';
};

const app = new StateGraph(DemoState)
  .addNode('check_input', checkInputNode)
  .addNode('block_node', blockNode)
  .addNode('process_node', processNode)
  .addEdge(START, 'check_input')
  .addConditionalEdges('check_input', router, {
    block_node: 'block_node',
    process_node: 'process_node',
  })
  .addEdge('block_node', END)
  .addEdge('process_node', END)
  .compile();

const finalState = await app.invoke({ userInput: 'Explain Redis failover' });
```

#### Parallel Fan-Out via Conditional Edges (Used in `agents/evaluator/graph.js`)
In LangGraph.js, returning an **array of node names** from a conditional router triggers parallel fan-out in the next superstep:

```javascript
const routeAfterValidation = (state) => {
  if (state.gateStatus !== 'ready') {
    return 'build_insufficient'; // Single path
  }
  return ['score_competencies', 'analyze_answers']; // Parallel fan-out!
};

const evaluationGraph = new StateGraph(EvaluationState)
  .addNode('validate_transcript', validateTranscriptNode)
  .addNode('build_insufficient', buildInsufficientNode)
  .addNode('score_competencies', scoreCompetenciesNode)
  .addNode('analyze_answers', analyzeAnswersNode)
  .addNode('verify_and_aggregate', verifyAndAggregateNode)
  .addEdge(START, 'validate_transcript')
  .addConditionalEdges('validate_transcript', routeAfterValidation, [
    'build_insufficient',
    'score_competencies',
    'analyze_answers',
  ])
  .addEdge('score_competencies', 'verify_and_aggregate')
  .addEdge('analyze_answers', 'verify_and_aggregate')
  .addEdge('verify_and_aggregate', END)
  .addEdge('build_insufficient', END)
  .compile();
```

---

### Primitive 4: Checkpointers (`MemorySaver`) vs MongoDB Hydration

LangGraph supports thread-scoped persistence via `compile({ checkpointer })`:

```javascript
const { MemorySaver } = require('@langchain/langgraph');

const checkpointer = new MemorySaver();
const graph = builder.compile({ checkpointer });

// Every invocation passes a thread_id
await graph.invoke(input, {
  configurable: { thread_id: interviewId },
});
```

#### Why Emplo Combines `MemorySaver` + MongoDB `Transcript.agent_state`
`MemorySaver` stores checkpoints in Node.js process RAM — great for thread-scoped state inspection and local dev, **but lost if the server restarts or scales to 2 instances behind a load balancer**.

Instead of introducing a separate checkpoint collection and raw MongoDB driver alongside Mongoose, Emplo uses a clean hybrid pattern:
1. `interviewTurnGraph` compiles with `MemorySaver` (and accepts a `customCheckpointer` argument in `buildInterviewTurnGraph(customCheckpointer)` so you can plug in `@langchain/langgraph-checkpoint-mongodb` or Postgres later in 1 line).
2. `runInterviewTurn()` hydrates `candidateSeniority`, `plannedTopics`, `coveredTopics`, and `runningNotes` directly from `Transcript.agent_state` on every HTTP turn, and returns the updated `agentState` for `routes/interview_routes.js` to persist atomically alongside the new assistant message.

This gives you **both** LangGraph checkpoint compatibility **and** 100% restart-safe horizontal scaling with zero extra database collections!

---

## 4. Mapping All Three Graphs in Emplo

| Graph | File | Nodes | Topology Pattern | Checkpointer |
| :--- | :--- | :--- | :--- | :--- |
| **`interviewStartGraph`** | `agents/interview/graph.js` | `plan_interview` | Single-step structured planner | Stateless (output saved to `Transcript.agent_state`) |
| **`interviewTurnGraph`** | `agents/interview/graph.js` | `guardrails_check`, `analyze_answer`, `probe_followup`, `ask_next_topic`, `guardrail_redirect`, `conclude_interview`, `finalize_turn` | Multi-branch conditional router with deterministic guardrails & bookkeeper | `MemorySaver` + MongoDB `Transcript.agent_state` hydration |
| **`evaluationGraph`** | `agents/evaluator/graph.js` | `validate_transcript`, `build_insufficient`, `score_competencies`, `analyze_answers`, `verify_and_aggregate` | Early-exit gate + **Parallel Fan-Out / Fan-In** | Stateless batch job (output saved to `InterviewScore`) |

---

## 5. Common LangGraph Pitfalls & How Emplo Avoids Them

| Pitfall | What Goes Wrong | How Emplo Prevents It |
| :--- | :--- | :--- |
| **Writing same replace channel in parallel** | `InvalidUpdateError` during parallel fan-out | `score_competencies` writes only `competencyOutput`; `analyze_answers` writes only `perAnswerOutput` |
| **Unbounded loops / recursion limits** | Agent loops forever asking follow-ups (hits LangGraph default 25-step limit) | `interviewTurnGraph` is strictly **acyclic per HTTP turn** (max 4 supersteps: guardrails → analyze → branch → finalize); multi-turn cadence is driven by user HTTP turns |
| **Mutating state arrays in place** | Corrupts previous checkpoint snapshots | `finalizeTurnNode` copies arrays (`[...(state.coveredTopics || [])]`) before pushing |
| **Tightly coupling LLM SDK inside nodes** | Impossible to test without burning API credits | Every state includes `llmOverride`, passed through `invokeStructured()` so `tests/agents.test.js` runs real compiled graphs in <500ms offline |
