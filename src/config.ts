import { resolve } from 'node:path';

export const LLM_PROVIDER_OPENROUTER = 'openrouter';
export const LLM_PROVIDER_CLAUDE_CLI = 'claude-cli';
export type LlmProvider = typeof LLM_PROVIDER_OPENROUTER | typeof LLM_PROVIDER_CLAUDE_CLI;
export const DEFAULT_LLM_PROVIDER: LlmProvider = LLM_PROVIDER_OPENROUTER;
export const DEFAULT_OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
export const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
export const DEFAULT_PRIMARY_MODEL = 'openai/gpt-6-luna';
export const DEFAULT_ESCALATION_MODEL = 'anthropic/claude-sonnet-4.5';
export const DEFAULT_CLAUDE_PRIMARY_MODEL = 'haiku';
export const DEFAULT_CLAUDE_ESCALATION_MODEL = 'sonnet';
export const DEFAULT_MAX_COST_USD = 0.5;
export const DEFAULT_COST_SPIKE_MULTIPLIER = 100;
export const DEFAULT_MAX_RETRIES = 2;
export const DEFAULT_TARGET_REPO_PATH = '/Users/caio.reis/caito/n8n-nodes-searchapi';
export const DEFAULT_CACHE_DIR = resolve(process.cwd(), '.cache');
export const DEFAULT_AUDIT_LOG_DIR = resolve(process.cwd(), 'audit-logs');
export const DEFAULT_COST_LEDGER_PATH = resolve(process.cwd(), 'metrics/cost-ledger.jsonl');
export const DEFAULT_SANDBOX_DOCKER_IMAGE = 'node:22-slim';

const LOOP_ENABLED_VALUE = 'true';
const SANDBOX_TESTS_DISABLED_VALUE = 'false';
const USD_PRECISION = 4;

export class BudgetExceededError extends Error {
  constructor(spentUsd: number, maxCostUsd: number) {
    super(
      `Budget cap exceeded: spent $${spentUsd.toFixed(USD_PRECISION)} >= cap $${maxCostUsd.toFixed(USD_PRECISION)}.`,
    );
    this.name = 'BudgetExceededError';
  }
}

export interface LoopConfig {
  loopEnabled: boolean;
  llmProvider: LlmProvider;
  openRouterApiKey: string;
  openRouterBaseUrl: string;
  anthropicApiKey: string;
  anthropicBaseUrl: string;
  searchApiKey: string;
  primaryModel: string;
  escalationModel: string;
  maxCostUsd: number;
  costSpikeMultiplier: number;
  baselineCostUsd: number | undefined;
  costAlertWebhookUrl: string;
  maxRetries: number;
  targetRepoPath: string;
  forkRepo: string;
  cacheDir: string;
  auditLogDir: string;
  costLedgerPath: string;
  sandboxTests: boolean;
  sandboxDockerImage: string;
}

function parsePositiveNumber(rawValue: string | undefined, fallbackValue: number): number {
  if (!rawValue) return fallbackValue;
  const parsedValue = Number(rawValue);
  if (!Number.isFinite(parsedValue) || parsedValue <= 0) return fallbackValue;
  return parsedValue;
}

function parseMaxCostUsd(rawValue: string | undefined): number {
  if (rawValue === undefined || rawValue.trim() === '') return DEFAULT_MAX_COST_USD;
  const parsedValue = Number(rawValue);
  if (!Number.isFinite(parsedValue) || parsedValue < 0) {
    throw new Error(`Invalid MAX_COST_USD value "${rawValue}": expected a finite number >= 0.`);
  }
  return parsedValue;
}

function parseCostSpikeMultiplier(rawValue: string | undefined): number {
  if (rawValue === undefined || rawValue.trim() === '') return DEFAULT_COST_SPIKE_MULTIPLIER;
  const parsedValue = Number(rawValue);
  if (!Number.isFinite(parsedValue) || parsedValue <= 0) {
    throw new Error(`Invalid COST_SPIKE_MULTIPLIER value "${rawValue}": expected a finite number > 0.`);
  }
  return parsedValue;
}

