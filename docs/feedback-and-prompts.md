# Feedback, rewards and prompts

The reference for `evalkit.feedback()`, `evalkit.reward()` and `evalkit.prompts`. The docs site describes scores and prompt versions in [Concepts](https://syntropylabs.ai/docs/core-concepts#datasets-review-and-simulation), not these calls.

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
