import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cutChangelog, nextVersion, notesFor } from "../scripts/release.mts";

const CHANGELOG = "# Changelog\n\n## Unreleased\n\n- New thing.\n\n## 0.1.0 - 2026-12-01\n\n- First.\n";

describe("the next version", () => {
  it("steps or takes an exact newer one", () => {
    expect(["patch", "minor", "major", "0.10.0"].map((bump) => nextVersion("0.9.3", bump))).toEqual([
      "0.9.4",
      "0.10.0",
      "1.0.0",
      "0.10.0",
    ]);
  });

  it.each(["0.9.3", "0.9.2", "0.8.9", "v1.0.0", "1.0", "1.0.0-beta.1", "01.0.0", "latest"])("refuses %s", (bump) => {
    expect(() => nextVersion("0.9.3", bump)).toThrow();
  });
});

describe("the changelog", () => {
  it("moves what is unreleased under the new version", () => {
    const cut = cutChangelog(CHANGELOG, "0.2.0", "2026-12-26");
    expect(cut).toContain("## Unreleased\n\n## 0.2.0 - 2026-12-26\n\n- New thing.\n\n## 0.1.0 - 2026-12-01");
    expect(notesFor(cut, "0.2.0")).toBe("- New thing.");
    expect(notesFor(cut, "0.1.0")).toBe("- First.");
    expect(notesFor(cut, "0.3.0")).toBeNull();
    expect(() => cutChangelog(cut, "0.3.0", "2026-12-27")).toThrow("Nothing under");
    expect(() => cutChangelog(CHANGELOG, "0.1.0", "2026-12-27")).toThrow("already has");
  });
});

describe("the release command", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-release-"));
  const repo = path.join(dir, "repo");
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  const release = (...args: string[]) => {
    const script = path.join(import.meta.dirname, "../scripts/release.mts");
    const { status, stdout, stderr } = spawnSync(process.execPath, [script, ...args], { cwd: repo, encoding: "utf8" });
    return { ok: status === 0, text: stdout + stderr };
  };

  beforeAll(() => {
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", path.join(dir, "origin")]);
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    for (const [key, value] of Object.entries({ "user.name": "t", "user.email": "t@t", "commit.gpgsign": "false" }))
      git("config", key, value);
    git("config", "tag.gpgsign", "false");
    git("remote", "add", "origin", path.join(dir, "origin"));
    fs.mkdirSync(path.join(repo, "apps/desktop"), { recursive: true });
    fs.writeFileSync(path.join(repo, "apps/desktop/package.json"), '{\n  "version": "0.1.0"\n}\n');
    fs.writeFileSync(path.join(repo, "CHANGELOG.md"), CHANGELOG);
    git("add", ".");
    git("commit", "-qm", "First");
    git("push", "-q", "origin", "main");
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("changes nothing in a dry run, and says what a real one still needs", () => {
    expect(release("minor", "--dry-run")).toMatchObject({ ok: true, text: expect.stringContaining("Ready to release") });
    git("switch", "-qc", "feature");
    expect(release("minor", "--dry-run").text).toContain("switch to the main branch");
    expect(release("minor")).toMatchObject({ ok: false });
    git("switch", "-q", "main");
    fs.writeFileSync(path.join(repo, "notes.txt"), "");
    expect(release("minor")).toMatchObject({ ok: false, text: expect.stringContaining("uncommitted") });
    fs.rmSync(path.join(repo, "notes.txt"));
    expect([git("status", "--porcelain"), git("tag"), git("rev-list", "--count", "HEAD")]).toEqual(["", "", "1"]);
  });

  it("commits and tags without pushing, and the tag passes the workflow's check", () => {
    expect(release("minor").text).toContain("git push --atomic origin main v0.2.0");
    expect(git("log", "-1", "--format=%s")).toBe("Release 0.2.0.");
    expect(git("rev-parse", "v0.2.0^{commit}")).toBe(git("rev-parse", "HEAD"));
    expect(git("ls-remote", "--tags", "origin")).toBe("");
    expect(release("check", "v0.2.0")).toEqual({ ok: true, text: "- New thing.\n" });
    expect(release("check", "v0.3.0")).toMatchObject({ ok: false, text: expect.stringContaining("doesn't match") });
  });
});
