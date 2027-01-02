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
export const SECRETS_FILE = /(^|\/)\.env(\.(?!example$|sample$|template$)[^/]+)?$/i;

/** The same files named in a command, also with quotes or escapes inside the name (`.e'nv'`). */
const SECRETS_IN_COMMAND =
  /(^|[\s'"=/:@{(,<>;&|])\.['"\\]*e['"\\]*n['"\\]*v(?!\.(example|sample|template)\b)(\.\w+)?\b/i;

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
  // `..` at the end of a path, and `cd` with no folder or with `-`, which goes home or back. Not ranges (v1..v2).
  [/(^|[\s'"=/:(])\.\.(?=$|[\s'";|&)])/, "reaches outside the project"],
  [/(^|[;&|({\n]|\b(do|then|else)\b)\s*cd(\s+-\w*)*\s*(?=$|[;&|)}\n])/, "reaches outside the project"],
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
/** Text given to curl. Starting with @ it names a file to send, and %output in a format names one to write. */
const TEXT = String.raw`(?:'(?!@)[^']*'|"(?!@)(?:[^"$\x60\\]|\\")*")`;
const FORMAT = String.raw`(?:'(?!@)(?:(?!%output)[^'])*'|"(?!@)(?:(?!%output)[^"$\x60\\]|\\")*")`;
const [LISTED_INSTALL, ...HARMLESS_COMMANDS] = [
  // Installs what package.json and the lockfile already list. Naming a new package still asks.
  String.raw`(?:npm|pnpm|yarn|bun)[ \t]+(?:install|i|ci)(?:[ \t]+--(?:frozen-lockfile|immutable|prefer-offline|offline|no-audit|no-fund|silent|ignore-scripts))*`,
  // Requests to a server on this computer, such as the project's own dev server. No -L: a redirect could leave it.
  String.raw`curl(?:[ \t]+(?:-[sSfiIv]+|--silent|--fail|--show-error|--include|--head|(?:-m|--max-time)[ \t]+\d+|(?:-X|--request)[ \t]+[A-Z]+|(?:-H|--header|-d|--data)[ \t]+${TEXT}|-w[ \t]+${FORMAT}|-o[ \t]+\/dev\/null|${LOCAL_URL}))+`,
  // Git commands that only list, and fetching from the project's own remote.
  String.raw`git[ \t]+(?:stash[ \t]+list|stash[ \t]+show|worktree[ \t]+list|tag(?:[ \t]+(?:-l|--list))?|remote(?:[ \t]+-v)?|remote[ \t]+get-url[ \t]+origin|fetch(?:[ \t]+(?:origin|--all|--prune|--tags))*)`,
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

/** Searches that open files nobody named, which could include a secrets file. Long options may be shortened. */
const SEARCHES_EVERYTHING =
  /\bgrep\b[^|;&\n]*\s(-[a-zA-Z]*[rRd]|--(rec|de|di|no-i|unt)[\w-]*)|\brg\b[^|;&\n]*\s(-[a-zA-Z]*[uLg.]|--hidden|--no-ignore|--unrestricted|--follow|--i?glob)|\bdiff\b[^|;&\n]*\s(-[a-zA-Z]*r|--rec[\w-]*|--no-i[\w-]*)/;

/** Replaces each small command with `true`, so the rules see only the rest. */
const without = (command: string, small: RegExp[]) => small.reduce((left, re) => left.replace(re, "true"), command);

/** Commands that show only names, sizes or their own words, never what is in a file. */
const NAMES_ONLY = new Set(["ls", "stat", "echo", "pwd", "true", "test"]);

/** Git options that can't bring up a file's contents, old versions included. */
const GIT_LOG_OPTION =
  /^(-\d+|-n\d*|--oneline|--stat|--shortstat|--name-only|--name-status|--graph|--all|--decorate(=\w+)?|--no-merges|--reverse|--follow|--(format|pretty|since|until|author|grep|max-count)=.*|--)$/;
const GIT_SUMMARY_OPTION = /^(--stat|--shortstat|--name-only|--name-status|--cached|--staged|--oneline|--)$/;
const GIT_DIFF_OPTION = /^(-w|-b|-U\d+|--color(=\w+)?|--no-color|--word-diff|--)$/;

/** Splits a command into words the way the shell does. `bare` is the part outside quotes, where globs expand. */
function shellWords(part: string): { text: string; bare: string }[] {
  return (part.match(/(?:[^\s'"]|'[^']*'|"[^"]*")+/g) ?? []).map((word) => ({
    text: word.replace(/['"]/g, ""),
    bare: word.replace(/'[^']*'|"[^"]*"/g, ""),
  }));
}

/**
 * Whether git tracks a secrets file, so a plain `git diff` could show one; an ignored file never is. Read from the
 * index, which lists every tracked path. Anything it can't make sense of counts as yes.
 */
function tracksSecrets(dir: string): boolean {
  let top = dir;
  while (!fs.existsSync(path.join(top, ".git"))) {
    if (path.dirname(top) === top) return false;
    top = path.dirname(top);
  }
  try {
    let git = path.join(top, ".git");
    // In a worktree .git is a file that says where its data is.
    if (fs.statSync(git).isFile())
      git = path.resolve(
        top,
        fs
          .readFileSync(git, "utf8")
          .replace(/^gitdir:\s*/, "")
          .trim(),
      );
    const file = path.join(git, "index");
    if (!fs.existsSync(file)) return false;
    const index = fs.readFileSync(file);
    // Version 4 shortens paths, and a split index ("link") keeps most of them in another file.
    if (index.readUInt32BE(4) > 3 || index.includes("link\0")) return true;
    return /(?<![\w-])\.env(?!\.(example|sample|template)\0)(\.[^\0/]*)?\0/i.test(index.toString("latin1"));
  } catch {
    return true;
  }
}

/**
 * Whether a command that reads shows no secrets file: each file must be named in full and really be another file. A
 * name that doesn't exist (a search pattern, a number) reads nothing. `dirs` are the folders it may be running in.
 */
function readsNoSecrets(root: string, secrets: ReadonlySet<string>, dirs: string[], part: string): boolean {
  const [command, ...args] = shellWords(part);
  const exists = (text: string) => dirs.some((dir) => text !== "" && fs.existsSync(path.resolve(dir, text)));
  const options = args.filter((a) => a.text.startsWith("-")).map((a) => a.text);
  if (NAMES_ONLY.has(command!.text)) return true;
  if (command!.text === "git") {
    const [sub, ...rest] = args.map((a) => a.text);
    const words = rest.filter((a) => !a.startsWith("-"));
    const summary = options.some((o) => /^--(stat|shortstat|name-only|name-status)$/.test(o));
    if (sub === "status") return !options.some((o) => /^-\w*v|^--verb/.test(o));
    if (sub === "ls-files" || sub === "rev-parse" || sub === "merge-base") return true;
    if (sub === "log") return options.every((o) => GIT_LOG_OPTION.test(o));
    if ((sub === "diff" || sub === "show") && summary) return options.every((o) => GIT_SUMMARY_OPTION.test(o));
    // Against a commit, a diff could show a secrets file that was tracked once.
    if (sub === "diff")
      return options.every((o) => GIT_DIFF_OPTION.test(o)) && words.every(exists) && !dirs.some(tracksSecrets);
    return false;
  }
  return args.every(({ text, bare }) => {
    if (/[*?[]/.test(bare)) return false;
    // An option may carry a file too: `--file=x`, `-fx`, `-nfx`.
    const names = !text.startsWith("-")
      ? [text]
      : text.startsWith("--")
        ? [text.slice(text.indexOf("=") + 1)]
        : [...text].map((_, i) => text.slice(i + 1));
    return names.filter(Boolean).every((name) =>
      dirs.every((dir) => {
        const full = path.resolve(dir, name);
        if (!fs.existsSync(full)) return true;
        const real = fs.realpathSync(full);
        if (!isInside(root, real) || SECRETS_FILE.test(real) || secrets.has(real)) return false;
        // `diff` compares everything in two folders.
        return command!.text !== "diff" || !fs.statSync(real).isDirectory();
      }),
    );
  });
}

const isInside = (root: string, real: string) => real === root || real.startsWith(root + path.sep);

/** Whether a command is fine to run in a project that holds these secrets files. */
function safeNearSecrets(root: string, files: string[], command: string): boolean {
  // Not installs: a package's install script could read the file.
  const rest = without(command, HARMLESS_COMMANDS)
    .replace(/\d?>&\d|\d?>\s*\/dev\/null/g, "")
    .trim();
  // Anything the shell would rewrite (variables, substitution, escapes) could turn into a secrets file's name.
  if (/[$`\\{}<>]/.test(rest) || SEARCHES_EVERYTHING.test(rest)) return false;
  const plain = rest.replace(/['"]/g, "");
  if (SECRETS_IN_COMMAND.test(plain) || /(^|[\s=/:])\.[^\s/]*[*?[]/.test(plain)) return false;
  const realRoot = fs.realpathSync(root);
  const secrets = new Set(files.flatMap((file) => realPath(file) ?? []));
  // Every folder a `cd` went to so far, since whether it took effect depends on how the commands are joined.
  const dirs = [realRoot];
  return rest
    .split(/&&|\|\||[|;&\n]/)
    .map((part) => part.trim())
    .every((part) => {
      if (part === "") return true;
      if (/^cd\s/.test(part)) {
        const to = shellWords(part)[1]!.text;
        const reached = dirs.flatMap((dir) => realPath(path.resolve(dir, to)) ?? []);
        dirs.push(...reached);
        return reached.length > 0 && reached.every((dir) => isInside(realRoot, dir) && fs.statSync(dir).isDirectory());
      }
      return PROJECT_CHECK.test(part) || (readOnlyCommand(part) && readsNoSecrets(realRoot, secrets, dirs, part));
    });
}

function realPath(file: string): string | null {
  try {
    return fs.realpathSync(file);
  } catch {
    return null;
  }
}

/** Folders never searched for secrets files: installed packages, build output and git's own data. */
const SKIP_DIRS = new Set(["node_modules", ".git", ".venv", "venv", "vendor", "dist"]);

/** The project's secrets files, links to one included. Looks a few folders deep to stay quick; secrets.ts looks further. */
export function secretsFiles(dir: string, depth = 4, skip: ReadonlySet<string> = SKIP_DIRS): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((e) => {
    const full = path.join(dir, e.name);
    if (!e.isDirectory()) return SECRETS_FILE.test(e.name) ? [full] : [];
    return depth > 0 && !skip.has(e.name) ? secretsFiles(full, depth - 1, skip) : [];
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
  return SECRETS_FILE.test(rel) || SECRETS_FILE.test(realPath(path.resolve(root, rel)) ?? "");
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
      const files = secretsFiles(root);
      if (files.length && !safeNearSecrets(root, files, command))
        return { verdict: "ask", reason: "could read the project's .env secrets" };
      return { verdict: "allow", reason: "runs inside the project" };
    }

    default:
      return { verdict: "deny", reason: `Denied: unknown tool ${name}.` };
  }
}
