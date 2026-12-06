import type { EvalKitClient } from "./core/client.js";
import { fetchSameOrigin } from "./core/same-origin-fetch.js";

const RULE_ID = /^[0-9a-fA-F]{24}$/;
const COUNT_KEYS = ["ok", "unparseable", "judgeError", "skipped", "unsupported"] as const;

export const MAX_ROWS_PER_BATCH = 200;

const RETRY_DELAYS_MS = [250, 750];

const TRUTHY = new Set(["1", "true", "yes", "on"]);

export interface LocalScoreDetail {
  name?: string;
  score?: number | boolean;
  passed?: boolean;
  reason?: string;
}

export type LocalScoreValue = number | boolean | null | undefined | LocalScoreDetail;

export type LocalEvaluator = (row: Record<string, unknown>, output: string) => LocalScoreValue;

export interface LocalScore {
  name: string;
  score: number;
  passed?: boolean;
  reason?: string;
}

/** A tool call on an assistant message, in OpenAI chat format. `arguments` is a JSON string. */
export interface ChatToolCall {
  id?: string;
  type?: string;
  function?: { name: string; arguments?: string };
}

/** One conversation turn in OpenAI chat format. A `tool` message names the call it answers in `tool_call_id`. */
export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool" | (string & {});
  content?: string | unknown[] | null;
  tool_calls?: ChatToolCall[];
  tool_call_id?: string;
  name?: string;
}

/** A tool the agent could call, in OpenAI format. `parameters` is a JSON schema. */
export interface ToolDefinition {
  type?: string;
  function?: { name: string; description?: string; parameters?: Record<string, unknown> };
}

export interface EvalRow {
  input: unknown;
  output?: string;
  target?: unknown;
  expected?: unknown;
  /** The row's retrieved documents: one string or a list of them. */
  context?: string | unknown[];
  metadata?: Record<string, unknown>;
  /** A trace already recorded in the key's project and environment, scored by the agent metrics. */
  traceId?: string;
  /** A session already recorded in the key's project and environment, scored by the agent metrics. */
  sessionId?: string;
  /** The conversation itself, scored by the agent metrics. */
  messages?: ChatMessage[];
  /** The tools the agent could call in `messages`. */
  tools?: ToolDefinition[];
  systemPrompt?: string;
  [key: string]: unknown;
}

// Row fields that let the server score the agent's turns and tool calls. The
// snake_case spelling is what a Python dataset uses, so one JSONL file serves both CLIs.
const AGENT_FIELDS = [
  ["traceId", "trace_id"],
  ["sessionId", "session_id"],
  ["messages", "messages"],
  ["tools", "tools"],
  ["systemPrompt", "system_prompt"],
] as const;
const AGENT_IDS = new Set<string>(["traceId", "sessionId"]);
const AGENT_LISTS = new Set<string>(["messages", "tools"]);

export interface EvalGate {
  minPassRate?: number;
  minAverageScore?: number;
  perMetricMinScore?: Record<string, number>;
  maxRegressionsVsBaseline?: number;
}

export interface EvalOptions {
  name: string;
  data: Iterable<EvalRow>;
  task?: (row: EvalRow) => string;
  /** Server rule ids (24 hex chars) and local scorer functions, in any mix. */
  evaluators?: Array<string | LocalEvaluator>;
  /**
   * Evaluator collection ids, expanded into their rules by the server. One collection
   * is scored with its own weights, thresholds, aggregation and hard gates; two or
   * more run every rule once at weight 1. At least one rule id or collection id is
   * required between `evaluators` and `collections`.
   */
  collections?: string[];
  judgeModel?: string;
  judgeModelConfigId?: string;
  baselineJobId?: string;
  gate?: EvalGate;
  hyperparameters?: Record<string, string | number | boolean>;
  autoBaseline?: boolean;
  batchSize?: number;
  timeoutMs?: number;
  apiUrl?: string;
  /**
   * The commit and pull request this run gates. The server never picks a run of the same commit or
   * pull request as the automatic baseline. Left out, it is read from the CI's variables
   * (GITHUB_SHA and GITHUB_REF on GitHub Actions, CI_COMMIT_SHA and CI_MERGE_REQUEST_IID on GitLab);
   * `{}` sends none.
   */
  revision?: EvalRevision;
}

