import {
  curationModelOutputSchema,
  type CurationConfig,
  type CurationContext,
} from "@noir/core";

import { buildCurationPrompt } from "./prompt";
import {
  buildCurationOutputJsonSchema,
  type CurationProvider,
} from "./provider";

type Fetcher = typeof fetch;

export class OllamaOutputError extends Error {
  constructor(
    reason: string,
    stopReason?: "stop" | "length",
    generatedTokens?: number,
  ) {
    const details = [
      ...(stopReason ? [`stop reason: ${stopReason}`] : []),
      ...(generatedTokens === undefined
        ? []
        : [`generated tokens: ${generatedTokens}`]),
    ];
    super(
      `Ollama ${reason}${details.length ? ` (${details.join(", ")})` : ""}.`,
    );
    this.tokenLimitReached = stopReason === "length";
  }
  readonly tokenLimitReached: boolean;
}

function validateLoopbackBaseUrl(value: string) {
  const url = new URL(value);
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.pathname !== "/"
  )
    throw new Error(
      "Ollama base URL must be an uncredentialed loopback HTTP origin.",
    );
  return url;
}

async function responseMessage(response: Response) {
  const body = await response.text();
  if (!response.ok)
    throw new Error(`Ollama request failed with HTTP ${response.status}.`);
  try {
    return JSON.parse(body) as unknown;
  } catch {
    throw new OllamaOutputError("returned an invalid API response");
  }
}

export class OllamaCurationProvider implements CurationProvider {
  readonly kind = "ollama" as const;
  private readonly baseUrl: URL;

  constructor(
    readonly model: string,
    baseUrl: string,
    private readonly timeoutMs: number,
    private readonly fetcher: Fetcher = fetch,
  ) {
    this.baseUrl = validateLoopbackBaseUrl(baseUrl);
  }

  async check() {
    try {
      const response = await this.fetcher(new URL("api/tags", this.baseUrl), {
        signal: AbortSignal.timeout(Math.min(this.timeoutMs, 10_000)),
      });
      const value = (await responseMessage(response)) as {
        models?: { name?: string; model?: string }[];
      };
      const models = (value.models ?? [])
        .map((item) => item.name ?? item.model)
        .filter((item): item is string => Boolean(item));
      const installed = models.includes(this.model);
      return {
        ok: installed,
        provider: this.kind,
        detail: installed
          ? `Ollama is ready with ${this.model}.`
          : `Ollama is reachable, but ${this.model} is not installed.`,
        models,
      };
    } catch (error) {
      return {
        ok: false,
        provider: this.kind,
        detail: `Ollama is unavailable: ${error instanceof Error ? error.message : "unknown error"}`,
      };
    }
  }

  async generate(context: CurationContext, config: CurationConfig) {
    const status = await this.check();
    if (!status.ok) throw new Error(status.detail);
    const response = await this.fetcher(new URL("api/chat", this.baseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(this.timeoutMs),
      body: JSON.stringify({
        model: this.model,
        stream: false,
        // Reasoning-capable models can otherwise spend the entire response in
        // their thinking channel and leave message.content empty. Curation
        // needs a single schema-constrained JSON document in content.
        think: false,
        format: buildCurationOutputJsonSchema(context, config),
        messages: [
          {
            role: "user",
            content: buildCurationPrompt(context, config),
          },
        ],
        options: {
          temperature: config.ollama.temperature,
          num_ctx: config.ollama.contextTokens,
          num_predict: config.ollama.maxOutputTokens,
        },
      }),
    });
    const value = (await responseMessage(response)) as {
      message?: { content?: string };
      done_reason?: string;
      eval_count?: number;
    } | null;
    const stopReason =
      value?.done_reason === "length" || value?.done_reason === "stop"
        ? value.done_reason
        : undefined;
    const generatedTokens =
      typeof value?.eval_count === "number" ? value.eval_count : undefined;
    if (stopReason === "length")
      throw new OllamaOutputError(
        "reached its output limit",
        stopReason,
        generatedTokens,
      );
    const content = value?.message?.content;
    if (typeof content !== "string" || !content.trim())
      throw new OllamaOutputError(
        "returned no message content",
        stopReason,
        generatedTokens,
      );
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      throw new OllamaOutputError(
        "returned malformed JSON",
        stopReason,
        generatedTokens,
      );
    }
    const result = curationModelOutputSchema.safeParse(parsed);
    if (!result.success)
      throw new OllamaOutputError(
        "returned JSON that does not match the curation schema",
        stopReason,
        generatedTokens,
      );
    return result.data;
  }
}
