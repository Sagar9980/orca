import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

// `pnpm release <patch|minor|major|1.2.3> [--dry-run]` at the repo root: sets the desktop app's version, dates its
// changelog, commits and tags. It pushes nothing; pushing the tag starts .github/workflows/release.yml, which runs
// `release.mts check <tag>` to get the release's notes.

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function parse(version: string): number[] {
  const m = VERSION.exec(version);
  if (!m) throw new Error(`"${version}" isn't a version like 1.2.3.`);
  return m.slice(1).map(Number);
}

/** The version after `current`: a patch, minor or major step, or an exact newer one. */
export function nextVersion(current: string, bump: string): string {
  const [major, minor, patch] = parse(current) as [number, number, number];
  if (bump === "major") return `${major + 1}.0.0`;
  if (bump === "minor") return `${major}.${minor + 1}.0`;
  if (bump === "patch") return `${major}.${minor}.${patch + 1}`;
  const wanted = parse(bump);
  const first = wanted.findIndex((n, i) => n !== [major, minor, patch][i]);
  if (first < 0 || wanted[first]! < [major, minor, patch][first]!) throw new Error(`${bump} isn't newer than ${current}.`);
  return bump;
}

/** What the changelog says under a heading ("Unreleased" or a version), or null without one. */
export function notesFor(changelog: string, heading: string): string | null {
  for (const section of changelog.split(/^## /m).slice(1)) {
    const [title, ...body] = section.split("\n");
    if (title!.trim().split(" ")[0] === heading) return body.join("\n").trim();
  }
  return null;
}

/** Turns "Unreleased" into the new version's section and leaves an empty one above it. */
export function cutChangelog(changelog: string, version: string, date: string): string {
  if (notesFor(changelog, version) !== null) throw new Error(`CHANGELOG.md already has ${version}.`);
  if (!notesFor(changelog, "Unreleased")) throw new Error('Nothing under "Unreleased" in CHANGELOG.md to release.');
  return changelog.replace(/^## Unreleased[^\n]*$/m, `## Unreleased\n\n## ${version} - ${date}`);
}

function main([command, ...rest]: string[]) {
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
  const root = git("rev-parse", "--show-toplevel");
  const packageFile = path.join(root, "apps/desktop/package.json");
  const changelogFile = path.join(root, "CHANGELOG.md");
  const packageJson = readFileSync(packageFile, "utf8");
  const changelog = readFileSync(changelogFile, "utf8");
  const current = (JSON.parse(packageJson) as { version: string }).version;

  if (command === "check") {
    if (rest[0] !== `v${current}`) throw new Error(`Tag ${rest[0]} doesn't match the app's version, ${current}.`);
    const notes = notesFor(changelog, current);
    if (!notes) throw new Error(`CHANGELOG.md has nothing for ${current}.`);
    console.log(notes);
    return;
  }

  const dryRun = rest.includes("--dry-run");
  if (!command || rest.some((arg) => arg !== "--dry-run"))
    throw new Error("Usage: pnpm release <patch|minor|major|1.2.3> [--dry-run]");
  const version = nextVersion(current, command);
  const tag = `v${version}`;
  const now = new Date();
  const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
  const released = cutChangelog(changelog, version, date);

  // A tag is a promise that this exact code is on main, so nothing unmerged, unpushed or uncommitted gets in.
  git("fetch", "--quiet", "--tags", "origin", "main");
  const problems = [
    git("branch", "--show-current") !== "main" && "switch to the main branch",
    git("status", "--porcelain") && "commit or undo your uncommitted changes",
    git("rev-parse", "HEAD") !== git("rev-parse", "origin/main") && "bring main in step with origin/main",
    git("tag", "--list", tag) && `pick another version, ${tag} exists`,
  ].filter(Boolean);

  console.log(`Orca ${current} → ${version}, tag ${tag}\n\n${notesFor(released, version)}\n`);
  if (dryRun) {
    console.log(problems.length ? `A real release needs you to first: ${problems.join("; ")}.` : "Ready to release.");
    console.log("Dry run: nothing was changed.");
    return;
  }
  if (problems.length) throw new Error(`Before releasing: ${problems.join("; ")}.`);

  writeFileSync(packageFile, packageJson.replace(`"version": "${current}"`, `"version": "${version}"`));
  writeFileSync(changelogFile, released);
  git("commit", "--quiet", "-m", `Release ${version}.`, "--", packageFile, changelogFile);
  git("tag", "-a", tag, "-m", `Orca ${version}`);
  console.log(`Committed and tagged. To build the release, push both:\n\n  git push --atomic origin main ${tag}`);
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error((err as Error).message);
    process.exitCode = 1;
  }
}