export interface EvalRevision {
  commit?: string;
  pullRequest?: string;
}

const REVISION_KEYS = ["commit", "pullRequest"] as const;
const GITHUB_PULL_REF = /^refs\/pull\/(\d+)\//;

/**
 * The commit and the pull request this CI job runs on, from the CI's own variables: GitHub
 * Actions gives GITHUB_SHA and, on a pull request, GITHUB_REF=refs/pull/<n>/merge; GitLab gives
 * CI_COMMIT_SHA and, in a merge request pipeline, CI_MERGE_REQUEST_IID.
 */
export function ciRevision(env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {}): EvalRevision {
  const revision: EvalRevision = {};
  const commit = env.GITHUB_SHA || env.CI_COMMIT_SHA;
  if (commit) revision.commit = commit;
  const pull = GITHUB_PULL_REF.exec(env.GITHUB_REF ?? "")?.[1] || env.CI_MERGE_REQUEST_IID;
  if (pull) revision.pullRequest = pull;
  return revision;
}

function runRevision(value: unknown): EvalRevision {
  if (value === undefined || value === null) return ciRevision();
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("revision must be an object such as { commit: '<sha>', pullRequest: '42' }");
  }
  const unknown = Object.keys(value).filter((key) => !(REVISION_KEYS as readonly string[]).includes(key));
  if (unknown.length) throw new Error(`revision takes commit and pullRequest, not ${unknown.map((k) => `'${k}'`).join(", ")}`);
  const out: EvalRevision = {};
  for (const key of REVISION_KEYS) {
    const item = (value as Record<string, unknown>)[key];
    if (item === undefined || item === null) continue;
    if (typeof item !== "string" || !item || item.length > 200) {
      throw new Error(`revision.${key} must be a non-empty string of at most 200 characters`);
    }
    out[key] = item;
  }
  return out;
}

export interface EvalRowResult {
  rowIndex?: number;
  input?: unknown;
  output?: string;
  target?: unknown;
  metrics?: Array<{ metricName?: string; score?: number | null; status?: string; [key: string]: unknown }>;
  localScores?: LocalScore[];
  overallScore?: number | null;
  passed?: boolean | null;
  status?: string;
  error?: string;
  counts?: Partial<Record<(typeof COUNT_KEYS)[number], number>>;
  [key: string]: unknown;
}

export interface EvalSummary {
  jobId: string | null;
  jobIds: Array<string | null>;
  name: string;
  datasetHash: string | null;
  totalRows: number;
  averageScore: number | null;
  passRate: number | null;
  counts: Record<string, number> | null;
  indeterminateRows: number | null;
  erroredRows: number | null;
  scoringVersion: number | null;
  overallScores: Record<string, number | null> | null;
  gateResult: Record<string, unknown> | null;
  results: EvalRowResult[];
  comparison: Record<string, unknown> | null;
  hyperparameters: Record<string, unknown> | null;
  localScores: Record<string, Array<number | null>>;
  runId: string | null;
  url: string | null;
}

export class EvalResult implements EvalSummary {
  readonly jobId: string | null;
  readonly jobIds: Array<string | null>;
  readonly name: string;
  readonly datasetHash: string | null;
  readonly totalRows: number;
  readonly averageScore: number | null;
  readonly passRate: number | null;
  readonly counts: Record<string, number> | null;
  readonly indeterminateRows: number | null;
  readonly erroredRows: number | null;
  readonly scoringVersion: number | null;
  readonly overallScores: Record<string, number | null> | null;
  readonly gateResult: Record<string, unknown> | null;
  readonly results: EvalRowResult[];
  readonly comparison: Record<string, unknown> | null;
  readonly hyperparameters: Record<string, unknown> | null;
  readonly localScores: Record<string, Array<number | null>>;
  readonly runId: string | null;
  readonly url: string | null;

