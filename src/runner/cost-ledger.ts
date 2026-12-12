import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { LoopRunAudit, ReproducibilityPins } from './loop.js';
import { isFailureCategory, type FailureCategory } from './trace.js';

const UTF8_ENCODING = 'utf8';
const COST_HISTORY_FILENAME = 'COST-HISTORY.md';
const STATUS_PR_OPENED = 'pr_opened';
const STATUS_VERIFIED_DRY_RUN = 'verified_dry_run';
const STATUS_SKIPPED_DUPLICATE_PR = 'skipped_duplicate_pr';
const REASON_COST_SPIKE_10X = 'cost_spike_10x';
const REASON_MAX_COST_CAP = 'max_cost_cap';
const VALID_STATUSES = new Set<string>([
  'no_drift',
  STATUS_PR_OPENED,
  STATUS_VERIFIED_DRY_RUN,
  STATUS_SKIPPED_DUPLICATE_PR,
  'aborted_gate_failure',
  'aborted_budget_exceeded',
]);
export const QUALIFYING_COST_STATUSES = new Set<string>([STATUS_PR_OPENED, STATUS_VERIFIED_DRY_RUN]);
export const MAX_BASELINE_HISTORY_RUNS = 20;
const MAX_RECENT_HISTORY_ROWS = 50;
const HALF_DIVISOR = 2;
const EVEN_MODULO = 2;
const INDEX_OFFSET_ONE = 1;
const PERCENT_MULTIPLIER = 100;
const PERCENT_PRECISION = 1;
const USD_PRECISION = 4;
const NONE_LABEL = '-';
const NA_LABEL = 'N/A';

export interface CostLedgerEntry {
  runId: string;
  timestamp: string;
  targetEngine: string | null;
  status: LoopRunAudit['status'];
  attempts: number;
  modelsUsed: string[];
  totalTokens: number;
  totalCostUsd: number;
  prUrl?: string;
  alertReason?: 'cost_spike_10x' | 'max_cost_cap';
  failureCategories?: FailureCategory[];
  pins?: ReproducibilityPins;
}

function parsePins(rawPins: unknown): ReproducibilityPins | undefined {
  if (!rawPins || typeof rawPins !== 'object' || Array.isArray(rawPins)) {
    return undefined;
  }
  const record = rawPins as Record<string, unknown>;
  if (
    typeof record.targetRepoSha !== 'string' ||
    typeof record.specSha256 !== 'string' ||
    typeof record.promptVersion !== 'string' ||
    typeof record.modelId !== 'string' ||
    typeof record.temperature !== 'number' ||
    !Number.isFinite(record.temperature)
  ) {
    return undefined;
  }
  return {
    targetRepoSha: record.targetRepoSha,
    specSha256: record.specSha256,
    promptVersion: record.promptVersion,
    modelId: record.modelId,
    temperature: record.temperature,
  };
}

export function computeMedian(values: number[]): number {
  const sortedValues = [...values].sort((leftValue, rightValue) => leftValue - rightValue);
  const count = sortedValues.length;
  const middleIndex = Math.floor(count / HALF_DIVISOR);
  if (count % EVEN_MODULO === INDEX_OFFSET_ONE) {
    return sortedValues[middleIndex]!;
  }
  return (sortedValues[middleIndex - INDEX_OFFSET_ONE]! + sortedValues[middleIndex]!) / HALF_DIVISOR;
}

export function isQualifyingCostEntry(status: unknown, totalCostUsd: unknown): boolean {
  return (
    typeof status === 'string' &&
    QUALIFYING_COST_STATUSES.has(status) &&
    typeof totalCostUsd === 'number' &&
    Number.isFinite(totalCostUsd) &&
    totalCostUsd > 0
  );
}

