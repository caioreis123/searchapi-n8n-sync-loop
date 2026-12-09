import { assertWithinBudget, DEFAULT_ANTHROPIC_BASE_URL } from '../config.js';
import { ENGINE_PLAN_SCHEMA } from '../generator/plan-schema.js';
import { ENGINE_SYNC_PATCH_SCHEMA, normalizeGeneratedPayload } from './schema.js';
import {
  DEFAULT_LLM_GENERATION_MODE,
  normalizeEnginePlanToFileSet,
  parseGeneratedFileSet,
  stripMarkdownCodeFence,
  type GeneratedFileSet,
  type LlmGenerationMode,
  type LlmUsage,
} from './types.js';

const BATCHES_API_PATH = '/v1/messages/batches';
const HTTP_METHOD_GET = 'GET';
const HTTP_METHOD_POST = 'POST';
const CONTENT_TYPE_JSON = 'application/json';
const ANTHROPIC_API_VERSION = '2023-06-01';
const USER_ROLE = 'user';
const TEXT_CONTENT_TYPE = 'text';
const TOOL_USE_CONTENT_TYPE = 'tool_use';
const TOOL_CHOICE_TYPE_TOOL = 'tool';
const EMIT_ENGINE_PATCH_TOOL_NAME = 'emit_engine_patch';
const EMIT_ENGINE_PATCH_TOOL_DESCRIPTION =
  'Emit the engine TypeScript file, unit test, and optional catalog metadata.';
const EMIT_ENGINE_PLAN_TOOL_NAME = 'emit_engine_plan';
const EMIT_ENGINE_PLAN_TOOL_DESCRIPTION =
  'Emit a compact structured engine plan with resource display name, catalog metadata, and parameter UX plan.';
const EPHEMERAL_CACHE_TYPE = 'ephemeral';
const DETERMINISTIC_TEMPERATURE = 0;
const MAX_COMPLETION_TOKENS = 8192;
const REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_MAX_WAIT_MS = 3_600_000;
const MAX_ERROR_BODY_LENGTH = 300;
const TRAILING_SLASH_PATTERN = /\/$/;
const BATCH_ENDED_STATUS = 'ended';
const RESULT_TYPE_SUCCEEDED = 'succeeded';
const ANTHROPIC_BATCH_PROVIDER_LABEL = 'Anthropic Batch';
const TOKENS_PER_MILLION = 1_000_000;
const BATCH_DISCOUNT_MULTIPLIER = 0.5;
const CACHE_WRITE_MULTIPLIER = 1.25;
const CACHE_READ_MULTIPLIER = 0.1;
const ANTHROPIC_SLUG_PREFIX = 'anthropic/';
const CLAUDE_MODEL_PREFIX = 'claude-';

const ANTHROPIC_MODEL_ALIASES: Record<string, string> = {
  'anthropic/claude-haiku-4.5': 'claude-haiku-4-5-20251001',
  'anthropic/claude-sonnet-4.5': 'claude-sonnet-4-5-20250929',
  'anthropic/claude-opus-4.5': 'claude-opus-4-5-20251101',
  haiku: 'claude-haiku-4-5-20251001',
  sonnet: 'claude-sonnet-4-5-20250929',
  opus: 'claude-opus-4-5-20251101',
};

interface ModelTokenRates {
  inputPerMillion: number;
  outputPerMillion: number;
}

const HAIKU_TOKEN_RATES: ModelTokenRates = {
  inputPerMillion: 1,
  outputPerMillion: 5,
};

const SONNET_TOKEN_RATES: ModelTokenRates = {
  inputPerMillion: 3,
  outputPerMillion: 15,
};

const OPUS_45_TOKEN_RATES: ModelTokenRates = {
  inputPerMillion: 5,
  outputPerMillion: 25,
};

const OPUS_LEGACY_TOKEN_RATES: ModelTokenRates = {
  inputPerMillion: 15,
  outputPerMillion: 75,
};

export interface BatchRequestItem {
  customId: string;
  model: string;
  mode?: LlmGenerationMode;
  systemPrompt: string;
  sharedContextPrompt?: string;
  userPrompt: string;
}