  constructor(summary: EvalSummary) {
    this.jobId = summary.jobId;
    this.jobIds = summary.jobIds;
    this.name = summary.name;
    this.datasetHash = summary.datasetHash;
    this.totalRows = summary.totalRows;
    this.averageScore = summary.averageScore;
    this.passRate = summary.passRate;
    this.counts = summary.counts;
    this.indeterminateRows = summary.indeterminateRows;
    this.erroredRows = summary.erroredRows;
    this.scoringVersion = summary.scoringVersion;
    this.overallScores = summary.overallScores;
    this.gateResult = summary.gateResult;
    this.results = summary.results;
    this.comparison = summary.comparison;
    this.hyperparameters = summary.hyperparameters;
    this.localScores = summary.localScores;
    this.runId = summary.runId;
    this.url = summary.url;
  }

  get passed(): boolean | null {
    const value = this.gateResult?.passed;
    return typeof value === "boolean" ? value : null;
  }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isErrored(row: EvalRowResult): boolean {
  return Boolean(row.error) || row.status === "error";
}

function aggregate(rows: EvalRowResult[]) {
  const counts: Record<string, number> = Object.fromEntries(COUNT_KEYS.map((k) => [k, 0]));
  let scoreSum = 0;
  let scored = 0, passed = 0, failed = 0, indeterminate = 0, errored = 0;
  for (const row of rows) {
    for (const key of COUNT_KEYS) counts[key] += row.counts?.[key] ?? 0;
    if (isErrored(row)) {
      errored += 1;
      continue;
    }
    if (isFiniteNumber(row.overallScore)) {
      scoreSum += row.overallScore;
      scored += 1;
    }
    if (row.passed === true) passed += 1;
    else if (row.passed === false) failed += 1;
    else indeterminate += 1;
  }
  const decided = passed + failed;
  return {
    averageScore: scored ? scoreSum / scored : null,
    passRate: decided ? passed / decided : null,
    counts,
    indeterminateRows: indeterminate,
    erroredRows: errored,
  };
}

function perMetricAverages(rows: EvalRowResult[]): Record<string, number | null> {
  const tallies = new Map<string, number[]>();
  for (const row of rows) {
    if (isErrored(row)) continue;
    for (const metric of row.metrics ?? []) {
      if (!metric.metricName) continue;
      const bucket = tallies.get(metric.metricName) ?? [];
      if (isFiniteNumber(metric.score) && (metric.status === undefined || metric.status === "ok")) bucket.push(metric.score);
      tallies.set(metric.metricName, bucket);
    }
  }
  return Object.fromEntries([...tallies].map(([name, values]) => [name, values.length ? values.reduce((a, b) => a + b, 0) / values.length : null]));
}

function splitEvaluators(evaluators: Array<string | LocalEvaluator>): { ruleIds: string[]; local: Array<[string, LocalEvaluator]> } {
  const ruleIds: string[] = [];
  const local: Array<[string, LocalEvaluator]> = [];
  const labels = new Set<string>();
  evaluators.forEach((entry, index) => {
    if (typeof entry === "string" && RULE_ID.test(entry)) {
      ruleIds.push(entry);
      return;
    }
    if (typeof entry === "function") {
      let label = entry.name || `evaluator_${index}`;
      if (labels.has(label)) label = `${label}_${index}`;
      labels.add(label);
      local.push([label, entry]);
      return;
    }
    throw new Error(`evaluators[${index}] is neither a server rule id (24 hex chars) nor a function`);
  });
  return { ruleIds, local };
}

function collectionIdsOf(collections: readonly string[]): string[] {
  // A lone id would otherwise be read one character at a time.
  if (typeof collections === "string") throw new Error("collections must be an array of collection ids, not a single string");
  return Array.from(collections, (entry, index) => {
    if (typeof entry === "string" && RULE_ID.test(entry)) return entry;
    throw new Error(`collections[${index}] is not a collection id (24 hex chars)`);
  });
}

// Only the shape is checked here: the server reads the messages and tools and
// reports a row it cannot use, so a deep check would only duplicate it.
function agentFields(row: EvalRow, index: number): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const [key, alias] of AGENT_FIELDS) {
    const name = row[key] !== undefined && row[key] !== null ? key : alias;
    const value = row[name];
    if (value === undefined || value === null) continue;
    if (AGENT_LISTS.has(key)) {
      if (!Array.isArray(value)) throw new TypeError(`data[${index}].${name} must be an array, got ${typeof value}`);
    } else if (typeof value !== "string") {
      throw new TypeError(`data[${index}].${name} must be a string, got ${typeof value}`);
    } else if (AGENT_IDS.has(key) && !value.trim()) {
      throw new Error(`data[${index}].${name} is empty; pass an id or leave the field out`);
    }
    if ((value as string | unknown[]).length) fields[key] = AGENT_LISTS.has(key) ? [...(value as unknown[])] : value;
  }
  return fields;
}

