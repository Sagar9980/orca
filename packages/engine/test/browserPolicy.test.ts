import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  afterBrowsing,
  decideBrowser,
  isPrivateHost,
  siteOf,
  webAddress,
  type ElementInfo,
} from "../src/browserPolicy.js";
import { defaultProfileDir } from "../src/browserProfile.js";
import { decideClaudeTool } from "../src/claudeCode.js";
import { decide } from "../src/policy.js";

const base: ElementInfo = {
  kind: "button",
  label: "More",
  download: false,
  inForm: false,
  submits: false,
  secret: false,
  mixed: false,
  newTab: false,
  origin: "https://shop.test",
};

/** Decides a click or a fill on an element with these traits, on shop.test, the one approved site. */
function on(info: Partial<ElementInfo>, tool = "browser_click", args = {}, site = "shop.test") {
  const filled = [{ label: "Email", text: "a@b.test" }];
  return decideBrowser(
    tool,
    { ref: "e1", ...args },
    { sites: new Set(["shop.test"]), element: () => ({ info: { ...base, ...info }, site, filled }) },
  );
}
const open = (url: string) =>
  decideBrowser("browser_open", { url }, { sites: new Set(["shop.test"]), element: () => undefined });

describe("browser policy", () => {
  it("asks for a new site and opens pages on an approved one", () => {
    expect(open("https://www.shop.test/items?page=2").verdict).toBe("allow");
    expect(open("shop.test/items").verdict).toBe("allow");
    expect(open("https://other.test")).toMatchObject({ verdict: "ask", reason: expect.stringContaining("other.test") });
    expect(open("https://pay.shop.test").verdict).toBe("ask");
    expect(open("http://localhost:3000").reason).toContain("your own network");
    expect(open("https://shop.test/account/delete?id=1").verdict).toBe("ask");
  });

  it("never opens anything but plain web addresses", () => {
    for (const url of ["file:///etc/hosts", "javascript:alert(1)", "chrome://settings", "https://me:pw@shop.test", ""])
      expect(open(url).verdict, url).toBe("deny");
  });

  it("reads open pages without asking", () => {
    for (const tool of ["browser_read", "browser_tabs", "browser_extract", "browser_scroll", "browser_screenshot"])
      expect(on({}, tool).verdict, tool).toBe("allow");
  });

  it("follows plain links but asks for buttons, forms and links that do something", () => {
    const link = { kind: "link", href: "https://shop.test/a" } as const;
    expect(on(link).verdict).toBe("allow");
    expect(on({ ...link, label: "Log out" }).verdict).toBe("ask");
    expect(on({ ...link, mixed: true }).verdict).toBe("ask");
    expect(on({ ...link, href: "https://evil.test/" }).reason).toContain("evil.test, a new site");
    expect(on({ ...link, mixed: true, href: "https://evil.test/" }).reason).toContain("evil.test, a new site");
    expect(on({ ...link, download: true }).verdict).toBe("deny");
    expect(on({}).verdict).toBe("ask");
    expect(on({ kind: "other" }).verdict).toBe("ask");
    expect(on({ kind: "toggle" }).verdict).toBe("allow");
    expect(on({ kind: "toggle", label: "Delete" }).verdict).toBe("ask");
    expect(on({ kind: "choice", inForm: true }).verdict).toBe("allow");
    expect(on({ kind: "choice" }).verdict).toBe("ask");
    expect(on({ kind: "file" }).verdict).toBe("deny");
    // The approval says what is about to be sent.
    expect(on({ submits: true, label: "Send" })).toEqual({
      verdict: "ask",
      reason: 'submits a form on shop.test with "Send", filled in with "Email": "a@b.test"',
    });
  });

  it("fills in ordinary fields, asks before sending, and never types secrets", () => {
    expect(on({ kind: "field" }, "browser_type", { text: "x" }).verdict).toBe("allow");
    expect(on({ kind: "field" }, "browser_type", { text: "x", submit: true }).verdict).toBe("ask");
    expect(on({ kind: "field", secret: true }, "browser_type", { text: "x" }).verdict).toBe("deny");
    expect(on({}, "browser_type", { text: "x" }).verdict).toBe("deny");
  });

  it("asks for anything that sends, posts, buys, deletes or changes the account, even on an approved site", () => {
    for (const label of ["Send", "Post", "Buy now", "Delete account", "Save", "Follow"]) {
      expect(on({ label }).verdict, label).toBe("ask");
      expect(on({ kind: "toggle", label }).verdict, label).toBe("ask");
    }
    for (const path of ["cart/addItem", "account_delete", "like?id=1", "invite/accept", "unsubscribe", "a?do=vote"]) {
      expect(open(`https://shop.test/${path}`).verdict, path).toBe("ask");
      expect(on({ kind: "link", label: "Here", href: `https://shop.test/${path}` }).verdict, path).toBe("ask");
    }
    expect(on({ kind: "toggle", label: "" }).verdict).toBe("ask");
  });

  it("asks before touching a part of the page from another site", () => {
    expect(on({ kind: "field" }, "browser_type", { text: "x" }, "pay.test").reason).toContain("pay.test");
    expect(on({ kind: "toggle" }, "browser_click", {}, "ads.test").verdict).toBe("ask");
    expect(on({ kind: "choice", inForm: true }, "browser_click", {}, "ads.test").verdict).toBe("ask");
  });

  it("can't be fooled by quotes in a label, and says when text was cut", () => {
    expect(on({ label: 'OK" on safe.test' }).reason).toContain(`"OK' on safe.test"`);
    expect(on({ label: "a".repeat(100) }).reason).toContain("and 20 more characters");
  });

  it("treats a site without encryption as another site", () => {
    expect(open("http://shop.test/items").reason).toContain("http://shop.test, a new site");
  });

  it("asks before commands that could change something once pages were read", () => {
    let browsed = false;
    // Not this package's own folder: with a developer's .env in it, every command asks.
    const root = fileURLToPath(new URL("../fixtures/buggy-project", import.meta.url));
    const policy = afterBrowsing(decide, () => browsed);
    const verdict = (command: string) => policy(root, "run_command", { command }).verdict;
    expect(verdict("npm test")).toBe("allow");
    browsed = true;
    expect(verdict("npm test")).toBe("ask");
    expect(verdict("git status")).toBe("allow");
    expect(policy(root, "read_file", { path: "package.json" }).verdict).toBe("allow");
  });

  it("keeps every tool away from the browser profile", () => {
    const file = `${defaultProfileDir()}/Default/Cookies`;
    expect(decide("/", "run_command", { command: `cat "${file}"` }).verdict).toBe("deny");
    expect(decide("/", "read_file", { path: file.toUpperCase() }).verdict).toBe("deny");
    expect(decideClaudeTool("/", "Bash", { command: `cp -r "${file}" .` }).verdict).toBe("deny");
    expect(decideClaudeTool("/", "Read", { file_path: file }).verdict).toBe("deny");
  });

  it("denies unknown refs, and browser tools in a worker without a browser", () => {
    const empty = { sites: new Set<string>(), element: () => undefined };
    expect(decideBrowser("browser_click", { ref: "s1e1" }, empty).verdict).toBe("deny");
    expect(decide("/", "browser_open", { url: "https://shop.test" }).verdict).toBe("deny");
  });

  it("knows sites and private addresses", () => {
    expect(siteOf(webAddress("localhost:3000/x"))).toBe("localhost:3000");
    for (const host of ["localhost", "127.0.0.1", "10.0.0.1", "192.168.1.1", "172.20.0.1", "169.254.169.254", "[::1]"])
      expect(isPrivateHost(host), host).toBe(true);
    expect(isPrivateHost("localhost.")).toBe(true);
    for (const host of ["example.com", "172.15.0.1", "8.8.8.8", "[2606:4700::1111]"])
      expect(isPrivateHost(host), host).toBe(false);
  });
});
