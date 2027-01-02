import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { PROFILE_FOLDER } from "./browserProfile.js";
import { SECRETS_FILE } from "./policy.js";
import { allSecretsFiles, hideSecrets, secretHider } from "./secrets.js";

// The tools a worker can call. Every path is checked against the project folder after resolving symlinks, and
// model input is validated here, since streamed tool input is not validated by the API.

const MAX_READ_BYTES = 100_000;
/** Lines `read_file` returns when no limit is given. A long file is read in parts instead of filling the context. */
const DEFAULT_READ_LINES = 2_000;
const MAX_OUTPUT_CHARS = 20_000;
const MAX_LIST_ENTRIES = 500;
const MAX_SEARCH_MATCHES = 200;
/** Larger files are skipped by `search`, which then says so. */
const MAX_SEARCH_BYTES = 10_000_000;
/** A matching line longer than this (minified code, data) is cut around the match. */
const MAX_MATCH_CHARS = 500;
const COMMAND_TIMEOUT_MS = 60_000;
const SKIP_DIRS = new Set([".git", "node_modules", "dist", PROFILE_FOLDER]);

const schemas = {
  list_files: z.object({
    path: z.string().describe('Folder relative to the project root, e.g. "."'),
    depth: z.number().int().min(1).optional().describe("How many folder levels to go down. Default: all"),
  }),
  read_file: z.object({
    path: z.string(),
    offset: z.number().int().min(1).optional().describe("First line to read, counted from 1"),
    limit: z.number().int().min(1).optional().describe(`How many lines to read. Default ${DEFAULT_READ_LINES}`),
  }),
  search: z.object({
    pattern: z.string().describe("JavaScript regular expression"),
    path: z.string().describe("Folder or file to search, relative to the project root"),
  }),
  edit_file: z.object({
    path: z.string(),
    old_string: z.string().describe("Exact text to replace; must appear once. Empty to create a new file."),
    new_string: z.string(),
  }),
  run_command: z.object({ command: z.string().describe("Shell command, run from the project root") }),
};

export type ToolName = keyof typeof schemas;

const descriptions: Record<ToolName, string> = {
  list_files:
    "List files under a folder in the project, recursively. Skips .git, node_modules and dist. Folders below `depth` show as `name/`.",
  read_file:
    "Read a text file in the project. For a long file, read only the lines you need with offset and limit; search gives line numbers.",
  search: "Search project files for a regular expression. Returns file:line: text for each match. Skips .env files.",
  edit_file:
    "Replace one exact occurrence of old_string with new_string in a file. With an empty old_string, creates the file.",
  run_command: "Run a shell command in the project root, e.g. the test suite. 60 second timeout. Background processes are stopped when the command ends.",
};

export const toolDefinitions: Anthropic.Beta.BetaTool[] = (Object.keys(schemas) as ToolName[]).map((name) => ({
  name,
  description: descriptions[name],
  input_schema: z.toJSONSchema(schemas[name]) as Anthropic.Beta.BetaTool.InputSchema,
  eager_input_streaming: true,
}));

export interface ToolResult {
  content: string;
  isError: boolean;
}

export async function runTool(root: string, name: string, input: unknown): Promise<ToolResult> {
  if (!(name in schemas)) return { content: `Unknown tool: ${name}`, isError: true };
  const parsed = schemas[name as ToolName].safeParse(input);
  if (!parsed.success) return { content: `Invalid input: ${parsed.error.message}`, isError: true };
  try {
    const realRoot = await fs.realpath(root);
    const content = await handlers[name as ToolName](realRoot, parsed.data as never);
    return { content: hideSecrets(realRoot, content), isError: false };
  } catch (err) {
    return { content: hideSecrets(root, err instanceof Error ? err.message : String(err)), isError: true };
  }
}

