import type { Decision, Policy } from "./policy.js";
import { readOnlyCommand } from "./roster.js";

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
  /** Part of a code editor. Any part stands for the whole editor. */
  editor?: true;
  /** Holds other controls, so a click may land on one of those instead. */
  mixed: boolean;
  /** A link that opens a new tab. */
  newTab: boolean;
  /** Where the element's own document comes from, as scheme and host. */
  origin: string;
}

/** An element as last read, with what the agent has filled in on its page and not sent yet. */
export interface FoundElement {
  info: ElementInfo;
  /** The site of the element's own document, which for an embedded frame isn't the page's. */
  site: string;
  filled: { label: string; text: string }[];
}

/** What the rules may look at: the approved sites and the elements of the last read. */
export interface BrowserView {
  sites: ReadonlySet<string>;
  element(ref: string): FoundElement | undefined;
}

/** Words that mark a link or a control as doing something rather than only showing something. */
const ACTION_WORDS =
  /\b(delete|remove|log ?(in|out|off)|sign ?(in|out|up|off)|buy|pay|checkout|purchase|(un)?subscribe|download|cancel|confirm|authorize|approve|register|send|submit|(un)?follow|(up|down)?vote|(un)?like|add|save|update|transfer|invite|accept|decline|reject|block|revoke|reset|(de)?activate|disable|enable|publish|apply|join|leave|book|donate|redeem|claim)\b/i;

/** Menus and tabs with these names may act too. In an address or a link they mostly name a page to read. */
const TOGGLE_WORDS = /\b(post|share|order|react|reply)\b/i;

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

/**
 * The unit of approval: the host with its port. "www." is dropped, since sites redirect between the two. Plain http on
 * the internet counts as a site of its own, so a signed-in site isn't opened unencrypted without asking.
 */
export function siteOf(url: URL): string {
  const host = url.host.replace(/^www\./, "");
  return url.protocol === "http:" && !isPrivateHost(url.hostname) ? `http://${host}` : host;
}

/** This computer or its local network, which a page from the internet has no business reaching. */
export function isPrivateHost(hostname: string): boolean {
  // A name may end in a dot: "localhost." is this computer too.
  const host = hostname.replace(/^\[|\]$|\.$/g, "");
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
  // "/cart/addItem" and "/account_delete" read as separate words.
  return ACTION_WORDS.test(text.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_\W]+/g, " "));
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

    // The tool itself waits for the human, and names the site to them.
    case "browser_sign_in":
      return allow("hands the browser to the human");

    case "browser_click":
    case "browser_type": {
      const found = view.element(String(args.ref ?? ""));
      if (!found) return deny("that ref isn't on the page as last read. Read the page again.");
      return name === "browser_click" ? decideClick(found, view.sites) : decideType(found, args, view.sites);
    }

    default:
      return deny(`unknown browser tool ${name}.`);
  }
}

/**
 * A link that only opens a page. browser.ts opens its address instead of clicking it, so no script of the page runs on
 * a click nobody approved.
 */
export function opensPageOnly(info: ElementInfo): info is ElementInfo & { href: string } {
  return (
    info.kind === "link" &&
    !!info.href &&
    !info.mixed &&
    !ACTION_WORDS.test(info.label) &&
    !hasActionWord(new URL(info.href))
  );
}

function decideClick(found: FoundElement, sites: ReadonlySet<string>): Decision {
  const { info, site } = found;
  const label = quote(info.label || "unlabeled");
  if (info.kind === "file") return deny("uploading files isn't supported.");
  if (info.download) return deny("downloading files isn't supported.");
  if (info.submits) return ask(`submits a form on ${site} with ${label}${filledIn(found)}`);
  if (info.kind === "link" && info.href) {
    const decision = decideAddress(new URL(info.href), sites);
    if (decision.verdict === "ask")
      return ask(
        `the link ${label} ${decision.reason} (${cut(info.href, 200)})${opensPageOnly(info) ? "" : filledIn(found)}`,
      );
    return opensPageOnly(info) ? decision : ask(`clicks the link ${label} on ${site}${filledIn(found)}`);
  }
  // Embedded frames, such as adverts and payment boxes, belong to sites the human may not have approved.
  if (sites.has(site) && !info.mixed) {
    if (info.kind === "field") return allow("focuses a field");
    if (info.kind === "choice" && info.inForm) return allow("ticks a box in a form");
    if (info.kind === "toggle" && info.label && !ACTION_WORDS.test(info.label) && !TOGGLE_WORDS.test(info.label))
      return allow("opens a part of the page");
  }
  // What a button does can't be known from the outside, so the human decides.
  return ask(`clicks ${label} on ${site}${filledIn(found)}`);
}

function decideType(found: FoundElement, args: Record<string, unknown>, sites: ReadonlySet<string>): Decision {
  const { info, site } = found;
  if (info.secret)
    return deny("agents never fill in passwords, card numbers or codes. To sign in, use browser_sign_in.");
  if (info.kind !== "field") return deny("that element isn't a text field or a dropdown.");
  if (args.submit) return ask(`fills in ${quote(info.label)} and submits it on ${site}${filledIn(found)}`);
  return sites.has(site)
    ? allow("fills in a field without submitting it")
    : ask(`fills in ${quote(info.label)} on ${site}, a site inside the page`);
}

/** What the page is about to send, so the human sees more than the button. */
function filledIn({ filled }: FoundElement): string {
  const fields = filled.map(({ label, text }) => `${quote(label || "unlabeled", 40)}: ${quote(text, 1000)}`);
  return fields.length ? `, filled in with ${fields.join(", ")}` : "";
}

/** Quoted for an approval card. A page's own quotes are changed, so its text can't pass for ours. */
function quote(text: string, max = 80): string {
  const rest = text.length - max;
  return `"${text.slice(0, max).replaceAll('"', "'")}"${rest > 0 ? ` and ${rest} more characters` : ""}`;
}

/**
 * Policy for a run with a browser. Once it has been on the web, what an agent wants to run may come from a page rather
 * than the task, and a script can reach anything on this computer. So only commands that read run without a yes.
 */
export function afterBrowsing(policy: Policy, browsed: () => boolean): Policy {
  return (root, name, input) => {
    const decision = policy(root, name, input);
    const command = String((input as { command?: unknown } | null)?.command ?? "");
    if (name !== "run_command" || decision.verdict !== "allow" || !browsed() || readOnlyCommand(command))
      return decision;
    return ask("runs a command after reading web pages, which could have influenced it");
  };
}
