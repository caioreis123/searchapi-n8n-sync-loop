import { spawnSync } from 'node:child_process';
import { assertWithinBudget } from '../config.js';
import { ENGINE_PLAN_SCHEMA } from '../generator/plan-schema.js';
import { ENGINE_SYNC_PATCH_SCHEMA, normalizeGeneratedPayload } from './schema.js';
import {
  DEFAULT_LLM_GENERATION_MODE,
  normalizeEnginePlanToFileSet,
  parseGeneratedFileSet,
  type GeneratedFileSet,
  type LlmClient,
  type LlmGenerateParams,
  type LlmResponse,
  type LlmUsage,
} from './types.js';

const CLAUDE_COMMAND = 'claude';
const FLAG_PRINT = '-p';
const FLAG_OUTPUT_FORMAT = '--output-format';
const OUTPUT_FORMAT_JSON = 'json';
const FLAG_JSON_SCHEMA = '--json-schema';
const FLAG_NO_SESSION_PERSISTENCE = '--no-session-persistence';
const FLAG_DISABLE_SLASH_COMMANDS = '--disable-slash-commands';
const FLAG_STRICT_MCP_CONFIG = '--strict-mcp-config';
const FLAG_MCP_CONFIG = '--mcp-config';
const EMPTY_MCP_CONFIG_JSON = '{"mcpServers":{}}';
const FLAG_TOOLS = '--tools';
const EMPTY_TOOLS_VALUE = '';
const FLAG_MODEL = '--model';
const FLAG_SYSTEM_PROMPT = '--system-prompt';
const UTF8_ENCODING: BufferEncoding = 'utf8';
const DEFAULT_CLI_TIMEOUT_MS = 180_000;
const MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const MAX_ERROR_BODY_LENGTH = 300;
const CLAUDE_PROVIDER_LABEL = 'Claude CLI';
const PROMPT_SECTION_SEPARATOR = '\n\n';
const ANTHROPIC_PREFIX = 'anthropic/';
const CLAUDE_MODEL_PREFIX = 'claude-';

const CLAUDE_MODEL_ALIASES: Record<string, string> = {
  'anthropic/claude-haiku-4.5': 'haiku',
  'anthropic/claude-sonnet-4.5': 'sonnet',
  'anthropic/claude-opus-4.5': 'opus',
};

const DIRECT_CLAUDE_ALIASES = new Set(['haiku', 'sonnet', 'opus']);

export interface ClaudeCliExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export type ClaudeCliExecFn = (
  command: string,
  args: string[],
  options: { input: string; encoding: BufferEncoding; timeout: number },
) => ClaudeCliExecResult;

interface ClaudeCliJsonResponse {
  is_error?: boolean;
  structured_output?: unknown;
  result?: unknown;
  model?: string;
  total_cost_usd?: unknown;
  usage?: {
    input_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
    output_tokens?: number;
  };
}

export function normalizeClaudeModel(model: string): string {
  const trimmedModel = model.trim();
  if (!trimmedModel) {
    throw new Error('Model name must be non-empty for Claude CLI.');
  }
  const mappedAlias = CLAUDE_MODEL_ALIASES[trimmedModel];
  if (mappedAlias) {
    return mappedAlias;
  }
  if (DIRECT_CLAUDE_ALIASES.has(trimmedModel) || trimmedModel.startsWith(CLAUDE_MODEL_PREFIX)) {
    return trimmedModel;
  }
  if (trimmedModel.startsWith(`${ANTHROPIC_PREFIX}${CLAUDE_MODEL_PREFIX}`)) {
    return trimmedModel.slice(ANTHROPIC_PREFIX.length);
  }
  return trimmedModel;
}

function defaultExecImpl(
  command: string,
  args: string[],
  options: { input: string; encoding: BufferEncoding; timeout: number },
): ClaudeCliExecResult {
  return spawnSync(command, args, {
    input: options.input,
    encoding: options.encoding,
    timeout: options.timeout,
    maxBuffer: MAX_BUFFER_BYTES,
  });
}

export class ClaudeCliClient implements LlmClient {
  private readonly maxCostUsd: number;
  private readonly command: string;
  private readonly timeoutMs: number;
  private readonly execImpl: ClaudeCliExecFn;
  private spentUsd = 0;

  constructor(options: {
    maxCostUsd: number;
    command?: string;
    timeoutMs?: number;
    execImpl?: ClaudeCliExecFn;
  }) {
    this.maxCostUsd = options.maxCostUsd;
    this.command = options.command ?? CLAUDE_COMMAND;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
    this.execImpl = options.execImpl ?? defaultExecImpl;
  }

  get totalSpentUsd(): number {
    return this.spentUsd;
  }

