import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeBaselineCostUsd } from '../src/runner/cost-guard.js';
import {
  appendCostLedgerEntry,
  readCostLedgerEntries,
  renderCostHistoryMarkdown,
  writeCostHistoryMarkdown,
  type CostLedgerEntry,
} from '../src/runner/cost-ledger.js';
import type { LoopRunAudit } from '../src/runner/loop.js';

const TOTAL_GENERATED_RUNS = 25;
const FALLBACK_BASELINE_USD = 0.099;

function buildSampleAudit(overrides: Partial<LoopRunAudit> = {}): LoopRunAudit {
  return {
    runId: 'run-100',
    timestamp: '2026-03-01T11:00:00.000Z',
    targetEngine: 'google_finance',
    status: 'verified_dry_run',
    attempts: 1,
    modelsUsed: ['anthropic/claude-haiku-4.5'],
    totalTokens: 1500,
    totalCostUsd: 0.0042,
    gates: [],
    ...overrides,
  };
}

test('appendCostLedgerEntry creates parent directory and appends JSONL lines read by readCostLedgerEntries', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'cost-ledger-io-'));
  try {
    const ledgerPath = join(tempRoot, 'nested', 'metrics', 'cost-ledger.jsonl');
    assert.deepEqual(readCostLedgerEntries(ledgerPath), []);

    const firstEntry = appendCostLedgerEntry(
      ledgerPath,
      buildSampleAudit({
        runId: 'run-1',
        status: 'pr_opened',
        prUrl: 'https://github.com/example/repo/pull/1',
        totalCostUsd: 0.0035,
      }),
    );
    const secondEntry = appendCostLedgerEntry(
      ledgerPath,
      buildSampleAudit({
        runId: 'run-2',
        status: 'aborted_budget_exceeded',
        totalCostUsd: 0.15,
        costAlert: {
          reason: 'cost_spike_10x',
          runId: 'run-2',
          targetEngine: 'google_finance',
          spentUsd: 0.15,
          effectiveCapUsd: 0.12,
          maxCostUsd: 0.5,
          baselineCostUsd: 0.012,
          multiplier: 10,
          modelsUsed: ['anthropic/claude-haiku-4.5'],
          timestamp: '2026-03-08T11:00:00.000Z',
        },
      }),
    );

    assert.equal(firstEntry.prUrl, 'https://github.com/example/repo/pull/1');
    assert.equal(secondEntry.alertReason, 'cost_spike_10x');

    const rawLines = readFileSync(ledgerPath, 'utf8').trim().split('\n');
    assert.equal(rawLines.length, 2);

    const parsedEntries = readCostLedgerEntries(ledgerPath);
    assert.deepEqual(parsedEntries, [firstEntry, secondEntry]);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('readCostLedgerEntries ignores empty and corrupted lines without throwing', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'cost-ledger-corrupt-'));
  try {
    const ledgerPath = join(tempRoot, 'cost-ledger.jsonl');
    const validEntry: CostLedgerEntry = {
      runId: 'run-valid',
      timestamp: '2026-03-01T11:00:00.000Z',
      targetEngine: 'google_jobs',
      status: 'verified_dry_run',
      attempts: 1,
      modelsUsed: ['anthropic/claude-haiku-4.5'],
      totalTokens: 900,
      totalCostUsd: 0.004,
    };

    writeFileSync(
      ledgerPath,
      [
        '',
        '   ',
        '{broken-json',
        'null',
        '["array-not-object"]',
        JSON.stringify({ runId: 'missing-cost', timestamp: '2026-03-01T00:00:00.000Z', status: 'pr_opened' }),
        JSON.stringify(validEntry),
        '',
      ].join('\n'),
      'utf8',
    );

    const entries = readCostLedgerEntries(ledgerPath);
    assert.deepEqual(entries, [validEntry]);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('renderCostHistoryMarkdown and writeCostHistoryMarkdown render summary metrics and recent runs table', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'cost-ledger-md-'));
  try {
    const emptyMarkdown = renderCostHistoryMarkdown([]);
    assert.ok(emptyMarkdown.includes('- **Total runs:** 0'));
    assert.ok(emptyMarkdown.includes('- **Pass rate:** 0/0 (0.0%)'));
    assert.ok(emptyMarkdown.includes('- **Total spend (USD):** $0.0000'));
    assert.ok(emptyMarkdown.includes('N/A'));

    const ledgerPath = join(tempRoot, 'metrics', 'cost-ledger.jsonl');
    appendCostLedgerEntry(
      ledgerPath,
      buildSampleAudit({
        runId: 'run-older',
        timestamp: '2026-03-01T11:00:00.000Z',
        targetEngine: 'google_news',
        status: 'pr_opened',
        totalTokens: 1000,
        totalCostUsd: 0.01,
        prUrl: 'https://github.com/example/repo/pull/10',
      }),
    );
    appendCostLedgerEntry(
      ledgerPath,
      buildSampleAudit({
        runId: 'run-failed',
        timestamp: '2026-03-08T11:00:00.000Z',
        targetEngine: 'google_jobs',
        status: 'aborted_gate_failure',
        attempts: 3,
        modelsUsed: ['anthropic/claude-haiku-4.5', 'anthropic/claude-sonnet-4.5'],
        totalTokens: 5000,
        totalCostUsd: 0.05,
      }),
    );
    appendCostLedgerEntry(
      ledgerPath,
      buildSampleAudit({
        runId: 'run-newer',
        timestamp: '2026-03-15T11:00:00.000Z',
        targetEngine: 'google_finance',
        status: 'verified_dry_run',
        totalTokens: 1200,
        totalCostUsd: 0.03,
      }),
    );

    const writtenPath = writeCostHistoryMarkdown(ledgerPath);
    assert.equal(writtenPath, join(tempRoot, 'metrics', 'COST-HISTORY.md'));
    assert.equal(existsSync(writtenPath), true);

    const markdown = readFileSync(writtenPath, 'utf8');
    assert.ok(markdown.includes('- **Total runs:** 3'));
    assert.ok(markdown.includes('- **Pass rate:** 2/3 (66.7%)'));
    assert.ok(markdown.includes('- **Total spend (USD):** $0.0900'));
    assert.ok(markdown.includes('- **Median cost (last 20 successful runs):** $0.0200'));
    assert.ok(markdown.includes('[PR](https://github.com/example/repo/pull/10)'));
    assert.ok(markdown.indexOf('run-newer') < markdown.indexOf('run-older'));
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('computeBaselineCostUsd prioritizes costLedgerPath last 20 qualifying entries and falls back to auditLogDir then fallbackBaselineUsd', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'cost-ledger-baseline-'));
  try {
    const auditLogDir = join(tempRoot, 'audit-logs');
    const ledgerPath = join(tempRoot, 'metrics', 'cost-ledger.jsonl');

    appendCostLedgerEntry(
      ledgerPath,
      buildSampleAudit({
        runId: 'run-ignored-aborted',
        timestamp: '2026-01-30T00:00:01.000Z',
        status: 'aborted_gate_failure',
        totalCostUsd: 0.9,
      }),
    );
    appendCostLedgerEntry(
      ledgerPath,
      buildSampleAudit({
        runId: 'run-ignored-zero',
        timestamp: '2026-01-30T00:00:02.000Z',
        status: 'verified_dry_run',
        totalCostUsd: 0,
      }),
    );

    assert.equal(computeBaselineCostUsd(auditLogDir, FALLBACK_BASELINE_USD, ledgerPath), FALLBACK_BASELINE_USD);

    for (let index = 1; index <= TOTAL_GENERATED_RUNS; index += 1) {
      const status = index % 2 === 0 ? 'pr_opened' : 'verified_dry_run';
      const costUsd = index <= 5 ? 9.99 : Number((index * 0.001).toFixed(4));
      const dayNumber = String(index).padStart(2, '0');
      appendCostLedgerEntry(
        ledgerPath,
        buildSampleAudit({
          runId: `run-${dayNumber}`,
          timestamp: `2026-01-${dayNumber}T00:00:00.000Z`,
          status,
          totalCostUsd: costUsd,
        }),
      );
    }

    const baselineFromLedger = computeBaselineCostUsd(auditLogDir, FALLBACK_BASELINE_USD, ledgerPath);
    assert.equal(baselineFromLedger, 0.0155);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('appendCostLedgerEntry and readCostLedgerEntries preserve failureCategories', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'cost-ledger-failures-'));
  try {
    const ledgerPath = join(tempRoot, 'cost-ledger.jsonl');
    const saved = appendCostLedgerEntry(
      ledgerPath,
      buildSampleAudit({
        runId: 'run-fail-cat',
        status: 'aborted_gate_failure',
        failureCategories: ['catalog_group', 'eslint'],
      }),
    );
    assert.deepEqual(saved.failureCategories, ['catalog_group', 'eslint']);
    const loaded = readCostLedgerEntries(ledgerPath);
    assert.equal(loaded.length, 1);
    assert.deepEqual(loaded[0]?.failureCategories, ['catalog_group', 'eslint']);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('appendCostLedgerEntry and readCostLedgerEntries preserve reproducibility pins', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'cost-ledger-pins-'));
  try {
    const ledgerPath = join(tempRoot, 'cost-ledger.jsonl');
    const pins = {
      targetRepoSha: '9c6642e',
      specSha256: 'abc123def456',
      promptVersion: 'v3-plan-1',
      modelId: 'openai/gpt-6-luna',
      temperature: 0,
    };
    const saved = appendCostLedgerEntry(
      ledgerPath,
      buildSampleAudit({
        runId: 'run-pins',
        pins,
      }),
    );
    assert.deepEqual(saved.pins, pins);
    const loaded = readCostLedgerEntries(ledgerPath);
    assert.equal(loaded.length, 1);
    assert.deepEqual(loaded[0]?.pins, pins);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
