# Tracing details

The docs site covers tracing in [What is traced automatically](https://syntropylabs.ai/docs/integrations/llm-providers), [Configuration and privacy](https://syntropylabs.ai/docs/sdk/configuration), [Errors and stack traces](https://syntropylabs.ai/docs/sdk/errors), [Sessions and users](https://syntropylabs.ai/docs/traces/sessions-and-users) and [OpenTelemetry and distributed tracing](https://syntropylabs.ai/docs/integrations/distributed-tracing). This page keeps the details those pages leave out.

## Streaming latency (time to first token)

Pass `stream: true`, and the span carries `gen_ai.server.time_to_first_token_ms`, a number in milliseconds. There is nothing to turn on.

Four rules decide the value. They are the same in all four EvalKit SDKs, so the number compares across languages.

1. The clock starts before the request is sent, not at the first chunk. It covers span setup, connection and queueing, because the user waits through those too.
2. Only generated text counts as the first token: a content delta, or a thinking or reasoning delta from an extended-thinking model.
3. Tool-argument deltas do not count. A response that is only a tool call has no first token, so the attribute is absent, not zero.
4. A failed stream records no first-token time, so a truncated stream cannot skew the percentiles.

The covered providers are OpenAI (Chat Completions, and the Responses API through `responses.create` with `stream: true` and `responses.stream()`), Anthropic, Bedrock (`ConverseStream`, `InvokeModelWithResponseStream`, `InvokeAgent`, `InvokeInlineAgent` and `RetrieveAndGenerateStream`), Cohere (`chatStream`, and `chat` with `stream: true`), `generateContentStream` of Google GenAI, `@google/generative-ai` and `@google-cloud/vertexai`, and Ollama.

A stream that fails partway is reported with status `ERROR` and the provider's message. The span keeps what arrived before the failure: the partial completion, and the token counts the provider had already reported, which it bills. The Python SDK does the same. By rule 4 it has no time to first token.

## Health and readiness probes

Health and readiness probes are not traced, by `init()` or by an adapter, and neither is anything their handlers do, so a load balancer polling every few seconds adds no traces. `traceHealthChecks: true` traces them like any request. A probe is a request whose last path segment is `health`, `healthz`, `healthcheck`, `health-check`, `health_check`, `livez`, `readyz` or `startupz`, or whose health segment is followed only by `live`, `liveness`, `ready`, `readiness`, `startup`, `started` or `alive` (`/health/live`, `/actuator/health/readiness`). Segments are matched whole and ignoring case, so `/healthcare` and `/api/health-records` are recorded, and a probe never sits under a record: `/datasets/<id>/health` and `/users/42/healthz` (a number, a UUID, a long hex or opaque id, or a route parameter before the health segment) are the app's own routes and are recorded. Outgoing requests to such paths are not recorded either. The Python SDK decides outgoing requests by the same rule.

## Trace your own code

A traced function that returns a promise is timed until the promise settles, and one that returns a generator or an async generator until the iteration ends: the span covers every step, the spans made inside the generator nest under it, and an error thrown mid-way ends it as failed.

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

## Identity

How to set `sessionId`, `userId` and `deviceId` is in [Sessions and users](https://syntropylabs.ai/docs/traces/sessions-and-users#set-the-ids-from-the-sdk). Per-user rate limits are counted by these ids too.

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

## Errors

Besides what [Errors and stack traces](https://syntropylabs.ai/docs/sdk/errors) lists, a failed span carries:

| Where | What |
| --- | --- |
| `error.type`, `error.message`, `error.source`, `error.stack` | The error's name or class name, message, first own frame and stack (8192 characters at most) |

### Which HTTP answers are errors

An invalid `serverErrorStatusCodes` list (a code outside 100 to 599, a range written backwards) leaves tracing off with one warning, as any invalid option does.

## Secret masking

### By key

A value is replaced by `"***"` when its object key matches one of these names, ignoring case, as the whole key or as one segment delimited by dots, underscores or dashes. This applies recursively through objects and arrays, through attribute values that are JSON strings, which are parsed, scrubbed and serialized again, and through JSON text that was cut short, such as a body over `maxBodyBytes`, whose members are matched by name all the same:

`api_key`, `api-key`, `apikey`, `secret`, `token`, `password`, `passwd`, `authorization`, `credential`, `credentials`, `subscription_key`, `subscription-key`, `x-subscription-key`, `cookie`, `set-cookie`, `private_key`, `access_key`, `client_secret`.

So `subscriptionKey`, `X-Subscription-Key`, `http.request.api_key` and `credentials.password` are all masked. A camelCase or PascalCase key is split at its capitals first, so `accessToken`, `authToken`, `refreshToken`, `secretKey`, `clientSecret` and `ApiKey` are masked as `access_token` and `secret_key` are, in attributes, bodies and query strings alike. The Python SDK applies the same rule.

`token` is the one name matched only as the whole key or as the last segment, because it is also telemetry vocabulary. `prompt_token_count`, `gen_ai.server.time_to_first_token_ms`, `input_tokens`, `maxTokens`, `totalTokens` and `tokenizer` are metrics, not credentials, and so are the time-to-first-token and time-per-output-token attributes and per-token prices such as `input_cost_per_token` and `inputCostPerAudioToken`; masking them would blank a dashboard column and protect nothing. A camelCase flag about a token, whose first word is `has`, `is`, `needs`, `requires`, `uses`, `use`, `with`, `no`, `supports` or `missing` (`hasToken`, `isTokenValid`), holds a yes or no and keeps its value.

Booleans and numbers under a matching key also become `"***"`, so the shape of the value gives nothing away. `http.request.headers` and `http.response.headers` also go through the list of sensitive headers: `authorization`, `cookie`, `set-cookie`, `x-api-key`, `api-key`, `x-auth-token`, `proxy-authorization`, `x-secret`, `x-access-token`, `x-subscription-key`, `subscription-key`, `token` and `password`.

### By pattern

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

### By URL

`http.url`, `url.full`, `http.target`, `url.query` and `server.address` are always read as URLs. So is any other attribute value, including values nested inside JSON strings, that is a single `http://`, `https://`, `ws://` or `wss://` URL and nothing else.

Userinfo is masked, so `https://user:pass@host/x` becomes `https://***@host/x`. A query or fragment parameter has its value replaced by `***` when its key is on the by-key list or the sensitive-header list, or when `key`, `sig` or `signature` is the whole key or its last segment. Keys are matched ignoring case, after URL decoding. Every other parameter keeps its value and position, so `?api_key=AKIA…&page=2` becomes `?api_key=***&page=2`, and `?q=hello` is left alone. A URL inside prose, such as a prompt, a completion, an operation name or a log line, is free text and only goes through the pattern list.

## Redirects keep the key

Every call the SDK and the `evalkit` CLI make with your key (span export, `prompts.get()`, `feedback()`, `Eval()`, the simulation calls, the CLI's OTLP and eval commands) follows a redirect only within the same origin, or from http to https on the same host. A redirect anywhere else ends the call with its own 30x status and the message `refused a redirect to <origin>: ...`, so neither the key nor a request body reaches a server a redirect names.

## Configuration

The exported `EvalKitOptions` type has the full set, including `appVersion`, `deviceId`, `debug` and the batch settings.

## Coexisting with an OpenTelemetry setup you already have

`init()` never replaces a `TracerProvider` you configured. It picks one of three modes and reports it on `client.tracingMode`:

| Your process | What `init()` does | `tracingMode` |
| --- | --- | --- |
| No OpenTelemetry SDK started | Creates a provider with EvalKit's batch exporter and registers it as the global, with the async-hooks context manager and the W3C propagators | `owned` |
| An OpenTelemetry SDK is already registered | Adds EvalKit's span processor to that provider. Your own exporters keep receiving every span, and EvalKit also receives the spans your own instrumentation produces | `attached` |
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
