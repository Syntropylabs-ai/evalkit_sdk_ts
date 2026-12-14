# Evaluation runs and offline evaluation

The reference for `evaluate()`, `Eval()` and the `evalkit eval` command. The docs site covers the rows that agent evaluators read, in [Eval() rows for agent evaluators](https://syntropylabs.ai/docs/sdk/typescript#eval-agent-rows), and what runs, gates and comparisons are, in [Concepts](https://syntropylabs.ai/docs/core-concepts#evaluation).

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
