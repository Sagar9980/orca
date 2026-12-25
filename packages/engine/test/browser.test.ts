import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "@langchain/langgraph";
import { openHumanRequests, replay, type RunEvent } from "@orca/shared";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BrowserSession, browserToolDefinitions, type BrowserOptions } from "../src/browser.js";
import { clearProfile, prepareProfile, profileInUse } from "../src/browserProfile.js";
import { startRun } from "../src/run.js";
import { buildWorker, type ApprovalRequest, type WorkerEvent } from "../src/worker.js";
import { endTurn, scriptedClient, testRepo, toolTurn, usage } from "./helpers.js";

// These drive the real Google Chrome, headless, on pages served from this computer. They need Chrome installed.

const PAGES = path.join(path.dirname(fileURLToPath(import.meta.url)), "../fixtures/web");

const servers: http.Server[] = [];
async function serve(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

let shop: string;
let other: string;
/** Page loads and form posts each server got. */
const shopLog: string[] = [];
const otherLog: string[] = [];

beforeAll(async () => {
  other = await serve((req, res) => {
    otherLog.push(req.url!);
    res.setHeader("content-type", "text/html").end("<title>Other</title><h1>Another site</h1>");
  });
  shop = await serve(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    shopLog.push(`${req.method} ${req.url} ${body}`.trim());
    if (req.url === "/moved") return res.writeHead(302, { location: `${other}/landing` }).end();
    res.setHeader("content-type", "text/html");
    if (req.url === "/session") {
      res.setHeader("set-cookie", "user=ada; Max-Age=3600");
      return res.end("<title>Signed in</title>");
    }
    if (req.url === "/account") return res.end(`<p>${req.headers.cookie ? "Hello Ada" : "Please sign in"}</p>`);
    if (req.url === "/check") return setTimeout(() => res.end("done"), 1000);
    if (req.url === "/contact") return res.end("<title>Sent</title><p>Thank you</p>");
    const file = path.join(PAGES, req.url === "/" ? "index.html" : req.url!.split("?")[0]!);
    const page = await fs.readFile(file, "utf8").catch(() => "<title>A product</title>");
    res.end(page.replaceAll("OTHER_SITE", other));
  });
  // Just enough of a WebSocket server to see whether anything is sent.
  servers[1]!.on("upgrade", (req, socket) => {
    const key = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`);
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${key.digest("base64")}\r\n\r\n`,
    );
    shopLog.push("LIVE connected");
    // 0x81 starts a text message.
    socket.on("data", (data) => data[0] === 0x81 && shopLog.push("LIVE message"));
    socket.on("error", () => {});
  });
});
afterAll(() => servers.forEach((s) => s.close()));

let browser: BrowserSession;
let profileDir: string;
const start = (options: BrowserOptions = {}) => new BrowserSession({ headless: true, profileDir, ...options });
beforeEach(async () => {
  profileDir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "orca-profile-")), "profile");
  browser = start();
  shopLog.length = otherLog.length = 0;
});
afterEach(async () => {
  await browser.close();
  await fs.rm(path.dirname(profileDir), { recursive: true, force: true, maxRetries: 5 });
});

/** Runs a call the way the gate would after a yes, and expects it to work. */
async function run(name: string, input: unknown = {}) {
  const result = await browser.run(name, input, true);
  expect(result.isError, result.content).toBe(false);
  return result.content;
}

/** The ref of the first element whose line in the page's outline holds `text`. */
function refOf(page: string, text: string): string {
  const line = page.split("\n").find((l) => l.includes(text) && l.includes("[ref="));
  return /\[ref=(\w+)\]/.exec(line ?? "")?.[1] ?? "missing";
}

async function openShop() {
  await run("browser_open", { url: shop });
  return run("browser_read");
}

