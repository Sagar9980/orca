import fs from "node:fs";
import { secretsFiles } from "./policy.js";

// Agents may run a program that uses the project's .env files, but never see what is in them. The gate (policy.ts)
// keeps the files themselves closed; this hides their values in whatever a tool returns, since a program can print
// them. It can't recognize a value the program changed first, so commands that run any code still ask a human.

export const HIDDEN = "[hidden]";

/** Told to every worker, so it asks the user for a missing value by name instead of looking for it. */
export const SECRETS_PROMPT = `You can't open .env files. Programs you run may use them, and their values show as
${HIDDEN} in output. If a program needs a value that isn't set, finish by telling the user which names to add to .env.
Never ask for the values themselves.`;

/** A name that marks its value as secret, however short that is. */
const SECRET_NAME = /key|secret|token|pass|pwd|credential|auth|private|salt/i;

/** Settings rather than secrets. Hiding these would garble ordinary output. */
const PLAIN_VALUE = /^(true|false|null|none|\d+|development|production|staging|localhost(:\d+)?|https?:\/\/[^@?\s]*)$/i;

/** The values in a .env file, read the way dotenv does: optional `export`, quotes, comments, several lines in quotes. */
function valuesIn(text: string): string[] {
  const values: string[] = [];
  const line =
    /^\s*(?:export\s+)?([\w.-]+)\s*[=:][ \t]*("(?:\\[\s\S]|[^"\\])*"|'[^']*'|`[^`]*`|[^\n]*?)[ \t]*(?:[ \t]#.*)?$/gm;
  for (const [, name, raw] of text.replace(/\r\n?/g, "\n").matchAll(line)) {
    const quoted = /^(["'`])([\s\S]*)\1$/.exec(raw!);
    const value = quoted ? quoted[2]! : raw!;
    const named = SECRET_NAME.test(name!);
    if (
      value.length < (named ? 4 : 8) ||
      (!named && PLAIN_VALUE.test(value)) ||
      /^(true|false|null|none)$/i.test(value)
    )
      continue;
    values.push(value);
    if (quoted?.[1] === '"') values.push(value.replace(/\\n/g, "\n").replace(/\\(["\\])/g, "$1"));
    // The password in postgres://user:password@host is a secret by itself.
    const password = /^[a-z][\w+.-]*:\/\/[^/\s:@]*:([^/\s@]+)@/i.exec(value)?.[1];
    if (password && password.length >= 4) values.push(password);
  }
  return values;
}

/** Every text that would give a secret away, longest first so a value inside another doesn't leave the rest behind. */
function secretTexts(root: string): string[] {
  const texts = new Set<string>();
  for (const file of secretsFiles(root)) {
    // A file that can't be read here can't be hidden either, but the agent's commands run as the same user.
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const value of valuesIn(text)) {
      texts.add(value);
      texts.add(JSON.stringify(value).slice(1, -1));
      texts.add(Buffer.from(value).toString("base64").replace(/=+$/, ""));
      try {
        texts.add(encodeURIComponent(value));
      } catch {
        // Not valid text, so no program can put it in an address either.
      }
      // A private key may be printed with something in front of each line.
      if (value.includes("\n"))
        for (const part of value.split("\n")) if (part.trim().length >= 16) texts.add(part.trim());
    }
  }
  return [...texts].sort((a, b) => b.length - a.length);
}

/**
 * Hides the project's .env values in a text on its way to the model, the run's history or the screen. `cut` says the
 * text was cut off at the end, where the start of a secret may be left.
 */
export function hideSecrets(root: string, text: string, cut = false): string {
  const secrets = secretTexts(root);
  let out = text;
  for (const secret of secrets) out = out.replaceAll(secret, HIDDEN);
  if (cut)
    for (const secret of secrets)
      for (let n = secret.length - 1; n >= 4; n--)
        if (out.endsWith(secret.slice(0, n))) return out.slice(0, -n) + HIDDEN;
  return out;
}

/** The same for every text inside a tool's result, keeping its shape. */
export function hideSecretsIn<T>(root: string, value: T): T {
  if (typeof value === "string") return hideSecrets(root, value) as T;
  if (Array.isArray(value)) return value.map((item) => hideSecretsIn(root, item)) as T;
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, hideSecretsIn(root, item)])) as T;
  return value;
}
