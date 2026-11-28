import { fetchWithRetry } from "./http";

/** OpenAI-mos `/chat/completions` mijozi (Worker va GitHub Actions skriptlari uchun umumiy). */

export interface AiConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface CompletionRequest {
  messages: ChatMessage[];
  maxTokens?: number;
  temperature?: number;
  /** `response_format: json_object` — provayder qo'llamasa ham matndan JSON ajratib olinadi. */
  json?: boolean;
  timeoutMs?: number;
  /** 429/5xx uchun qayta urinishlar soni (default 3). */
  maxRetries?: number;
}

export class AiConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AiConfigError";
  }
}

export class AiRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "AiRequestError";
  }
}

export function assertAiConfig(config: Partial<AiConfig>): AiConfig {
  const { baseUrl, apiKey, model } = config;
  if (!baseUrl || !apiKey || !model) {
    throw new AiConfigError("AI_BASE_URL, AI_API_KEY va AI_MODEL sozlanishi shart");
  }
  return { baseUrl, apiKey, model };
}

export function completionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  return trimmed.endsWith("/chat/completions") ? trimmed : `${trimmed}/chat/completions`;
}

interface CompletionResponse {
  choices?: Array<{
    message?: { content?: string | Array<{ type?: string; text?: string }> | null };
    finish_reason?: string;
  }>;
  error?: { message?: string };
}

export function extractCompletionText(payload: CompletionResponse): string {
  const content = payload.choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part) => part.text ?? "").join("");
  return "";
}

/** ```json ... ``` bloklari yoki matn ichidagi birinchi `{...}` ni JSON sifatida o'qiydi. */
export function parseJsonFromText(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = (fenced?.[1] ?? text).trim();
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start < 0 || end <= start) throw new Error("AI javobida JSON topilmadi");
    return JSON.parse(candidate.slice(start, end + 1));
  }
}

export async function chatCompletion(config: AiConfig, request: CompletionRequest): Promise<string> {
  const body: Record<string, unknown> = {
    model: config.model,
    messages: request.messages,
    temperature: request.temperature ?? 0.2,
  };
  if (request.maxTokens) body.max_tokens = request.maxTokens;
  if (request.json) body.response_format = { type: "json_object" };

  const response = await fetchWithRetry(
    completionsUrl(config.baseUrl),
    {
      method: "POST",
      headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(request.timeoutMs ?? 120_000),
    },
    { maxRetries: request.maxRetries ?? 3, maxDelayMs: 30_000, baseDelayMs: 1_000 },
  );

  const raw = await response.text();
  let payload: CompletionResponse;
  try {
    payload = JSON.parse(raw) as CompletionResponse;
  } catch {
    throw new AiRequestError(`AI javobi JSON emas (${response.status}): ${raw.slice(0, 200)}`, response.status);
  }
  if (!response.ok) {
    throw new AiRequestError(`AI ${response.status}: ${payload.error?.message ?? raw.slice(0, 200)}`, response.status);
  }
  const text = extractCompletionText(payload).trim();
  if (!text) throw new AiRequestError("AI bo'sh javob qaytardi", response.status);
  return text;
}