const handlers: { [K in ToolName]: (root: string, input: z.infer<(typeof schemas)[K]>) => Promise<string> } = {
  async list_files(root, { path: rel, depth = Infinity }) {
    const start = await insideRoot(root, rel);
    const out: string[] = [];
    async function walk(dir: string, level: number) {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        if (out.length >= MAX_LIST_ENTRIES) return;
        if (SKIP_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (!entry.isDirectory()) out.push(path.relative(root, full));
        else if (level < depth) await walk(full, level + 1);
        else out.push(`${path.relative(root, full)}/`);
      }
    }
    await walk(start, 1);
    return out.length ? out.join("\n") : "(no files)";
  },

  async read_file(root, { path: rel, offset = 1, limit = DEFAULT_READ_LINES }) {
    const file = await insideRoot(root, rel);
    // Secrets are hidden in the whole file first: a part could start or end inside one.
    const raw = await fs.readFile(file);
    const buf = allSecretsFiles(root).length ? Buffer.from(hideSecrets(root, raw.toString("utf8"))) : raw;
    // Line breaks are found in the bytes, and only the lines asked for are decoded, so a huge log or data file costs
    // a scan rather than one giant string.
    const breaks: number[] = [];
    for (let at = buf.indexOf(10); at !== -1; at = buf.indexOf(10, at + 1)) breaks.push(at);
    const total = breaks.length + 1;
    if (offset > total) throw new Error(`${rel} has only ${total} lines`);
    const end = Math.min(total, offset - 1 + limit);
    const from = offset === 1 ? 0 : breaks[offset - 2]! + 1;
    const to = end === total ? buf.length : breaks[end - 1]!;
    let text = buf.subarray(from, Math.min(to, from + MAX_READ_BYTES)).toString("utf8");
    let last = end;
    let longLine = false;
    // Long lines (minified code, data) are still capped by size. The cut falls on a line break, so the footer's range
    // is exactly what was returned and the next offset skips nothing.
    if (to - from > MAX_READ_BYTES) {
      const br = text.lastIndexOf("\n");
      if (br >= 0) {
        text = text.slice(0, br);
        last = offset + text.split("\n").length - 1;
      } else {
        last = offset;
        longLine = true;
      }
    }
    // Plain text, no line numbers, so it can be copied into edit_file as is. Only a partial read says what it left out.
    if (offset === 1 && last === total && !longLine) return text;
    const cutNote = longLine ? `; line ${offset} is over ${MAX_READ_BYTES} bytes and was cut` : "";
    return `${text}\n[lines ${offset}-${last} of ${total}${cutNote}; read more with offset and limit]`;
  },

  async search(root, { pattern, path: rel }) {
    const re = new RegExp(pattern);
    const start = await insideRoot(root, rel);
    const matches: string[] = [];
    const skipped: string[] = [];
    const realRoot = await fs.realpath(root);
    const hide = secretHider(root);
    let secrets = false;
    let outside = false;
    async function visit(p: string) {
      if (matches.length >= MAX_SEARCH_MATCHES) return;
      // A link counts as what it points to; one that points nowhere has nothing to search.
      const real = await fs.realpath(p).catch(() => null);
      if (real === null && p !== start) return;
      if (real !== null && real !== realRoot && !real.startsWith(realRoot + path.sep)) {
        outside = true;
        return;
      }
      // Agents never read a secrets file (policy.ts).
      if (SECRETS_FILE.test(p) || SECRETS_FILE.test(real ?? p)) {
        secrets = true;
        return;
      }
      const stat = await fs.stat(p);
      if (stat.isDirectory()) {
        for (const name of await fs.readdir(p)) if (!SKIP_DIRS.has(name)) await visit(path.join(p, name));
        return;
      }
      if (stat.size > MAX_SEARCH_BYTES) {
        skipped.push(path.relative(root, p));
        return;
      }
      // Searched with its secrets hidden, or a pattern could test what one looks like, and a cut could split one.
      const text = hide(await fs.readFile(p, "utf8"));
      if (text.includes("\0")) return; // Binary, such as an image.
      text.split("\n").forEach((line, i) => {
        if (matches.length >= MAX_SEARCH_MATCHES) return;
        const at = line.search(re);
        if (at >= 0) matches.push(`${path.relative(root, p)}:${i + 1}: ${cutAround(line, at)}`);
      });
    }
    await visit(start);
    const found =
      (matches.length ? matches.join("\n") : "(no matches)") +
      (secrets ? "\n[not searched: .env files]" : "") +
      (outside ? "\n[not searched: links that leave the project]" : "");
    if (!skipped.length) return found;
    const more = skipped.length > 10 ? ` and ${skipped.length - 10} more` : "";
    return `${found}\n[not searched, over ${MAX_SEARCH_BYTES} bytes: ${skipped.slice(0, 10).join(", ")}${more}]`;
  },

  async edit_file(root, { path: rel, old_string, new_string }) {
    const file = await insideRoot(root, rel);
    if (old_string === "") {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, new_string, { flag: "wx" });
      return `Created ${rel}`;
    }
    const text = await fs.readFile(file, "utf8");
    const count = text.split(old_string).length - 1;
    if (count !== 1) throw new Error(`old_string must appear exactly once in ${rel}, found ${count}`);
    await fs.writeFile(
      file,
      text.replace(old_string, () => new_string),
    );
    return `Edited ${rel}`;
  },

  async run_command(root, { command }) {
    return (await runShell(root, command)).text;
  },
};

/** The part of a long line around its match, so one minified line can't fill the context. */
function cutAround(line: string, at: number): string {
  if (line.length <= MAX_MATCH_CHARS) return line;
  const from = Math.max(0, at - 100);
  const to = from + MAX_MATCH_CHARS;
  return `${from > 0 ? "..." : ""}${line.slice(from, to)}${to < line.length ? "..." : ""}`;
}

