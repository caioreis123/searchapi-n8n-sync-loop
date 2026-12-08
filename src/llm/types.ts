import {
  normalizeGeneratedPayload,
  type CatalogRegistration,
  type GeneratedFileEntry,
  type GeneratedFileSet,
} from './schema.js';

export type { CatalogRegistration, GeneratedFileEntry, GeneratedFileSet };

const MARKDOWN_JSON_FENCE_PATTERN = /^```(?:json)?\s*([\s\S]*?)\s*```$/i;

export interface LlmUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  costUsd: number;
}

export interface LlmResponse {
  rawText: string;
  parsed: GeneratedFileSet;
  usage: LlmUsage;
  model: string;
}

export interface LlmGenerateParams {
  model: string;
  engine?: string;
  systemPrompt: string;
  sharedContextPrompt?: string;
  userPrompt: string;
}

export interface LlmClient {
  readonly totalSpentUsd: number;
  generateFiles(params: LlmGenerateParams): Promise<LlmResponse>;
}

export function stripMarkdownCodeFence(rawText: string): string {
  const trimmedText = rawText.trim();
  const fenceMatch = MARKDOWN_JSON_FENCE_PATTERN.exec(trimmedText);
  return fenceMatch?.[1] ? fenceMatch[1].trim() : trimmedText;
}

export function parseGeneratedFileSet(
  rawText: string,
  providerLabel: string,
  engine?: string,
): GeneratedFileSet {
  const parsed = JSON.parse(stripMarkdownCodeFence(rawText)) as unknown;
  try {
    return normalizeGeneratedPayload(parsed, engine);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${providerLabel} ${detail}`);
  }
}