function parseLedgerLine(rawLine: string): CostLedgerEntry | null {
  try {
    const parsed = JSON.parse(rawLine) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    if (
      typeof parsed.runId !== 'string' ||
      typeof parsed.timestamp !== 'string' ||
      typeof parsed.status !== 'string' ||
      !VALID_STATUSES.has(parsed.status) ||
      typeof parsed.totalCostUsd !== 'number' ||
      !Number.isFinite(parsed.totalCostUsd)
    ) {
      return null;
    }

    const attempts =
      typeof parsed.attempts === 'number' && Number.isFinite(parsed.attempts) ? parsed.attempts : 0;
    const totalTokens =
      typeof parsed.totalTokens === 'number' && Number.isFinite(parsed.totalTokens) ? parsed.totalTokens : 0;
    const modelsUsed = Array.isArray(parsed.modelsUsed)
      ? parsed.modelsUsed.filter((item): item is string => typeof item === 'string')
      : [];
    const targetEngine = typeof parsed.targetEngine === 'string' ? parsed.targetEngine : null;
    const prUrl = typeof parsed.prUrl === 'string' ? parsed.prUrl : undefined;
    const alertReason =
      parsed.alertReason === REASON_COST_SPIKE_10X || parsed.alertReason === REASON_MAX_COST_CAP
        ? parsed.alertReason
        : undefined;
    const failureCategories = Array.isArray(parsed.failureCategories)
      ? parsed.failureCategories.filter((item): item is FailureCategory => isFailureCategory(item))
      : undefined;
    const pins = parsePins(parsed.pins);

    return {
      runId: parsed.runId,
      timestamp: parsed.timestamp,
      targetEngine,
      status: parsed.status as LoopRunAudit['status'],
      attempts,
      modelsUsed,
      totalTokens,
      totalCostUsd: parsed.totalCostUsd,
      ...(prUrl ? { prUrl } : {}),
      ...(alertReason ? { alertReason } : {}),
      ...(failureCategories !== undefined ? { failureCategories } : {}),
      ...(pins ? { pins } : {}),
    };
  } catch {
    return null;
  }
}

export function readCostLedgerEntries(ledgerPath: string): CostLedgerEntry[] {
  if (!existsSync(ledgerPath)) {
    return [];
  }

  const rawContent = readFileSync(ledgerPath, UTF8_ENCODING);
  const lines = rawContent.split(/\r?\n/);
  const entries: CostLedgerEntry[] = [];
  for (const rawLine of lines) {
    const trimmedLine = rawLine.trim();
    if (!trimmedLine) {
      continue;
    }
    const parsedEntry = parseLedgerLine(trimmedLine);
    if (parsedEntry) {
      entries.push(parsedEntry);
    }
  }
  return entries;
}

export function appendCostLedgerEntry(ledgerPath: string, audit: LoopRunAudit): CostLedgerEntry {
  const entry: CostLedgerEntry = {
    runId: audit.runId,
    timestamp: audit.timestamp,
    targetEngine: audit.targetEngine,
    status: audit.status,
    attempts: audit.attempts,
    modelsUsed: [...audit.modelsUsed],
    totalTokens: audit.totalTokens,
    totalCostUsd: audit.totalCostUsd,
    ...(audit.prUrl ? { prUrl: audit.prUrl } : {}),
    ...(audit.costAlert ? { alertReason: audit.costAlert.reason } : {}),
    ...(audit.failureCategories !== undefined ? { failureCategories: [...audit.failureCategories] } : {}),
    ...(audit.pins ? { pins: { ...audit.pins } } : {}),
  };

  mkdirSync(dirname(ledgerPath), { recursive: true });
  appendFileSync(ledgerPath, `${JSON.stringify(entry)}\n`, UTF8_ENCODING);
  return entry;
}

export function sortEntriesNewestFirst(entries: CostLedgerEntry[]): CostLedgerEntry[] {
  return entries
    .map((entry, index) => {
      const parsedTimestampMs = Date.parse(entry.timestamp);
      return {
        entry,
        index,
        timestampMs: Number.isFinite(parsedTimestampMs) ? parsedTimestampMs : Number.NEGATIVE_INFINITY,
      };
    })
    .sort((left, right) => {
      if (left.timestampMs !== right.timestampMs) {
        return right.timestampMs - left.timestampMs;
      }
      return right.index - left.index;
    })
    .map((item) => item.entry);
}

