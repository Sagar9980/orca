import { describe, expect, it } from "vitest";
import { data } from "./data";
import fs from "node:fs";
import path from "node:path";
import { pageFile } from "../src/page";
import { useShellPath } from "../src/shellPath";

describe("the page's files", () => {
  const root = path.join(data, "web");
  fs.mkdirSync(path.join(root, "assets"), { recursive: true });
  fs.writeFileSync(path.join(root, "index.html"), "");
  fs.writeFileSync(path.join(root, "assets", "a.js"), "");
  fs.writeFileSync(path.join(data, "secret"), "");
  const index = path.join(root, "index.html");

  it("serves its files, and index.html for the page's own addresses", () => {
    expect(pageFile(root, "app://orca/assets/a.js")).toBe(path.join(root, "assets", "a.js"));
    for (const p of ["", "p/my-app", "p/my-app/r/1?x=1", "assets"])
      expect(pageFile(root, `app://orca/${p}`)).toBe(index);
  });

  it("never serves a file outside the web app", () => {
    for (const p of ["../secret", "..%2fsecret", "%2e%2e%2fsecret", "%"])
      expect(pageFile(root, `app://orca/${p}`)).toBe(index);
  });
});

describe.skipIf(process.platform === "win32")("the shell's PATH", () => {
  it("takes PATH from the login shell, and keeps the current one when that fails", async () => {
    const before = process.env.PATH;
    try {
      const shell = path.join(data, "shell");
      fs.writeFileSync(shell, '#!/bin/sh\necho Welcome\nPATH="/from/profile:/usr/bin:/bin"\nexport PATH\neval "$2"\n');
      fs.chmodSync(shell, 0o755);
      await useShellPath(shell);
      expect(process.env.PATH).toBe("/from/profile:/usr/bin:/bin");
      await useShellPath(path.join(data, "missing"));
      expect(process.env.PATH).toBe("/from/profile:/usr/bin:/bin");
    } finally {
      process.env.PATH = before;
    }
  });
});
