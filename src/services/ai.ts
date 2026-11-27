import { assertAiConfig, chatCompletion, type CompletionRequest } from "../shared/openai";
import type { Env } from "../types";

export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;
/** bge-m3 8192 tokengacha oladi; belgilar bo'yicha xavfsiz chegara. */
const MAX_EMBED_CHARS = 6000;
const MAX_EMBED_BATCH = 50;

export class EmbeddingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingError";
  }
}

/** Workers AI (`@cf/baai/bge-m3`) orqali embedding. Kirish tartibi saqlanadi. */
export async function embedText(env: Env, input: string | string[]): Promise<number[][]> {
  const texts = (Array.isArray(input) ? input : [input]).map((t) => t.slice(0, MAX_EMBED_CHARS) || " ");
  if (texts.length === 0) return [];

  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += MAX_EMBED_BATCH) {
    const batch = texts.slice(i, i + MAX_EMBED_BATCH);
    const output = await env.AI.run(EMBEDDING_MODEL, { text: batch, truncate_inputs: true });
    const data = "data" in output ? output.data : undefined;
    if (!Array.isArray(data) || data.length !== batch.length) {
      throw new EmbeddingError(`Embedding javobi kutilmagan shaklda (${batch.length} ta kirish)`);
    }
    for (const vector of data) {
      if (vector.length !== EMBEDDING_DIMENSIONS) {
        throw new EmbeddingError(`Embedding o'lchami ${vector.length}, kutilgan ${EMBEDDING_DIMENSIONS}`);
      }
      vectors.push(vector);
    }
  }
  return vectors;
}

export async function embedOne(env: Env, text: string): Promise<number[]> {
  const [vector] = await embedText(env, text);
  if (!vector) throw new EmbeddingError("Embedding bo'sh qaytdi");
  return vector;
}

/** Sozlangan OpenAI-mos provayder (`AI_BASE_URL`/`AI_API_KEY`/`AI_MODEL`) orqali javob. */
export async function generateCompletion(env: Env, request: CompletionRequest): Promise<string> {
  const config = assertAiConfig({ baseUrl: env.AI_BASE_URL, apiKey: env.AI_API_KEY, model: env.AI_MODEL });
  return chatCompletion(config, request);
}
