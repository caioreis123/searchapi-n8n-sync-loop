import { resolve } from 'node:path';

export const DEFAULT_OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
export const DEFAULT_PRIMARY_MODEL = 'anthropic/claude-haiku-4.5';
export const DEFAULT_ESCALATION_MODEL = 'anthropic/claude-sonnet-4.5';
export const DEFAULT_MAX_COST_USD = 0.5;
export const DEFAULT_MAX_RETRIES = 2;
export const DEFAULT_TARGET_REPO_PATH = '/Users/caio.reis/caito/n8n-nodes-searchapi';
export const DEFAULT_CACHE_DIR = resolve(process.cwd(), '.cache');
export const DEFAULT_AUDIT_LOG_DIR = resolve(process.cwd(), 'audit-logs');

const LOOP_ENABLED_VALUE = 'true';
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
  openRouterApiKey: string;
  openRouterBaseUrl: string;
  primaryModel: string;
  escalationModel: string;
  maxCostUsd: number;
  maxRetries: number;
  targetRepoPath: string;
  forkRepo: string;
  cacheDir: string;
  auditLogDir: string;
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

export function loadConfig(env: Record<string, string | undefined> = process.env): LoopConfig {
  return {
    loopEnabled: env.LOOP_ENABLED === LOOP_ENABLED_VALUE,
    openRouterApiKey: env.OPENROUTER_API_KEY ?? '',
    openRouterBaseUrl: env.OPENROUTER_BASE_URL ?? DEFAULT_OPENROUTER_BASE_URL,
    primaryModel: env.OPENROUTER_PRIMARY_MODEL ?? DEFAULT_PRIMARY_MODEL,
    escalationModel: env.OPENROUTER_ESCALATION_MODEL ?? DEFAULT_ESCALATION_MODEL,
    maxCostUsd: parseMaxCostUsd(env.MAX_COST_USD),
    maxRetries: Math.floor(parsePositiveNumber(env.MAX_RETRIES, DEFAULT_MAX_RETRIES)),
    targetRepoPath: env.TARGET_REPO_PATH ?? DEFAULT_TARGET_REPO_PATH,
    forkRepo: env.FORK_REPO ?? '',
    cacheDir: env.CACHE_DIR ?? DEFAULT_CACHE_DIR,
    auditLogDir: env.AUDIT_LOG_DIR ?? DEFAULT_AUDIT_LOG_DIR,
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
