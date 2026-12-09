import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  computeMedian,
  isQualifyingCostEntry,
  MAX_BASELINE_HISTORY_RUNS,
  readCostLedgerEntries,
  sortEntriesNewestFirst,
} from './cost-ledger.js';

const JSON_EXTENSION = '.json';
const UTF8_ENCODING = 'utf8';
const REASON_COST_SPIKE_10X = 'cost_spike_10x';
const REASON_MAX_COST_CAP = 'max_cost_cap';
const GITHUB_ERROR_ANNOTATION_PREFIX = '::error title=Cost Guard Alert::';
const WEBHOOK_TIMEOUT_MS = 10_000;
const HTTP_METHOD_POST = 'POST';
const CONTENT_TYPE_JSON = 'application/json';
const USD_PRECISION = 4;
const UNKNOWN_ENGINE_LABEL = 'unknown';
const NONE_LABEL = 'none';

export type CostAlertReason = typeof REASON_COST_SPIKE_10X | typeof REASON_MAX_COST_CAP;

export interface CostAlert {
  reason: CostAlertReason;
  runId: string;
  targetEngine: string | null;
  spentUsd: number;
  effectiveCapUsd: number;
  maxCostUsd: number;
  baselineCostUsd: number | null;
  multiplier: number;
  modelsUsed: string[];
  timestamp: string;
}

interface QualifyingAuditEntry {
  fileName: string;
  timestampMs: number;
  totalCostUsd: number;
}

function parseQualifyingAuditEntry(auditLogDir: string, fileName: string): QualifyingAuditEntry | null {
  try {
    const rawContent = readFileSync(join(auditLogDir, fileName), UTF8_ENCODING);
    const parsed = JSON.parse(rawContent) as {
      status?: unknown;
      totalCostUsd?: unknown;
      timestamp?: unknown;
    } | null;
    if (!parsed || typeof parsed !== 'object') {
      return null;
    }
    if (!isQualifyingCostEntry(parsed.status, parsed.totalCostUsd)) {
      return null;
    }
    const parsedTimestampMs = typeof parsed.timestamp === 'string' ? Date.parse(parsed.timestamp) : Number.NaN;
    return {
      fileName,
      timestampMs: Number.isFinite(parsedTimestampMs) ? parsedTimestampMs : Number.NEGATIVE_INFINITY,
      totalCostUsd: parsed.totalCostUsd as number,
    };
  } catch {
    return null;
  }
}

export function computeBaselineCostUsd(
  auditLogDir: string,
  fallbackBaselineUsd?: number,
  costLedgerPath?: string,
): number | null {
  if (costLedgerPath) {
    const ledgerEntries = readCostLedgerEntries(costLedgerPath);
    const qualifyingLedgerCosts = sortEntriesNewestFirst(ledgerEntries)
      .filter((entry) => isQualifyingCostEntry(entry.status, entry.totalCostUsd))
      .slice(0, MAX_BASELINE_HISTORY_RUNS)
      .map((entry) => entry.totalCostUsd);
    if (qualifyingLedgerCosts.length > 0) {
      return computeMedian(qualifyingLedgerCosts);
    }
  }

  if (!existsSync(auditLogDir)) {
    return fallbackBaselineUsd ?? null;
  }

  const jsonFileNames = readdirSync(auditLogDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(JSON_EXTENSION))
    .map((entry) => entry.name);

  const qualifyingEntries: QualifyingAuditEntry[] = [];
  for (const fileName of jsonFileNames) {
    const entry = parseQualifyingAuditEntry(auditLogDir, fileName);
    if (entry) {
      qualifyingEntries.push(entry);
    }
  }

  if (qualifyingEntries.length === 0) {
    return fallbackBaselineUsd ?? null;
  }

  qualifyingEntries.sort((leftEntry, rightEntry) => {
    if (leftEntry.timestampMs !== rightEntry.timestampMs) {
      return rightEntry.timestampMs - leftEntry.timestampMs;
    }
    return rightEntry.fileName.localeCompare(leftEntry.fileName, undefined, { numeric: true });
  });

  const recentCosts = qualifyingEntries
    .slice(0, MAX_BASELINE_HISTORY_RUNS)
    .map((entry) => entry.totalCostUsd);

  return computeMedian(recentCosts);
}

export function resolveEffectiveCostCap(options: {
  maxCostUsd: number;
  baselineCostUsd: number | null;
  costSpikeMultiplier: number;
}): { effectiveCapUsd: number; reason: CostAlertReason } {
  if (options.baselineCostUsd !== null) {
    const spikeCapUsd = options.baselineCostUsd * options.costSpikeMultiplier;
    if (spikeCapUsd < options.maxCostUsd) {
      return {
        effectiveCapUsd: spikeCapUsd,
        reason: REASON_COST_SPIKE_10X,
      };
    }
  }

  return {
    effectiveCapUsd: options.maxCostUsd,
    reason: REASON_MAX_COST_CAP,
  };
}

function formatCostAlertMessage(alert: CostAlert): string {
  const baselineLabel =
    alert.baselineCostUsd === null ? NONE_LABEL : `$${alert.baselineCostUsd.toFixed(USD_PRECISION)}`;
  const modelsLabel = alert.modelsUsed.join(',') || NONE_LABEL;
  return (
    `Cost guard aborted run ${alert.runId} (${alert.targetEngine ?? UNKNOWN_ENGINE_LABEL}): ` +
    `reason=${alert.reason}, spent=$${alert.spentUsd.toFixed(USD_PRECISION)}, ` +
    `cap=$${alert.effectiveCapUsd.toFixed(USD_PRECISION)}, max=$${alert.maxCostUsd.toFixed(USD_PRECISION)}, ` +
    `baseline=${baselineLabel}, multiplier=${alert.multiplier}x, models=${modelsLabel}`
  );
}

export async function emitCostAlert(
  alert: CostAlert,
  options: {
    webhookUrl?: string;
    fetchImpl?: typeof fetch;
    logError?: (line: string) => void;
  } = {},
): Promise<{ webhookSent: boolean }> {
  const logError = options.logError ?? console.error;
  const alertMessage = formatCostAlertMessage(alert);
  logError(`${GITHUB_ERROR_ANNOTATION_PREFIX}${alertMessage} ${JSON.stringify(alert)}`);

  const trimmedWebhookUrl = options.webhookUrl?.trim() ?? '';
  if (!trimmedWebhookUrl) {
    return { webhookSent: false };
  }

  const fetchFn = options.fetchImpl ?? fetch;
  try {
    const response = await fetchFn(trimmedWebhookUrl, {
      method: HTTP_METHOD_POST,
      headers: {
        'Content-Type': CONTENT_TYPE_JSON,
      },
      body: JSON.stringify({
        text: alertMessage,
        content: alertMessage,
        alert,
      }),
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    if (!response.ok) {
      logError(`Cost guard webhook failed with HTTP ${response.status}.`);
      return { webhookSent: false };
    }
    return { webhookSent: true };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logError(`Cost guard webhook delivery failed: ${errorMessage}`);
    return { webhookSent: false };
  }
}
