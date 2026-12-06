# EvalKit TypeScript SDK

The EvalKit SDK for Node.js, from [SyntropyLabs](https://syntropylabs.ai). It traces and evaluates LLM apps and is built on OpenTelemetry. One `init()` call instruments your LLM providers, databases and HTTP clients, and sends the traces to the platform.

```bash
npm install syntropylabs-evalkit
```

The Python SDK is published on PyPI as [`syntropylabs-evalkit`](https://pypi.org/project/syntropylabs-evalkit/).

## Contents

- [Quick start](#quick-start)
- [What gets traced](#what-gets-traced)
- [Streaming latency (time to first token)](#streaming-latency-time-to-first-token)
- [Framework middleware](#framework-middleware)
- [Trace your own code](#trace-your-own-code)
- [Manual spans](#manual-spans)
- [Keeping things out of traces](#keeping-things-out-of-traces)
- [Identity](#identity)
- [Offline evaluation](#offline-evaluation)
- [Evaluation runs](#evaluation-runs)
- [Feedback and rewards](#feedback-and-rewards)
- [Prompts](#prompts)
- [Scenario simulation](#scenario-simulation)
- [Coding agents](#coding-agents)
- [Errors](#errors)
- [Shutdown, serverless and edge runtimes](#shutdown-serverless-and-edge-runtimes)
- [Privacy: content capture and masking](#privacy-content-capture-and-masking)
- [Limits, failures and diagnostics](#limits-failures-and-diagnostics)
- [Configuration](#configuration)
- [Coexisting with an OpenTelemetry setup you already have](#coexisting-with-an-opentelemetry-setup-you-already-have)

## Quick start

```ts
import evalkit from "syntropylabs-evalkit";

evalkit.init({
  subscriptionKey: process.env.EVALKIT_SUBSCRIPTION_KEY!,   // Settings → This project → Environments
  serviceName: "my-service",
});

// Every OpenAI / Anthropic / DB / HTTP call from here on is traced automatically.
```

Call `init()` as early as you can, at the top of your entry point and before other modules send requests, so that the instrumentation hooks the libraries first.

## What gets traced

| Category | Captured automatically |
| --- | --- |
| LLM clients | OpenAI, Anthropic, Bedrock, Cohere, Google, Vertex and LangChain |
| HTTP | `fetch`, `axios` and `node:http`, with method, URL, status and latency |
| Databases | Postgres, MySQL, MongoDB and Redis, with query text and latency |
| Inbound | Every incoming HTTP or HTTPS request becomes a root trace, health and readiness probes and [ignored routes](#keeping-things-out-of-traces) excepted |
| Your code | Opt-in per function, tool or class, or the whole app on NestJS |

Provider SDKs are optional peer dependencies, so install only the ones you use:

```bash
npm install openai @anthropic-ai/sdk
```

## Streaming latency (time to first token)

Pass `stream: true`, and the span carries `gen_ai.server.time_to_first_token_ms`, a number in milliseconds. There is nothing to turn on.

Four rules decide the value. They are the same in all four EvalKit SDKs, so the number compares across languages.

1. The clock starts before the request is sent, not at the first chunk. It covers span setup, connection and queueing, because the user waits through those too.
2. Only generated text counts as the first token: a content delta, or a thinking or reasoning delta from an extended-thinking model.
3. Tool-argument deltas do not count. A response that is only a tool call has no first token, so the attribute is absent, not zero.
4. A failed stream records no first-token time, so a truncated stream cannot skew the percentiles.

The covered providers are OpenAI (Chat Completions, and the Responses API through `responses.create` with `stream: true` and `responses.stream()`), Anthropic, Bedrock (`ConverseStream`, `InvokeModelWithResponseStream`, `InvokeAgent`, `InvokeInlineAgent` and `RetrieveAndGenerateStream`), Cohere (`chatStream`, and `chat` with `stream: true`), `generateContentStream` of Google GenAI, `@google/generative-ai` and `@google-cloud/vertexai`, and Ollama.

A stream that fails partway is reported with status `ERROR` and the provider's message. The span keeps what arrived before the failure: the partial completion, and the token counts the provider had already reported, which it bills. The Python SDK does the same. By rule 4 it has no time to first token.

## Framework middleware

Each incoming request becomes a root trace, and the LLM, database and HTTP calls it makes nest under it.

```ts
import express from "express";
import evalkit from "syntropylabs-evalkit";

evalkit.init({ subscriptionKey: process.env.EVALKIT_SUBSCRIPTION_KEY!, serviceName: "api" });

const app = express();
app.use(evalkit.expressMiddleware());
// ... your routes ...
app.use(evalkit.expressErrorHandler());   // records the error a route passes to next(err), then hands it on
```

The adapters are `expressMiddleware()`, `fastifyPlugin()`, `koaMiddleware()`, `honoMiddleware()`, `hapiPlugin()` and `createNestjsInterceptor()`. Each records the error a request fails with on the request's span when the answer counts as an error, every 4xx and 5xx by default (see [Which HTTP answers are errors](#which-http-answers-are-errors)); Express needs `expressErrorHandler()` after the routes for that, since an Express middleware only sees the status code.

Health and readiness probes are not traced, by `init()` or by an adapter, and neither is anything their handlers do, so a load balancer polling every few seconds adds no traces. `traceHealthChecks: true` traces them like any request. A probe is a request whose last path segment is `health`, `healthz`, `healthcheck`, `health-check`, `health_check`, `livez`, `readyz` or `startupz`, or whose health segment is followed only by `live`, `liveness`, `ready`, `readiness`, `startup`, `started` or `alive` (`/health/live`, `/actuator/health/readiness`). Segments are matched whole and ignoring case, so `/healthcare` and `/api/health-records` are recorded, and a probe never sits under a record: `/datasets/<id>/health` and `/users/42/healthz` (a number, a UUID, a long hex or opaque id, or a route parameter before the health segment) are the app's own routes and are recorded. Outgoing requests to such paths are not recorded either. The Python SDK decides outgoing requests by the same rule.

### Trace a whole NestJS app

NestJS has a dependency-injection registry, so the SDK can wrap every provider and controller method for you. Add one line to `main.ts` and pass it the app. The SDK reads the providers and controllers from the application's own module container, so you import no module for it, `DiscoveryModule` included:

```ts
evalkit.init({ subscriptionKey: "tk_live_...", serviceName: "orchestrator" });

const app = await NestFactory.create(AppModule);
await evalkit.enableNestjsAutoTrace(app);   // ← the only line you add
await app.listen(5000);
```

Route metadata such as `@Get`, `@Body` and guards is kept, and the call never throws. The handler of a health or readiness probe route is not traced, and nothing it calls is.

## Trace your own code

Auto-instrumentation covers libraries. For your own code you opt in, per function, tool, class or whole service object:

```ts
import evalkit, { Traced } from "syntropylabs-evalkit";

const rankResults = evalkit.traceFunction("rank-results", rank);   // → function_call span
const searchWeb = evalkit.traceTool("search_web", (q: string) => runSearch(q)); // → tool_call span

@Traced()                            // → every method of the class
class OrderService {
  place(order: Order) { /* ... */ }
  cancel(id: string)  { /* ... */ }
}

// Every function of a service object (parity with Python's trace_module)
export const orders = evalkit.traceObject({ place, cancel }, { prefix: "orders" });
```

A traced function that returns a promise is timed until the promise settles, and one that returns a generator or an async generator until the iteration ends: the span covers every step, the spans made inside the generator nest under it, and an error thrown mid-way ends it as failed.

A client-side tool that the model calls shows its output only if you wrap it with `traceTool`, because the SDK sees the model's request, not your function's return value. Server-side tools, such as OpenAI `web_search`, and LangChain tools are traced automatically.

## Manual spans

```ts
import { startSpan } from "syntropylabs-evalkit";

const { end } = startSpan("embed-documents", { count: 42 });
try {
  await embed(docs);
  end("OK", { "result.count": docs.length });
} catch (e) {
  end("ERROR", { "error.message": String(e) });
  throw e;
}

await evalkit.flush();   // force-flush before process exit
```

`flush(timeoutMs = 5000)` never rejects. It resolves to `true` when the spans were sent, and to `false` when the export failed, took longer than `timeoutMs` (the export then goes on in the background) or `init()` has not run, so an app that awaits it on its way out is never failed or held up by tracing.

## Keeping things out of traces

Some requests, calls and functions are noise in a trace: a metrics scrape, a call to a cache or a metadata endpoint, a hot helper. Four options and two functions keep them out, with the same patterns and the same rules as the Python SDK.

```ts
evalkit.init({
  subscriptionKey: process.env.EVALKIT_SUBSCRIPTION_KEY!,
  ignoreRoutes: ["/metrics", "/internal/**", "GET /v1/orders/:id/status", /^\/admin\//],
  ignoreUrls: ["metadata.google.internal", "https://cache.internal.example.com/**", "*.s3.amazonaws.com"],
  ignoreFunctions: ["CacheService.*", "utils.**.slugify"],
});
```

**`ignoreRoutes`** leaves an inbound request out whole: no server span, and nothing it does is recorded, not a child span, a function span, a model call, a database query or a console line, and the calls it makes carry no traceparent. It works as for a health probe, through Node's http server instrumentation and every adapter (Express, Fastify, NestJS, Koa, Hono, hapi). A pattern is one of:

| Pattern | Matches |
| --- | --- |
| `"/metrics"` | That path exactly |
| `"/internal/*"` | One more segment: `/internal/jobs`, not `/internal` or `/internal/a/b` |
| `"/static/**"` | Any number of segments, none included: `/static`, `/static/css/app.css` |
| `"/files/*.json"` | A `*` inside a segment matches within that segment |
| `"GET /v1/orders/:id"` | A route template: `:id`, `{id}` and `<id>` match one segment. Matched against the path, and against the framework's route when it knows it by then (Fastify, NestJS) |
| `"POST /upload"` | A leading method restricts the pattern to that method; `"* /x"` is any method |
| `/^\/admin\//` | A RegExp, tested against the path |
| `({ method, path, route }) => boolean` | A function; `method` is upper case, `path` has no query string, `route` is set when known |

Matching ignores a trailing slash, repeated slashes and the query string. Paths are case-sensitive; methods are not.

**`ignoreUrls`** leaves out outgoing calls through `http`/`https`, `fetch` and `axios`: no span, and no traceparent is added to the request. A pattern is a full URL or a host and path (`"api.example.com"` is every call to that host, `"https://api.example.com/v1/**"` one scheme and path, `"localhost:6333"` one port, `"/v1/ingest"` a path on any host). In a host, `*` is one label and `**` any number (`"*.internal.example.com"`, `"**.example.com"`), and hosts match ignoring case. A RegExp is tested against the whole URL, and a function is given `{ method, url, host, path }`. A client span that another OpenTelemetry instrumentation of yours records for such a URL is not exported either.

**`ignoreFunctions`** leaves out function spans by name: the name given to `traceFunction` or `traceTool`, `Class.method` for `@TraceMethod`, `@Traced` and `enableNestjsAutoTrace`, `prefix.key` for `traceObject`. Names are dotted: `*` is one part and `**` any number (`"OrdersService.*"`, `"cache.**"`). A RegExp is tested against the name, and a function is given the name. **The ignore wins**: a function an `ignoreFunctions` pattern names stays untraced even when you wrap it explicitly.

**An untraced scope** keeps a piece of your own code out, wherever it runs:

```ts
import { untraced, withoutTracing } from "syntropylabs-evalkit";

const warmCache = untraced(async () => { /* ... */ });       // untraced on every call
await withoutTracing(() => reindex(documents));               // runs the callback untraced
```

Nothing inside is traced: auto-instrumented model calls, HTTP calls (which carry no traceparent), database queries, function spans and console lines. The scope is held in the OpenTelemetry context, so it follows the code's own awaits and timers, a generator `untraced` returns is untraced at every step, and a concurrent request is traced as usual. Work the scope starts that runs on after it (a timer, a promise it does not await) stays untraced. `traceFunction` and the other wrappers leave an `untraced` function as it is. Both work before `init()`.

Health probes are left out without any option; **`traceHealthChecks: true`** traces them, inbound and outbound, like any request.

`EVALKIT_IGNORE_ROUTES`, `EVALKIT_IGNORE_URLS` and `EVALKIT_IGNORE_FUNCTIONS` take comma-separated patterns, added to the ones in the options. An invalid pattern (`"metrics"` without its slash, a port that is not a number) is skipped with one warning that names it; it never stops `init()` or the SDK. The patterns are compiled once, by `init()`, so each request costs one pass over them.

## Identity

Every span can carry three ids. They group spans into sessions and users, and per-user limits are counted by them.

| Field | What it is | Where it shows up |
| --- | --- | --- |
| `sessionId` | One conversation or visit | The Sessions view: the turns in order, and cost and latency per session |
| `userId` | The end user your app authenticated | The Users view: volume, cost and failure rate per user, and per-user rate limits |
| `deviceId` | The installation or browser | Grouping before sign-in, when there is no user yet |

Set them for one trace:

```ts
import { startTrace } from "syntropylabs-evalkit";

const trace = startTrace("chat-turn", {
  userId: "u_8123",
  sessionId: "conv_55",
  deviceId: "web-9f2",
  attributes: { "chat.channel": "widget" },
});
```

Or set them once for everything that follows:

```ts
import { setUser, currentUser } from "syntropylabs-evalkit";

setUser({ userId: "u_8123", sessionId: "conv_55" });
setUser({ deviceId: "web-9f2" });   // merges with what is already set
setUser(null);                      // clears
```

Inside a trace, meaning under an active span such as a framework middleware, `startTrace` or `withTrace`, `setUser` binds the identity to that trace only, so one request never leaks its user into another. With no active span, it applies to the current async context from then on: the rest of a script or worker, or the rest of one request handler. On Node this is an `AsyncLocalStorage`, so two requests served at the same time never overwrite each other. Runtimes without it, such as browsers and some edge workers, fall back to one process-wide value.

Every span in the trace inherits the ids, including spans from third-party OpenTelemetry instrumentation. The ambient ids are captured when each span starts, and the trace ids are applied when it is exported.

`startTrace(name, attributes)` still works. A plain record is treated as attributes, and any accepted spelling of an id (listed below) becomes the trace identity, so its child spans carry it too.

For each field, the first of these that has a value wins:

1. what the span carries itself, in any spelling;
2. the nearest `startSpan` above it that named the id in its attributes;
3. the trace identity, from the `startTrace` options or attributes, or from `setUser` inside the trace;
4. the scope in force where the span started, from `withSession` or from `setUser` outside a span;
5. the `deviceId` given to `init()`.

`currentUser()` returns the identity in effect right now.

The accepted attribute spellings, first match wins:

| Id | Keys |
|---|---|
| session | `evalkit.session_id`, `session.id`, `conversation.id`, `gen_ai.conversation.id`, `session_id` |
| user | `evalkit.user_id`, `user.id`, `enduser.id`, `user_id` |
| agent | `evalkit.agent_name`, `gen_ai.agent.name`, `agent.name` |

### Sessions

Wrap one conversation turn so that every span it starts joins the session. The previous scope comes back afterwards:

```ts
import { withSession } from "syntropylabs-evalkit";

await withSession({ sessionId: "conv_55", userId: "u_8123" }, async () => {
  await agent.reply(message);
});
```

A trace without a session id has no session. It is still recorded, and it can still be evaluated on its own.

### Agents

Name the agent that your spans belong to. The name goes on the envelope as `agentName`, and on every span as both `evalkit.agent_name` and `gen_ai.agent.name`:

```ts
import { setAgent, startTrace, startSpan, withTrace } from "syntropylabs-evalkit";

setAgent("support-bot");                 // everything after this, scoped like setUser
setAgent(null);                          // clears

const turn = startTrace("chat-turn", { agentName: "support-bot" }); // this trace only
await withTrace(turn.ctx, async () => {
  // Spans started inside this one belong to the sub-agent.
  const research = startSpan("research", { "gen_ai.agent.name": "researcher" });
  await withTrace(research.ctx, () => runResearcher());
  research.end();
});
turn.end();
```

You do not declare agent versions. The version is an automatic fingerprint, shown under the agent name.

Without these ids a trace is still recorded, but it cannot be grouped into a session or attributed to a user.

## Offline evaluation

Offline evaluation scores locally and deterministically. It runs synchronously, and the result is sent as an `eval_result` span.

```ts
import { evaluate } from "syntropylabs-evalkit";

const { scores } = evaluate({
  output: "The answer is AWS and Azure.",
  expectedTools: ["search", "summarize"],
  toolCalls: [{ name: "search" }, { name: "summarize" }],
  constraints: { requiredTerms: ["AWS", "Azure"] },
});
// → { tool_trajectory: 1, tool_f1: 1, tool_correctness: 1, response_match: 1, constraint_compliance: 1 }
```

`constraint_compliance` makes one check of each of `requiredTerms`, `forbiddenTerms`, `hasCitations` and `slideCount` you set. The `forbiddenTerms` check fails when the output contains any of them, case-insensitively. `simulateUser()` passes a scenario's `required_terms` and `forbidden_terms` to it, scored on every turn's reply.

## Evaluation runs

An evaluation run sends a dataset of rows through server-side evaluators and reads back the pass rate, the per-row scores, a gate verdict and a comparison against a baseline run.

```ts
import { Eval } from "syntropylabs-evalkit";

const result = await Eval({
  name: "support-golden · pr-1234",
  data: rows,                                  // [{ input, output?, expected?, context?, metadata? }]
  task: (row) => myAgent(row.input),           // optional: produce output when rows have none
  evaluators: [
    "665f0c1234567890abcdef12",                // server rule id
    (row, output) => output.length < 400,      // local: bool, number, null or { score, passed, reason }
  ],
  judgeModel: "gpt-5-mini",
  baselineJobId: previousRun,                  // or autoBaseline: true
  gate: { minPassRate: 0.9, maxRegressionsVsBaseline: 0 },
  hyperparameters: { model: "gpt-5-mini", promptVersion: "v12", temperature: 0.2 },
});
console.log(result.url);                       // printed once as the run starts, too
if (result.passed !== true) process.exit(result.passed === false ? 1 : 2);   // null = undecided: fail closed
console.log(result.passRate, result.overallScores, result.comparison, result.localScores);
```

### Evaluators and collections by id

Every evaluator on the Evaluators page, from the gallery or your own, has an id, and so does every collection. **Use in code** on either one shows the id with a copy button, next to a snippet that runs it. Rule ids go in `evaluators` and collection ids in `collections`. You can mix the two, and add local scorers:

```ts
import evalkit, { Eval } from "syntropylabs-evalkit";

evalkit.init({ subscriptionKey: process.env.EVALKIT_SUBSCRIPTION_KEY! });   // Settings → This project → Environments

const rows = [
  {
    input: "How long do I have to return an item?",
    output: "You can return it within 30 days of delivery.",
    expected: "30 days from delivery",
    context: "Items can be returned within 30 days of delivery.",
  },
  {
    input: "Do you ship to Canada?",
    output: "Yes, in 5 to 7 business days.",
    expected: "Yes, 5-7 business days",
    context: ["We ship to the US and Canada.", "Canadian orders arrive in 5-7 business days."],
  },
];

const result = await Eval({
  name: "support-suite",
  data: rows,
  evaluators: ["665f0c1234567890abcdef12"],    // rule ids
  collections: ["665f0c1234567890abcdefc0"],   // collection ids
  judgeModel: "gpt-5-mini",   // only needed when a rule has no judge model of its own
});
console.log(result.url);
console.log(result.passRate, result.averageScore, result.overallScores);
```

The server expands a collection into its rules, in the collection's order, and a rule named twice runs once.

With one collection, each row is scored the way the dashboard scores it: by the collection's weights, per-rule thresholds, aggregation (mean, weighted or min) and hard gates. Rule ids and local scorers next to it join as ordinary members with weight 1. With two or more collections there is no single aggregation to follow, so every rule runs once with weight 1 and passes on its own threshold, as rule ids alone do.

Only the evaluators and collections of your key's organization are accepted, including the gallery's managed evaluators. Any other id is refused in the same way as an id that does not exist: `Eval failed 404: Evaluation rule(s) not found: <id>`, or `Evaluator collection(s) not found: <id>`. A rule that a collection lists but your organization cannot use is named together with its collection.

A server too old for collections is detected when the run opens. The SDK then throws before it sends any row, instead of scoring only the rule ids.

`context` holds the row's retrieved documents, as one string or an array of strings.

### How a run is sent

1. `POST /evaluation-runs` creates the run and returns `{ runId, url, ruleIds }`, where `ruleIds` are the rules it will score after collections are expanded. The link is printed once while the rows upload (set `EVALKIT_QUIET=1` to silence it), and it is returned as `result.url`, with `result.runId`.
2. `POST /evaluation-runs/{runId}/rows` appends the rows in batches of at most 200 (`batchSize`, clamped to the server's cap). Every row carries its absolute `rowIndex`, so the server recognizes a row it already has. The SDK retries a failed batch twice, on a network error or a 5xx, with the identical payload, and nothing is counted twice.
3. `POST /evaluation-runs/{runId}/complete` judges every row, applies the gate over the whole run and compares it with the baseline. However many batches were uploaded, there is one job, one gate verdict and one comparison.

A row has the fields `input`, `output` (or a `task` that produces it), `expected` (`target` is still accepted), `metadata` and `context`. `context` is sent inside `metadata.context`. Agent rows add `traceId`, `sessionId`, `messages`, `tools` and `systemPrompt`, described next.

### Agent rows

Agent evaluators score the agent's turns and tool calls, not only its final answer. A row can give them those in one of three ways. On every kind of row, `input`, `output` and `expected` still feed the row-level metrics.

- A trace or session: `traceId` or `sessionId` points at a trace or session already recorded in the same project and environment as your subscription key. The server rebuilds the agent's turns, its tool calls with their arguments and results, the tools it declared and its system prompt, and scores the agent metrics on that. A trace that has not arrived yet (ingest lag) skips the agent metrics on that row, with a reason that says so.
- The conversation itself: `messages` in OpenAI chat format, with `tools` (OpenAI tool definitions) and `systemPrompt` when you have them. Every agent metric can run on it, Parameter Validation included.
- Text only: a row with neither skips the agent metrics with the reason "This row has only text. Pass trace_id, session_id or messages to evaluate the agent's turns and tool calls."

Point at a session your agent already traced:

```ts
const rows = [{ input: "Where is order 42?", output: "It shipped on Monday.", sessionId: "sess_8f2c" }];
```

Or pass the conversation, with its tool call and the tool's result:

```ts
import type { EvalRow } from "syntropylabs-evalkit";

const rows: EvalRow[] = [{
  input: "Where is order 42?",
  output: "Order 42 shipped on Monday.",
  systemPrompt: "You are a support agent. Look an order up before you answer.",
  tools: [{
    type: "function",
    function: {
      name: "lookup_order",
      description: "Find an order by id",
      parameters: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] },
    },
  }],
  messages: [
    { role: "user", content: "Where is order 42?" },
    { role: "assistant", content: null, tool_calls: [
      { id: "call_1", type: "function", function: { name: "lookup_order", arguments: '{"order_id":"42"}' } },
    ] },
    { role: "tool", tool_call_id: "call_1", content: '{"status":"shipped","date":"Monday"}' },
    { role: "assistant", content: "Order 42 shipped on Monday." },
  ],
}];

await Eval({ name: "support-agent", data: rows, evaluators: ["665f0c1234567890abcdef12"] });
```

The fields travel as top-level row keys, never inside `metadata`, and an empty string or array is left out. The snake_case spellings `trace_id`, `session_id` and `system_prompt` are accepted too, so one JSONL dataset works with both CLIs. The SDK checks only the shape: `traceId` and `sessionId` must be non-empty strings, `messages` and `tools` arrays and `systemPrompt` a string. Anything else throws, naming the row, before the run opens. The fallback for older servers does not carry these fields.

With SDK 0.3.2, put the same fields in `metadata` under their snake_case names (`metadata: { session_id: "sess_8f2c" }`). The server reads them there too.

### Local scorers

A run needs at least one server evaluator: a rule id (24 hex characters) in `evaluators`, or a collection id in `collections`. Local scorers are functions that run in your process. Their results travel with the row as `localScores` and show in the run results with the evaluator source `local`.

A scorer returns one of these, and anything else throws:

- a number;
- a boolean, which becomes the score 1 or 0 and a verdict;
- `null` or `undefined`, which means not applicable, and nothing is sent;
- `{ score, passed, reason }`.

### The result

`result.passed` is the gate verdict: `true`, `false`, or `null` when no gate was set or a check could not be decided. A check is undecided when there is no comparable baseline, when a `perMetricMinScore` metric was never scored, or when every row errored. Gate on `passed !== true`, not on `passed === false`, because the second lets an undecided run through. `averageScore` and `passRate` are `null` when they are undefined, never 0.

`result.localScores[label]` holds one score per row, with `null` kept.

The other options are `judgeModelConfigId`, `timeoutMs` (600 s per request by default) and `apiUrl`.

Without `baselineJobId`, the server picks the baseline itself: the newest official run on the same rows, else the newest completed run on them. It never picks a run whose gate failed, nor a run of the same commit or pull request as this one. `Eval()` sends that as `revision`, read from the CI: `GITHUB_SHA` and, on a pull request, the number in `GITHUB_REF` (`refs/pull/<n>/merge`) on GitHub Actions; `CI_COMMIT_SHA` and `CI_MERGE_REQUEST_IID` on GitLab. Pass `revision: { commit: "<sha>", pullRequest: "42" }` to set it yourself, or `revision: {}` to send none. A retried pull request is then compared with main's run, not with its own earlier one. A server older than this field ignores it.

A deployment older than the append endpoints answers 404 on `POST /evaluation-runs/{runId}/rows`. The SDK then falls back to the earlier single-call behavior: one job per batch (`result.jobIds`), aggregates rolled up on the client, and `gateResult` and `comparison` set to `null` when there is more than one batch. The fallback is detected once per client, not once per batch. A 400 or 404 from `POST /evaluation-runs` itself, such as a validation error or an evaluator id that does not exist, is thrown as `Eval failed <status>: <the server's reason>` and is never mistaken for an old server. A run with `collections` never falls back, because the old endpoint cannot carry them.

### CI: `evalkit eval`

The same run from the command line, with the verdict as the exit code, so a pipeline step fails both when the gate fails and when the gate cannot be decided. The commands name the package (`-p syntropylabs-evalkit`), because on npm a bare `npx evalkit` in a project that does not depend on this SDK fetches and runs an unrelated package called `evalkit`, with your key in its environment. In a project that has `syntropylabs-evalkit` in its dependencies, npx runs that installed copy.

```bash
npx -y -p syntropylabs-evalkit evalkit eval run eval.json             # a JSON config
npx -y -p syntropylabs-evalkit evalkit eval run evals/checkout.mjs    # a module: default export = Eval options
npx -y -p syntropylabs-evalkit evalkit eval run evals/checkout.mjs --export smoke --json
npx -y -p syntropylabs-evalkit evalkit eval gate <runId>              # re-read the gate of a run made elsewhere
```

| Exit | Meaning |
|---|---|
| `0` | `gate.passed === true` |
| `1` | `gate.passed === false` |
| `2` | Undecided: `gate.passed === null`, or the run had no gate. Pass `--allow-undecided` to exit `0` instead |
| `3` | The run could not be created or read (bad config, HTTP error, no key) |

`eval.json` holds the `Eval()` options under their TypeScript names (`name`, `evaluators`, `collections`, `gate`, `judgeModel`, `baselineJobId`, `autoBaseline`, `hyperparameters`, `batchSize`, `timeoutMs` and `revision`). It also holds either inline `data` or a `dataFile`, which is a `.json` array or a `.jsonl` file of rows, resolved relative to the config. The rows already contain their outputs:

```json
{
  "name": "checkout · ${GITHUB_SHA}",
  "dataFile": "rows.jsonl",
  "evaluators": ["665f0c1234567890abcdef12"],
  "judgeModel": "gpt-5-mini",
  "autoBaseline": true,
  "gate": { "minPassRate": 0.9, "maxRegressionsVsBaseline": 0 }
}
```

A module target is a `.mjs`, `.cjs` or `.js` file. Compile TypeScript first, or run under a loader such as `NODE_OPTIONS=--import=tsx`. Its default export, or the export named by `--export`, is one of these:

- an options object;
- a function, sync or async, that returns an options object, which is where a `task` and local scorers go;
- a function that runs `Eval()` itself and returns the finished `EvalResult`.

The key comes from `--key`, else `EVALKIT_API_KEY`, else the config that `evalkit coding install` stored. The API base comes from `--api-url`, else `EVALKIT_API_URL`, else `https://api.syntropylabs.ai`.

The command prints the run link, the pass rate and average score, the average per metric, one table row per gate check (name, threshold, actual, and passed, failed or undecided), and the verdict with its exit code. `--json` prints one object instead, `{ runId, jobId, url, name, totalRows, erroredRows, indeterminateRows, passRate, averageScore, overallScores, gate: { passed, checks, evaluatedAt }, verdict }`, which you can paste into a job summary or parse with `jq`.

```yaml
- run: npx -y -p syntropylabs-evalkit evalkit eval run eval.json --json > eval-result.json
  env:
    EVALKIT_API_KEY: ${{ secrets.EVALKIT_API_KEY }}
```

`eval gate <runId>` reads `GET /evaluation-runs/{runId}` with the same key and applies the same exit codes. Use it when one pipeline job runs the evaluation and another job decides.

## Feedback and rewards

Attach a human or end-user signal to a trace your app already produced. It becomes a score on the trace next to judge scores, and RL dataset builds can use it as a reward.

```ts
import { feedback, reward } from "syntropylabs-evalkit";

await feedback({ traceId, kind: "thumbs", value: true, comment: "answered in one line", userId: "u_42" });
await feedback({ traceId, kind: "rating", value: 4, sessionId: "s_9" });
await feedback({ traceId, kind: "text", value: "too verbose", spanId });
await reward(traceId, 0.8, { name: "task_reward" });
```

| Kind | Value | Stored as |
|---|---|---|
| `thumbs` | `true` or `false`, `"up"` or `"down"`, or 1 or 0 | Numeric 1 or 0 |
| `rating` | A number from 1 to 5 | Numeric |
| `reward` | A number from 0 to 1 | Numeric |
| `text` | A non-empty string | Text |

Feedback of any kind has the source `end_user` when you pass a `userId`, else `sdk`. The optional fields are `apiUrl`, `timeoutMs`, `spanId`, `sessionId` and `name`. A failed call rejects with the HTTP status and body.

## Prompts

Fetch a versioned prompt from the registry, compile its `{{variables}}`, and stamp the calls it drives, so the UI shows usage per version. Reads use your subscription key and are cached for `cacheTtlMs`, 60 s by default.

```ts
import evalkit, { withPrompt } from "syntropylabs-evalkit";

const prompt = await evalkit.prompts.get("support_agent_system", { label: "production" });
const messages = prompt.compile({ customer: "Ada", plan: "pro" });

await withPrompt(prompt, () => openai.chat.completions.create({ model: "gpt-4o-mini", messages }));

await Eval({ name: "support-golden", data: rows, evaluators: [RULE_ID], hyperparameters: prompt.hyperparameters() });
```

| API | What it does |
|---|---|
| `evalkit.prompts.get(name, { label?, version?, variables?, apiUrl?, cacheTtlMs?, timeoutMs?, staleIfErrorMs? })` | Resolves `version`, else `label`, else `production`, else the latest version. Passing both `version` and `label` throws. With `variables`, the server compiles the prompt, and local compilation is the fallback. Calls for one prompt that arrive while it is being fetched share that fetch. When a refresh gets no answer, a 408, a 429 or a 5xx, the cached copy is served (with a warning) for up to `staleIfErrorMs` past its TTL, 24 hours by default, and the next try is 10 s later; 0 raises instead. A refusal (401, 403, 404, 400) is always raised |
| `prompt.template`, `prompt.variables`, `prompt.config`, `prompt.semver`, `prompt.labels` | What the registry stores |
| `prompt.compile(variables)` | Local Mustache-style substitution. If variables are missing, it throws one error that names all of them |
| `withPrompt(prompt, fn)` | Every `llm_call` span started inside `fn` carries `prompt.ref` (`name@version`), `prompt.name` and `prompt.version`. Attributes you set yourself win. `evalkit.prompts.current()` reads the active ref |
| `prompt.stamp()` | Sets the same attributes on the span that is active now |
| `prompt.hyperparameters()` | `{ promptName, promptVersion }` for `Eval(...)`, so that runs link to the version |
| `evalkit.prompts.clearCache()` | Empties the read cache |

## Scenario simulation

Generate simulated-user scenarios from your agent's prompt and tools, play each one against your real agent in your own process, then grade the run with LLM-as-judge evaluators. The server routes need a plan with simulations.

> The live simulated user (`userModel`, `liveUser`, the `transcript`, `endedBy` and `simulatedUserUsage` results) and the scenario briefs that `generateScenarios()` writes by default need SDK 0.3.4 or later. With 0.3.3, `simulateUser()` replays scripted turns only and `generateScenarios()` writes every turn out.

```ts
import evalkit from "syntropylabs-evalkit";

evalkit.init({ subscriptionKey: process.env.EVALKIT_SUBSCRIPTION_KEY!, serviceName: "support-bot" });

// 1. Generate scenarios (pass provider, apiKey and model to use your own key; else the server's default model)
const scenarios = await evalkit.generateScenarios({
  agentInstructions: SYSTEM_PROMPT,
  tools: ["search_kb", "lookup_order", "create_ticket"],
  count: 5,
  provider: "anthropic",
  apiKey: process.env.ANTHROPIC_API_KEY,
});

// 2. Play each scenario against your real agent, one turn per entrypoint call
const { simulationId, runId, results } = await evalkit.simulateUser({
  scenarios,
  entrypoint: async (ctx) => {
    const { text, toolCalls } = await runAgent(ctx.sessionId, ctx.message);
    return { text, toolCalls }; // [{ name, args, result }], or error for a failed call
  },
  userModel: "sim-user", // a model configuration of your organization, by name or id
  maxTurns: 10,
  tags: ["ci"],
});
for (const r of results) console.log(r.name, r.status, r.endedBy, r.simulatedUserUsage);

// 3. Grade the run against an evaluator collection (LLM-as-judge, BYOK)
const result = await evalkit.evaluateSimulation({
  simulationId,
  collectionId: "665f0c...",          // Evaluators → Collections
  provider: "openai",
  model: "gpt-4o",
  apiKey: process.env.OPENAI_API_KEY!,
  maxTokens: 1024,                    // optional judge output cap
});

console.log(result.aggregate);        // { averageScore, passRate, ... }
for (const scn of result.scenarios) {
  console.log(scn.name, scn.overallScore, scn.passed);
  for (const m of scn.metrics) console.log("  -", m.ruleName, m.score, m.reason);
}
```

`evaluateSimulation` returns scores per scenario and per criterion, with reasons. They also appear in the dashboard.

### Scenarios

`generateScenarios()` also takes `functionSchemas`, `context`, `rag`, `categories`, `model`, `temperature`, `reasoningEffort`, `maxCompletionTokens`, `maxTokens`, `apiUrl` and `scriptedTurns`, and `count` defaults to 5. By default each scenario is a brief for the live simulated user: its `persona`, `user_goal` (what the user wants and what would satisfy them), `hidden_info` (facts the user knows but shares only once the agent asks about them, as `{ key: { value, reveal_trigger } }`), `success_criteria` (what a correct agent does) and its opening message in `starting_prompt`, with no later turns. `scriptedTurns: true` writes every user turn out in `turns` instead, for replaying a conversation verbatim. Scenario fields keep their snake_case names.

### Playing a scenario

The entrypoint receives a `SimContext` with `message`, `sessionId`, `state` and `turn`, and returns a string or an `AgentTurnResult` (`text`, `toolCalls`, `retrievedContext`). Each user turn comes, in order, from the scenario's scripted turns (`turns`, else `messages`, else `starting_prompt`), then from a `turn_events` entry scheduled for that turn (`{ at_user_turn, message }`), then, for a live scenario, from the simulated user.

| Option | Default | Meaning |
|---|---|---|
| `maxTurns` | `12` | The most user turns one scenario plays. The live user plays at most 50, whatever this says. |
| `userModel` | `model` | The model configuration the simulated user runs on, by its name or id in your organization. A live scenario without one fails with the platform's "No model is configured for the simulated user". |
| `liveUser` | `undefined` | `undefined` plays the live user for a scenario that has a `user_goal` or `conversation_plan` and no `turns`, so a turns-only scenario replays as written. `true` plays it after the scripted turns of any scenario; `false` never. |
| `metrics` | all | Which deterministic metrics score each scenario locally. |
| `tags` | none | Labels for the run. |
| `safeMode` | `true` | Copied into `ctx.state.__safe_mode__`, for your agent to guard side effects. |
| `apiUrl` | `EVALKIT_API_URL`, then the client's | Where the user-turn requests go. |

### The live simulated user

Each live turn is one `POST /simulations/user-turn` with the scenario's brief (persona, `user_goal` or else `conversation_plan`, `hidden_info`, `tool_fixtures`, `min_user_turns`), the conversation so far and the turn number. The platform plays the user on your model configuration and answers with the next message, or that the user is done because its goal was met or it gave up. The values in the tool fixtures' inputs, such as an order id, are details the user can hand over when the agent asks. `AgentTurnResult.toolCalls` go with the agent's reply, each with `name`, `args` and `result` or `error`, each field cut to 2,000 characters. They let the user tell whether what the agent says actually happened, such as a refund its tool refused, without ever quoting them.

Each user turn is recorded as its own `simulated_user` span inside the scenario's trace, with `evalkit.simulation.role: user`, the turn number, whether the user was done, the tokens and the cost. Evaluations never read it as the agent's turn, tool call or output.

A live scenario's result carries three more fields:

- `transcript`: the conversation, as `{ role, content }` messages.
- `endedBy`: `"user"` (the user was done), `"max_turns"` or `"error"`.
- `simulatedUserUsage`: `calls`, `inputTokens`, `outputTokens` and `costUsd`, which is `null` when the model has no price.

When the platform cannot play a turn (no model, a refused key, an answer it cannot read, a limit), the scenario ends with status `"ERROR"` and the platform's reason in `error`.

Limits: at most 50 user turns per scenario; 120 user-turn requests a minute per environment; 5,000 simulated user turns per organization per UTC day, after which the platform answers `429` until midnight UTC. The simulated user runs on your own model configuration, so its calls are billed to your provider account, and the platform records their tokens and cost per environment; the Cost page shows that spend as Simulated user.

Each scenario is its own trace, with a root span named `scenario:<name>`, and is scored locally against its `expected_tools`, `constraints` and `target_keywords`. `simulateUser()` resolves to `{ simulationId, runId, results }`, one result per scenario with `scenarioId`, `name`, `status`, `turns`, `scores` and, on failure, `error`.

## Coding agents

The package ships an `evalkit` command that points the telemetry of a coding agent at your EvalKit Environment. Install it globally (`npm install -g syntropylabs-evalkit`) before `coding install`: the hooks it writes for Claude Code, Cursor and Windsurf run the command from where it is installed, so from npx's cache, which npm prunes, they would stop one day (the install warns). For a one-off command without an install, name the package: `npx -y -p syntropylabs-evalkit evalkit coding status` (on npm, `evalkit` alone is another package). It supports Claude Code, Codex, Gemini CLI, Cursor, Windsurf and OpenCode. Each session then shows up as one trace per turn, covering the main agent, every subagent and everything they did. The `coding` commands import nothing from the tracing runtime. Only `evalkit eval` loads the SDK, and only when it runs.

```bash
npm install -g syntropylabs-evalkit
evalkit coding install --vendor claude-code --key tk_live_...
evalkit coding install --vendor codex --key tk_live_...
evalkit coding install --vendor gemini-cli --key tk_live_... --capture full
evalkit coding install --vendor cursor --key tk_live_... --scope project
evalkit coding install --vendor opencode --key tk_live_...
evalkit coding status
evalkit coding doctor
evalkit coding uninstall --vendor codex
```

| Flag | Effect |
|---|---|
| `--endpoint` | The ingest endpoint, `https://api.syntropylabs.ai/v1/otlp` by default |
| `--tenant` | Optional. The tenant id that `doctor` reads traces back with. Without it, `doctor` reads `/v1/traces/me/…`, which receivers from 2026-09-15 on resolve from the key, so pass it only against an older receiver |
| `--scope user\|project` | `project` writes into the current directory; a file there that gets the key is kept out of git (see below). Codex has no project install |
| `--capture minimal\|full` | Whether prompt, reply and tool text leave your machine. `minimal` by default |
| `--no-traces` | Keep log events only. Spans are on by default wherever the vendor has them |
| `--no-subagents` | Claude Code only: write no hooks at all |
| `--dry-run` | Print what would be written, without writing it |
| `--managed` | Claude Code only: print a managed-settings snippet instead of writing the settings |

The key and endpoint are stored once, in `~/.config/evalkit/config.env` (mode 0600). `~/.config/evalkit/state.json` records exactly what was written, so `uninstall` removes only that and restores any value it replaced. The key is never printed.

The hooks of Cursor, Windsurf and OpenCode read the key from `config.env`, so their files hold none. Claude Code, Codex and Gemini CLI read it from their own settings, so `install` also writes it into one file of theirs:

| Vendor | User scope | `--scope project` |
|---|---|---|
| `claude-code` | `~/.claude/settings.json` | `.claude/settings.local.json`, never the shared `.claude/settings.json` |
| `codex` | `~/.codex/config.toml` | refused: Codex ignores `[otel]` in a project's `.codex/config.toml` |
| `gemini-cli` | `~/.gemini/.env` | `.gemini/.env` |

Every file that holds the key ends up mode 0600, whatever its mode was before, and `install` prints one `key stored in <file> (mode 0600)` line per file, with `was 0644` when it tightened one. In a project inside a git repository, `install` refuses a key file git already tracks (untrack it, or install with `--scope user`) and adds one git does not ignore yet to the repository's own `.git/info/exclude`, which is never committed. A reinstall at project scope takes the key back out of a shared `.claude/settings.json` that an earlier version wrote, and says so: if that file was ever committed, rotate the key.

### What you get per vendor

| Vendor | One tree per turn | Tool calls | Tool output | Prompt and reply | Subagents | Tokens and cost |
|---|---|---|---|---|---|---|
| `claude-code` | Yes, from the agent's own spans (`--no-traces` falls back to flat log events) | Yes | `--capture full` | `--capture full` | Yes, nested under the `Agent` tool call | Yes (tokens on the span, cost from the `api_request` event) |
| `codex` | Yes, the turn span. The receiver drops Codex's ~150 internal plumbing spans | When Codex emits them | `--capture full` | The prompt, with `--capture full` | No | Yes (`sse_event` tokens, `turn_cost`) |
| `gemini-cli` | Yes, from `agent_call`, `llm_call` and `tool_call` spans | Yes | No | `--capture full` | `agent_call` spans | Tokens yes, cost no |
| `cursor` | Yes, built by the hooks with deterministic span ids | Yes | `--capture full` | `--capture full` | Yes (`subagentStart` and `subagentStop`) | No, Cursor's hooks carry neither |
| `windsurf` | Yes, built the same way as for Cursor | Yes | `--capture full` | `--capture full` | No (Cascade has no subagent events) | No |
| `opencode` | Yes, built by the plugin | Yes | `--capture full` | `--capture full` | Child sessions nest under their parent turn | When OpenCode reports them on the assistant message |

### What `install` writes

#### Claude Code

`install` writes `env` keys to `~/.claude/settings.json`, or to `.claude/settings.local.json` with project scope: `CLAUDE_CODE_ENABLE_TELEMETRY`, `OTEL_*_EXPORTER=otlp`, `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf`, the endpoint, an `Authorization=Bearer` header and the resource attribute `evalkit.vendor=claude-code`. Span mode is on by default (`CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1`, `OTEL_TRACES_EXPORTER=otlp` and `OTEL_TRACES_EXPORT_INTERVAL=1000`), and `--no-traces` removes those three. The same file drives the VS Code and JetBrains versions of Claude Code.

`--capture full` adds `OTEL_LOG_USER_PROMPTS`, `OTEL_LOG_ASSISTANT_RESPONSES`, `OTEL_LOG_TOOL_DETAILS`, `OTEL_LOG_TOOL_CONTENT` and `OTEL_LOG_RAW_API_BODIES`, plus `CLAUDE_CODE_OTEL_CONTENT_MAX_LENGTH=524288`. Claude Code cuts each body at 60 KB by default, which is smaller than its own system prompt, so the cap is raised to 512 K characters.

In span mode, Claude Code opens one trace per turn: a `claude_code.interaction` root with `llm_request` and `tool` children, and a subagent's work nested under the execution span of the `Agent` tool. Content and cost still arrive as log events (`api_request`, `api_request_body`, `api_response_body`, `assistant_response`, `user_prompt`, `tool_result` and `subagent_completed`), and the receiver merges each one onto the matching span by trace and span id. Unless you pass `--no-subagents`, `PostToolUse` and `SubagentStop` hooks post `claude_code.tool_output` and `claude_code.subagent_stop`, so the output of non-Bash tools and the subagent's last message are covered too. The hooks time out after 5 s and always exit 0.

`uninstall` deletes those keys and restores the previous values, including a key you had already set to the value EvalKit writes. It removes only the hooks whose command contains `coding hook --vendor claude-code`. Files written under the other `--scope` are remembered too.

Claude Code 2.1.282 and later ignore the telemetry variables in a project's settings files, `settings.local.json` included, and read them only from user or managed settings, the shell or `--settings`. A project install then adds the agent hooks only, and `install` says so; use the user scope to trace Claude Code's own spans and events.

#### Codex

`install` writes an `[otel]` table between `# evalkit-managed-begin/end` markers in `~/.codex/config.toml`. Codex reads `[otel]` only from there and ignores it in a project's `.codex/config.toml`, so project scope is refused for Codex. The table has log, trace and metrics exporters pointing at `<endpoint>/v1/{logs,traces,metrics}`, and `--no-traces` writes `trace_exporter = "none"`. `install` refuses to run if an `[otel]` table already exists outside the markers.

The data comes from Codex's native export: the turn span plus `codex.api_request`, `sse_event` token counts, `turn_cost`, `tool_result` and `user_prompt`. The event names are in the `event.name` attribute. `uninstall` removes the block.

#### Gemini CLI

`install` writes a `telemetry` block in `~/.gemini/settings.json` (`otlpProtocol: http`, `traces: true` unless `--no-traces`, and `logPrompts` false unless `--capture full`). It also writes the `OTEL_EXPORTER_OTLP_HEADERS` line between `# evalkit-begin/end` markers in `~/.gemini/.env`. With project scope, both go into the project's `.gemini/`, and `.gemini/.env`, which holds the key, is kept out of git.

The data comes from Gemini CLI's native spans, whose `gen_ai.operation.name` is `agent_call`, `llm_call` or `tool_call`, plus `gemini_cli.*` events correlated by `prompt_id`. `uninstall` restores the previous `telemetry` values and removes the marker block.

#### Cursor

`install` adds 12 hook entries (`<node> <path of bin/evalkit.js> coding hook --vendor cursor --event …`, with a 5 s timeout) to `~/.cursor/hooks.json` and leaves other hooks alone.

Cursor has no telemetry export, so the hook builds the trace itself, with ids derived like this:

| Id | Derived from |
|---|---|
| Trace id | `sha256(conversation_id + generation_id)[:32]` |
| Turn root span id | `sha256(generation_id)[:16]` |
| Tool span id | `sha256(tool_use_id)[:16]`, starting at the current time minus `duration` |
| Subagent span id | `sha256(subagent_id)[:16]`, with the parent `sha256(tool_call_id)[:16]` |

`beforeSubmitPrompt` opens the turn, `afterAgentResponse` and `stop` complete it with an enrichment record, and `subagentStop` completes the subagent. `uninstall` removes only the entries whose command contains `coding hook --vendor cursor`, and a reinstall also drops entries for events that EvalKit no longer uses.

#### Windsurf

`install` adds 6 hook entries to `~/.codeium/windsurf/hooks.json`, or to `.windsurf/hooks.json` with project scope. The trace is built the same way as for Cursor, with `trajectory_id` as the session and `execution_id` as the turn. `post_run_command`, `post_write_code`, `post_read_code` and `post_mcp_tool_use` become tool spans, and `post_cascade_response` completes the turn. `uninstall` works as it does for Cursor.

#### OpenCode

`install` writes the plugin to `~/.config/opencode/plugins/evalkit.ts`, with no key inside, and adds a `"plugin"` entry to `~/.config/opencode/opencode.json`. Project scope writes `.opencode/plugins/evalkit.ts` and `opencode.json` in the current directory.

The plugin turns `session.*`, `message.updated`, `message.part.updated` and `tool.execute.before|after` into the same span shapes. It reads the key from `~/.config/evalkit/config.env` when it runs, and posts OTLP JSON. `uninstall` deletes the plugin file and removes only the EvalKit entry from `"plugin"`.

### `status`, `doctor` and `hook`

`status` prints the endpoint, the masked key, the capture level and the last `doctor` result. For each vendor it also prints the scope, the capture level, whether traces are on and which hooks are installed.

`doctor` posts one synthetic turn: an `agent` root with an `llm_call` child and a `tool_call` child, plus one enrichment record. It then reads `GET <api>/v1/traces/<tenant>/<traceId>` back with the same key and checks that the merged tree came back, with 3 spans and the prompt present.

The read API scopes traces by tenant. Without `--tenant`, the tenant in the path is `me`, which receivers from 2026-09-15 on resolve to the key's tenant, so a plain `evalkit coding doctor` works against a current receiver. Pass `--tenant`, which is remembered in `config.env`, only against an older receiver. An older receiver answers the `me` read with 403, and `doctor` reports `read back forbidden at <url>: this receiver predates the 'me' alias; pass --tenant <your tenant id> or update the receiver`.

A `--tenant` that the key does not belong to reports `read back forbidden at <url>: the key belongs to a different tenant than '<tenant>'`, and any other failed read ends with `… at <url>`. The URL in the message is the one that was read, and the `→ exporter <endpoint>` after it is the ingest endpoint.

The `hook` subcommand always exits 0, never writes to stdout, and gives up after 5 seconds, so it cannot block the editor.

## Errors

An error is recorded the same way wherever it happens (a traced function, a model call, a request, a database query) and the same way as by the Python SDK:

| Where | What |
| --- | --- |
| Span status | `ERROR`, described as `"<Type>: <message>"` |
| `exception` event | `exception.type`, `exception.message` (at most 2 KiB), `exception.stacktrace` (at most 16 KiB, cut in the middle so the start and the end stay), `exception.escaped` (`true` when the error propagated out of the span) |
| `error.type`, `error.message`, `error.source`, `error.stack` | The error's name or class name, message, first own frame and stack (8192 characters at most) |
| `evalkit.exception.frames` | JSON of at most 64 frames, innermost first: `{"file","line","col","function","module"?,"in_app"}` |
| `evalkit.exception.source` | `"file:line"` of the innermost in-app frame |
| `evalkit.exception.causes` | JSON of up to 5 `{"type","message","frames"?}` from the `error.cause` chain and `AggregateError.errors` |
| `evalkit.exception.fingerprint` | Only when you set one with `setErrorFingerprint()` |

A frame is in-app unless it is Node's own (`node:`, `internal/`) or a dependency's (`node_modules`). `inAppInclude` and `inAppExclude` (substrings or RegExps) change that, the exclusions winning: `inAppInclude: ["node_modules/@acme/"]` counts your own packages. Frames come from `error.stack`; `Error.prepareStackTrace` is never replaced. `stackTraceLimit` (unset by default) raises `Error.stackTraceLimit` from V8's default of 10 when you want deeper stacks; it is process-wide, so every `Error` your app creates then collects more frames. A limit you set yourself is left alone. `sourceMaps: true` maps frames to your TypeScript sources through `process.setSourceMapsEnabled(true)`. Messages and stacks are scrubbed like every other attribute, the query strings of URLs inside them included.

### Which HTTP answers are errors

By default a request's server span is `ERROR` for every 4xx and 5xx answer, with the exception the request failed with, if any. The Python SDK decides the same way. An outgoing call that gets a 4xx or 5xx back is an error too.

`serverErrorStatusCodes` changes which answers are errors, with codes (`503`) and inclusive ranges (`"500-599"`). `["500-599"]` follows OpenTelemetry's HTTP conventions, where a 4xx is the caller's mistake (a scanner probing `/.env`, an expired token, a body that fails validation): its span keeps `http.status_code`, stays `OK` and records no exception, so the failures your app has to fix are not buried under its callers'. A public API that bots probe is a good case for it:

```ts
evalkit.init({
  subscriptionKey: process.env.EVALKIT_SUBSCRIPTION_KEY!,
  serverErrorStatusCodes: ["500-599"],          // a 4xx is the caller's, not an error
  // serverErrorStatusCodes: [429, "500-599"],  // ... except the 429s you answer
});
```

A traced function, a NestJS method traced by `enableNestjsAutoTrace()` included, that throws an exception a framework answers a request with (a NestJS `HttpException` such as `NotFoundException`, a Hono `HTTPException`, a hapi Boom error, an http-errors error from Koa's `ctx.throw(404)` or Express's `createError(401)`) is judged by the status it carries, records it as `http.response.status_code`, and ends `OK` with no exception when that status is not in the list; the exception still reaches the caller unchanged. The setting never applies to outgoing calls: an error from a call that got a 404 back always fails the span.

An invalid list (a code outside 100 to 599, a range written backwards) leaves tracing off with one warning, as any invalid option does.

### Recording errors yourself

Record an error you handled yourself, and group errors your way:

```ts
try {
  await chargeCard(order);
} catch (err) {
  evalkit.captureException(err);   // on the active span, or a span of its own; marks it as errored
  await queueRetry(order);
}

throw evalkit.setErrorFingerprint(new Error(`timeout after ${ms} ms`), "payments-timeout");
```

`captureGlobalErrors: true` also records uncaught exceptions and unhandled rejections. It is off by default. The process still ends as it would without the SDK: an uncaught exception your app has no handler for is printed and exits with code 1 once its span had up to 2 s to be sent, and an unhandled rejection is raised as one under Node's default `--unhandled-rejections=throw`. With your own `uncaughtException` handler, your handler decides.

## Shutdown, serverless and edge runtimes

Spans wait in memory for their batch to be exported, so `init()` flushes them as the process exits: on `beforeExit`, and on `SIGTERM` or `SIGINT` when your app has no listener of its own for the signal. The signal is then answered within 3 s by its default action, exactly as without the SDK. When your app listens for the signal itself (a `once` listener and a library such as signal-exit included), your handler decides what happens and the SDK steps aside; call `await evalkit.flush()` in it. A flush on the way out gives up after 5 s, and abandons at once an export whose receiver already failed to answer, so an unreachable receiver never holds the exit up for long. `exitHooks: false` (or `EVALKIT_EXIT_HOOKS=false`) installs none of this.

A serverless function is frozen as soon as it returns, so each invocation flushes before it does:

```ts
// AWS Lambda
export const handler = evalkit.withLambda(async (event) => {
  return { statusCode: 200, body: await answer(event) };
});   // flushes for at most 2 s, and never past the invocation's remaining time

// Next.js route handlers and server actions: the function stays alive until the flush is done
import { after } from "next/server";
evalkit.flushAfter(after);
// or flush only once the response has been sent
after(() => evalkit.flush());

// Vercel functions, Cloudflare Workers: hand the flush to waitUntil
evalkit.flushAfter((task) => ctx.waitUntil(task));
```

`flushAfter()` starts the flush, passes it to the scheduler you give it, and resolves to whether it succeeded. It never throws: Next.js' `after()` throws outside a request, and the flush then simply runs in the background.

On runtimes without Node's APIs (the Vercel Edge runtime, Cloudflare Workers, browsers) the package's `edge-light`, `workerd` and `browser` export conditions select a stub with the same API that traces nothing, so importing the SDK there never fails. In Next.js, start tracing only in the Node.js runtime:

```ts
// instrumentation.ts
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { init } = await import("syntropylabs-evalkit");
    init({ subscriptionKey: process.env.EVALKIT_SUBSCRIPTION_KEY!, serviceName: "web" });
  }
}
```

## Privacy: content capture and masking

Two controls work independently. `captureContent` turns payload capture off as a whole, and `mask` edits or drops single spans.

```ts
evalkit.init({
  subscriptionKey: process.env.EVALKIT_SUBSCRIPTION_KEY!,
  captureContent: false,
});
```

`captureContent: false` keeps every metric and drops every payload. You still get tokens, cost, latency, time to first token, model, provider, finish reason, status, errors, tool names and call IDs, the span hierarchy, and `db.system`, `db.operation` and row counts. You lose prompts, completions, thinking text, request and response bodies and headers, tool arguments and results, traced-function arguments and return values, SQL text and bound parameters, retriever queries, and log message bodies. Stripped spans carry `evalkit.content_captured=false`, so the dashboard can tell "capture is off" apart from "the SDK failed to read the body".

An environment variable can set it too, which helps when the same image ships to several environments:

```bash
export EVALKIT_CAPTURE_CONTENT=false
# or the standard OpenTelemetry variable, which EvalKit also honours:
export OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=false
```

The order of precedence is the `captureContent` option, then `EVALKIT_CAPTURE_CONTENT`, then `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT`. With none of them set, capture is on. EvalKit's switch is broader than the OpenTelemetry one on purpose. The OpenTelemetry variable is defined for GenAI message content only, but turning it off here also removes database statements and traced-function arguments.

For finer control, pass a `mask` callback. It runs on every envelope right before it is batched for export, whichever instrumentation produced it. That includes spans from third-party OpenTelemetry instrumentation in `attached` mode.

```ts
import type { MaskHook } from "syntropylabs-evalkit";

const CARD = /\b\d{4}[ -]?\d{4}[ -]?\d{4}[ -]?\d{4}\b/g;

const mask: MaskHook = (span) => {
  if (span.prompt) span.prompt = span.prompt.replace(CARD, "<card>");
  if (span.spanType === "db_query") return null;   // return null to drop the span entirely
  return span;
};

evalkit.init({ subscriptionKey: process.env.EVALKIT_SUBSCRIPTION_KEY!, mask });
```

Change the envelope and return it, or return `null` to drop it. If the hook throws, or returns anything other than an envelope or `null`, the span is dropped and a warning is logged. A mask exists to keep content inside the process, so it fails closed and never exports the span unmasked. It is the only place in the SDK that fails closed. Everywhere else an instrumentation failure is swallowed, and only tracing is lost, never your app.

When both are set, `captureContent` applies first, so `mask` sees the envelope already stripped.

### Secrets are masked before export

Every envelope goes through a secret scrubber before your `mask` hook runs and before anything leaves the process. It runs whether content capture is on or off, so turning capture off only ever removes more. The scrubber masks secrets by key, by pattern and by URL, and the arguments of traced functions by parameter name.

#### By key

A value is replaced by `"***"` when its object key matches one of these names, ignoring case, as the whole key or as one segment delimited by dots, underscores or dashes. This applies recursively through objects and arrays, through attribute values that are JSON strings, which are parsed, scrubbed and serialized again, and through JSON text that was cut short, such as a body over `maxBodyBytes`, whose members are matched by name all the same:

`api_key`, `api-key`, `apikey`, `secret`, `token`, `password`, `passwd`, `authorization`, `credential`, `credentials`, `subscription_key`, `subscription-key`, `x-subscription-key`, `cookie`, `set-cookie`, `private_key`, `access_key`, `client_secret`.

So `subscriptionKey`, `X-Subscription-Key`, `http.request.api_key` and `credentials.password` are all masked. A camelCase or PascalCase key is split at its capitals first, so `accessToken`, `authToken`, `refreshToken`, `secretKey`, `clientSecret` and `ApiKey` are masked as `access_token` and `secret_key` are, in attributes, bodies and query strings alike. The Python SDK applies the same rule.

`token` is the one name matched only as the whole key or as the last segment, because it is also telemetry vocabulary. `prompt_token_count`, `gen_ai.server.time_to_first_token_ms`, `input_tokens`, `maxTokens`, `totalTokens` and `tokenizer` are metrics, not credentials, and so are the time-to-first-token and time-per-output-token attributes and per-token prices such as `input_cost_per_token` and `inputCostPerAudioToken`; masking them would blank a dashboard column and protect nothing. A camelCase flag about a token, whose first word is `has`, `is`, `needs`, `requires`, `uses`, `use`, `with`, `no`, `supports` or `missing` (`hasToken`, `isTokenValid`), holds a yes or no and keeps its value.

Booleans and numbers under a matching key also become `"***"`, so the shape of the value gives nothing away. `http.request.headers` and `http.response.headers` also go through the list of sensitive headers: `authorization`, `cookie`, `set-cookie`, `x-api-key`, `api-key`, `x-auth-token`, `proxy-authorization`, `x-secret`, `x-access-token`, `x-subscription-key`, `subscription-key`, `token` and `password`.

#### By pattern

Inside any string, including attributes, event attributes, the operation, the prompt, the completion and the status message, these patterns are replaced by their prefix followed by `***`:

| Pattern | Becomes |
| --- | --- |
| `tk_live_[0-9a-f]{8,}` | `tk_live_***` |
| `tk_test_[0-9a-f]{8,}` | `tk_test_***` |
| `sk-[A-Za-z0-9_-]{16,}` | `sk-***` |
| `Bearer\s+[A-Za-z0-9._~+/=-]{8,}` | `Bearer ***` |
| `AKIA[0-9A-Z]{16}` | `AKIA***` |
| `ghp_[A-Za-z0-9]{20,}` | `ghp_***` |
| `AIza[0-9A-Za-z_-]{30,}` (Google API keys) | `AIza***` |
| A JSON Web Token (`eyJ….eyJ….…`) | `***` |
| A PEM private key, whole or cut before its `END` line | `***` |
| The userinfo of a URL or DSN in text (`postgres://user:pass@host`) | `postgres://***@host` |
| A quoted assignment to a credential name (`password: "…"`, `api_key='…'`) | `password: "***"` |

A quoted assignment is decided by the name it assigns to, as a key is, so `max_tokens: "5"`, `tokens="7"` and `hasToken: 'yes'` are left alone. A string with no secret in it is left exactly as it was, JSON strings included. Nothing is reformatted on the way through.

#### By parameter name

The arguments that `traceFunction`, `traceTool`, `@TraceMethod`, `@Traced`, `traceObject` and `enableNestjsAutoTrace` record are matched to the parameter they are bound to. One named like a credential (`key`, `apiKey`, `secret`, `token`, `password`, `credentials`, `auth`, `cookie`, `dsn`, `jwt` or `bearer`, in camel or snake case) is recorded as `***`, and so is a member of an options object named that way (`{ accessToken }`). Counts such as `maxTokens` and flags such as `hasToken` keep their values. A function whose own name reads like a credential's (`getApiKey`, `validateToken`) records neither arguments nor result. Names are read from the function's source, so a destructured parameter, a bound or native function and minified code are masked by key and shape only. Arguments and results are masked before they are cut to 4096 characters.

#### By URL

`http.url`, `url.full`, `http.target`, `url.query` and `server.address` are always read as URLs. So is any other attribute value, including values nested inside JSON strings, that is a single `http://`, `https://`, `ws://` or `wss://` URL and nothing else.

Userinfo is masked, so `https://user:pass@host/x` becomes `https://***@host/x`. A query or fragment parameter has its value replaced by `***` when its key is on the by-key list or the sensitive-header list, or when `key`, `sig` or `signature` is the whole key or its last segment. Keys are matched ignoring case, after URL decoding. Every other parameter keeps its value and position, so `?api_key=AKIA…&page=2` becomes `?api_key=***&page=2`, and `?q=hello` is left alone. A URL inside prose, such as a prompt, a completion, an operation name or a log line, is free text and only goes through the pattern list.

Identity is not masked, on purpose. Email addresses, user IDs, session IDs and device IDs pass through as they are, because the Users view, per-user cost and session replay are built on them.

To turn the scrubber off, usually to debug your own auth failure:

```ts
evalkit.init({ subscriptionKey: process.env.EVALKIT_SUBSCRIPTION_KEY!, captureSecrets: true });
// or
export EVALKIT_CAPTURE_SECRETS=1
```

With the scrubber off, credential headers are recorded exactly as they were sent. With it on, which is the default, the values are masked and the header names are kept.

## Limits, failures and diagnostics

The SDK runs inside your app, so it is built never to fail it, hold it up, or grow without bound:

- **Memory.** At most `maxQueueSize` spans (2048) and about `maxQueueBytes` (32 MiB) wait for export. Past either, the oldest spans that are not model calls make room for a model call, and other spans are dropped; both are counted. One attribute value keeps at most `maxValueBytes` (16 MiB, or less when `OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT` says so), measured in UTF-8 bytes: a longer value keeps its start and its end around a `…[cut N bytes]…` marker, and `evalkit.truncated.<attribute>` records its original size, so a long conversation keeps its newest messages. HTTP bodies are recorded up to `maxBodyBytes` (64 KiB).
- **Time.** Every export request has a timeout (10 s, and never past the export's 20 s budget), and one export runs at a time. A traced function's arguments and result, request bodies and console messages are serialised only as far as they are kept, so a huge argument costs no more than a small one, and a BigInt, a cycle or a throwing getter never throws into your code.
- **Failures.** After 3 export cycles in a row fail for want of the receiver, spans are dropped cheaply for 30 s, then one small request tests the receiver; each failed test doubles the wait, up to 5 minutes. A refused subscription key is reported at once, and tracing stops after 3 refusals in a row.
- **Logging.** The first export failure is printed once, cut to 200 characters, and after that at most one summary every 5 minutes with the counts; nothing prints a response body or a stack. OpenTelemetry's own warnings are printed too, at most ten a minute, unless you registered a `diag` logger of your own.
- **Console capture.** `console.log`, `warn` and `error` become log events on the active span, at most 50 a second and 2000 characters each. With no span active, only warnings and errors become spans of their own; `consoleSpanLevel` (`"info"`, `"warn"`, `"error"` or `"none"`) moves the line, and `captureConsole: false` turns capture off.
- **Sampling.** `sampleRate` (default 1, every trace) keeps that share of traces, decided by trace id so a trace is kept or dropped whole. Model calls, tool calls and errored spans are always kept, and a trace the calling service sampled stays sampled.

`evalkit.getStats()` reports what happened to the spans:

```ts
evalkit.getStats();
// { queued: 12, queued_bytes: 48213, exported: 10432, dropped_queue_full: 0, dropped_bytes_budget: 0,
//   dropped_export_failed: 37, sampled_out: 0, export_failures: 2, last_error: "export failed 503: ...",
//   circuit_state: "closed" }   // or "open", "half_open", "disabled"
```

`init()` never throws. Options that cannot work (no key, a malformed URL, a negative number) leave the SDK off with one warning, and your app runs as without it. `EVALKIT_DISABLED=true`, or OpenTelemetry's `OTEL_SDK_DISABLED=true`, turns it off on purpose: nothing is patched and nothing is sent. Calling `init()` again replaces the options, with a warning naming the ones that changed.

### Redirects keep the key

Every call the SDK and the `evalkit` CLI make with your key (span export, `prompts.get()`, `feedback()`, `Eval()`, the simulation calls, the CLI's OTLP and eval commands) follows a redirect only within the same origin, or from http to https on the same host. A redirect anywhere else ends the call with its own 30x status and the message `refused a redirect to <origin>: ...`, so neither the key nor a request body reaches a server a redirect names.

## Configuration

| Option | Description |
| --- | --- |
| `subscriptionKey` | The Environment's subscription key. Required |
| `serviceName` | The service name attached to every trace |
| `environment` | An environment name recorded on every span, such as `"production"` |
| `baseUrl` | The trace ingest endpoint. Defaults to the hosted one |
| `apiUrl` | The control-plane endpoint, used for scenarios and simulation |
| `maxBodyBytes` | The largest HTTP body captured, 64 KiB by default |
| `maxValueBytes` | The most one attribute value keeps, in UTF-8 bytes; 16 MiB by default, see [Limits](#limits-failures-and-diagnostics) |
| `maxQueueSize` / `maxQueueBytes` | The most spans (2048) and memory (32 MiB) waiting for export |
| `sampleRate` | The share of traces kept, 1 by default; model calls, tool calls and errors are always kept |
| `consoleSpanLevel` / `captureConsole` | Which console levels become spans of their own (`"warn"` by default) / console capture on or off |
| `exitHooks` | Flush on `beforeExit`, `SIGTERM` and `SIGINT`. On by default, see [Shutdown](#shutdown-serverless-and-edge-runtimes) |
| `captureGlobalErrors` | Record uncaught exceptions and unhandled rejections. Off by default, see [Errors](#errors) |
| `inAppInclude` / `inAppExclude` / `stackTraceLimit` / `sourceMaps` | How stack frames are read, see [Errors](#errors) |
| `captureContent` | Capture prompts, bodies and arguments. On by default, see [Privacy](#privacy-content-capture-and-masking) |
| `captureSecrets` | Record credentials instead of masking them. Off by default, see [Privacy](#privacy-content-capture-and-masking) |
| `mask` | `(envelope) => envelope \| null`, which rewrites or drops each span before export |
| `exportGzip` | Gzip each export request. On by default. A receiver that refuses compressed requests is sent uncompressed ones from then on |
| `ignoreRoutes` / `ignoreUrls` / `ignoreFunctions` | Inbound routes, outgoing URLs and function names kept out of traces, see [Keeping things out of traces](#keeping-things-out-of-traces) |
| `traceHealthChecks` | Trace health and readiness probes like any request. Off by default |
| `serverErrorStatusCodes` | The answers that make a request's span an error: codes and ranges, `["400-599"]` by default, see [Which HTTP answers are errors](#which-http-answers-are-errors) |

The exported `EvalKitOptions` type has the full set, including `appVersion`, `deviceId`, `debug` and the batch settings.

`EVALKIT_API_URL` overrides the control-plane base URL for `Eval()`, feedback, prompts, `generateScenarios()`, the live simulated user of `simulateUser()` and `evaluateSimulation()`. `EVALKIT_QUIET=1` silences the evaluation-run link, `EVALKIT_CAPTURE_SECRETS=1` turns off secret masking, and `EVALKIT_EXPORT_GZIP=false` sends export requests uncompressed. `EVALKIT_SAMPLE_RATE`, `EVALKIT_CONSOLE_SPAN_LEVEL` and `EVALKIT_EXIT_HOOKS` set `sampleRate`, `consoleSpanLevel` and `exitHooks`; `EVALKIT_IGNORE_ROUTES`, `EVALKIT_IGNORE_URLS` and `EVALKIT_IGNORE_FUNCTIONS` add comma-separated patterns to `ignoreRoutes`, `ignoreUrls` and `ignoreFunctions`; `EVALKIT_DISABLED=true` and `OTEL_SDK_DISABLED=true` turn the SDK off; `OTEL_BSP_MAX_QUEUE_SIZE`, `OTEL_BSP_EXPORT_TIMEOUT` and `OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT` are honoured. An option wins over its variable.

## Coexisting with an OpenTelemetry setup you already have

`init()` never replaces a `TracerProvider` you configured. It picks one of three modes and reports it on `client.tracingMode`:

| Your process | What `init()` does | `tracingMode` |
| --- | --- | --- |
| No OpenTelemetry SDK started | Creates a provider with EvalKit's batch exporter and registers it as the global, with the async-hooks context manager and the W3C propagators | `owned` |
| An OpenTelemetry SDK is already registered | Adds EvalKit's span processor to that provider. Your OTLP, Jaeger or Datadog exporters keep receiving every span, and EvalKit also receives the spans your own instrumentation produces | `attached` |
| `tracerProvider` passed to `init()` | Adds EvalKit's span processor to that provider and changes no global state | `attached` |

```ts
import { NodeSDK } from "@opentelemetry/sdk-node";

const sdk = new NodeSDK({ /* your exporters, sampler, resource */ });
sdk.start();

evalkit.init({ subscriptionKey: process.env.EVALKIT_SUBSCRIPTION_KEY!, serviceName: "my-service" });
```

Attached to your provider, EvalKit registers no OpenTelemetry instrumentations of its own: your setup already chose its instrumentations, and a second set would wrap the same libraries again and record every call twice.

Start your OpenTelemetry SDK before `init()`. OpenTelemetry JS refuses a second global registration, so whichever side registers second is cut off without an error, and its spans go missing. When your SDK starts first, EvalKit attaches to it. If EvalKit finds a provider it cannot attach to, it warns once and falls back to its own pipeline. EvalKit API spans are still exported then, but the spans from your instrumentation are not.

A library that must not touch process-wide state should pass its provider explicitly:

```ts
evalkit.init({
  subscriptionKey: process.env.EVALKIT_SUBSCRIPTION_KEY!,
  serviceName: "my-service",
  tracerProvider: myProvider,
});
```

Do not add an EvalKit exporter to that provider yourself. EvalKit attaches exactly one export pipeline per provider, and ingest is append-only, so a span sent twice counts twice in the token and cost totals.

`client.destroy()` flushes EvalKit's own span processor and detaches it from the provider, in every mode, and never rejects. The provider stays in place, yours or the one EvalKit registered for the process, so your tracing keeps running and a later `init()` reuses it. In `attached` mode your resource sets `service.name`, and `serviceName` is the fallback when the resource has none, or has OpenTelemetry's `unknown_service:` placeholder.

## Links

- [syntropylabs.ai](https://syntropylabs.ai)
- [Documentation](https://syntropylabs.ai/docs)

## License

Apache License 2.0. See [LICENSE](./LICENSE).
