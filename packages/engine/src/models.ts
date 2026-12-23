// Models the worker can run, with list prices so budgets can be enforced. A model missing here can't be used,
// because a run on it couldn't be stopped at its budget.

export type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number };

export type ModelProvider = "anthropic" | "grok" | "openai";

interface ModelInfo {
  /** Which API `buildWorker` calls. */
  provider: ModelProvider;
  /** US dollars per million tokens. Cache writes are 1.25x input. */
  input: number;
  output: number;
  cacheRead: number;
  /** Prompts above this many tokens are billed at `longPrompt` rates instead. */
  longPromptOver?: number;
  longPrompt?: { input: number; output: number; cacheRead: number };
  /** Supports the server-side refusal fallback (`fallbacks: "default"`). Anthropic only. */
  fallbacks: boolean;
  /** Supports context editing (`clear_tool_uses`), which drops old tool results on long runs. Anthropic only. */
  contextEditing?: boolean;
}

/** Grok text models, from the published xAI rates. Long context starts at 200k tokens. */
const grok = (
  input: number,
  output: number,
  cacheRead: number,
  long: { input: number; output: number; cacheRead: number },
): ModelInfo => ({
  provider: "grok",
  input,
  output,
  cacheRead,
  longPromptOver: 200_000,
  longPrompt: long,
  fallbacks: false,
});

/**
 * OpenAI models, from the published Standard-tier rates. Cached input has no write charge. Long context starts above
 * 272k input tokens, for the models that list long-context rates.
 */
const openai = (
  input: number,
  output: number,
  cacheRead: number,
  long?: { input: number; output: number; cacheRead: number },
): ModelInfo => ({
  provider: "openai",
  input,
  output,
  cacheRead,
  ...(long ? { longPromptOver: 272_000, longPrompt: long } : {}),
  fallbacks: false,
});

const grok47 = grok(2, 6, 0.5, { input: 4, output: 12, cacheRead: 1 });
const grok45 = grok(2, 6, 0.3, { input: 4, output: 12, cacheRead: 0.6 });
const grok43 = grok(1.25, 2.5, 0.2, { input: 2.5, output: 5, cacheRead: 0.4 });

export const MODELS: Record<string, ModelInfo> = {
  "claude-opus-5-5": {
    provider: "anthropic",
    input: 4,
    output: 20,
    cacheRead: 0.2,
    fallbacks: true,
    contextEditing: true,
  },
  "claude-sonnet-5-5": {
    provider: "anthropic",
    input: 2,
    output: 10,
    cacheRead: 0.2,
    fallbacks: true,
    contextEditing: true,
  },
  "claude-haiku-5-5": {
    provider: "anthropic",
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    longPromptOver: 100_000,
    longPrompt: { input: 0.5, output: 2.5, cacheRead: 0.05 },
    fallbacks: false,
    contextEditing: true,
  },
  "grok-4.7": grok47,
  "grok-4.6": grok47,
  "grok-4.5": grok45,
  "grok-4.3": grok43,
  "grok-4.20-multi-agent-0309": grok43,
  "grok-4.20-0309-reasoning": grok43,
  "grok-4.20-0309-non-reasoning": grok43,
  "gpt-6.2-astra": openai(8, 40, 0.4, { input: 16, output: 60, cacheRead: 0.8 }),
  "gpt-6.2-sol": openai(2, 10, 0.1, { input: 4, output: 15, cacheRead: 0.2 }),
  "gpt-6.1-sol": openai(2, 10, 0.1, { input: 4, output: 15, cacheRead: 0.2 }),
  "gpt-6.1-terra": openai(1, 5, 0.05, { input: 2, output: 7.5, cacheRead: 0.1 }),
  "gpt-6-astra": openai(10, 50, 1, { input: 20, output: 75, cacheRead: 2 }),
  "gpt-6-sol": openai(2, 10, 0.2, { input: 4, output: 15, cacheRead: 0.4 }),
  "gpt-6-luna": openai(0.1, 0.5, 0.01, { input: 0.2, output: 0.75, cacheRead: 0.02 }),
  "gpt-5.6-sol": openai(5, 30, 0.5, { input: 10, output: 45, cacheRead: 1 }),
  "gpt-5.6-terra": openai(2, 12, 0.2, { input: 4, output: 18, cacheRead: 0.4 }),
  "gpt-5.6-luna": openai(0.2, 1.2, 0.02, { input: 0.4, output: 1.8, cacheRead: 0.04 }),
  "gpt-5.5": openai(5, 30, 0.5, { input: 10, output: 45, cacheRead: 1 }),
  "gpt-5.4": openai(2.5, 15, 0.25, { input: 5, output: 22.5, cacheRead: 0.5 }),
  "gpt-5.4-mini": openai(0.75, 4.5, 0.075),
  "gpt-5.4-nano": openai(0.2, 1.25, 0.02),
};

/** Cheap enough to test with freely. Use Opus for real tasks and quality checks. */
export const DEFAULT_MODEL = "claude-haiku-5-5";

export function modelProvider(model: string): ModelProvider {
  return modelInfo(model).provider;
}

export function modelInfo(model: string): ModelInfo {
  const info = MODELS[model];
  if (!info) throw new Error(`Unknown model ${model}. Known: ${Object.keys(MODELS).join(", ")}`);
  return info;
}

/** Cost of one response. Per response, since long-prompt pricing depends on that request's prompt size. */
export function costUsd(model: string, usage: Usage): number {
  const info = modelInfo(model);
  const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
  const rates = info.longPromptOver && info.longPrompt && prompt > info.longPromptOver ? info.longPrompt : info;
  return (
    (usage.input * rates.input +
      usage.cacheWrite * rates.input * 1.25 +
      usage.cacheRead * rates.cacheRead +
      usage.output * rates.output) /
    1_000_000
  );
}