function buildRows(data: Iterable<EvalRow>, task?: (row: EvalRow) => string): { source: EvalRow[]; outputs: string[] } {
  const source: EvalRow[] = [];
  const outputs: string[] = [];
  let index = 0;
  for (const row of data) {
    if (row.input === undefined || row.input === null) throw new Error(`data[${index}] has no 'input'`);
    agentFields(row, index);
    const output = task ? task(row) : row.output;
    if (output === undefined || output === null) throw new Error(`data[${index}] has no 'output' and no task was given`);
    source.push(row);
    outputs.push(output);
    index += 1;
  }
  if (!source.length) throw new Error("data is empty");
  return { source, outputs };
}

function localEntry(label: string, value: LocalScoreValue): LocalScore | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return { name: label, score: value ? 1 : 0, passed: value };
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`local evaluator '${label}' returned ${value}; expected a finite number`);
    return { name: label, score: value };
  }
  if (typeof value === "object") {
    const detail = value as LocalScoreDetail;
    let score: number | undefined;
    if (typeof detail.score === "boolean") score = detail.score ? 1 : 0;
    else if (isFiniteNumber(detail.score)) score = detail.score;
    else if (typeof detail.passed === "boolean") score = detail.passed ? 1 : 0;
    if (score === undefined) {
      throw new Error(`local evaluator '${label}' returned an object without a numeric 'score' or a boolean 'passed'`);
    }
    const entry: LocalScore = { name: detail.name || label, score };
    if (typeof detail.passed === "boolean") entry.passed = detail.passed;
    if (detail.reason !== undefined && detail.reason !== null) entry.reason = String(detail.reason);
    return entry;
  }
  throw new Error(`local evaluator '${label}' returned ${String(value)}; expected a number, a boolean, null or an object`);
}

function runLocal(
  local: Array<[string, LocalEvaluator]>,
  source: EvalRow[],
  outputs: string[],
): { localScores: Record<string, Array<number | null>>; localEntries: LocalScore[][] } {
  const localScores: Record<string, Array<number | null>> = Object.fromEntries(local.map(([label]) => [label, []]));
  const localEntries: LocalScore[][] = [];
  source.forEach((row, index) => {
    const entries: LocalScore[] = [];
    for (const [label, fn] of local) {
      const entry = localEntry(label, fn(row, outputs[index]));
      localScores[label].push(entry === null ? null : entry.score);
      if (entry !== null) entries.push(entry);
    }
    localEntries.push(entries);
  });
  return { localScores, localEntries };
}

// One retrieved document is a string; spreading it would send one character per entry.
function contextList(context: string | unknown[]): unknown[] {
  return typeof context === "string" ? [context] : [...context];
}

function rowMetadata(row: EvalRow): Record<string, unknown> {
  const metadata: Record<string, unknown> =
    row.metadata && typeof row.metadata === "object" ? { ...row.metadata } : {};
  if (row.context !== undefined && row.context !== null) metadata.context = contextList(row.context);
  return metadata;
}

class RunSpec {
  constructor(
    private readonly opts: EvalOptions,
    readonly ruleIds: string[],
    readonly collectionIds: string[],
    private readonly revision: EvalRevision = {},
  ) {}

  private withRevision(body: Record<string, unknown>): Record<string, unknown> {
    if (Object.keys(this.revision).length) body.revision = { ...this.revision };
    return body;
  }

  get name(): string {
    return this.opts.name;
  }

  get gate(): EvalGate | undefined {
    return this.opts.gate;
  }

  private judgeAndHyperparameters(): Record<string, unknown> {
    const body: Record<string, unknown> = {};
    if (this.opts.judgeModelConfigId !== undefined) body.judgeModelConfigId = this.opts.judgeModelConfigId;
    if (this.opts.judgeModel !== undefined) body.judgeModelName = this.opts.judgeModel;
    if (this.opts.hyperparameters !== undefined) body.hyperparameters = { ...this.opts.hyperparameters };
    return body;
  }

