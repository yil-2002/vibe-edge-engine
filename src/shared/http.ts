/**
 * 429 / 5xx uchun qayta urinishli fetch. Worker va Node (GitHub Actions) da bir xil ishlaydi.
 */

export interface RetryOptions {
  /** Qo'shimcha urinishlar soni (birinchi urinishdan tashqari). */
  maxRetries?: number;
  /** Bitta kutishning yuqori chegarasi; `Retry-After` undan katta bo'lsa javob qaytariladi. */
  maxDelayMs?: number;
  /** Eksponensial kutishning boshlang'ich qiymati. */
  baseDelayMs?: number;
  /** 5xx javoblarda ham qayta urinish. */
  retryOn5xx?: boolean;
  /** Tarmoq xatosida qayta urinish (faqat idempotent so'rovlar uchun yoqing). */
  retryOnNetworkError?: boolean;
  sleep?: (ms: number) => Promise<void>;
}

export const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** `Retry-After` sarlavhasini millisekundga aylantiradi (soniya yoki HTTP sana). */
export function parseRetryAfter(header: string | null, now: number = Date.now()): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.ceil(Number(trimmed) * 1000);
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return null;
  return Math.max(0, date - now);
}

export function backoffDelay(attempt: number, baseDelayMs: number): number {
  return baseDelayMs * 2 ** attempt;
}

export async function fetchWithRetry(
  input: string | URL,
  init: RequestInit = {},
  options: RetryOptions = {},
): Promise<Response> {
  const maxRetries = options.maxRetries ?? 3;
  const maxDelayMs = options.maxDelayMs ?? 30_000;
  const baseDelayMs = options.baseDelayMs ?? 500;
  const retryOn5xx = options.retryOn5xx ?? true;
  const retryOnNetworkError = options.retryOnNetworkError ?? false;
  const sleep = options.sleep ?? defaultSleep;

  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      response = await fetch(input, init);
    } catch (error) {
      const aborted = error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
      if (!retryOnNetworkError || aborted || attempt >= maxRetries) throw error;
      await sleep(Math.min(backoffDelay(attempt, baseDelayMs), maxDelayMs));
      continue;
    }

    const retryable = response.status === 429 || (retryOn5xx && response.status >= 500 && response.status <= 599);
    if (!retryable || attempt >= maxRetries) return response;

    const delay = parseRetryAfter(response.headers.get("retry-after")) ?? backoffDelay(attempt, baseDelayMs);
    if (delay > maxDelayMs) return response;
    await response.body?.cancel();
    await sleep(delay);
  }
}