/**
 * Runs a shell command in `root` with a timeout, an output limit and no secrets in its environment. `text` is the
 * output plus how it ended; `ok` is true only for exit code 0. Also used by the evals to run a task's check.
 */
export function runShell(
  root: string,
  command: string,
  /** Kills the command when the run stops; the promise still waits for it to close. */
  signal?: AbortSignal,
): Promise<{ text: string; ok: boolean }> {
  return new Promise((resolve) => {
    // Its own process group, so bash and everything it starts can be killed together. Node's `timeout` signals
    // only bash, and anything left running keeps the output pipes open, so "close" would never fire.
    const child = spawn("bash", ["-c", command], { cwd: root, env: safeEnv(), detached: true });
    const group = child.pid;
    if (group) trackGroup(group);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (group) killGroup(group);
    }, COMMAND_TIMEOUT_MS);
    const stop = () => group && killGroup(group);
    if (signal?.aborted) stop();
    else signal?.addEventListener("abort", stop, { once: true });

    let output = "";
    const collect = (chunk: Buffer) => {
      if (output.length < MAX_OUTPUT_CHARS) output += chunk.toString("utf8");
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    // Background processes (a dev server, a watcher) don't outlive the command; otherwise the call never returns.
    child.on("exit", () => group && killGroup(group));
    child.on("close", (code, killedBy) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      if (group) untrackGroup(group);
      const truncated = output.length >= MAX_OUTPUT_CHARS;
      // Hidden before the output is cut, which could split a secret.
      const shown = hideSecrets(root, output, truncated).slice(0, MAX_OUTPUT_CHARS);
      const cut = truncated ? "\n[output truncated]" : "";
      const status = timedOut
        ? `killed after the ${COMMAND_TIMEOUT_MS / 1000} second timeout`
        : killedBy
          ? `killed by ${killedBy}`
          : `exit code ${code}`;
      resolve({
        text: `${shown}${cut}\n[${status}]`,
        ok: !timedOut && !killedBy && code === 0,
      });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      if (group) untrackGroup(group);
      resolve({ text: `Failed to start: ${err.message}`, ok: false });
    });
  });
}

/**
 * Resolves `rel` inside `root`, following symlinks, and throws if it ends up outside. Paths that don't exist yet
 * (new files) are checked through their nearest existing parent.
 */
async function insideRoot(root: string, rel: string): Promise<string> {
  const realRoot = await fs.realpath(root);
  const target = path.resolve(realRoot, rel);
  let existing = target;
  const rest: string[] = [];
  while (true) {
    try {
      existing = await fs.realpath(existing);
      break;
    } catch {
      rest.unshift(path.basename(existing));
      existing = path.dirname(existing);
    }
  }
  const resolved = path.join(existing, ...rest);
  const relative = path.relative(realRoot, resolved);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
    throw new Error(`Path is outside the project: ${rel}`);
  return resolved;
}

/** Only what commands need to run. API keys and other secrets never reach the agent's shell. */
/** Process groups of commands still running. A detached group doesn't get the terminal's Ctrl-C, so we pass it on. */
const runningGroups = new Set<number>();
const EXIT_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

function killGroup(group: number) {
  try {
    process.kill(-group, "SIGKILL");
  } catch {
    // ESRCH: the group has already exited.
  }
}

function killAllGroups() {
  for (const group of runningGroups) killGroup(group);
}

/** Kills the group, then exits the way the signal would have; listeners exist only while a command runs. */
function onExitSignal(signal: NodeJS.Signals) {
  killAllGroups();
  stopListening();
  process.kill(process.pid, signal);
}

function stopListening() {
  for (const s of EXIT_SIGNALS) process.off(s, onExitSignal);
  process.off("exit", killAllGroups);
}

function trackGroup(group: number) {
  if (runningGroups.size === 0) {
    for (const s of EXIT_SIGNALS) process.on(s, onExitSignal);
    process.on("exit", killAllGroups);
  }
  runningGroups.add(group);
}

function untrackGroup(group: number) {
  runningGroups.delete(group);
  if (runningGroups.size === 0) stopListening();
}

/** Also what the browser starts with. */
export function safeEnv(): NodeJS.ProcessEnv {
  const keep = ["PATH", "HOME", "LANG", "TERM", "TMPDIR", "SHELL", "USER"];
  return Object.fromEntries(keep.filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
}

/** A tool result as its text and its pictures (data URLs), for APIs that take the two apart. */
export function resultParts(content: Anthropic.Beta.BetaToolResultBlockParam["content"] = ""): {
  text: string;
  images: string[];
} {
  if (typeof content === "string") return { text: content, images: [] };
  const text: string[] = [];
  const images: string[] = [];
  for (const block of content) {
    if (block.type === "text") text.push(block.text);
    else if (block.type === "image" && block.source.type === "base64")
      images.push(`data:${block.source.media_type};base64,${block.source.data}`);
  }
  return { text: text.join("\n"), images };
}