  createBody(): Record<string, unknown> {
    const body: Record<string, unknown> = { name: this.opts.name, ruleIds: [...this.ruleIds] };
    if (this.collectionIds.length) body.collectionIds = [...this.collectionIds];
    Object.assign(body, this.judgeAndHyperparameters());
    if (this.opts.baselineJobId !== undefined) body.baselineJobId = this.opts.baselineJobId;
    if (this.opts.autoBaseline !== undefined) body.autoBaseline = this.opts.autoBaseline;
    return this.withRevision(body);
  }

  completeBody(): Record<string, unknown> {
    return this.opts.gate !== undefined ? { gate: { ...this.opts.gate } } : {};
  }

  legacyBody(rows: Array<Record<string, unknown>>, single: boolean): Record<string, unknown> {
    const body: Record<string, unknown> = { name: this.opts.name, ruleIds: [...this.ruleIds], rows };
    Object.assign(body, this.judgeAndHyperparameters());
    if (single && this.opts.baselineJobId !== undefined) body.baselineJobId = this.opts.baselineJobId;
    if (single && this.opts.gate !== undefined) body.gate = { ...this.opts.gate };
    if (single && this.opts.autoBaseline !== undefined) body.autoBaseline = this.opts.autoBaseline;
    return this.withRevision(body);
  }
}

class RunRows {
  constructor(
    private readonly source: EvalRow[],
    private readonly outputs: string[],
    readonly localScores: Record<string, Array<number | null>>,
    private readonly localEntries: LocalScore[][],
    private readonly batchSize: number,
  ) {}

  get length(): number {
    return this.outputs.length;
  }

  batches(): Array<[number, number]> {
    const spans: Array<[number, number]> = [];
    for (let start = 0; start < this.outputs.length; start += this.batchSize) {
      spans.push([start, Math.min(start + this.batchSize, this.outputs.length)]);
    }
    return spans;
  }

  appendPayload(start: number, stop: number): Array<Record<string, unknown>> {
    const payload: Array<Record<string, unknown>> = [];
    for (let index = start; index < stop; index += 1) {
      const row = this.source[index];
      const item: Record<string, unknown> = { rowIndex: index, input: row.input, output: this.outputs[index] };
      const expected = row.expected ?? row.target;
      if (expected !== undefined && expected !== null) item.expected = expected;
      Object.assign(item, agentFields(row, index));
      const metadata = rowMetadata(row);
      if (Object.keys(metadata).length) item.metadata = metadata;
      if (this.localEntries[index].length) item.localScores = this.localEntries[index];
      payload.push(item);
    }
    return payload;
  }

  legacyPayload(start: number, stop: number): Array<Record<string, unknown>> {
    const payload: Array<Record<string, unknown>> = [];
    for (let index = start; index < stop; index += 1) {
      const row = this.source[index];
      const item: Record<string, unknown> = { input: row.input, output: this.outputs[index] };
      const target = row.target ?? row.expected;
      if (target !== undefined && target !== null) item.target = target;
      if (row.context !== undefined && row.context !== null) item.context = contextList(row.context);
      payload.push(item);
    }
    return payload;
  }
}

interface PostResult {
  ok: boolean;
  status: number;
  body: Record<string, any>;
  text: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class RunApi {
  constructor(
    private readonly client: EvalKitClient,
    private readonly base: string,
    private readonly timeoutMs: number,
  ) {}

  async post(path: string, body: Record<string, unknown>): Promise<PostResult> {
    const res = await fetchSameOrigin(this.base + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Subscription-Key": this.client.options.subscriptionKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return { ok: false, status: res.status, body: {}, text };
    }
    const parsed = (await res.json().catch(() => ({}))) as Record<string, any>;
    return { ok: true, status: res.status, body: parsed ?? {}, text: "" };
  }

  async postWithRetry(path: string, body: Record<string, unknown>): Promise<PostResult> {
    let last: PostResult | null = null;
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      last = await this.post(path, body);
      if (last.ok || last.status < 500) return last;
      if (attempt < RETRY_DELAYS_MS.length) await sleep(RETRY_DELAYS_MS[attempt]);
    }
    return last as PostResult;
  }
}