  async generateFiles(params: LlmGenerateParams): Promise<LlmResponse> {
    assertWithinBudget(this.spentUsd, this.maxCostUsd);

    const mode = params.mode ?? DEFAULT_LLM_GENERATION_MODE;
    const jsonSchema = mode === 'plan' ? ENGINE_PLAN_SCHEMA : ENGINE_SYNC_PATCH_SCHEMA;
    const normalizedModel = normalizeClaudeModel(params.model);
    const stdinPrompt = params.sharedContextPrompt
      ? `${params.sharedContextPrompt}${PROMPT_SECTION_SEPARATOR}${params.userPrompt}`
      : params.userPrompt;
    const args = [
      FLAG_PRINT,
      FLAG_OUTPUT_FORMAT,
      OUTPUT_FORMAT_JSON,
      FLAG_JSON_SCHEMA,
      JSON.stringify(jsonSchema),
      FLAG_NO_SESSION_PERSISTENCE,
      FLAG_DISABLE_SLASH_COMMANDS,
      FLAG_STRICT_MCP_CONFIG,
      FLAG_MCP_CONFIG,
      EMPTY_MCP_CONFIG_JSON,
      FLAG_TOOLS,
      EMPTY_TOOLS_VALUE,
      FLAG_MODEL,
      normalizedModel,
      FLAG_SYSTEM_PROMPT,
      params.systemPrompt,
    ];

    const result = this.execImpl(this.command, args, {
      input: stdinPrompt,
      encoding: UTF8_ENCODING,
      timeout: this.timeoutMs,
    });

    if (result.error) {
      throw new Error(`Claude CLI execution failed: ${result.error.message}`);
    }

    const stdoutText = result.stdout ?? '';
    let payload: ClaudeCliJsonResponse;
    try {
      payload = JSON.parse(stdoutText) as ClaudeCliJsonResponse;
    } catch {
      const errorDetail = (result.stderr || stdoutText).trim().slice(0, MAX_ERROR_BODY_LENGTH);
      throw new Error(
        `Claude CLI failed (status ${result.status ?? 'unknown'}): ${errorDetail || 'invalid JSON output'}`,
      );
    }

    if (payload.is_error === true) {
      const errorMessage = typeof payload.result === 'string' && payload.result ? payload.result : 'unknown error';
      throw new Error(`Claude CLI returned error: ${errorMessage}`);
    }

    if (result.status !== 0) {
      const errorDetail = (result.stderr || stdoutText).trim().slice(0, MAX_ERROR_BODY_LENGTH);
      throw new Error(`Claude CLI exited with status ${result.status}: ${errorDetail}`);
    }

    const hasStructuredOutput =
      payload.structured_output !== undefined && payload.structured_output !== null;
    const rawText = hasStructuredOutput
      ? JSON.stringify(payload.structured_output)
      : typeof payload.result === 'string'
        ? payload.result
        : '';
    let parsed: GeneratedFileSet;
    if (mode === 'plan') {
      if (hasStructuredOutput) {
        parsed = normalizeEnginePlanToFileSet(payload.structured_output);
      } else if (payload.result !== null && typeof payload.result === 'object') {
        parsed = normalizeEnginePlanToFileSet(payload.result);
      } else {
        parsed = parseGeneratedFileSet(rawText, CLAUDE_PROVIDER_LABEL, params.engine, mode);
      }
    } else if (hasStructuredOutput) {
      parsed = normalizeGeneratedPayload(payload.structured_output, params.engine);
    } else if (payload.result !== null && typeof payload.result === 'object') {
      parsed = normalizeGeneratedPayload(payload.result, params.engine);
    } else {
      parsed = parseGeneratedFileSet(rawText, CLAUDE_PROVIDER_LABEL, params.engine, mode);
    }

    const costUsd = payload.total_cost_usd;
    if (typeof costUsd !== 'number' || !Number.isFinite(costUsd) || costUsd < 0) {
      throw new Error('Claude CLI response missing valid finite non-negative total_cost_usd.');
    }

    const inputTokens = payload.usage?.input_tokens ?? 0;
    const cacheCreationInputTokens = payload.usage?.cache_creation_input_tokens ?? 0;
    const cacheReadInputTokens = payload.usage?.cache_read_input_tokens ?? 0;
    const outputTokens = payload.usage?.output_tokens ?? 0;

    const usage: LlmUsage = {
      promptTokens: inputTokens + cacheCreationInputTokens + cacheReadInputTokens,
      completionTokens: outputTokens,
      cachedTokens: cacheReadInputTokens,
      costUsd,
    };
    this.spentUsd += usage.costUsd;

    return {
      rawText,
      parsed,
      usage,
      model: typeof payload.model === 'string' && payload.model ? payload.model : normalizedModel,
    };
  }
}
