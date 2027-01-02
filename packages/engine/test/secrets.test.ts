import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hideSecrets, hideSecretsIn } from "../src/secrets.js";
import { runShell, runTool } from "../src/tools.js";

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "orca-hide-"));
  await fs.mkdir(path.join(root, "apps/api"), { recursive: true });
  await fs.writeFile(
    path.join(root, "apps/api/.env"),
    [
      "# local",
      "PORT=3000",
      "NODE_ENV=development",
      "SITE_URL=http://localhost:3000",
      "export API_KEY=sk-canary-123456 # mine",
      'DB_URL="postgres://me:hunter2x@db.test/app"',
      "PIN_SECRET='a b&c'",
      'PRIVATE_KEY="-----BEGIN KEY-----\\nMIIEcanarycanarycanary\\n-----END KEY-----"',
    ].join("\n"),
  );
  await fs.writeFile(
    path.join(root, "app.js"),
    `const env = require("fs").readFileSync("apps/api/.env", "utf8");
     console.log(env); console.error(env); process.exit(1);`,
  );
});
afterAll(() => fs.rm(root, { recursive: true, force: true }));

describe("secrets", () => {
  it("hides values in every form a program is likely to print", () => {
    const hide = (text: string) => hideSecrets(root, text);
    expect(hide("key sk-canary-123456!")).toBe("key [hidden]!");
    expect(hide("postgres://me:hunter2x@db.test/app")).toBe("[hidden]");
    expect(hide("password hunter2x rejected")).toBe("password [hidden] rejected");
    expect(hide("?pin=a%20b%26c")).toBe("?pin=[hidden]");
    expect(hide(Buffer.from("sk-canary-123456").toString("base64"))).not.toContain("c2st");
    expect(hide("1| MIIEcanarycanarycanary")).toBe("1| [hidden]");
  });

  it("leaves ordinary settings readable", () => {
    const text = "development server on http://localhost:3000";
    expect(hideSecrets(root, text)).toBe(text);
  });

  it("reads addresses, comments and files anywhere in the project", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "orca-hide-more-"));
    const env = async (folder: string, text: string) => {
      await fs.mkdir(path.join(dir, folder), { recursive: true });
      await fs.writeFile(path.join(dir, folder, ".env"), text);
    };
    try {
      await env(
        ".",
        `HOOK=https://hooks.test/T0/canary1\nA_KEY=canary2#note\nB_KEY="canary3"#note\nC_KEY='can#ary4' # note\n`,
      );
      await env("a/b/c/d/e/f", "D_KEY=canary5\n");
      await env("dist", "E_KEY=canary6\n");
      const hide = (text: string) => hideSecrets(dir, text);
      for (const secret of ["https://hooks.test/T0/canary1", "canary2", "canary3", "can#ary4", "canary5", "canary6"])
        expect(hide(`is ${secret}!`), secret).toBe("is [hidden]!");
      expect(hide("canary2#note")).toBe("[hidden]");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("hides them before a file is cut or searched, and keeps its line numbers", async () => {
    const secret = "sk-canary-123456";
    await fs.writeFile(path.join(root, "one-line.txt"), "x".repeat(99_990) + secret);
    expect((await runTool(root, "read_file", { path: "one-line.txt" })).content).not.toContain("sk-c");

    await fs.writeFile(path.join(root, "min.js"), `${"x".repeat(490)}${secret}${"y".repeat(400)}`);
    expect((await runTool(root, "search", { pattern: "x", path: "min.js" })).content).not.toContain("sk-c");
    expect((await runTool(root, "search", { pattern: "sk-canary-1", path: "min.js" })).content).toBe("(no matches)");

    const key = "-----BEGIN KEY-----\nMIIEcanarycanarycanary\n-----END KEY-----";
    await fs.writeFile(path.join(root, "key.txt"), `${key}\nneedle\n`);
    expect((await runTool(root, "search", { pattern: "needle", path: "key.txt" })).content).toBe("key.txt:4: needle");
  });

  it("hides the start of a secret where the text was cut", () => {
    expect(hideSecrets(root, "key sk-canary-1", true)).toBe("key [hidden]");
  });

  it("hides them in the output of a program that fails, and in a log it wrote", async () => {
    const { text, ok } = await runShell(root, "node app.js");
    expect(ok).toBe(false);
    expect(text).toContain("API_KEY=[hidden]");
    expect(text).not.toMatch(/canary|hunter2x|a b&c/);

    await fs.writeFile(path.join(root, "app.log"), "using sk-canary-123456\n");
    expect((await runTool(root, "read_file", { path: "app.log" })).content).toBe("using [hidden]\n");
    expect(hideSecretsIn(root, { file: { lines: ["sk-canary-123456"], count: 1 } })).toEqual({
      file: { lines: ["[hidden]"], count: 1 },
    });
  });
});