// The server's reason ("Evaluation rule(s) not found: ...") is what says what to fix;
// the raw body is the fallback when there is none.
function failure(result: PostResult): Error {
  return new Error(`Eval failed ${result.status}: ${serverMessage(result.text) ?? result.text}`);
}

function serverMessage(text: string): string | null {
  try {
    const message = (JSON.parse(text) as { message?: unknown } | null)?.message;
    const joined = Array.isArray(message) ? message.map(String).join("; ") : message;
    return typeof joined === "string" && joined ? joined : null;
  } catch {
    return null;
  }
}

function isQuiet(): boolean {
  const raw = typeof process !== "undefined" ? process.env.EVALKIT_QUIET : undefined;
  return TRUTHY.has(String(raw ?? "").trim().toLowerCase());
}

function announce(url: string): void {
  if (isQuiet()) return;
  const line = `[evalkit] evaluation run: ${url}`;
  if (typeof process !== "undefined" && process.stdout && typeof process.stdout.write === "function") {
    process.stdout.write(`${line}\n`);
    return;
  }
  console.log(line);
}

const rowsEndpointSupport = new WeakMap<EvalKitClient, boolean>();

function summaryResult(spec: RunSpec, rows: RunRows, runId: string, url: string | null, summary: Record<string, any>): EvalResult {
  const jobId = (summary.jobId as string | undefined) ?? runId;
  return new EvalResult({
    jobId,
    jobIds: [jobId],
    name: (summary.name as string | undefined) ?? spec.name,
    datasetHash: summary.datasetHash ?? null,
    totalRows: typeof summary.totalRows === "number" ? summary.totalRows : rows.length,
    averageScore: summary.averageScore ?? null,
    passRate: summary.passRate ?? null,
    counts: summary.counts ?? null,
    indeterminateRows: summary.indeterminateRows ?? null,
    erroredRows: summary.erroredRows ?? null,
    scoringVersion: summary.scoringVersion ?? null,
    overallScores: summary.overallScores ?? null,
    gateResult: summary.gateResult ?? null,
    results: [...((summary.results as EvalRowResult[] | undefined) ?? [])],
    comparison: summary.comparison ?? null,
    hyperparameters: summary.hyperparameters ?? null,
    localScores: rows.localScores,
    runId,
    url,
  });
}

async function runAppended(
  api: RunApi,
  client: EvalKitClient,
  spec: RunSpec,
  rows: RunRows,
): Promise<EvalResult | null> {
  const created = await api.post("/evaluation-runs", spec.createBody());
  if (!created.ok) throw failure(created);
  const runId = created.body.runId as string | undefined;
  if (!runId) throw new Error("[evalkit] POST /evaluation-runs answered without a runId");
  // A server that predates collections drops the field without an error and would
  // score only the rule ids; the rule list it echoes is how a newer one answers.
  if (spec.collectionIds.length && !Array.isArray(created.body.ruleIds)) {
    throw new Error(
      `[evalkit] this EvalKit server does not support collections, so run ${runId} would score none of their rules; ` +
        "upgrade the server, or pass the collection's rule ids in evaluators",
    );
  }
  const url = (created.body.url as string | undefined) ?? null;
  if (url) announce(url);

  for (const [start, stop] of rows.batches()) {
    const appended = await api.postWithRetry(`/evaluation-runs/${runId}/rows`, { rows: rows.appendPayload(start, stop) });
    if (appended.ok) continue;
    // The single-call fallback cannot carry collections: fail rather than score a
    // different set of evaluators.
    if (appended.status === 404 && !spec.collectionIds.length) {
      rowsEndpointSupport.set(client, false);
      return null;
    }
    throw failure(appended);
  }
  rowsEndpointSupport.set(client, true);

  const completed = await api.post(`/evaluation-runs/${runId}/complete`, spec.completeBody());
  if (!completed.ok) throw failure(completed);
  return summaryResult(spec, rows, runId, url, completed.body);
}

