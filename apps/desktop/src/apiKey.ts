import { app, safeStorage } from "electron";
import { existsSync, mkdirSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import path, { dirname } from "node:path";

// The user's provider keys, encrypted with the OS keychain (safeStorage) in the app's data folder. They never go
// to our server or the page: the page learns only whether a key is set, its last four characters, and which models
// that key can call.

/** Providers the account page can store a key for. The name is also the file in the data folder. */
export const PROVIDERS = ["anthropic", "grok", "openai"] as const;
export type Provider = (typeof PROVIDERS)[number];

/** What the page may know about the key. */
export interface KeyStatus {
  /** "saved" in the keychain, "dev" from packages/engine/.env in development, or none. */
  source: "saved" | "dev" | null;
  /** The key's last four characters, so the user can tell which key it is. */
  last4: string | null;
}

/** A model the key is allowed to call. `name` is a label when the API gives one, otherwise the id. */
export interface ListedModel {
  id: string;
  name: string;
  /** The engine can budget a run on this id: it is one of MODELS in the engine. */
  runnable: boolean;
}

/** Ids a run can budget. Loaded from the engine so a new priced model doesn't need a second list. */
const runnableModelIds = () =>
  import("@orca/engine").then((engine) => new Set(Object.keys(engine.MODELS)));

/** Models for one key, plus the one the user picked if it is still in the list. */
export interface ModelList {
  models: ListedModel[];
  selected: string | null;
  /** The next run calls this provider's selected model. */
  active: boolean;
}

/** Per-provider picks, and which provider the next run uses. */
interface Choices {
  models: Partial<Record<Provider, string>>;
  active: Provider | null;
}

export function providerOf(input: unknown): Provider {
  if (PROVIDERS.includes(input as Provider)) return input as Provider;
  throw new Error("Unknown provider.");
}

const file = (provider: Provider) => path.join(app.getPath("userData"), provider);
const choiceFile = () => path.join(app.getPath("userData"), "model-choice.json");

const store = async (key: string, provider: Provider) => {
  const filePath = file(provider);
  mkdirSync(dirname(filePath), { recursive: true });
  await writeFile(filePath, await safeStorage.encryptStringAsync(key), { mode: 0o600 });
};

/** Decrypting can ask the OS for keychain access, so each provider's key is read once per app session. */
const saved = new Map<Provider, Promise<string | null>>();

function savedKey(provider: Provider): Promise<string | null> {
  let pending = saved.get(provider);
  if (!pending) {
    pending = (async () => {
      if (!existsSync(file(provider))) return null;
      try {
        const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(await readFile(file(provider)));
        if (shouldReEncrypt) await store(result, provider);
        return result;
      } catch {
        // Unreadable, or encrypted by another install: treat it as missing so the user can save it again.
        return null;
      }
    })();
    saved.set(provider, pending);
  }
  return pending;
}

/** The key for a run: the saved one, else <PROVIDER>_API_KEY (loaded from packages/engine/.env in development). */
export async function apiKey(provider: Provider): Promise<string | undefined> {
  return (await savedKey(provider)) ?? process.env[`${provider.toUpperCase()}_API_KEY`] ?? undefined;
}

export async function keyStatus(input: unknown): Promise<KeyStatus> {
  const provider = providerOf(input);
  const key = await savedKey(provider);
  const env = process.env[`${provider.toUpperCase()}_API_KEY`] ?? undefined;
  if (key) return { source: "saved", last4: key.slice(-4) };
  if (env) return { source: "dev", last4: env.slice(-4) };
  return { source: null, last4: null };
}

/** Checks the key with the provider, then saves it encrypted. */
export async function saveKey(input: unknown, providerInput: unknown): Promise<KeyStatus> {
  const provider = providerOf(providerInput);
  const key = typeof input === "string" ? input.trim() : "";
  // On Linux without a keyring, safeStorage "encrypts" with a fixed password; that is no better than plain text.
  const plainText = process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text";
  if (plainText || !(await safeStorage.isAsyncEncryptionAvailable())) {
    throw new Error("This computer has no keychain Orca can use to encrypt the key.");
  }
  await validateAPIKey(key, provider);

  await store(key, provider);
  saved.set(provider, Promise.resolve(key));
  return keyStatus(provider);
}

export async function removeKey(input: unknown): Promise<KeyStatus> {
  const provider = providerOf(input);
  await rm(file(provider), { force: true });
  saved.set(provider, Promise.resolve(null));
  const choices = await readChoices();
  delete choices.models[provider];
  if (choices.active === provider) choices.active = null;
  await writeChoices(choices);
  return keyStatus(provider);
}

/** Models the saved key can call, and the one the user last picked. */
export async function listModels(input: unknown): Promise<ModelList> {
  const provider = providerOf(input);
  const key = await apiKey(provider);
  if (!key) throw new Error("Add an API key first.");
  const models = await fetchModels(key, provider);
  return toList(provider, models, await readChoices(), await runnableModelIds());
}

/** Remembers which model to use, and makes it the one the next run calls. The id has to be one this key can call. */
export async function saveModel(providerInput: unknown, modelInput: unknown): Promise<ModelList> {
  const provider = providerOf(providerInput);
  const id = typeof modelInput === "string" ? modelInput : "";
  if (!/^[\w.:-]{1,128}$/.test(id)) throw new Error("That isn't a model id.");
  const list = await listModels(provider);
  if (!list.models.some((m) => m.id === id)) throw new Error("That model isn't available for this key.");
  const choices = await readChoices();
  choices.models[provider] = id;
  // A model the run can't budget stays the provider's pick, and doesn't take over the next run.
  if (list.models.some((m) => m.id === id && m.runnable)) choices.active = provider;
  await writeChoices(choices);
  return toList(provider, list.models, choices, await runnableModelIds());
}

/** The next run uses Claude Code again, until a model is picked. */
export async function clearActiveModel(): Promise<void> {
  const choices = await readChoices();
  choices.active = null;
  await writeChoices(choices);
}

/** The model the next API-key run calls, when the user has picked one. */
export async function activeChoice(): Promise<{ provider: Provider; model: string } | null> {
  const { models, active } = await readChoices();
  if (!active) return null;
  const model = models[active];
  return model ? { provider: active, model } : null;
}

function toList(
  provider: Provider,
  models: { id: string; name: string }[],
  choices: Choices,
  runnable: Set<string>,
): ModelList {
  const listed = models.map((model) => ({ ...model, runnable: runnable.has(model.id) }));
  const picked = choices.models[provider];
  const selected = picked && listed.some((m) => m.id === picked) ? picked : null;
  return { models: listed, selected, active: choices.active === provider && selected !== null };
}

async function readChoices(): Promise<Choices> {
  try {
    const raw = JSON.parse(await readFile(choiceFile(), "utf8")) as Record<string, unknown>;
    const models: Partial<Record<Provider, string>> = {};
    for (const provider of PROVIDERS) {
      const value = raw[provider];
      if (typeof value === "string") models[provider] = value;
    }
    const active = PROVIDERS.includes(raw.active as Provider) ? (raw.active as Provider) : null;
    return { models, active: active && models[active] ? active : null };
  } catch {
    return { models: {}, active: null };
  }
}

async function writeChoices(choices: Choices) {
  const body: Record<string, string> = {};
  for (const provider of PROVIDERS) {
    const id = choices.models[provider];
    if (id) body[provider] = id;
  }
  if (choices.active && choices.models[choices.active]) body.active = choices.active;
  await writeFile(choiceFile(), JSON.stringify(body), { mode: 0o600 });
}

async function validateAPIKey(key: string, provider: Provider): Promise<void> {
  if (provider === "anthropic") {
    if (!/^sk-ant-[\w-]{20,300}$/.test(key)) throw new Error("That doesn't look like an Anthropic API key (sk-ant-…).");
    const res = await request(
      "https://api.anthropic.com/v1/models?limit=1",
      { "x-api-key": key, "anthropic-version": "2023-06-01" },
      "Anthropic",
    );
    if (res.status === 401 || res.status === 403) throw new Error("Anthropic didn't accept that key.");
    if (!res.ok) throw new Error(`Anthropic couldn't check the key right now (HTTP ${res.status}). Try again.`);
    return;
  }
  if (provider === "openai") {
    if (!/^sk-(?!ant-)[\w-]{20,400}$/.test(key)) throw new Error("That doesn't look like an OpenAI API key (sk-…).");
    const res = await request("https://api.openai.com/v1/models", { Authorization: `Bearer ${key}` }, "OpenAI");
    if (res.status === 401 || res.status === 403) throw new Error("OpenAI didn't accept that key.");
    if (!res.ok) throw new Error(`OpenAI couldn't check the key right now (HTTP ${res.status}). Try again.`);
    return;
  }
  if (!/^xai-[\w-]{20,300}$/.test(key)) throw new Error("That doesn't look like a Grok API key (xai-…).");
  const res = await request("https://api.x.ai/v1/api-key", { Authorization: `Bearer ${key}` }, "Grok");
  if (res.status === 401 || res.status === 403) throw new Error("Grok didn't accept that key.");
  if (!res.ok) throw new Error(`Grok couldn't check the key right now (HTTP ${res.status}). Try again.`);
}

async function fetchModels(key: string, provider: Provider): Promise<{ id: string; name: string }[]> {
  const models =
    provider === "anthropic"
      ? await anthropicModels(key)
      : provider === "openai"
        ? await openaiModels(key)
        : await grokModels(key);
  const seen = new Set<string>();
  return models
    .filter((m) => {
      if (seen.has(m.id)) return false;
      seen.add(m.id);
      return true;
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

async function anthropicModels(key: string): Promise<{ id: string; name: string }[]> {
  const models: { id: string; name: string }[] = [];
  let after: string | undefined;
  for (let page = 0; page < 5; page++) {
    const url = new URL("https://api.anthropic.com/v1/models");
    url.searchParams.set("limit", "100");
    if (after) url.searchParams.set("after_id", after);
    const res = await request(url, { "x-api-key": key, "anthropic-version": "2023-06-01" }, "Anthropic");
    if (res.status === 401 || res.status === 403) throw new Error("Anthropic didn't accept that key.");
    if (!res.ok) throw new Error(`Anthropic couldn't list models right now (HTTP ${res.status}). Try again.`);
    const body = (await res.json()) as {
      data?: { id?: unknown; display_name?: unknown }[];
      has_more?: unknown;
      last_id?: unknown;
    };
    for (const model of body.data ?? []) {
      if (typeof model.id !== "string") continue;
      models.push({ id: model.id, name: typeof model.display_name === "string" ? model.display_name : model.id });
    }
    if (body.has_more !== true || typeof body.last_id !== "string") break;
    after = body.last_id;
  }
  return models;
}

/**
 * GPT models this key can call. The list has no modality field, so image, audio, realtime and embedding models are
 * told apart by id; anything left that Orca hasn't priced shows as not runnable anyway.
 */
async function openaiModels(key: string): Promise<{ id: string; name: string }[]> {
  const res = await request("https://api.openai.com/v1/models", { Authorization: `Bearer ${key}` }, "OpenAI");
  if (res.status === 401 || res.status === 403) throw new Error("OpenAI didn't accept that key.");
  if (!res.ok) throw new Error(`OpenAI couldn't list models right now (HTTP ${res.status}). Try again.`);
  const body = (await res.json()) as { data?: { id?: unknown }[] };
  const models: { id: string; name: string }[] = [];
  for (const model of body.data ?? []) {
    if (typeof model.id !== "string" || !model.id.startsWith("gpt-")) continue;
    if (/image|audio|realtime|transcribe|tts|search|embedding/.test(model.id)) continue;
    models.push({ id: model.id, name: model.id });
  }
  return models;
}

/** Chat models this key can call. Image and video models are left out; the worker only sends text. */
async function grokModels(key: string): Promise<{ id: string; name: string }[]> {
  const res = await request("https://api.x.ai/v1/language-models", { Authorization: `Bearer ${key}` }, "Grok");
  if (res.status === 401 || res.status === 403) throw new Error("Grok didn't accept that key.");
  if (!res.ok) throw new Error(`Grok couldn't list models right now (HTTP ${res.status}). Try again.`);
  const body = (await res.json()) as { models?: unknown; data?: unknown };
  const rows = Array.isArray(body.models) ? body.models : Array.isArray(body.data) ? body.data : [];
  const models: { id: string; name: string }[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const model = row as { id?: unknown; output_modalities?: unknown };
    if (typeof model.id !== "string") continue;
    const outputs = model.output_modalities;
    if (Array.isArray(outputs) && outputs.length > 0 && !outputs.includes("text")) continue;
    models.push({ id: model.id, name: model.id });
  }
  return models;
}

async function request(url: string | URL, headers: Record<string, string>, who: string): Promise<Response> {
  try {
    return await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
  } catch {
    throw new Error(`Couldn't reach ${who}. Check your connection and try again.`);
  }
}