export interface BatchItemResult {
  customId: string;
  succeeded: boolean;
  model?: string;
  parsed?: GeneratedFileSet;
  usage?: LlmUsage;
  error?: string;
}

interface AnthropicBatchCreateResponse {
  id?: string;
}

interface AnthropicBatchPollResponse {
  id?: string;
  processing_status?: string;
  results_url?: string | null;
}

interface AnthropicBatchUsage {
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  output_tokens?: number;
}

interface AnthropicBatchResultLine {
  custom_id?: string;
  result?: {
    type?: string;
    message?: {
      model?: string;
      content?: Array<{ type?: string; text?: string; name?: string; input?: unknown }>;
      usage?: AnthropicBatchUsage;
    };
    error?: {
      type?: string;
      message?: string;
    };
  };
}

export function normalizeAnthropicBatchModel(model: string): string {
  const trimmedModel = model.trim();
  if (!trimmedModel) {
    throw new Error('Model name must be non-empty for Anthropic Batch API.');
  }
  const mappedAlias = ANTHROPIC_MODEL_ALIASES[trimmedModel];
  if (mappedAlias) {
    return mappedAlias;
  }
  if (trimmedModel.startsWith(`${ANTHROPIC_SLUG_PREFIX}${CLAUDE_MODEL_PREFIX}`)) {
    return trimmedModel.slice(ANTHROPIC_SLUG_PREFIX.length);
  }
  return trimmedModel;
}

function resolveModelTokenRates(model: string): ModelTokenRates {
  const normalized = model.toLowerCase();
  if (normalized.includes('haiku')) {
    return HAIKU_TOKEN_RATES;
  }
  if (normalized.includes('opus-4-5') || normalized.includes('opus-4.5') || normalized.includes('opus-4-6')) {
    return OPUS_45_TOKEN_RATES;
  }
  if (normalized.includes('opus')) {
    return OPUS_LEGACY_TOKEN_RATES;
  }
  return SONNET_TOKEN_RATES;
}

export function computeAnthropicBatchUsage(model: string, rawUsage?: AnthropicBatchUsage): LlmUsage {
  const inputTokens = rawUsage?.input_tokens ?? 0;
  const cacheCreationTokens = rawUsage?.cache_creation_input_tokens ?? 0;
  const cacheReadTokens = rawUsage?.cache_read_input_tokens ?? 0;
  const outputTokens = rawUsage?.output_tokens ?? 0;
  const rates = resolveModelTokenRates(model);

  const inputCost = (inputTokens / TOKENS_PER_MILLION) * rates.inputPerMillion;
  const cacheWriteCost = (cacheCreationTokens / TOKENS_PER_MILLION) * rates.inputPerMillion * CACHE_WRITE_MULTIPLIER;
  const cacheReadCost = (cacheReadTokens / TOKENS_PER_MILLION) * rates.inputPerMillion * CACHE_READ_MULTIPLIER;
  const outputCost = (outputTokens / TOKENS_PER_MILLION) * rates.outputPerMillion;
  const costUsd = (inputCost + cacheWriteCost + cacheReadCost + outputCost) * BATCH_DISCOUNT_MULTIPLIER;

  return {
    promptTokens: inputTokens + cacheCreationTokens + cacheReadTokens,
    completionTokens: outputTokens,
    cachedTokens: cacheReadTokens,
    costUsd,
  };
}

function buildSystemBlocks(
  systemPrompt: string,
  sharedContextPrompt?: string,
): Array<{ type: string; text: string; cache_control?: { type: string } }> {
  if (sharedContextPrompt) {
    return [
      {
        type: TEXT_CONTENT_TYPE,
        text: systemPrompt,
      },
      {
        type: TEXT_CONTENT_TYPE,
        text: sharedContextPrompt,
        cache_control: { type: EPHEMERAL_CACHE_TYPE },
      },
    ];
  }
  return [
    {
      type: TEXT_CONTENT_TYPE,
      text: systemPrompt,
      cache_control: { type: EPHEMERAL_CACHE_TYPE },
    },
  ];
}

