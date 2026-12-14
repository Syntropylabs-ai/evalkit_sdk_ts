# Coding agents: what `evalkit coding` writes and reads

The docs site covers setup and what each vendor exports, in [Trace a coding agent](https://syntropylabs.ai/docs/coding-agents) and [What each vendor exports](https://syntropylabs.ai/docs/coding-agents/vendors). This page keeps the install options and the files and events behind them.

## Install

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

## What `install` writes

### Claude Code

`install` writes `env` keys to `~/.claude/settings.json`, or to `.claude/settings.local.json` with project scope: `CLAUDE_CODE_ENABLE_TELEMETRY`, `OTEL_*_EXPORTER=otlp`, `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf`, the endpoint, an `Authorization=Bearer` header and the resource attribute `evalkit.vendor=claude-code`. Span mode is on by default (`CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1`, `OTEL_TRACES_EXPORTER=otlp` and `OTEL_TRACES_EXPORT_INTERVAL=1000`), and `--no-traces` removes those three. The same file drives the VS Code and JetBrains versions of Claude Code.

`--capture full` adds `OTEL_LOG_USER_PROMPTS`, `OTEL_LOG_ASSISTANT_RESPONSES`, `OTEL_LOG_TOOL_DETAILS`, `OTEL_LOG_TOOL_CONTENT` and `OTEL_LOG_RAW_API_BODIES`, plus `CLAUDE_CODE_OTEL_CONTENT_MAX_LENGTH=524288`. Claude Code cuts each body at 60 KB by default, which is smaller than its own system prompt, so the cap is raised to 512 K characters.

In span mode, Claude Code opens one trace per turn: a `claude_code.interaction` root with `llm_request` and `tool` children, and a subagent's work nested under the execution span of the `Agent` tool. Content and cost still arrive as log events (`api_request`, `api_request_body`, `api_response_body`, `assistant_response`, `user_prompt`, `tool_result` and `subagent_completed`), and the receiver merges each one onto the matching span by trace and span id. Unless you pass `--no-subagents`, `PostToolUse` and `SubagentStop` hooks post `claude_code.tool_output` and `claude_code.subagent_stop`, so the output of non-Bash tools and the subagent's last message are covered too. The hooks time out after 5 s and always exit 0.

`uninstall` deletes those keys and restores the previous values, including a key you had already set to the value EvalKit writes. It removes only the hooks whose command contains `coding hook --vendor claude-code`. Files written under the other `--scope` are remembered too.

Claude Code 2.1.282 and later ignore the telemetry variables in a project's settings files, `settings.local.json` included, and read them only from user or managed settings, the shell or `--settings`. A project install then adds the agent hooks only, and `install` says so; use the user scope to trace Claude Code's own spans and events.

### Codex

`install` writes an `[otel]` table between `# evalkit-managed-begin/end` markers in `~/.codex/config.toml`. Codex reads `[otel]` only from there and ignores it in a project's `.codex/config.toml`, so project scope is refused for Codex. The table has log, trace and metrics exporters pointing at `<endpoint>/v1/{logs,traces,metrics}`, and `--no-traces` writes `trace_exporter = "none"`. `install` refuses to run if an `[otel]` table already exists outside the markers.

The data comes from Codex's native export: the turn span plus `codex.api_request`, `sse_event` token counts, `turn_cost`, `tool_result` and `user_prompt`. The event names are in the `event.name` attribute. `uninstall` removes the block.

### Gemini CLI

`install` writes a `telemetry` block in `~/.gemini/settings.json` (`otlpProtocol: http`, `traces: true` unless `--no-traces`, and `logPrompts` false unless `--capture full`). It also writes the `OTEL_EXPORTER_OTLP_HEADERS` line between `# evalkit-begin/end` markers in `~/.gemini/.env`. With project scope, both go into the project's `.gemini/`, and `.gemini/.env`, which holds the key, is kept out of git.

The data comes from Gemini CLI's native spans, whose `gen_ai.operation.name` is `agent_call`, `llm_call` or `tool_call`, plus `gemini_cli.*` events correlated by `prompt_id`. `uninstall` restores the previous `telemetry` values and removes the marker block.

### Cursor

`install` adds 12 hook entries (`<node> <path of bin/evalkit.js> coding hook --vendor cursor --event …`, with a 5 s timeout) to `~/.cursor/hooks.json` and leaves other hooks alone.

Cursor has no telemetry export, so the hook builds the trace itself, with ids derived like this:

| Id | Derived from |
|---|---|
| Trace id | `sha256(conversation_id + generation_id)[:32]` |
| Turn root span id | `sha256(generation_id)[:16]` |
| Tool span id | `sha256(tool_use_id)[:16]`, starting at the current time minus `duration` |
| Subagent span id | `sha256(subagent_id)[:16]`, with the parent `sha256(tool_call_id)[:16]` |

`beforeSubmitPrompt` opens the turn, `afterAgentResponse` and `stop` complete it with an enrichment record, and `subagentStop` completes the subagent. `uninstall` removes only the entries whose command contains `coding hook --vendor cursor`, and a reinstall also drops entries for events that EvalKit no longer uses.

### Windsurf

`install` adds 6 hook entries to `~/.codeium/windsurf/hooks.json`, or to `.windsurf/hooks.json` with project scope. The trace is built the same way as for Cursor, with `trajectory_id` as the session and `execution_id` as the turn. `post_run_command`, `post_write_code`, `post_read_code` and `post_mcp_tool_use` become tool spans, and `post_cascade_response` completes the turn. `uninstall` works as it does for Cursor.

### OpenCode

`install` writes the plugin to `~/.config/opencode/plugins/evalkit.ts`, with no key inside, and adds a `"plugin"` entry to `~/.config/opencode/opencode.json`. Project scope writes `.opencode/plugins/evalkit.ts` and `opencode.json` in the current directory.

The plugin turns `session.*`, `message.updated`, `message.part.updated` and `tool.execute.before|after` into the same span shapes. It reads the key from `~/.config/evalkit/config.env` when it runs, and posts OTLP JSON. `uninstall` deletes the plugin file and removes only the EvalKit entry from `"plugin"`.

## `status`, `doctor` and `hook`

`status` prints the endpoint, the masked key, the capture level and the last `doctor` result. For each vendor it also prints the scope, the capture level, whether traces are on and which hooks are installed.

`doctor` posts one synthetic turn: an `agent` root with an `llm_call` child and a `tool_call` child, plus one enrichment record. It then reads `GET <api>/v1/traces/<tenant>/<traceId>` back with the same key and checks that the merged tree came back, with 3 spans and the prompt present.

The read API scopes traces by tenant. Without `--tenant`, the tenant in the path is `me`, which receivers from 2026-09-15 on resolve to the key's tenant, so a plain `evalkit coding doctor` works against a current receiver. Pass a tenant only against an older receiver: `install --tenant` stores it in `config.env`, and `doctor --tenant` uses one for that run. An older receiver answers the `me` read with 403, and `doctor` reports `read back forbidden at <url>: this receiver predates the 'me' alias; pass --tenant <your tenant id> or update the receiver`.

A `--tenant` that the key does not belong to reports `read back forbidden at <url>: the key belongs to a different tenant than '<tenant>'`, and any other failed read ends with `… at <url>`. The URL in the message is the one that was read, and the `→ exporter <endpoint>` after it is the ingest endpoint.

The `hook` subcommand always exits 0, never writes to stdout, and gives up after 5 seconds, so it cannot block the editor.
