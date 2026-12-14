import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { decideClaudeTool } from "../src/claudeCode.js";
import { decide } from "../src/policy.js";
import { isTestFile, readOnlyCommand, ROSTER } from "../src/roster.js";
import { FIXTURE, testRepo } from "./helpers.js";

const { builder, tester, reviewer } = ROSTER;
const edit = (path: string) => ({ path, old_string: "a", new_string: "b" });

describe("roster", () => {
  it("leaves the Builder on the base policy", () => {
    expect(builder.policy).toBe(decide);
    expect(builder.prompt).toBe("");
  });

  it("denies the Tester a test-named link to a source file", async () => {
    const repo = await testRepo();
    await fs.symlink(path.join(repo, "src/cart.js"), path.join(repo, "test/alias.test.js"));
    expect(tester.policy(repo, "edit_file", edit("test/alias.test.js")).verdict).toBe("deny");
    expect(tester.policy(repo, "edit_file", edit("test/cart.test.js")).verdict).toBe("allow");
  });

  it.each(["test/cart.test.js", "src/cart.test.ts", "tests/test_cart.py", "pkg/cart_test.go", "__tests__/a.js"])(
    "counts %s as a test file",
    (path) => expect(isTestFile(path)).toBe(true),
  );

  it.each(["src/cart.js", "package.json", "src/testing.js", "contest.py"])("doesn't count %s", (path) =>
    expect(isTestFile(path)).toBe(false),
  );

  it("lets the Tester edit only test files", () => {
    expect(tester.policy(FIXTURE, "edit_file", edit("test/cart.test.js")).verdict).toBe("allow");
    expect(tester.policy(FIXTURE, "edit_file", edit(`${FIXTURE}/test/new.test.js`)).verdict).toBe("allow");
    expect(tester.policy(FIXTURE, "edit_file", edit("src/cart.js")).verdict).toBe("deny");
    expect(tester.policy(FIXTURE, "edit_file", edit("test/../src/cart.js")).verdict).toBe("deny");
    expect(tester.policy(FIXTURE, "run_command", { command: "npm test" }).verdict).toBe("allow");
    // The base rules still apply on top.
    expect(tester.policy(FIXTURE, "run_command", { command: "git push" }).verdict).toBe("deny");
  });

  it("never lets the Reviewer edit", () => {
    expect(reviewer.policy(FIXTURE, "edit_file", edit("test/cart.test.js")).verdict).toBe("deny");
    expect(reviewer.policy(FIXTURE, "read_file", { path: "src/cart.js" }).verdict).toBe("allow");
  });

  it.each([
    "git diff main...HEAD",
    "git log --oneline -5",
    "git show HEAD --stat",
    "cat src/cart.js | head -40",
    "grep -rn total src && wc -l src/*.js",
    "git diff 2>&1 | head",
    "find src -name '*.js'",
    "sort a.txt | uniq -c",
    "test -f src/cart.js",
  ])("lets the Reviewer run %s", (command) => {
    expect(readOnlyCommand(command)).toBe(true);
    expect(reviewer.policy(FIXTURE, "run_command", { command }).verdict).toBe("allow");
  });

  it.each([
    "npm test",
    "sed -i '' 's/a/b/' src/cart.js",
    "echo x > src/cart.js",
    "cat a | tee src/cart.js",
    "git commit -am fix",
    "git checkout src/cart.js",
    "find . -name '*.js' -delete",
    "cat $(rm src/cart.js)",
    "ls; rm src/cart.js",
    "cat a\nrm -rf src",
    "cat a & rm -rf src",
    "sort -o src/x.js a",
    "tree -o out.txt",
    "git diff --output=src/x.js",
    "uniq a.txt src/x.js",
    "rg --pre ./run.sh total",
    "git grep -O total",
    "find . -fls out.txt",
    "file -C -m magic",
  ])("denies the Reviewer %s", (command) => {
    expect(reviewer.policy(FIXTURE, "run_command", { command }).verdict).toBe("deny");
  });

  it("holds for Claude Code's tools too", () => {
    const claude = (policy: typeof decide, name: string, input: unknown) =>
      decideClaudeTool(FIXTURE, name, input, policy).verdict;
    expect(claude(tester.policy, "Edit", { file_path: "src/cart.js" })).toBe("deny");
    expect(claude(tester.policy, "Write", { file_path: "test/new.test.js" })).toBe("allow");
    expect(claude(reviewer.policy, "Write", { file_path: "test/new.test.js" })).toBe("deny");
    expect(claude(reviewer.policy, "Bash", { command: "npm test" })).toBe("deny");
    expect(claude(reviewer.policy, "Bash", { command: "git diff" })).toBe("allow");
    expect(claude(reviewer.policy, "Read", { file_path: "src/cart.js" })).toBe("allow");
  });
});
