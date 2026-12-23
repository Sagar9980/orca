import type { Decision } from "./policy.js";

// The gate's rules for browser tools. Pure and synchronous like policy.ts: it judges an element from what the last
// browser_read recorded, and browser.ts checks that the live element still matches before acting on it.
// Labels come from the page, so a hostile page can mislabel its own buttons. What limits the damage is the site
// list: every page the browser loads must be on a site the human approved.

/** What `describeElement` in browser.ts records about an element when the page is read. */
export interface ElementInfo {
  kind: "link" | "button" | "field" | "choice" | "file" | "toggle" | "other";
  label: string;
  /** A link's full address. */
  href?: string;
  download: boolean;
  inForm: boolean;
  /** Clicking it submits a form. */
  submits: boolean;
  /** A password, card or one-time code field. */
  secret: boolean;
  /** Holds other controls, so a click may land on one of those instead. */
  mixed: boolean;
}

/** What the rules may look at: the approved sites and the elements of the last read. */
export interface BrowserView {
  sites: ReadonlySet<string>;
  element(ref: string): { info: ElementInfo; site: string; typed: ReadonlyMap<string, string> } | undefined;
}

/** Words that mark a link as doing something rather than only opening a page. */
const ACTION_WORDS =
  /\b(delete|remove|log ?(in|out|off)|sign ?(in|out|up|off)|buy|pay|checkout|purchase|(un)?subscribe|download|cancel|confirm|authorize|approve|register)\b/i;

/** Parses an address the way a person types it. Throws, with a reason for the model, when it may never be opened. */
export function webAddress(raw: string): URL {
  const text = raw.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:(?!\d)/i.test(text) ? text : `https://${text}`);
  } catch {
    throw new Error(`Not a web address: ${cut(text)}`);
  }
  // file: would read files around the project's own rules; javascript: and data: run code in the page.
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new Error(`Only http and https addresses can be opened, not ${url.protocol}`);
  if (url.username || url.password) throw new Error("An address can't carry a user name or password.");
  return url;
}

/** The unit of approval: the host with its port. "www." is dropped, since sites redirect between the two. */
export function siteOf(url: URL): string {
  return url.host.replace(/^www\./, "");
}

/** This computer or its local network, which a page from the internet has no business reaching. */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "");
  return (
    /^(localhost|.*\.(localhost|local|internal))$/i.test(host) ||
    /^(0|10|127|169\.254|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(host) ||
    (host.includes(":") && /^(::|f[cd]|fe[89ab])/i.test(host))
  );
}

function hasActionWord(url: URL): boolean {
  let text = url.pathname + url.search;
  try {
    text = decodeURIComponent(text);
  } catch {
    // Not valid percent-encoding; the raw text is checked instead.
  }
  return ACTION_WORDS.test(text.replace(/[_\W]+/g, " "));
}

const cut = (text: string, max = 80) => (text.length > max ? `${text.slice(0, max)}...` : text);
const allow = (reason: string): Decision => ({ verdict: "allow", reason });
const ask = (reason: string): Decision => ({ verdict: "ask", reason });
const deny = (reason: string): Decision => ({ verdict: "deny", reason: `Denied: ${reason}` });

/** Opening an address, typed by the agent or behind a link. */
function decideAddress(url: URL, sites: ReadonlySet<string>): Decision {
  const site = siteOf(url);
  if (!sites.has(site))
    return ask(`opens ${site}, a new site for this run${isPrivateHost(url.hostname) ? " on your own network" : ""}`);
  if (hasActionWord(url)) return ask(`the address looks like an action on ${site}`);
  return allow(`opens a page on ${site}`);
}

export function decideBrowser(name: string, input: unknown, view: BrowserView): Decision {
  const args = (input ?? {}) as Record<string, unknown>;
  switch (name) {
    case "browser_open":
      try {
        return decideAddress(webAddress(String(args.url ?? "")), view.sites);
      } catch (err) {
        return deny((err as Error).message);
      }

    case "browser_tabs":
    case "browser_read":
    case "browser_extract":
    case "browser_scroll":
    case "browser_screenshot":
      return allow("only looks at open pages");

    case "browser_click":
    case "browser_type": {
      const found = view.element(String(args.ref ?? ""));
      if (!found) return deny("that ref isn't on the page as last read. Read the page again.");
      return name === "browser_click" ? decideClick(found, view.sites) : decideType(found, args);
    }

    default:
      return deny(`unknown browser tool ${name}.`);
  }
}

type Found = NonNullable<ReturnType<BrowserView["element"]>>;

function decideClick({ info, site, typed }: Found, sites: ReadonlySet<string>): Decision {
  const label = `"${cut(info.label) || "unlabeled"}"`;
  if (info.kind === "file") return deny("uploading files isn't supported.");
  if (info.download) return deny("downloading files isn't supported.");
  if (info.submits) {
    return ask(`submits a form on ${site} with ${label}${filledIn(typed)}`);
  }
  if (info.kind === "link" && info.href) {
    const url = new URL(info.href);
    const decision = decideAddress(url, sites);
    if (decision.verdict === "ask") return ask(`the link ${label} ${decision.reason} (${cut(info.href, 200)})`);
    return ACTION_WORDS.test(info.label) || info.mixed ? ask(`clicks the link ${label} on ${site}`) : decision;
  }
  if (info.kind === "field") return allow("focuses a field");
  if (info.kind === "choice" && info.inForm) return allow("ticks a box in a form");
  if (info.kind === "toggle" && !info.mixed && !ACTION_WORDS.test(info.label)) return allow("opens a part of the page");
  // What a button does can't be known from the outside, so the human decides.
  return ask(`clicks ${label} on ${site}`);
}

/** What a form is about to send, so the human sees more than the button. */
function filledIn(typed: ReadonlyMap<string, string>): string {
  const fields = [...typed].map(([field, text]) => `${cut(field, 40)}: "${cut(text, 200)}"`);
  return fields.length ? `, filled in with ${fields.join(", ")}` : "";
}

function decideType({ info, site, typed }: Found, args: Record<string, unknown>): Decision {
  if (info.secret)
    return deny("agents never fill in passwords, card numbers or codes. Say that the human has to do this step.");
  if (info.kind !== "field") return deny("that element isn't a text field or a dropdown.");
  if (args.submit) return ask(`fills in "${cut(info.label)}" and submits it on ${site}${filledIn(typed)}`);
  return allow("fills in a field without submitting it");
}