function sleepMs(durationMs: number): Promise<void> {
  if (durationMs <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => setTimeout(resolve, durationMs));
}

export class AnthropicBatchClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly maxCostUsd: number;
  private readonly fetchImpl: typeof fetch;
  private spentUsd = 0;

  constructor(options: {
    apiKey: string;
    baseUrl?: string;
    maxCostUsd: number;
    fetchImpl?: typeof fetch;
  }) {
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? DEFAULT_ANTHROPIC_BASE_URL).replace(TRAILING_SLASH_PATTERN, '');
    this.maxCostUsd = options.maxCostUsd;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  get totalSpentUsd(): number {
    return this.spentUsd;
  }

  private assertApiKey(): void {
    if (!this.apiKey) {
      throw new Error('ANTHROPIC_API_KEY is required for Anthropic Batch API.');
    }
  }

  private buildHeaders(includeContentType: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      'x-api-key': this.apiKey,
      'anthropic-version': ANTHROPIC_API_VERSION,
    };
    if (includeContentType) {
      headers['content-type'] = CONTENT_TYPE_JSON;
    }
    return headers;
  }

  async createBatch(requests: BatchRequestItem[]): Promise<{ id: string }> {
    assertWithinBudget(this.spentUsd, this.maxCostUsd);
    this.assertApiKey();
    if (requests.length === 0) {
      throw new Error('Anthropic batch request list must not be empty.');
    }

    const response = await this.fetchImpl(`${this.baseUrl}${BATCHES_API_PATH}`, {
      method: HTTP_METHOD_POST,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: this.buildHeaders(true),
      body: JSON.stringify({
        requests: requests.map((item) => {
          const isPlanMode = (item.mode ?? DEFAULT_LLM_GENERATION_MODE) === 'plan';
          const toolName = isPlanMode ? EMIT_ENGINE_PLAN_TOOL_NAME : EMIT_ENGINE_PATCH_TOOL_NAME;
          const toolDescription = isPlanMode
            ? EMIT_ENGINE_PLAN_TOOL_DESCRIPTION
            : EMIT_ENGINE_PATCH_TOOL_DESCRIPTION;
          const inputSchema = isPlanMode ? ENGINE_PLAN_SCHEMA : ENGINE_SYNC_PATCH_SCHEMA;

          return {
            custom_id: item.customId,
            params: {
              model: normalizeAnthropicBatchModel(item.model),
              max_tokens: MAX_COMPLETION_TOKENS,
              temperature: DETERMINISTIC_TEMPERATURE,
              system: buildSystemBlocks(item.systemPrompt, item.sharedContextPrompt),
              tools: [
                {
                  name: toolName,
                  description: toolDescription,
                  input_schema: inputSchema,
                },
              ],
              tool_choice: { type: TOOL_CHOICE_TYPE_TOOL, name: toolName },
              messages: [{ role: USER_ROLE, content: item.userPrompt }],
            },
          };
        }),
      }),
    });

    if (!response.ok) {
      const errorBody = await response.text();
      throw new Error(
        `Anthropic Batch API error (${response.status}): ${errorBody.slice(0, MAX_ERROR_BODY_LENGTH)}`,
      );
    }

    const payload = (await response.json()) as AnthropicBatchCreateResponse;
    if (typeof payload.id !== 'string' || !payload.id) {
      throw new Error('Anthropic Batch API create response missing batch id.');
    }
    return { id: payload.id };
  }

  async pollBatch(
    batchId: string,
    options?: { pollIntervalMs?: number; maxWaitMs?: number },
  ): Promise<{ processingStatus: string; resultsUrl: string }> {
    this.assertApiKey();
    const pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const maxWaitMs = options?.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
    const startedAt = Date.now();

    while (true) {
      const response = await this.fetchImpl(`${this.baseUrl}${BATCHES_API_PATH}/${encodeURIComponent(batchId)}`, {
        method: HTTP_METHOD_GET,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: this.buildHeaders(false),
      });

      if (!response.ok) {
        const errorBody = await response.text();
        throw new Error(
          `Anthropic Batch poll error (${response.status}): ${errorBody.slice(0, MAX_ERROR_BODY_LENGTH)}`,
        );
      }

      const payload = (await response.json()) as AnthropicBatchPollResponse;
      if (payload.processing_status === BATCH_ENDED_STATUS) {
        if (typeof payload.results_url !== 'string' || !payload.results_url) {
          throw new Error(`Anthropic Batch ${batchId} ended without results_url.`);
        }
        return {
          processingStatus: payload.processing_status,
          resultsUrl: payload.results_url,
        };
      }

      if (Date.now() - startedAt >= maxWaitMs) {
        throw new Error(`Anthropic Batch ${batchId} timed out after ${maxWaitMs}ms.`);
      }

      await sleepMs(pollIntervalMs);
    }
  }

  async fetchBatchResults(resultsUrl: string): Promise<Map<string, BatchItemResult>> {
    this.assertApiKey();

    const response = await this.fetchImpl(resultsUrl, {
      method: HTTP_METHOD_GET,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: this.buildHeaders(false),
    });

    if (!response.ok) {
      const errorBody = await response.text();
      throw new Error(
        `Anthropic Batch results error (${response.status}): ${errorBody.slice(0, MAX_ERROR_BODY_LENGTH)}`,
      );
    }

    const bodyText = await response.text();
    const results = new Map<string, BatchItemResult>();
    const lines = bodyText
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    for (const line of lines) {
      const entry = JSON.parse(line) as AnthropicBatchResultLine;
      const customId = entry.custom_id ?? '';
      if (!customId) {
        throw new Error('Anthropic Batch JSONL line missing custom_id.');
      }

      if (entry.result?.type === RESULT_TYPE_SUCCEEDED && entry.result.message) {
        const message = entry.result.message;
        const model = message.model ?? '';
        const usage = computeAnthropicBatchUsage(model, message.usage);
        this.spentUsd += usage.costUsd;

        const contentBlocks = message.content ?? [];
        const toolUseBlock = contentBlocks.find(
          (block) =>
            block.type === TOOL_USE_CONTENT_TYPE &&
            (block.name === EMIT_ENGINE_PLAN_TOOL_NAME || block.name === EMIT_ENGINE_PATCH_TOOL_NAME),
        );

        try {
          let parsed: GeneratedFileSet;
          if (toolUseBlock && toolUseBlock.input !== undefined) {
            parsed =
              toolUseBlock.name === EMIT_ENGINE_PLAN_TOOL_NAME
                ? normalizeEnginePlanToFileSet(toolUseBlock.input)
                : normalizeGeneratedPayload(toolUseBlock.input);
          } else {
            const rawText = contentBlocks
              .filter((block) => block.type === TEXT_CONTENT_TYPE && typeof block.text === 'string')
              .map((block) => block.text ?? '')
              .join('');
            const rawJson = JSON.parse(stripMarkdownCodeFence(rawText)) as unknown;
            const looksLikePlan =
              rawJson !== null &&
              typeof rawJson === 'object' &&
              !Array.isArray(rawJson) &&
              ('resourceDisplayName' in rawJson || 'params' in rawJson) &&
              !('files' in rawJson) &&
              !('engineFile' in rawJson) &&
              !('testFile' in rawJson);
            parsed = parseGeneratedFileSet(
              rawText,
              ANTHROPIC_BATCH_PROVIDER_LABEL,
              undefined,
              looksLikePlan ? 'plan' : 'patch',
            );
          }
          results.set(customId, {
            customId,
            succeeded: true,
            model,
            parsed,
            usage,
          });
        } catch (error) {
          results.set(customId, {
            customId,
            succeeded: false,
            model,
            usage,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        continue;
      }

      const errorMessage =
        entry.result?.error?.message ?? entry.result?.type ?? 'Unknown batch item failure.';
      results.set(customId, {
        customId,
        succeeded: false,
        error: errorMessage,
      });
    }

    return results;
  }
}
