import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { runShell, runTool } from "../src/tools.js";
import { testRepo } from "./helpers.js";

let root: string;
beforeAll(async () => {
  root = await testRepo();
});

const run = (name: string, input: unknown) => runTool(root, name, input);

describe("paths stay inside the project", () => {
  it.each(["../outside.txt", "/etc/passwd", "src/../../x"])("refuses %s", async (p) => {
    const result = await run("read_file", { path: p });
    expect(result.isError).toBe(true);
  });

  it("refuses a symlink that points outside", async () => {
    await fs.symlink(os.tmpdir(), path.join(root, "escape"));
    expect((await run("read_file", { path: "escape/anything" })).isError).toBe(true);
    expect((await run("edit_file", { path: "escape/new.txt", old_string: "", new_string: "x" })).isError).toBe(true);
  });

  it("allows a name that only starts with two dots", async () => {
    await fs.writeFile(path.join(root, "..notes"), "hi");
    expect(await run("read_file", { path: "..notes" })).toMatchObject({ isError: false, content: "hi" });
  });
});

describe("tools", () => {
  it("lists files without .git", async () => {
    const { content } = await run("list_files", { path: "." });
    expect(content).toContain("src/cart.js");
    expect(content).not.toContain(".git/");
  });

  it("lists only down to a depth", async () => {
    const { content } = await run("list_files", { path: ".", depth: 1 });
    expect(content).toContain("src/");
    expect(content).not.toContain("src/cart.js");
  });

  it("reads a range of lines, and says what it left out", async () => {
    await fs.writeFile(path.join(root, "long.txt"), ["a", "b", "c", "d", "e"].join("\n"));
    expect((await run("read_file", { path: "long.txt" })).content).toBe("a\nb\nc\nd\ne");
    expect((await run("read_file", { path: "long.txt", offset: 2, limit: 2 })).content).toBe(
      "b\nc\n[lines 2-3 of 5; read more with offset and limit]",
    );
    expect((await run("read_file", { path: "long.txt", offset: 9 })).isError).toBe(true);
  });

  it("reports an empty line before an oversized one as the only line read", async () => {
    await fs.writeFile(path.join(root, "min.js"), "\n" + "x".repeat(150_000));
    const { content } = await run("read_file", { path: "min.js" });
    expect(content).toBe("\n[lines 1-1 of 2; read more with offset and limit]");
    const next = (await run("read_file", { path: "min.js", offset: 2 })).content;
    expect(next).toMatch(/^x{100000}\n\[lines 2-2 of 2; line 2 is over 100000 bytes and was cut;/);
  });

  it("cuts an oversized read on a line break and reports only the lines it returned", async () => {
    const line = "x".repeat(999);
    await fs.writeFile(path.join(root, "big.txt"), Array(150).fill(line).join("\n"));
    const { content } = await run("read_file", { path: "big.txt" });
    expect(content).toMatch(/\[lines 1-100 of 150; read more with offset and limit\]$/);
    expect(content.split("\n")).toHaveLength(101);
  });

  it("searches with a regular expression", async () => {
    const { content } = await run("search", { pattern: "applyDiscount", path: "src" });
    expect(content).toMatch(/src\/cart\.js:\d+:/);
  });

  it("searches files too long to read at once, and cuts long lines around the match", async () => {
    await fs.writeFile(path.join(root, "large.txt"), "x\n".repeat(100_000) + "needle\n");
    expect((await run("search", { pattern: "needle", path: "large.txt" })).content).toBe("large.txt:100001: needle");

    await fs.writeFile(path.join(root, "one-line.js"), "x".repeat(150_000) + "needle" + "x".repeat(150_000));
    const { content } = await run("search", { pattern: "needle", path: "one-line.js" });
    expect(content).toMatch(/^one-line\.js:1: \.\.\.x+needlex+\.\.\.$/);
    expect(content.length).toBeLessThan(600);
  });

  it("never searches secrets files, by name or through a link", async () => {
    const dir = path.join(root, "secrets");
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, ".env"), "TOKEN=hidden\n");
    await fs.writeFile(path.join(dir, ".env.example"), "TOKEN=\n");
    await fs.symlink(path.join(dir, ".env"), path.join(dir, "settings.txt"));
    expect((await run("search", { pattern: "TOKEN", path: "secrets" })).content).toBe(
      "secrets/.env.example:1: TOKEN=\n[not searched: .env files]",
    );
    for (const file of [".env", "settings.txt"])
      expect((await run("search", { pattern: "TOKEN", path: `secrets/${file}` })).content).not.toContain("hidden");
  });

  it("doesn't follow links out of the project, and passes over broken ones", async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "orca-outside-"));
    try {
      await fs.writeFile(path.join(outside, "notes.txt"), "needle outside\n");
      const dir = path.join(root, "links");
      await fs.mkdir(path.join(dir, "real"), { recursive: true });
      await fs.writeFile(path.join(dir, "real/a.txt"), "needle\n");
      await fs.symlink(outside, path.join(dir, "folder"));
      await fs.symlink(path.join(outside, "notes.txt"), path.join(dir, "file.txt"));
      await fs.symlink(path.join(dir, "gone"), path.join(dir, "broken"));
      await fs.symlink(path.join(dir, "real"), path.join(dir, "within"));
      const { content } = await run("search", { pattern: "needle", path: "links" });
      expect(content.split("\n").sort()).toEqual([
        "[not searched: links that leave the project]",
        "links/real/a.txt:1: needle",
        "links/within/a.txt:1: needle",
      ]);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it("says which files were too large to search", async () => {
    await fs.writeFile(path.join(root, "huge.log"), "x".repeat(10_000_001));
    expect((await run("search", { pattern: "needle", path: "huge.log" })).content).toBe(
      "(no matches)\n[not searched, over 10000000 bytes: huge.log]",
    );
  });

  it("edits one exact match, and creates new files only when they don't exist", async () => {
    await run("edit_file", { path: "new.txt", old_string: "", new_string: "one two" });
    expect((await run("edit_file", { path: "new.txt", old_string: "", new_string: "again" })).isError).toBe(true);
    await run("edit_file", { path: "new.txt", old_string: "two", new_string: "three" });
    expect(await fs.readFile(path.join(root, "new.txt"), "utf8")).toBe("one three");
    expect((await run("edit_file", { path: "new.txt", old_string: "missing", new_string: "x" })).isError).toBe(true);
  });

  it("rejects input that doesn't match the schema", async () => {
    expect((await run("read_file", { file: "x" })).isError).toBe(true);
  });
});

describe("run_command", () => {
  it("returns output and the exit code", async () => {
    expect((await run("run_command", { command: "echo hi; exit 3" })).content).toBe("hi\n\n[exit code 3]");
  });

  it("returns right away when the command leaves something running, and stops it", async () => {
    const started = Date.now();
    const { content } = await run("run_command", { command: "sleep 30 & echo started" });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(content).toContain("started");
  });

  it("stops a command when its signal aborts", async () => {
    const stop = new AbortController();
    const started = Date.now();
    const stopped = runShell(root, "sleep 30", stop.signal);
    setTimeout(() => stop.abort(), 100);
    expect((await stopped).ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("doesn't pass the API key or other secrets to commands", async () => {
    const before = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "sk-test-not-real";
    try {
      const { content } = await run("run_command", { command: "env" });
      expect(content).not.toContain("sk-test-not-real");
      expect(content).not.toContain("ANTHROPIC");
    } finally {
      if (before === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = before;
    }
  });
});
