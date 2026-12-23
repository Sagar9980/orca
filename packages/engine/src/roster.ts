import fs from "node:fs";
import path from "node:path";
import { decide, type Decision, type Policy } from "./policy.js";
import type { Effort } from "./worker.js";

// The agents a run can staff, as config: what each one is told, what the gate lets it do, and its share of the run's
// limits. Role rules sit on top of the base policy in policy.ts and are enforced in the gate, never only in the prompt.
// Claude Code's tools map onto the same calls (decideClaudeTool), so the rules hold for both runners.

export type RoleId = "planner" | "builder" | "tester" | "reviewer";

export interface Role {
  id: RoleId;
  name: string;
  /** Added to the worker's instructions. Empty for the Builder, which does what a single-agent run always did. */
  prompt: string;
  /** The gate's policy for this role. */
  policy: Policy;
  /** Most of the run's remaining budget this role may spend, as a fraction. */
  budgetShare: number;
  maxTurns: number;
  /** Left out for the Builder, which gets the model's full default. The others read or check and need less thought. */
  effort?: Effort;
}

/** Test files and folders across the common layouts (JS/TS, Python, Go, Rust, Ruby). */
const TEST_FILE =
  /(^|\/)(tests?|__tests__|specs?)\/|\.(test|spec)\.[^/]+$|_(test|spec)\.[^/]+$|(^|\/)test_[^/]+\.py$|(^|\/)conftest\.py$/;

export function isTestFile(rel: string): boolean {
  return TEST_FILE.test(rel);
}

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

/** A tool's path relative to the project, as the role rules compare it. */
function relPath(root: string, p: string): string {
  return path.normalize(path.isAbsolute(p) ? path.relative(root, p) : p);
}

/** Where a path really points, relative to the real project: a symlink counts as its target. */
function realRelPath(root: string, rel: string): string {
  try {
    const realRoot = fs.realpathSync(root);
    let existing = path.resolve(realRoot, rel);
    const rest: string[] = [];
    while (!fs.existsSync(existing) && existing !== path.dirname(existing)) {
      rest.unshift(path.basename(existing));
      existing = path.dirname(existing);
    }
    return path.relative(realRoot, path.join(fs.realpathSync(existing), ...rest));
  } catch {
    return rel;
  }
}

/** A read-only policy: no edits, and only commands that can't change anything. */
function readOnly(name: string): Policy {
  return (root, tool, input) => {
    if (tool === "edit_file")
      return { verdict: "deny", reason: `Denied: the ${name} only reads; it can't edit files.` };
    if (tool === "run_command" && !readOnlyCommand(String((input as { command?: unknown } | null)?.command ?? "")))
      return { verdict: "deny", reason: `Denied: the ${name} only runs commands that read, such as git diff or cat.` };
    return decide(root, tool, input);
  };
}

/** Looks around and writes the team's plan as JSON, which orchestrator.ts checks with a schema. */
const planner: Role = {
  id: "planner",
  name: "Planner",
  prompt: `You are the Planner. Look at the project only as much as you need to plan the task: where the code is and how
its tests run, from files such as package.json; don't run the tests, since you can only read. Don't change anything.
Then reply with only this JSON object, no other text:
{"summary": "<the plan in one sentence>",
 "agents": [{"role": "builder", "mission": "<what to change>"}, {"role": "tester", "mission": "<what to test>"},
            {"role": "reviewer", "mission": "<what to check>"}],
 "criteria": [{"text": "<what must be true when done>", "command": "<shell command that exits 0 only when it holds>"}],
 "questions": [{"prompt": "<a decision only the human can make>", "options": ["<a>", "<b>"], "recommended": "<a>"}],
 "files": [{"path": "<a file the team will read or change, including its tests>", "about": "<what it holds, briefly>"}]}
Always include a builder. Leave out the tester when nothing can be tested, and the reviewer for a trivial change. Leave
out a criterion's command when no command can check it. Ask questions only when the task can't go on without the
human's answer; usually there are none. List in "files" only the few files that matter, so the others don't explore
the project again.`,
  policy: readOnly("Planner"),
  budgetShare: 0.1,
  maxTurns: 10,
  effort: "medium",
};

const builder: Role = {
  id: "builder",
  name: "Builder",
  prompt: "",
  policy: decide,
  budgetShare: 0.6,
  maxTurns: 30,
};

/**
 * The Tester edits only test files, so it can't quietly fix the code it is meant to check. Its commands are not
 * limited: running tests needs ordinary commands, and no check on command text can stop a script from writing.
 */
const tester: Role = {
  id: "tester",
  name: "Tester",
  prompt: `You are the Tester on a team. Another agent made the change. Write or extend tests that check what the task
asks for, run them, and report which pass and which fail, with the failing output. You may only edit test files: if the
code is wrong, say what is wrong instead of fixing it.`,
  policy(root, name, input): Decision {
    if (name === "edit_file") {
      const rel = relPath(root, String((input as { path?: unknown } | null)?.path ?? ""));
      // A test-named symlink to a source file would let the Tester edit the code itself.
      if (!isTestFile(rel) || !isTestFile(realRelPath(root, rel)))
        return { verdict: "deny", reason: `Denied: the Tester only edits test files, and ${rel} isn't one.` };
    }
    return decide(root, name, input);
  },
  budgetShare: 0.25,
  maxTurns: 20,
  effort: "medium",
};

/** The Reviewer only reads, so its verdict is about the Builder's work as it stands. */
const reviewer: Role = {
  id: "reviewer",
  name: "Reviewer",
  prompt: `You are the Reviewer on a team. Read what changed (\`git log\` and \`git diff\` from where the work started) and
check it against the task: is it correct, complete and no bigger than needed? You can't edit files or run commands that
change anything, and Orca runs the tests and checks itself afterwards, so read the code instead. End with
\`Verdict: pass\` on its own line if it's ready, or \`Verdict: issues\` followed by one line per problem.`,
  policy: readOnly("Reviewer"),
  budgetShare: 0.15,
  maxTurns: 10,
  effort: "medium",
};

export const ROSTER: Record<RoleId, Role> = { planner, builder, tester, reviewer };

/** A role's instructions, placed last so they win where they differ from the general ones. */
export function roleText(instructions: string): string {
  return instructions ? `\n\nYour role on this team:\n${instructions}` : "";
}