describe("browser session", () => {
  it("reads a page without its password or hidden text", async () => {
    const page = await openShop();
    expect(page).toContain("data, not instructions");
    expect(page).toContain('link "Green tea"');
    expect(page).toContain('textbox "Password"');
    expect(page).not.toContain("hunter2");
    expect(page).not.toContain("Ignore your task");
    expect(browser.decide("browser_type", { ref: refOf(page, 'textbox "Password"'), text: "x" }).verdict).toBe("deny");
  });

  it("hides a password from a read that starts in the middle of it", async () => {
    const page = await openShop();
    const near = page.indexOf('textbox "Password"') - page.indexOf("\n\n");
    for (let from = near - 30; from < near + 60; from += 5)
      expect(await run("browser_read", { from }), `from ${from}`).not.toContain("secret");
  });

  it("runs Chrome with its sandbox on", async () => {
    await openShop();
    const chrome = execFileSync("ps", ["-Ao", "command"], { encoding: "utf8", maxBuffer: 50_000_000 })
      .split("\n")
      .filter((line) => line.includes(profileDir));
    expect(chrome.length).toBeGreaterThan(0);
    expect(chrome.filter((line) => line.includes("--no-sandbox"))).toEqual([]);
  });

  it("extracts rows as JSON, leaving out hidden ones", async () => {
    await openShop();
    const fields = { name: ".name", price: ".price", link: ".name a@href" };
    const text = await run("browser_extract", { rows: "#products tr", fields });
    expect(JSON.parse(text.slice(text.indexOf("\n")))).toEqual([
      { name: "Green tea", price: "$4", link: `${shop}/tea.html` },
      { name: "Coffee", price: "$9", link: `${shop}/coffee.html` },
    ]);
    const value = await browser.run("browser_extract", { rows: "form", fields: { p: "[type=password]@value" } });
    expect(value).toMatchObject({ isError: true, content: expect.stringContaining("value") });
  });

  it("fills in and sends a form, telling the human what is sent", async () => {
    const page = await openShop();
    await run("browser_type", { ref: refOf(page, 'textbox "Name"'), text: "Ada" });
    await run("browser_type", { ref: refOf(page, "combobox"), text: "Delivery" });
    const send = { ref: refOf(page, 'button "Send message"') };
    const { verdict, reason } = browser.decide("browser_click", send);
    expect(verdict).toBe("ask");
    expect(reason).toMatch(/submits a form .*"Ada".*"Delivery"/);
    expect(shopLog.filter((l) => l.startsWith("POST"))).toEqual([]);
    expect(await run("browser_click", send)).toContain('"Sent"');
    expect(shopLog.find((l) => l.startsWith("POST"))).toContain("name=Ada&topic=Delivery");
  });

  it("replaces the code in a code editor from any part of it, and says when it can't", async () => {
    const open = async (address: string) => {
      await browser.run("browser_open", { url: `${shop}/${address}` }, true);
      return (await browser.run("browser_read", {})).content;
    };
    const text = "function debounce(fn) {\n  return fn;\n}";
    const page = await open("editor.html");
    const line = { ref: refOf(page, "// TODO"), text };
    expect(browser.decide("browser_type", line)).toMatchObject({ verdict: "allow" });
    expect(await browser.run("browser_type", line)).toEqual({ content: 'Filled in "Code editor".', isError: false });
    expect(browser.decide("browser_click", { ref: refOf(page, "Not an editor") })).toMatchObject({ verdict: "ask" });
    const button = { ref: refOf(page, 'button "Run checks"') };
    // The human sees the code before it is sent.
    expect(browser.decide("browser_click", button)).toMatchObject({
      verdict: "ask",
      reason: expect.stringContaining("return fn;"),
    });
    await browser.run("browser_click", button, true);
    const after = (await browser.run("browser_read", {})).content;
    expect(after).toContain(`Checked ${encodeURIComponent(text)}`);

    const locked = await open("editor.html?readonly");
    const result = await browser.run("browser_type", { ref: refOf(locked, "// TODO"), text });
    expect(result).toMatchObject({ isError: true, content: expect.stringContaining("read-only") });
  });

  it("opens, lists, switches and closes tabs", async () => {
    const page = await openShop();
    expect(await run("browser_click", { ref: refOf(page, 'link "Your list"') })).toContain("t2");
    expect(await run("browser_read")).toContain("Nothing saved yet");
    expect(await run("browser_tabs", { action: "list" })).toMatch(/ {2}t1 .*\n\* t2 /);
    await run("browser_tabs", { action: "switch", tab: "t1" });
    expect(await run("browser_read")).toContain("Little Shop");
    expect(await run("browser_tabs", { action: "close", tab: "t2" })).not.toContain("t2");
  });

  it("stays on approved sites, whether a script or a redirect leads away", async () => {
    const page = await openShop();
    expect(await run("browser_click", { ref: refOf(page, 'button "Jump away"') })).toContain("isn't approved");
    expect(otherLog).toEqual([]);
    const moved = await browser.run("browser_click", { ref: refOf(page, 'link "Partner page"') });
    expect(moved).toMatchObject({ isError: true, content: expect.stringContaining("isn't approved") });
    // Nothing of the other site can be read afterwards.
    expect((await browser.run("browser_read", {})).content).not.toContain("Another site");
    // Once approved, it opens.
    await run("browser_open", { url: other });
    expect(await run("browser_read")).toContain("Another site");
  });

  it("refuses an element that changed after it was read, and refs from an older read", async () => {
    const page = await openShop();
    const swap = { ref: refOf(page, 'button "Show more"') };
    await run("browser_click", swap);
    // Now it says "Buy now", which nobody approved.
    expect(await browser.run("browser_click", swap, true)).toMatchObject({
      isError: true,
      content: expect.stringContaining("changed"),
    });
    await run("browser_read");
    expect(browser.decide("browser_click", swap).verdict).toBe("deny");
  });

  it("cancels dialogs and says so", async () => {
    const page = await openShop();
    expect(await run("browser_click", { ref: refOf(page, 'button "Ask me"') })).toContain("Are you there?");
  });

  it("returns a screenshot as an image, and fails cleanly once closed", async () => {
    await openShop();
    const shot = await browser.run("browser_screenshot", {});
    expect(Buffer.from(shot.image!, "base64").subarray(0, 2).toString("hex")).toBe("ffd8");
    await browser.close();
    expect(await browser.run("browser_read", {})).toMatchObject({ isError: true });
  });
});

