import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

const GIT_TIMEOUT_MS = 10_000;

export class MalformedFile extends Error {}

export type JsonObject = Record<string, unknown>;

export function readJson(path: string): JsonObject {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, "utf8");
  if (!text.trim()) return {};
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new MalformedFile(`${path} is not valid JSON (${(error as Error).message}); fix it before installing`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new MalformedFile(`${path} must contain a JSON object`);
  return data as JsonObject;
}

export function writeAtomic(path: string, text: string, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmpDir = mkdtempSync(join(dirname(path), `.${basename(path)}.`));
  const tmp = join(tmpDir, "next");
  try {
    writeFileSync(tmp, text);
    if (mode !== undefined) chmodSync(tmp, mode);
    else if (existsSync(path)) chmodSync(tmp, statSync(path).mode & 0o777);
    renameSync(tmp, path);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function writeJson(path: string, data: JsonObject, mode?: number): void {
  writeAtomic(path, JSON.stringify(data, null, 2) + "\n", mode);
}

export function fileMode(path: string): number | undefined {
  try {
    return statSync(path).mode & 0o777;
  } catch {
    return undefined;
  }
}

function git(cwd: string, ...args: string[]) {
  return spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
}

/** Resolves symlinks in the part of `path` that exists, so it compares with git's own top level. */
function realPath(path: string): string {
  let head = path;
  const tail: string[] = [];
  while (!existsSync(head) && dirname(head) !== head) {
    tail.unshift(basename(head));
    head = dirname(head);
  }
  return join(realpathSync(head), ...tail);
}

function ignorePattern(rel: string): string {
  return "/" + rel.replace(/[*?[\\]/g, (ch) => `\\${ch}`);
}

/**
 * Makes sure git leaves `path`, a file about to receive the subscription key, out of commits.
 *
 * Returns a note for the install output, or undefined when the file is not inside a git work
 * tree. A file git does not ignore yet gets an entry in the repository's own `info/exclude`,
 * which is never committed or pushed, so the guarantee does not depend on the team's
 * `.gitignore`. Throws when git already tracks the file: no ignore rule keeps a tracked file out
 * of the next commit, so the key must not go there.
 */
export function keepOutOfGit(path: string, dryRun: boolean): string | undefined {
  let start = dirname(path);
  while (!existsSync(start) && dirname(start) !== start) start = dirname(start);
  const top = git(start, "rev-parse", "--show-toplevel");
  if (top.error) {
    const missing = (top.error as NodeJS.ErrnoException).code === "ENOENT";
    return missing ? undefined : `could not ask git whether it ignores ${path}; make sure it stays out of commits`;
  }
  if (top.status !== 0 || !top.stdout.trim()) return undefined;
  const root = realpathSync(top.stdout.trim());
  const rel = relative(root, realPath(path)).split(sep).join("/");
  if (!rel || rel.startsWith("../") || isAbsolute(rel)) return undefined;
  if (git(root, "ls-files", "--error-unmatch", "--", `:(literal)${rel}`).status === 0) {
    throw new Error(
      `git tracks ${path}, so the subscription key would go into a commit; untrack it first (git rm --cached ${rel}) or install with --scope user`,
    );
  }
  if (git(root, "check-ignore", "-q", "--", rel).status === 0) return "git already ignores it";
  const where = git(root, "rev-parse", "--git-path", "info/exclude");
  const found = where.status === 0 ? where.stdout.trim() : "";
  if (!found) return `could not find the repository's info/exclude; add ${rel} to .gitignore yourself`;
  const exclude = isAbsolute(found) ? found : join(root, found);
  const insideRoot = relative(root, exclude);
  const shown = insideRoot && !insideRoot.startsWith("..") ? insideRoot.split(sep).join("/") : exclude;
  const pattern = ignorePattern(rel);
  if (dryRun) return `would add ${pattern} to ${shown}, so git keeps it out of commits`;
  mkdirSync(dirname(exclude), { recursive: true });
  const existing = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
  const lead = !existing || existing.endsWith("\n") ? "" : "\n";
  appendFileSync(exclude, `${lead}# evalkit coding install: this file holds an EvalKit subscription key\n${pattern}\n`);
  return `added ${pattern} to ${shown}, so git keeps it out of commits`;
}

export function setNested(data: JsonObject, keys: string[], value: unknown): void {
  let cursor = data;
  for (const key of keys.slice(0, -1)) {
    const next = cursor[key];
    if (!next || typeof next !== "object" || Array.isArray(next)) cursor[key] = {};
    cursor = cursor[key] as JsonObject;
  }
  cursor[keys[keys.length - 1]] = value;
}

export function getNested(data: JsonObject, keys: string[]): { found: boolean; value: unknown } {
  let cursor: unknown = data;
  for (const key of keys) {
    if (!cursor || typeof cursor !== "object" || !(key in (cursor as JsonObject))) return { found: false, value: undefined };
    cursor = (cursor as JsonObject)[key];
  }
  return { found: true, value: cursor };
}

export function deleteNested(data: JsonObject, keys: string[]): void {
  const parents: JsonObject[] = [];
  let cursor: unknown = data;
  for (const key of keys.slice(0, -1)) {
    if (!cursor || typeof cursor !== "object" || !(key in (cursor as JsonObject))) return;
    parents.push(cursor as JsonObject);
    cursor = (cursor as JsonObject)[key];
  }
  if (cursor && typeof cursor === "object") delete (cursor as JsonObject)[keys[keys.length - 1]];
  for (let i = parents.length - 1; i >= 0; i--) {
    const child = parents[i][keys[i]];
    if (child && typeof child === "object" && Object.keys(child as JsonObject).length === 0) delete parents[i][keys[i]];
  }
}

export function replaceMarkerBlock(text: string, begin: string, end: string, block: string | null): string {
  const lines = text.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  let start = -1, stop = -1;
  lines.forEach((line, index) => {
    if (line.trim() === begin && start < 0) start = index;
    else if (line.trim() === end && start >= 0 && stop < 0) stop = index;
  });
  if (start >= 0 && stop >= 0) {
    lines.splice(start, stop - start + 1);
    if (start > 0 && lines[start - 1].trim() === "" && (start >= lines.length || lines[start].trim() === "")) lines.splice(start - 1, 1);
  }
  while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
  if (block !== null) {
    if (lines.length && lines[lines.length - 1].trim() !== "") lines.push("");
    lines.push(begin, ...block.split("\n"), end);
  }
  return lines.length ? lines.join("\n") + "\n" : "";
}

export function hasTomlTableOutside(text: string, table: string, begin: string, end: string): boolean {
  let inside = false;
  for (const line of text.split(/\r?\n/)) {
    const stripped = line.trim();
    if (stripped === begin) inside = true;
    else if (stripped === end) inside = false;
    else if (!inside && stripped.startsWith(`[${table}]`)) return true;
  }
  return false;
}
