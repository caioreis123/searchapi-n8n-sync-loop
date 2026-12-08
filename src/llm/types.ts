const MARKDOWN_JSON_FENCE_PATTERN = /^```(?:json)?\s*([\s\S]*?)\s*```$/i;

export interface LlmUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  costUsd: number;
}

export interface GeneratedFileSet {
  files: Array<{ path: string; content: string }>;
  summary: string;
  riskFlags: string[];
}

export interface LlmResponse {
  rawText: string;
  parsed: GeneratedFileSet;
  usage: LlmUsage;
  model: string;
}

export interface LlmGenerateParams {
  model: string;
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

export function parseGeneratedFileSet(rawText: string, providerLabel: string): GeneratedFileSet {
  const parsed = JSON.parse(stripMarkdownCodeFence(rawText)) as Partial<GeneratedFileSet>;

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !Array.isArray(parsed.files) ||
    !parsed.files.every(
      (file) =>
        file !== null &&
        typeof file === 'object' &&
        typeof file.path === 'string' &&
        typeof file.content === 'string',
    )
  ) {
    throw new Error(
      `${providerLabel} response JSON must contain a "files" array of { path: string, content: string }.`,
    );
  }

  return {
    files: parsed.files,
    summary: typeof parsed.summary === 'string' ? parsed.summary : '',
    riskFlags: Array.isArray(parsed.riskFlags) ? parsed.riskFlags.map(String) : [],
  };
}
