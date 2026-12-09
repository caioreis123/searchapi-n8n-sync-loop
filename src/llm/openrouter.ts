import { assertWithinBudget } from '../config.js';
import { ENGINE_PLAN_SCHEMA } from '../generator/plan-schema.js';
import { ENGINE_SYNC_PATCH_SCHEMA } from './schema.js';
import {
  DEFAULT_LLM_GENERATION_MODE,
  parseGeneratedFileSet,
  type GeneratedFileSet,
  type LlmClient,
  type LlmGenerateParams,
  type LlmResponse,
  type LlmUsage,
} from './types.js';

export type { GeneratedFileSet, LlmClient, LlmGenerateParams, LlmResponse, LlmUsage };

const CHAT_COMPLETIONS_PATH = '/chat/completions';
const HTTP_METHOD_POST = 'POST';
const CONTENT_TYPE_JSON = 'application/json';
const HTTP_REFERER_HEADER = 'https://github.com/searchapi-n8n-sync-loop';
const APP_TITLE_HEADER = 'searchapi-n8n-sync-loop';
const DETERMINISTIC_TEMPERATURE = 0;
const JSON_SCHEMA_RESPONSE_FORMAT = 'json_schema';
const ENGINE_SYNC_PATCH_SCHEMA_NAME = 'engine_sync_patch';
const ENGINE_PLAN_SCHEMA_NAME = 'engine_plan';
const SYSTEM_ROLE = 'system';
const USER_ROLE = 'user';
const TEXT_CONTENT_TYPE = 'text';
const EPHEMERAL_CACHE_TYPE = 'ephemeral';
const MAX_ERROR_BODY_LENGTH = 300;
const MAX_COMPLETION_TOKENS = 8192;
const REQUEST_TIMEOUT_MS = 60_000;
const TRAILING_SLASH_PATTERN = /\/$/;
const OPENROUTER_PROVIDER_LABEL = 'OpenRouter';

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

export class OpenRouterClient implements LlmClient {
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

  async generateFiles(params: LlmGenerateParams): Promise<LlmResponse> {
    assertWithinBudget(this.spentUsd, this.maxCostUsd);
    if (!this.apiKey) {
      throw new Error('OPENROUTER_API_KEY is required for LLM generation.');
    }

    const systemContent = params.sharedContextPrompt
      ? [
          {
            type: TEXT_CONTENT_TYPE,
            text: params.systemPrompt,
          },
          {
            type: TEXT_CONTENT_TYPE,
            text: params.sharedContextPrompt,
            cache_control: { type: EPHEMERAL_CACHE_TYPE },
          },
        ]
      : [
          {
            type: TEXT_CONTENT_TYPE,
            text: params.systemPrompt,
            cache_control: { type: EPHEMERAL_CACHE_TYPE },
          },
        ];

    const mode = params.mode ?? DEFAULT_LLM_GENERATION_MODE;
    const isPlanMode = mode === 'plan';
    const responseFormatSchemaName = isPlanMode
      ? ENGINE_PLAN_SCHEMA_NAME
      : ENGINE_SYNC_PATCH_SCHEMA_NAME;
    const responseFormatSchema = isPlanMode ? ENGINE_PLAN_SCHEMA : ENGINE_SYNC_PATCH_SCHEMA;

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
        response_format: {
          type: JSON_SCHEMA_RESPONSE_FORMAT,
          json_schema: {
            name: responseFormatSchemaName,
            strict: true,
            schema: responseFormatSchema,
          },
        },
        usage: { include: true },
        messages: [
          {
            role: SYSTEM_ROLE,
            content: systemContent,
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
    const parsed = parseGeneratedFileSet(rawText, OPENROUTER_PROVIDER_LABEL, params.engine, mode);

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
      parsed,
      usage,
      model: payload.model ?? params.model,
    };
  }
}
