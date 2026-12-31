import fs from "node:fs";
import path from "node:path";
import { PROFILE_FOLDER } from "./browserProfile.js";

// Decides what happens to each tool call before it runs. Pure and synchronous on purpose: the gate node calls it
// before `interrupt()`, and that code runs again on resume, so it must have no side effects.

export type Verdict = "allow" | "ask" | "deny";

export interface Decision {
  verdict: Verdict;
  reason: string;
}

/**
 * Local secrets files (.env, .env.local, ...). Agents never read, change or name one, not even with a yes. Example and
 * template files are fine.
 */
export const SECRETS_FILE = /(^|\/)\.env(\.(?!example$|sample$|template$)[^/]+)?$/;

/** The same files named in a command, also with quotes or escapes inside the name (`.e'nv'`). */
const SECRETS_IN_COMMAND = /(^|[\s'"=/:@])\.['"\\]*e['"\\]*n['"\\]*v(?!\.(example|sample|template)\b)(\.\w+)?\b/;

/** Hands a secrets file to a program (`node --env-file=.env server.js`) without showing it. That asks. */
const ENV_FILE_FLAG = /(\b(?:node|tsx|bun|deno)\b[^;&|\n]*?[ \t]--env-file(?:-if-exists)?[ \t=])[^\s;&|]+/g;

/** A commit's message, which may mention .env without touching it. */
const COMMIT_MESSAGE =
  /(\bgit[ \t]+commit\b[^;&|\n'"]*[ \t](?:-\w*m|--message)[ \t=]+)(?:'[^']*'|"(?:[^"$`\\]|\\")*")/g;

/** Commands that are never allowed, even with approval. A backstop; asking the human is the real guard. */
const DENIED_COMMANDS: [RegExp, string][] = [
  [/\bsudo\b|\bsu\s/, "runs as another user"],
  [/\brm\s+(-\w*\s+)*-\w*[rf]\w*\s+(\/|~|\$HOME|\.\.)/, "deletes outside the project"],
  [/\b(curl|wget)\b[^|]*\|\s*(ba|z)?sh\b/, "pipes a download into a shell"],
  [/\bgit\s+push\b/, "pushes to a remote"],
  [/\bgit\s+(reset\s+--hard|clean\s+-\w*f)/, "throws away work"],
  // `dd if=` sits outside the \b group: there is no word boundary after "=", so it never matched there.
  [/\b(mkfs|shutdown|reboot)\b|\bdd\s+if=/, "touches the system"],
  [/:\(\)\s*\{/, "fork bomb"],
  [/\bchmod\s+(-R\s+)?[0-7]*7{2}\b/, "makes files world-writable"],
  [/(^|[\s'"=])(~|\$HOME)(\/|\s|$)|\.\.\//, "reaches outside the project"],
];

/**
 * Commands that reach beyond the run's own copy of the project. Everything else runs without asking when the project
 * holds no secrets files: the agent works in a throwaway worktree on its own branch, so ordinary commands (tests,
 * builds, scripts, editing with sed) can't harm the user's project, and a yes for each one only gets in the way.
 */
const ASK_COMMANDS: [RegExp, string][] = [
  [
    /\b(npm|pnpm|yarn|bun)\s+(i|install|add|ci|update|upgrade|remove|uninstall|dlx)\b|\bnpx\s+(-y|--yes)\b|\b(pip3?|pipx|poetry|uv)\s+(pip\s+)?(install|add)\b|\b(cargo|go|gem|composer|brew)\s+(add|get|install|require)\b|\bbundle\s+install\b/,
    "installs packages",
  ],
  [/\b(curl|wget|ssh|scp|rsync|nc|ncat|telnet|ftp)\b|\bgit\s+(clone|fetch|pull|remote)\b/, "uses the network"],
  [
    /\bgit\s+(checkout|switch|reset|rebase|merge|stash|cherry-pick|revert|tag|worktree|commit\s+--amend|branch\s+-[dDmM])\b/,
    "changes git branches or history",
  ],
];

/**
 * Small, harmless forms of the commands above, which never need a yes. Each must match a whole command, up to what
 * separates it from the next, so nothing can be added to it: curl takes every extra word as one more address.
 */
const COMMAND_START = String.raw`(?<=^|[;&|(\n])[ \t]*(?:(?:until|while|if|!)[ \t]+)*`;
const COMMAND_END = String.raw`(?:[ \t]+(?:\d?>&\d|\d?>[ \t]*\/dev\/null))*[ \t]*(?=$|[;|)\n]|&(?!>))`;
const LOCAL_URL = String.raw`["']?(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?][^\s'"$\x60\\|;&()<>]*)?["']?`;
const QUOTED = String.raw`(?:'[^']*'|"(?:[^"$\x60\\]|\\")*")`;
const [LISTED_INSTALL, ...HARMLESS_COMMANDS] = [
  // Installs what package.json and the lockfile already list. Naming a new package still asks.
  String.raw`(?:npm|pnpm|yarn|bun)[ \t]+(?:install|i|ci)(?:[ \t]+--(?:frozen-lockfile|immutable|prefer-offline|offline|no-audit|no-fund|silent|ignore-scripts))*`,
  // Requests to a server on this computer, such as the project's own dev server. No -L: a redirect could leave it.
  String.raw`curl(?:[ \t]+(?:-[sSfiIv]+|--silent|--fail|--show-error|--include|--head|(?:-m|--max-time)[ \t]+\d+|(?:-X|--request)[ \t]+[A-Z]+|(?:-H|--header|-d|--data|-w)[ \t]+${QUOTED}|-o[ \t]+\/dev\/null|${LOCAL_URL}))+`,
  // Git commands that only list, and fetching from the project's own remote.
  String.raw`git[ \t]+(?:stash[ \t]+list|stash[ \t]+show(?:[ \t]+-p)?|worktree[ \t]+list|tag(?:[ \t]+(?:-l|--list))?|remote(?:[ \t]+-v)?|remote[ \t]+get-url[ \t]+origin|fetch(?:[ \t]+(?:origin|--all|--prune|--tags))*)`,
].map((command) => new RegExp(COMMAND_START + command + COMMAND_END, "g"));

/** Commands that only read. Anything else, or any output redirect, is denied to a read-only role. */
const READ_ONLY_COMMAND =
  /^(cat|head|tail|less|ls|tree|wc|sort|uniq|cut|nl|grep|rg|find|file|stat|diff|echo|pwd|true|test|git\s+(diff|log|show|status|blame|grep|ls-files|rev-parse|merge-base))\b/;

export function readOnlyCommand(command: string): boolean {
  // `2>&1` and `>/dev/null` write nothing; any other redirect could.
  const rest = command.replace(/\d?>&\d|\d?>\s*\/dev\/null/g, "");
  if (/>|\btee\b|\$\(|`/.test(rest)) return false;
  if (/\bfind\b[^|;&]*\s-(delete|exec|execdir|ok|okdir|fprint\w*|fls)\b/.test(rest)) return false;
  // Flags that write a file (`sort -o`, `tree -o`, `--output`, `file -C`, uniq's second file argument) or run another
  // program (`rg --pre`, `git grep -O`).
  if (
    /--output\b|--pre\b|--open-files-in-pager|\b(sort|tree)\b[^|;&\n]*\s-o|\bgit\s+grep\b[^|;&\n]*\s-O|\bfile\b[^|;&\n]*\s-C\b/.test(
      rest,
    ) ||
    /\buniq(\s+-\S+)*\s+[^-\s|;&]\S*\s+[^-\s|;&]/.test(rest)
  )
    return false;
  return rest
    .split(/&&|\|\||[|;&\n]/)
    .map((part) => part.trim())
    .every((part) => part === "" || READ_ONLY_COMMAND.test(part));
}

/**
 * The project's own checks and program, and commands too simple to print a file. They run without a yes even next to a
 * secrets file: a program needs its secrets, and secrets.ts hides them in what it prints. Other scripts and
 * interpreters (`node -e`) keep asking, since they could change a value so it isn't recognized, or send it away.
 */
const PROJECT_CHECK =
  /^(CI=\w+\s+)?((npm|pnpm|yarn|bun)(\s+(--filter|-F|--prefix|-C|--workspace|-w)[\s=][\w@./*-]+)*(\s+run)?\s+(test|tests|lint|typecheck|type-check|check|build|format|start|dev|serve|preview)(:[\w-]+)*|((npx|(pnpm|yarn|bun)(\s+exec)?)\s+)?(vitest|jest|tsc|eslint|prettier|biome|mocha|playwright\s+test)|node\s+--test|(python3?\s+-m\s+)?(pytest|mypy)|ruff|go\s+(test|vet|build)|cargo\s+(test|check|build|clippy|fmt)|make\s+(test|lint|check|build)|cd|mkdir|touch)(?=\s|$)/;

/** Searches that open files nobody named, which could include a secrets file. */
const SEARCHES_EVERYTHING =
  /\bgrep\b[^|;&\n]*\s(-[a-zA-Z]*[rRd]|--(dereference-)?recursive|--directories|--no-index|--untracked)|\brg\b[^|;&\n]*\s(-[a-zA-Z]*[u.]|--hidden|--no-ignore|--unrestricted)|\bdiff\b[^|;&\n]*\s(-[a-zA-Z]*r|--recursive|--no-index)/;

/** Replaces each small command with `true`, so the rules see only the rest. */
const without = (command: string, small: RegExp[]) => small.reduce((left, re) => left.replace(re, "true"), command);

/** Whether a command is fine to run in a project that holds a secrets file. */
function safeNearSecrets(command: string): boolean {
  // Not installs: a package's install script could read the file.
  const rest = without(command, HARMLESS_COMMANDS)
    .replace(/\d?>&\d|\d?>\s*\/dev\/null/g, "")
    .trim();
  // Anything the shell would rewrite (variables, substitution, escapes) could turn into a secrets file's name.
  if (/[$`\\{}<>]/.test(rest) || SEARCHES_EVERYTHING.test(rest)) return false;
  const plain = rest.replace(/['"]/g, "");
  if (SECRETS_IN_COMMAND.test(plain) || /(^|[\s=/:])\.[^\s/]*[*?[]/.test(plain)) return false;
  return rest
    .split(/&&|\|\||[|;&\n]/)
    .map((part) => part.trim())
    .every((part) => part === "" || PROJECT_CHECK.test(part) || readOnlyCommand(part));
}

/** Folders never searched for secrets files: installed packages, build output and git's own data. */
const SKIP_DIRS = new Set(["node_modules", ".git", ".venv", "venv", "vendor", "dist"]);

/** The project's secrets files, links to one included. Looks a few folders deep to stay quick. */
export function secretsFiles(dir: string, depth = 4): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((e) => {
    const full = path.join(dir, e.name);
    if (!e.isDirectory()) return SECRETS_FILE.test(e.name) ? [full] : [];
    return depth > 0 && !SKIP_DIRS.has(e.name) ? secretsFiles(full, depth - 1) : [];
  });
}

/** Top-level folders of macOS and Linux. /dev is left out, for /dev/null and friends. */
const SYSTEM_DIRS =
  /^\/(Users|home|root|etc|var|tmp|private|opt|usr|bin|sbin|lib|System|Library|Applications|Volumes|mnt|media|proc|sys|srv|boot|nix|cores)(\/|$)/;

/** Shared places a command may name without a yes: the temp folder, and the system's own programs. */
const SHARED_PATH = /^(\/private)?\/tmp\/(?!.*\.\.)|^\/tmp$|^\/(usr\/)?bin\/\w/;

/** An absolute path in a command that isn't inside the project. */
function outsidePath(root: string, command: string): string | null {
  // Turn the project's own paths into "." first, since they may contain spaces ("/Users/me/My Projects/app").
  let rest = command;
  for (const r of new Set([fs.existsSync(root) ? fs.realpathSync(root) : root, root])) rest = rest.split(r).join(".");
  for (const [, p] of rest.matchAll(/(?:^|[\s'"=<>|;&(])(\/[^\s'";|&()<>]*)/g)) {
    // Only real top-level folders count, so a regex such as /[a-z]+/ in a sed command isn't taken for a path.
    if (SYSTEM_DIRS.test(p!) && !SHARED_PATH.test(p!)) return p!;
  }
  return null;
}

/**
 * Whether a call names Orca's browser profile, which holds the user's sign-ins. No agent has a reason to touch it. A
 * script could still reach it unseen, so Chrome also encrypts the cookies in it with a key from the OS keychain.
 */
export function touchesBrowserProfile(input: unknown): boolean {
  const args = (input ?? {}) as Record<string, unknown>;
  return [args.path, args.file_path, args.notebook_path, args.command].some(
    (value) => typeof value === "string" && value.toLowerCase().includes(PROFILE_FOLDER.toLowerCase()),
  );
}

/** Whether a path is a secrets file, by its own name or as a link to one. */
function isSecretsFile(root: string, rel: string): boolean {
  if (SECRETS_FILE.test(rel)) return true;
  try {
    return SECRETS_FILE.test(fs.realpathSync(path.resolve(root, rel)));
  } catch {
    return false; // Not there yet.
  }
}

const NO_SECRETS: Decision = { verdict: "deny", reason: "Denied: agents never touch .env files." };

/** Decides one tool call. `decide` is the base policy; roles in roster.ts wrap it with their own rules. */
export type Policy = (root: string, name: string, input: unknown) => Decision;

export function decide(root: string, name: string, input: unknown): Decision {
  const args = (input ?? {}) as Record<string, unknown>;
  if (touchesBrowserProfile(input)) return { verdict: "deny", reason: "Denied: that is Orca's browser profile." };
  switch (name) {
    case "read_file":
      if (isSecretsFile(root, String(args.path ?? ""))) return NO_SECRETS;
      return { verdict: "allow", reason: "reads only" };
    case "list_files":
    case "search":
      return { verdict: "allow", reason: "reads only" };

    case "edit_file": {
      const rel = String(args.path ?? "");
      if (isSecretsFile(root, rel)) return NO_SECRETS;
      const creates = args.old_string === "" || !fs.existsSync(path.resolve(root, rel));
      return { verdict: "allow", reason: creates ? `creates ${rel}` : `edits ${rel}` };
    }

    case "run_command": {
      const command = String(args.command ?? "");
      for (const [pattern, why] of DENIED_COMMANDS) {
        if (pattern.test(command)) return { verdict: "deny", reason: `Denied: the command ${why}.` };
      }
      if (SECRETS_IN_COMMAND.test(command.replace(COMMIT_MESSAGE, "$1''").replace(ENV_FILE_FLAG, "$1x")))
        return NO_SECRETS;
      const rest = without(command, [LISTED_INSTALL!, ...HARMLESS_COMMANDS]);
      for (const [pattern, why] of ASK_COMMANDS) {
        if (pattern.test(rest)) return { verdict: "ask", reason: why };
      }
      const outside = outsidePath(root, command);
      if (outside) return { verdict: "ask", reason: `uses ${outside}, outside the project` };
      if (!safeNearSecrets(command) && secretsFiles(root).length)
        return { verdict: "ask", reason: "could read the project's .env secrets" };
      return { verdict: "allow", reason: "runs inside the project" };
    }

    default:
      return { verdict: "deny", reason: `Denied: unknown tool ${name}.` };
  }
}