function escapeMarkdownCell(value: string): string {
  return value.replaceAll('|', '\\|').replaceAll('\n', ' ');
}

export function renderCostHistoryMarkdown(entries: CostLedgerEntry[]): string {
  const totalRuns = entries.length;
  const passedCount = entries.filter((entry) => QUALIFYING_COST_STATUSES.has(entry.status)).length;
  const passRatePercent =
    totalRuns > 0 ? ((passedCount / totalRuns) * PERCENT_MULTIPLIER).toFixed(PERCENT_PRECISION) : '0.0';
  const totalSpendUsd = entries.reduce((sum, entry) => sum + entry.totalCostUsd, 0);

  const sortedNewestFirst = sortEntriesNewestFirst(entries);
  const recentQualifyingCosts = sortedNewestFirst
    .filter((entry) => isQualifyingCostEntry(entry.status, entry.totalCostUsd))
    .slice(0, MAX_BASELINE_HISTORY_RUNS)
    .map((entry) => entry.totalCostUsd);
  const baselineMedianLabel =
    recentQualifyingCosts.length > 0
      ? `$${computeMedian(recentQualifyingCosts).toFixed(USD_PRECISION)}`
      : NA_LABEL;

  const lines: string[] = [
    '# Cost History',
    '',
    '## Summary',
    '',
    `- **Total runs:** ${totalRuns}`,
    `- **Pass rate:** ${passedCount}/${totalRuns} (${passRatePercent}%)`,
    `- **Total spend (USD):** $${totalSpendUsd.toFixed(USD_PRECISION)}`,
    `- **Median cost (last ${MAX_BASELINE_HISTORY_RUNS} successful runs):** ${baselineMedianLabel}`,
    '',
    '## Recent Runs',
    '',
    '| Timestamp | Run ID | Engine | Status | Attempts | Models | Tokens | Cost (USD) | PR / Alert |',
    '|---|---|---|---|---:|---|---:|---:|---|',
  ];

  const recentRows = sortedNewestFirst.slice(0, MAX_RECENT_HISTORY_ROWS);
  if (recentRows.length === 0) {
    lines.push('| - | - | - | - | 0 | - | 0 | $0.0000 | - |');
  } else {
    for (const entry of recentRows) {
      const engineLabel = entry.targetEngine ? `\`${escapeMarkdownCell(entry.targetEngine)}\`` : NONE_LABEL;
      const modelsLabel =
        entry.modelsUsed.length > 0 ? entry.modelsUsed.map((model) => `\`${escapeMarkdownCell(model)}\``).join(', ') : NONE_LABEL;
      const detailsParts: string[] = [];
      if (entry.prUrl) {
        detailsParts.push(`[PR](${entry.prUrl})`);
      }
      if (entry.alertReason) {
        detailsParts.push(`\`${entry.alertReason}\``);
      }
      const detailsLabel = detailsParts.length > 0 ? detailsParts.join(' ') : NONE_LABEL;
      lines.push(
        `| ${escapeMarkdownCell(entry.timestamp)} | \`${escapeMarkdownCell(entry.runId)}\` | ${engineLabel} | \`${escapeMarkdownCell(entry.status)}\` | ${entry.attempts} | ${modelsLabel} | ${entry.totalTokens} | $${entry.totalCostUsd.toFixed(USD_PRECISION)} | ${detailsLabel} |`,
      );
    }
  }

  lines.push('');
  return lines.join('\n');
}

export function writeCostHistoryMarkdown(ledgerPath: string, markdownPath?: string): string {
  const resolvedMarkdownPath = markdownPath ?? join(dirname(ledgerPath), COST_HISTORY_FILENAME);
  const entries = readCostLedgerEntries(ledgerPath);
  const markdown = renderCostHistoryMarkdown(entries);
  mkdirSync(dirname(resolvedMarkdownPath), { recursive: true });
  writeFileSync(resolvedMarkdownPath, markdown, UTF8_ENCODING);
  return resolvedMarkdownPath;
}
