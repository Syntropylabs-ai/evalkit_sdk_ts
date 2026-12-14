# EvalKit TypeScript SDK

EvalKit is the Node.js SDK for [SyntropyLabs](https://syntropylabs.ai): tracing, simulation and evaluation for AI agents, built on OpenTelemetry. One `init()` call instruments the model clients, HTTP clients and databases it finds installed.

## Install

```bash
npm install syntropylabs-evalkit
```

It needs Node.js 18 or later and works from ES modules and CommonJS. Model provider SDKs such as `openai` are optional peer dependencies: install the ones you use.

## Quickstart

This program sends one OpenAI call to SyntropyLabs as a trace. Save it as `quickstart.mts`:

```ts
import evalkit from "syntropylabs-evalkit";

evalkit.init({ subscriptionKey: process.env.EVALKIT_SUBSCRIPTION_KEY!, serviceName: "quickstart" });

// Imported after init(), so the SDK has patched the client before the first call.
const { default: OpenAI } = await import("openai");

const reply = await new OpenAI().chat.completions.create({
  model: "gpt-4o-mini",
  messages: [{ role: "user", content: "Say hello in five words." }],
});
console.log(reply.choices[0].message.content);
```

Run it with your Environment's key and an OpenAI key. Node.js 22.18 and later run TypeScript files directly:

```bash
npm install openai
export EVALKIT_SUBSCRIPTION_KEY=tk_live_...
export OPENAI_API_KEY=sk-...
node quickstart.mts
```

The key is in the [console](https://syntropylabs.ai/auth): choose Settings in the sidebar footer, then This project, then Environments. Spans are exported in the background, and whatever is still queued is sent before the process exits. The call then appears on the Traces page with its prompt, completion, tokens and latency.

In an ES module, `init()` patches model clients just after it returns, so a model call made straight away is not traced. Import the client after `init()`, as above, or load `init()` with `node --import`. A server needs neither: its first request comes later.

## What you can do next

- Set up your web or agent framework: Express, Fastify, Koa, Hono, hapi, NestJS, LangChain and LangGraph, or MCP clients ([Supported frameworks](https://syntropylabs.ai/docs/integrations/web-frameworks)).
- Group traces into conversations, users and named agents with `withSession()` and `setAgent()` ([Sessions and agents](https://syntropylabs.ai/docs/sdk/typescript#sessions-and-agents)).
- Run evaluations in CI: `npx -p syntropylabs-evalkit evalkit eval run eval.json` exits with 1 when the run's gate fails ([Run evaluations in CI](https://github.com/Syntropylabs-ai/evalkit_sdk_ts/blob/main/docs/evaluation.md#ci-evalkit-eval)). Keep the `-p`: on npm, `evalkit` alone is a different package.
- Play simulated users against your agent with `generateScenarios()` and `simulateUser()` ([Scenario simulation](https://syntropylabs.ai/docs/sdk/typescript#scenario-simulation)).
- Trace the sessions of Claude Code, Codex, Gemini CLI, Cursor, Windsurf or OpenCode: `npm install -g syntropylabs-evalkit`, then `evalkit coding install` ([Trace a coding agent](https://syntropylabs.ai/docs/coding-agents)).
- Keep a share of traces, or keep prompts and other content out of them ([sampling](https://syntropylabs.ai/docs/sdk/configuration#sampling), [content capture](https://syntropylabs.ai/docs/sdk/configuration#content-capture), [mask hooks](https://syntropylabs.ai/docs/sdk/configuration#mask-hooks)).
- Flush before a serverless function returns; on edge runtimes the package loads a stub that traces nothing ([Serverless and edge runtimes](https://syntropylabs.ai/docs/sdk/configuration#serverless-and-edge)).
- Read failed spans with their stack frames, source lines and causes ([Errors and stack traces](https://syntropylabs.ai/docs/sdk/errors)).
- Add EvalKit to an app that already runs OpenTelemetry ([OpenTelemetry and distributed tracing](https://syntropylabs.ai/docs/integrations/distributed-tracing)).
- Test a voice bot with the Python SDK's caller, `evalkit voice-test` ([Test a voice bot](https://syntropylabs.ai/docs/voice)).

## Configuration

| Variable | Effect |
| --- | --- |
| `EVALKIT_SUBSCRIPTION_KEY` | The Environment's key. `init()` takes it as `subscriptionKey`, as in the quickstart; `evalkit eval` reads the variable itself. |
| `EVALKIT_API_URL` | The SyntropyLabs API that `Eval()`, feedback, prompts and simulations call. Traces go to `init({ baseUrl })`, which defaults to `https://api.syntropylabs.ai`. |
| `EVALKIT_SAMPLE_RATE` | The share of traces kept, from 0 to 1, when `init()` has no `sampleRate`. Model calls, tool calls and failed spans are always kept. |
| `EVALKIT_CAPTURE_CONTENT` | `false` keeps prompts, completions, bodies, tool arguments and SQL text out of every span. Tokens, latency and cost are still recorded. |
| `EVALKIT_DISABLED` | `true` turns the SDK off: nothing is recorded, patched or sent. |

An option passed to `init()` wins over its variable. Every option and variable is in [Configuration and privacy](https://syntropylabs.ai/docs/sdk/configuration).

## Links

- [Documentation](https://syntropylabs.ai/docs)
- Reference that is not on the docs site yet: [evaluation runs](https://github.com/Syntropylabs-ai/evalkit_sdk_ts/blob/main/docs/evaluation.md), [feedback and prompts](https://github.com/Syntropylabs-ai/evalkit_sdk_ts/blob/main/docs/feedback-and-prompts.md), [simulation](https://github.com/Syntropylabs-ai/evalkit_sdk_ts/blob/main/docs/simulation.md), [tracing details](https://github.com/Syntropylabs-ai/evalkit_sdk_ts/blob/main/docs/tracing.md) and [coding agents](https://github.com/Syntropylabs-ai/evalkit_sdk_ts/blob/main/docs/coding-agents.md)
- [Changelog](https://github.com/Syntropylabs-ai/evalkit_sdk_ts/blob/main/CHANGELOG.md)
- [Issues](https://github.com/Syntropylabs-ai/evalkit_sdk_ts/issues)
- License: [Apache-2.0](https://github.com/Syntropylabs-ai/evalkit_sdk_ts/blob/main/LICENSE)