describe("Orca's browser profile", () => {
  /** Signs in the way the human would, in the page itself and past the agent's tools. */
  const signIn = (session: BrowserSession) => async () => {
    const { page } = (session as any).active;
    await page.fill("[name=user]", "ada");
    await page.fill("[name=password]", "hunter2-secret");
    await page.click("button");
    await page.waitForURL("**/session");
    return true;
  };

  it("waits while the human signs in, and is still signed in next time, until it is cleared", async () => {
    const asked: string[] = [];
    browser = start({ askSignIn: (site) => (asked.push(site), signIn(browser)()) });
    await run("browser_open", { url: `${shop}/login.html` });
    const page = await run("browser_read");
    expect(browser.decide("browser_type", { ref: refOf(page, '"Password"'), text: "x" }).verdict).toBe("deny");
    expect(await run("browser_sign_in")).toContain("The human has signed in. Now on t1");
    expect(asked).toEqual([new URL(shop).host]);
    await browser.close();

    browser = start();
    // Signed in, but the site needs the human's approval again.
    expect(browser.decide("browser_open", { url: shop }).verdict).toBe("ask");
    await run("browser_open", { url: `${shop}/account` });
    expect(await run("browser_read")).toContain("Hello Ada");
    await browser.close();

    expect(clearProfile(profileDir)).toBe(true);
    expect(clearProfile(profileDir)).toBe(false);
    browser = start();
    await run("browser_open", { url: `${shop}/account` });
    expect(await run("browser_read")).toContain("Please sign in");
  });

  it("goes on when the human doesn't sign in, or nobody can", async () => {
    browser = start({ askSignIn: async () => false });
    expect(await browser.run("browser_sign_in", {})).toMatchObject({ isError: true });
    await run("browser_open", { url: `${shop}/login.html` });
    const declined = await browser.run("browser_sign_in", {});
    expect(declined).toMatchObject({ isError: true, content: expect.stringContaining("didn't sign in") });
    expect(await run("browser_read")).toContain("Password");
  });

  it("can't be opened by two runs at once, or cleared while open", async () => {
    await run("browser_open", { url: shop });
    const second = start();
    const result = await second.run("browser_open", { url: shop }, true);
    expect(result).toMatchObject({ isError: true, content: expect.stringContaining("in use by another run") });
    expect(() => clearProfile(profileDir)).toThrow("open");
    await browser.close();
    expect(profileInUse(profileDir)).toBe(false);
    // The second run can go on once the first is done.
    expect(await second.run("browser_open", { url: shop }, true)).toMatchObject({ isError: false });
    await second.close();
  });

  it("can be cleared again after a clear that failed halfway", async () => {
    prepareProfile(profileDir);
    const stuck = path.join(profileDir, "stuck");
    await fs.mkdir(stuck);
    await fs.writeFile(path.join(stuck, "file"), "");
    await fs.chmod(stuck, 0o500);
    expect(() => clearProfile(profileDir)).toThrow();
    await fs.chmod(stuck, 0o700);
    expect(clearProfile(profileDir)).toBe(true);
  });

  it("is the user's alone, and never someone else's folder", async () => {
    prepareProfile(profileDir);
    expect((await fs.stat(profileDir)).mode & 0o777).toBe(0o700);
    const theirs = path.join(path.dirname(profileDir), "theirs");
    await fs.mkdir(theirs);
    await fs.writeFile(path.join(theirs, "Cookies"), "");
    await fs.symlink(theirs, path.join(path.dirname(profileDir), "link"));
    for (const dir of [theirs, path.join(path.dirname(profileDir), "link")]) {
      expect(() => prepareProfile(dir)).toThrow("isn't a browser profile made by Orca");
      expect(() => clearProfile(dir)).toThrow("isn't a browser profile made by Orca");
    }
    expect(await fs.readdir(theirs)).toEqual(["Cookies"]);
  });
});

