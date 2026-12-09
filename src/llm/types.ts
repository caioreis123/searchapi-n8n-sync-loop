import { normalizeEnginePlan, type EnginePlan } from '../generator/plan-schema.js';
import {
  normalizeGeneratedPayload,
  type CatalogRegistration,
  type GeneratedFileEntry,
  type GeneratedFileSet,
} from './schema.js';

export type { CatalogRegistration, EnginePlan, GeneratedFileEntry, GeneratedFileSet };

export type LlmGenerationMode = 'plan' | 'patch';
export const DEFAULT_LLM_GENERATION_MODE: LlmGenerationMode = 'patch';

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
  mode?: LlmGenerationMode;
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

export function normalizeEnginePlanToFileSet(raw: unknown): GeneratedFileSet {
  const plan = normalizeEnginePlan(raw);
  return {
    files: [],
    summary: plan.summary,
    riskFlags: plan.riskFlags,
    catalog: plan.catalog,
    plan,
  };
}

export function parseGeneratedFileSet(
  rawText: string,
  providerLabel: string,
  engine?: string,
  mode: LlmGenerationMode = DEFAULT_LLM_GENERATION_MODE,
): GeneratedFileSet {
  const parsed = JSON.parse(stripMarkdownCodeFence(rawText)) as unknown;
  try {
    return mode === 'plan'
      ? normalizeEnginePlanToFileSet(parsed)
      : normalizeGeneratedPayload(parsed, engine);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${providerLabel} ${detail}`);
  }
}