function assemble(spec: RunSpec, rows: RunRows, sizes: number[], responses: Array<Record<string, any>>): EvalResult {
  const first = responses[0];
  const jobIds = responses.map((r) => r.jobId ?? null);
  if (responses.length === 1) {
    return new EvalResult({
      jobId: first.jobId ?? null,
      jobIds,
      name: first.name ?? spec.name,
      datasetHash: first.datasetHash ?? null,
      totalRows: first.totalRows ?? 0,
      averageScore: first.averageScore ?? null,
      passRate: first.passRate ?? null,
      counts: first.counts ?? null,
      indeterminateRows: first.indeterminateRows ?? null,
      erroredRows: first.erroredRows ?? null,
      scoringVersion: first.scoringVersion ?? null,
      overallScores: first.overallScores ?? null,
      gateResult: first.gateResult ?? null,
      results: [...(first.results ?? [])],
      comparison: first.comparison ?? null,
      hyperparameters: first.hyperparameters ?? null,
      localScores: rows.localScores,
      runId: null,
      url: null,
    });
  }
  const results: EvalRowResult[] = [];
  let offset = 0;
  sizes.forEach((size, i) => {
    for (const row of responses[i].results ?? []) {
      const copy = { ...row };
      if (typeof copy.rowIndex === "number") copy.rowIndex += offset;
      results.push(copy);
    }
    offset += size;
  });
  const rollup = aggregate(results);
  return new EvalResult({
    jobId: jobIds[0],
    jobIds,
    name: spec.name,
    datasetHash: null,
    totalRows: results.length,
    averageScore: rollup.averageScore,
    passRate: rollup.passRate,
    counts: rollup.counts,
    indeterminateRows: rollup.indeterminateRows,
    erroredRows: rollup.erroredRows,
    scoringVersion: first.scoringVersion ?? null,
    overallScores: perMetricAverages(results),
    gateResult: null,
    results,
    comparison: null,
    hyperparameters: first.hyperparameters ?? null,
    localScores: rows.localScores,
    runId: null,
    url: null,
  });
}

async function runLegacy(api: RunApi, spec: RunSpec, rows: RunRows): Promise<EvalResult> {
  const batches = rows.batches();
  const single = batches.length === 1;
  const sizes: number[] = [];
  const responses: Array<Record<string, any>> = [];
  for (const [start, stop] of batches) {
    const result = await api.post("/evaluation-runs", spec.legacyBody(rows.legacyPayload(start, stop), single));
    if (!result.ok) throw failure(result);
    sizes.push(stop - start);
    responses.push(result.body);
  }
  return assemble(spec, rows, sizes, responses);
}

export async function Eval(client: EvalKitClient, opts: EvalOptions): Promise<EvalResult> {
  if (typeof fetch === "undefined") throw new Error("[evalkit] global fetch is required (Node 18+)");
  const batchSize = opts.batchSize ?? MAX_ROWS_PER_BATCH;
  if (batchSize < 1) throw new Error("batchSize must be at least 1");
  const revision = runRevision(opts.revision);

  const { ruleIds, local } = splitEvaluators(opts.evaluators ?? []);
  const collectionIds = collectionIdsOf(opts.collections ?? []);
  if (!ruleIds.length && !collectionIds.length) {
    throw new Error("name at least one server evaluator: a rule id in evaluators or a collection id in collections");
  }
  const { source, outputs } = buildRows(opts.data, opts.task);
  const { localScores, localEntries } = runLocal(local, source, outputs);

  const spec = new RunSpec(opts, ruleIds, collectionIds, revision);
  const rows = new RunRows(source, outputs, localScores, localEntries, Math.min(batchSize, MAX_ROWS_PER_BATCH));

  const base = (opts.apiUrl ?? process.env.EVALKIT_API_URL ?? client.options.apiUrl).replace(/\/$/, "");
  const api = new RunApi(client, base, opts.timeoutMs ?? 600_000);

  // Collections exist only on the appended path, so a client once served by an older
  // deployment still tries it for them; that server then refuses with a clear error.
  if (collectionIds.length || rowsEndpointSupport.get(client) !== false) {
    const appended = await runAppended(api, client, spec, rows);
    if (appended) return appended;
  }
  return runLegacy(api, spec, rows);
}