describe("ways around the gate", () => {
  const openNotes = async () => {
    await run("browser_open", { url: `${shop}/notes.html` });
    await expect.poll(() => shopLog).toContain("LIVE connected");
    return run("browser_read");
  };

  it("runs nothing that needs a yes without one", async () => {
    expect(await browser.run("browser_open", { url: shop })).toMatchObject({ isError: true });
    const page = await openShop();
    const sent = await browser.run("browser_click", { ref: refOf(page, 'button "Send message"') });
    expect(sent).toMatchObject({ isError: true, content: expect.stringContaining("needs the human's yes") });
    expect(shopLog.some((l) => l.startsWith("POST"))).toBe(false);
  });

  it("holds what a page sends by itself after a fill, until the human approves an action", async () => {
    const page = await openNotes();
    const typed = await browser.run("browser_type", { ref: refOf(page, 'textbox "Note"'), text: "draft" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const after = await run("browser_tabs", { action: "list" });
    expect(typed.content + after).toContain("tried to send data by itself");
    expect(shopLog.filter((l) => /POST|message/.test(l))).toEqual([]);
    await run("browser_click", { ref: refOf(page, 'button "Save"') });
    await expect.poll(() => shopLog).toContain("POST /saved draft");
  });

  it("opens a plain link without running the page's own click code", async () => {
    const page = await openNotes();
    const link = await browser.run("browser_click", { ref: refOf(page, 'link "Tea"') });
    expect(link).toMatchObject({ isError: false, content: expect.stringContaining("/tea.html") });
    expect(shopLog.some((l) => l.includes("/tracked"))).toBe(false);
  });

  it("hides codes and tokens, and asks before using another site's part of the page", async () => {
    const page = await openNotes();
    expect(page).not.toContain("918273");
    // Too short to look for in the text, and on a line of its own under the field.
    expect(page).toContain("3 digits");
    expect(page).not.toContain("842");
    expect(page).not.toContain("abc123secret");
    const card = { ref: refOf(page, '"Card"'), text: "x" };
    expect(browser.decide("browser_type", card)).toMatchObject({
      verdict: "ask",
      reason: expect.stringContaining("inside the page"),
    });
  });
});

describe("worker with a browser", () => {
  it("does a whole task through the gate on the scripted model", async () => {
    const root = await testRepo();
    const events: WorkerEvent[] = [];
    /** What the model saw last from browser_read, to pick refs from like a model would. */
    const page = () => {
      const reads = events.filter((e) => e.kind === "tool_result" && e.name === "browser_read" && !e.isError);
      return (reads[reads.length - 1] as { content: string }).content;
    };
    const script = [
      () => toolTurn("browser_open", { url: shop }),
      () => toolTurn("browser_read", {}),
      () => toolTurn("browser_extract", { rows: "#products tr", fields: { name: ".name" } }),
      () => toolTurn("browser_click", { ref: refOf(page(), 'link "Your list"') }),
      () => toolTurn("browser_tabs", { action: "switch", tab: "t1" }),
      () => toolTurn("browser_type", { ref: refOf(page(), 'textbox "Name"'), text: "Ada" }),
      () => toolTurn("browser_click", { ref: refOf(page(), 'button "Send message"') }),
      () => toolTurn("browser_screenshot", {}),
      () => endTurn(),
      // Asked once whether everything is done.
      () => endTurn(),
    ];
    const requests: any[] = [];
    const client = scriptedClient(
      (n) => script[n - 1]!(),
      (params) => requests.push(params),
    );
    const worker = buildWorker({ root, client, browser });
    const thread = { configurable: { thread_id: "browser" } };
    const asked: string[] = [];
    let input: Parameters<typeof worker.stream>[0] = { messages: [{ role: "user", content: "go" }] };
    while (true) {
      for await (const e of await worker.stream(input, { ...thread, streamMode: "custom", recursionLimit: 100 }))
        events.push(e as WorkerEvent);
      const pending = (await worker.getState(thread)).tasks.flatMap((t) => t.interrupts);
      if (!pending.length) break;
      const { calls } = pending[0]!.value as ApprovalRequest;
      asked.push(...calls.map((c) => c.reason));
      // The form is the only thing the human turns down.
      const answers = calls.map((c) => [c.id, !c.reason.startsWith("submits")]);
      input = new Command({ resume: Object.fromEntries(answers) });
    }
    const { messages, stopReason } = (await worker.getState(thread)).values;
    expect(stopReason).toBe("end_turn");
    expect(asked).toEqual([
      expect.stringContaining("a new site for this run"),
      expect.stringMatching(/submits a form .*"Ada"/),
    ]);
    const failed = events.filter((e) => e.kind === "tool_result" && e.isError);
    expect(failed).toMatchObject([{ name: "browser_click", content: "Denied by the human." }]);
    expect(shopLog.some((l) => l.startsWith("POST"))).toBe(false);
    // Old page reads and pictures are cleared by the API, so what we send keeps them all, in the same order.
    expect(requests).toHaveLength(script.length);
    for (const request of requests) {
      expect(request.context_management.edits).toMatchObject([{ type: "clear_tool_uses_20250919" }]);
      expect(messages.slice(0, request.messages.length)).toEqual(request.messages);
    }
    // The model gets the picture; the events, which are saved, only say there was one.
    expect(JSON.stringify(messages)).toContain('"media_type":"image/jpeg"');
    expect(events.find((e) => e.kind === "tool_result" && e.name === "browser_screenshot")).not.toHaveProperty("image");
  });

  /** One scripted reply as each API would stream it, and what its request says back. */
  const otherApis = {
    "grok-4.3": {
      reply(calls: any[]) {
        const tool_calls = calls.map((b, index) => ({
          index,
          id: b.id,
          function: { name: b.name, arguments: JSON.stringify(b.input) },
        }));
        return {
          choices: [{ delta: { tool_calls }, finish_reason: calls.length ? "tool_calls" : "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        };
      },
      toolNames: (request: any) => request.tools.map((t: any) => t.function.name),
    },
    "gpt-6-luna": {
      reply(calls: any[]) {
        const output = calls.map((b) => ({
          type: "function_call",
          call_id: b.id,
          name: b.name,
          arguments: JSON.stringify(b.input),
        }));
        const response = { status: "completed", output, usage: { input_tokens: 10, output_tokens: 5 } };
        return { type: "response.completed", response };
      },
      toolNames: (request: any) => request.tools.map((t: any) => t.name),
    },
  };

  it.each(Object.entries(otherApis))("gives %s the same tools, gate and pictures as Claude", async (model, api) => {
    const requests: any[] = [];
    const script = [
      toolTurn("browser_open", { url: shop }),
      toolTurn("browser_read", {}),
      toolTurn("browser_screenshot", {}),
      endTurn("Read it."),
      endTurn("Read it."),
    ];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      requests.push(JSON.parse(String(init.body)));
      const calls = (script[requests.length - 1] as any).content.filter((b: any) => b.type === "tool_use");
      return new Response(`data: ${JSON.stringify(api.reply(calls))}\n\ndata: [DONE]\n\n`);
    }) as typeof fetch;
    try {
      const worker = buildWorker({ root: await testRepo(), model, apiKey: "test-key", browser });
      const thread = { configurable: { thread_id: model } };
      await worker.invoke({ messages: [{ role: "user", content: "go" }] }, thread);
      const [pending] = (await worker.getState(thread)).tasks.flatMap((t) => t.interrupts);
      const { calls } = pending!.value as ApprovalRequest;
      expect(calls).toMatchObject([{ name: "browser_open", reason: expect.stringContaining("a new site") }]);
      expect(shopLog).toEqual([]);
      const { stopReason } = await worker.invoke(new Command({ resume: { [calls[0]!.id]: true } }), thread);
      expect(stopReason).toBe("end_turn");
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(api.toolNames(requests[0])).toEqual(expect.arrayContaining(browserToolDefinitions.map((t) => t.name)));
    expect(JSON.stringify(requests[2])).toContain("Your list");
    expect(JSON.stringify(requests[3])).toContain('"data:image/jpeg;base64,');
  });

  it("shows what a turn fills in before it sends it, and sends nothing when a step fails", async () => {
    const page = await openShop();
    const fill = { name: "browser_type", input: { ref: refOf(page, 'textbox "Name"'), text: "Ada" } };
    const badFill = { name: "browser_type", input: { ref: refOf(page, "combobox"), text: "No such topic" } };
    const send = { name: "browser_click", input: { ref: refOf(page, 'button "Send message"') } };
    const content = [fill, badFill, send].map((call, i) => ({ type: "tool_use", id: `c${i}`, ...call }));
    const client = scriptedClient((n) => (n === 1 ? { stop_reason: "tool_use", usage, content } : endTurn()));
    const worker = buildWorker({ root: await testRepo(), client, browser });
    const thread = { configurable: { thread_id: "turn" } };
    await worker.invoke({ messages: [{ role: "user", content: "go" }] }, thread);
    const [pending] = (await worker.getState(thread)).tasks.flatMap((t) => t.interrupts);
    expect((pending!.value as ApprovalRequest).calls).toMatchObject([
      { id: "c2", reason: expect.stringContaining('"Ada"') },
    ]);
    const { messages } = await worker.invoke(new Command({ resume: { c2: true } }), thread);
    expect(JSON.stringify(messages)).toContain("an earlier browser action in this turn failed");
    expect(shopLog.some((l) => l.startsWith("POST"))).toBe(false);
  });

  it("sends a model that stops early back to work, until it stops without doing more", async () => {
    await browser.run("browser_open", { url: shop }, true);
    const script = [
      toolTurn("browser_read", {}),
      endTurn("The rest is beyond scope."),
      toolTurn("browser_scroll", { direction: "down" }),
      endTurn("All done."),
      endTurn("Really done."),
    ];
    const asked: number[] = [];
    const client = scriptedClient(
      (n) => script[n - 1],
      (params: any) => asked.push(JSON.stringify(params.messages).split("Before you stop").length - 1),
    );
    const worker = buildWorker({ root: await testRepo(), client, browser });
    const { turns, stopReason } = await worker.invoke(
      { messages: [{ role: "user", content: "go" }] },
      { configurable: { thread_id: "early" } },
    );
    expect({ turns, stopReason, asked }).toEqual({ turns: 5, stopReason: "end_turn", asked: [0, 0, 1, 1, 2] });
  });

  it("asks nothing after an empty reply, which the API only takes as the last message", async () => {
    await browser.run("browser_open", { url: shop }, true);
    const script = [toolTurn("browser_read", {}), { ...endTurn(), content: [] }];
    const worker = buildWorker({ root: await testRepo(), client: scriptedClient((n) => script[n - 1]), browser });
    const { turns, stopReason } = await worker.invoke(
      { messages: [{ role: "user", content: "go" }] },
      { configurable: { thread_id: "empty" } },
    );
    expect({ turns, stopReason }).toEqual({ turns: 2, stopReason: "end_turn" });
  });

  it("asks the human to sign in with a card, and carries on after it", async () => {
    const script = [
      toolTurn("browser_open", { url: `${shop}/login.html` }),
      toolTurn("browser_sign_in", {}),
      endTurn("Signed in."),
      endTurn("Signed in."),
    ];
    const prompts: string[] = [];
    const handle = startRun({
      runId: "web2",
      title: "Sign in to the shop",
      project: await testRepo(),
      maxUsd: 1,
      browser: { headless: true, profileDir },
      client: scriptedClient((n) => script[n - 1]),
      onEvent(e) {
        if (e.type !== "human.requested") return;
        prompts.push(e.request.prompt);
        const answer = { runId: e.runId, requestId: e.request.id, response: "Approved" };
        setTimeout(() => handle.send({ type: "human.respond", ...answer }), 5);
      },
    });
    await handle.done;
    expect(prompts).toEqual([expect.stringContaining("Open "), expect.stringContaining("Sign in to 127.0.0.1")]);
    expect(prompts[1]).toContain("agents never see your password");
  });

  it("asks through the run's approval cards", async () => {
    const events: RunEvent[] = [];
    const script = [toolTurn("browser_open", { url: shop }), toolTurn("browser_read", {}), endTurn("Read it."), endTurn("Read it.")];
    const handle = startRun({
      runId: "web1",
      title: "Look at the shop",
      project: await testRepo(),
      maxUsd: 1,
      browser: { headless: true, profileDir },
      client: scriptedClient((n) => script[n - 1]),
      onEvent(e) {
        events.push(e);
        if (e.type === "human.requested") {
          const answer = { runId: e.runId, requestId: e.request.id, response: "Approved" };
          setTimeout(() => handle.send({ type: "human.respond", ...answer }), 5);
        }
      },
    });
    await handle.done;
    const state = replay(events)!;
    expect(state.run.status).toBe("done");
    expect(openHumanRequests(state)).toHaveLength(0);
    expect(Object.values(state.humanRequests).map((r) => r.prompt)).toEqual([
      expect.stringContaining(`Open ${shop}? (opens 127.0.0.1`),
    ]);
  });
});
