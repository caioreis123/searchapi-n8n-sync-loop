import { assertWithinBudget } from '../config.js';

const CHAT_COMPLETIONS_PATH = '/chat/completions';
const HTTP_METHOD_POST = 'POST';
const CONTENT_TYPE_JSON = 'application/json';
const HTTP_REFERER_HEADER = 'https://github.com/searchapi-n8n-sync-loop';
const APP_TITLE_HEADER = 'searchapi-n8n-sync-loop';
const DETERMINISTIC_TEMPERATURE = 0;
const JSON_OBJECT_RESPONSE_FORMAT = 'json_object';
const SYSTEM_ROLE = 'system';
const USER_ROLE = 'user';
const TEXT_CONTENT_TYPE = 'text';
const EPHEMERAL_CACHE_TYPE = 'ephemeral';
const MAX_ERROR_BODY_LENGTH = 300;
const MAX_COMPLETION_TOKENS = 8192;
const REQUEST_TIMEOUT_MS = 60_000;
const TRAILING_SLASH_PATTERN = /\/$/;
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

interface OpenRouterApiResponse {
  model?: string;
  choices?: Array<{ message?: { content?: string } }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    cost?: number;
  };
}

function stripMarkdownCodeFence(rawText: string): string {
  const trimmedText = rawText.trim();
  const fenceMatch = MARKDOWN_JSON_FENCE_PATTERN.exec(trimmedText);
  return fenceMatch?.[1] ? fenceMatch[1].trim() : trimmedText;
}

export class OpenRouterClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly maxCostUsd: number;
  private readonly fetchImpl: typeof fetch;
  private spentUsd = 0;

  constructor(options: {
    apiKey: string;
    baseUrl: string;
    maxCostUsd: number;
    fetchImpl?: typeof fetch;
  }) {
    this.apiKey = options.apiKey;
    this.baseUrl = options.baseUrl.replace(TRAILING_SLASH_PATTERN, '');
    this.maxCostUsd = options.maxCostUsd;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  get totalSpentUsd(): number {
    return this.spentUsd;
  }

  async generateFiles(params: {
    model: string;
    systemPrompt: string;
    userPrompt: string;
  }): Promise<LlmResponse> {
    assertWithinBudget(this.spentUsd, this.maxCostUsd);
    if (!this.apiKey) {
      throw new Error('OPENROUTER_API_KEY is required for LLM generation.');
    }

    const response = await this.fetchImpl(`${this.baseUrl}${CHAT_COMPLETIONS_PATH}`, {
      method: HTTP_METHOD_POST,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': CONTENT_TYPE_JSON,
        'HTTP-Referer': HTTP_REFERER_HEADER,
        'X-Title': APP_TITLE_HEADER,
      },
      body: JSON.stringify({
        model: params.model,
        temperature: DETERMINISTIC_TEMPERATURE,
        max_tokens: MAX_COMPLETION_TOKENS,
        response_format: { type: JSON_OBJECT_RESPONSE_FORMAT },
        usage: { include: true },
        messages: [
          {
            role: SYSTEM_ROLE,
            content: [
              {
                type: TEXT_CONTENT_TYPE,
                text: params.systemPrompt,
                cache_control: { type: EPHEMERAL_CACHE_TYPE },
              },
            ],
          },
          { role: USER_ROLE, content: params.userPrompt },
        ],
      }),
    });

    if (!response.ok) {
      const errorBody = await response.text();
      throw new Error(`OpenRouter API error (${response.status}): ${errorBody.slice(0, MAX_ERROR_BODY_LENGTH)}`);
    }

    const payload = (await response.json()) as OpenRouterApiResponse;
    const rawText = payload.choices?.[0]?.message?.content ?? '';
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
      throw new Error('OpenRouter response JSON must contain a "files" array of { path: string, content: string }.');
    }

    const costUsd = payload.usage?.cost;
    if (typeof costUsd !== 'number' || !Number.isFinite(costUsd) || costUsd < 0) {
      throw new Error('OpenRouter response missing valid finite non-negative usage.cost.');
    }

    const usage: LlmUsage = {
      promptTokens: payload.usage?.prompt_tokens ?? 0,
      completionTokens: payload.usage?.completion_tokens ?? 0,
      cachedTokens: payload.usage?.prompt_tokens_details?.cached_tokens ?? 0,
      costUsd,
    };
    this.spentUsd += usage.costUsd;

    return {
      rawText,
      parsed: {
        files: parsed.files,
        summary: typeof parsed.summary === 'string' ? parsed.summary : '',
        riskFlags: Array.isArray(parsed.riskFlags) ? parsed.riskFlags.map(String) : [],
      },
      usage,
      model: payload.model ?? params.model,
    };
  }
}