function parseOptionalBaselineCostUsd(rawValue: string | undefined): number | undefined {
  if (rawValue === undefined || rawValue.trim() === '') return undefined;
  const parsedValue = Number(rawValue);
  if (!Number.isFinite(parsedValue) || parsedValue <= 0) {
    throw new Error(`Invalid BASELINE_COST_USD value "${rawValue}": expected a finite number > 0.`);
  }
  return parsedValue;
}

function parseLlmProvider(rawValue: string | undefined): LlmProvider {
  if (rawValue === undefined || rawValue.trim() === '') {
    return DEFAULT_LLM_PROVIDER;
  }
  if (rawValue === LLM_PROVIDER_OPENROUTER || rawValue === LLM_PROVIDER_CLAUDE_CLI) {
    return rawValue;
  }
  throw new Error(
    `Invalid LLM_PROVIDER value "${rawValue}": expected "${LLM_PROVIDER_OPENROUTER}" or "${LLM_PROVIDER_CLAUDE_CLI}".`,
  );
}

export function loadConfig(env: Record<string, string | undefined> = process.env): LoopConfig {
  const llmProvider = parseLlmProvider(env.LLM_PROVIDER);
  const defaultPrimaryModel =
    llmProvider === LLM_PROVIDER_CLAUDE_CLI ? DEFAULT_CLAUDE_PRIMARY_MODEL : DEFAULT_PRIMARY_MODEL;
  const defaultEscalationModel =
    llmProvider === LLM_PROVIDER_CLAUDE_CLI ? DEFAULT_CLAUDE_ESCALATION_MODEL : DEFAULT_ESCALATION_MODEL;

  return {
    loopEnabled: env.LOOP_ENABLED === LOOP_ENABLED_VALUE,
    llmProvider,
    openRouterApiKey: env.OPENROUTER_API_KEY ?? '',
    openRouterBaseUrl: env.OPENROUTER_BASE_URL ?? DEFAULT_OPENROUTER_BASE_URL,
    anthropicApiKey: env.ANTHROPIC_API_KEY ?? '',
    anthropicBaseUrl: env.ANTHROPIC_BASE_URL ?? DEFAULT_ANTHROPIC_BASE_URL,
    searchApiKey: env.SEARCH_API_KEY?.trim() ?? '',
    primaryModel: env.OPENROUTER_PRIMARY_MODEL || defaultPrimaryModel,
    escalationModel: env.OPENROUTER_ESCALATION_MODEL || defaultEscalationModel,
    maxCostUsd: parseMaxCostUsd(env.MAX_COST_USD),
    costSpikeMultiplier: parseCostSpikeMultiplier(env.COST_SPIKE_MULTIPLIER),
    baselineCostUsd: parseOptionalBaselineCostUsd(env.BASELINE_COST_USD),
    costAlertWebhookUrl: env.COST_ALERT_WEBHOOK_URL?.trim() ?? '',
    maxRetries: Math.floor(parsePositiveNumber(env.MAX_RETRIES, DEFAULT_MAX_RETRIES)),
    targetRepoPath: env.TARGET_REPO_PATH ?? DEFAULT_TARGET_REPO_PATH,
    forkRepo: env.FORK_REPO ?? '',
    cacheDir: env.CACHE_DIR ?? DEFAULT_CACHE_DIR,
    auditLogDir: env.AUDIT_LOG_DIR ?? DEFAULT_AUDIT_LOG_DIR,
    costLedgerPath: env.COST_LEDGER_PATH?.trim() || DEFAULT_COST_LEDGER_PATH,
    sandboxTests: env.SANDBOX_TESTS?.trim() !== SANDBOX_TESTS_DISABLED_VALUE,
    sandboxDockerImage: env.SANDBOX_DOCKER_IMAGE?.trim() || DEFAULT_SANDBOX_DOCKER_IMAGE,
  };
}

export function assertLoopEnabled(config: LoopConfig): void {
  if (!config.loopEnabled) {
    throw new Error('Loop aborted by kill switch: set LOOP_ENABLED=true to run.');
  }
}

export function assertWithinBudget(spentUsd: number, maxCostUsd: number): void {
  if (spentUsd >= maxCostUsd) {
    throw new BudgetExceededError(spentUsd, maxCostUsd);
  }
}
