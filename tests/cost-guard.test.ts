import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  computeBaselineCostUsd,
  emitCostAlert,
  resolveEffectiveCostCap,
  type CostAlert,
} from '../src/runner/cost-guard.js';

const SAMPLE_MULTIPLIER = 100;
const FALLBACK_BASELINE_USD = 0.015;
const HISTORY_LIMIT = 20;
const TOTAL_GENERATED_RUNS = 25;

test('computeBaselineCostUsd computes median of up to last 20 qualifying audit logs', () => {
  const auditDir = mkdtempSync(join(tmpdir(), 'cost-guard-history-'));
  try {
    writeFileSync(
      join(auditDir, 'run-no-drift.json'),
      JSON.stringify({ status: 'no_drift', totalCostUsd: 0, timestamp: '2026-01-30T00:00:00.000Z' }),
    );
    writeFileSync(
      join(auditDir, 'run-aborted.json'),
      JSON.stringify({ status: 'aborted_gate_failure', totalCostUsd: 0.9, timestamp: '2026-01-30T00:00:01.000Z' }),
    );
    writeFileSync(
      join(auditDir, 'run-zero.json'),
      JSON.stringify({ status: 'verified_dry_run', totalCostUsd: 0, timestamp: '2026-01-30T00:00:02.000Z' }),
    );
    writeFileSync(join(auditDir, 'corrupt.json'), '{not valid json');
    writeFileSync(join(auditDir, 'notes.txt'), 'ignore non-json');

    for (let index = 1; index <= TOTAL_GENERATED_RUNS; index += 1) {
      const status = index % 2 === 0 ? 'pr_opened' : 'verified_dry_run';
      const costUsd = index <= 5 ? 9.99 : Number((index * 0.001).toFixed(4));
      const dayNumber = String(index).padStart(2, '0');
      writeFileSync(
        join(auditDir, `run-${dayNumber}.json`),
        JSON.stringify({
          runId: `run-${dayNumber}`,
          status,
          totalCostUsd: costUsd,
          timestamp: `2026-01-${dayNumber}T00:00:00.000Z`,
        }),
      );
    }

    const baseline = computeBaselineCostUsd(auditDir, FALLBACK_BASELINE_USD);
    assert.equal(baseline, 0.0155);
  } finally {
    rmSync(auditDir, { recursive: true, force: true });
  }
});

test('computeBaselineCostUsd returns odd-count median and falls back when history is empty or missing', () => {
  const missingDir = join(tmpdir(), `missing-audit-${Date.now()}`);
  assert.equal(computeBaselineCostUsd(missingDir), null);
  assert.equal(computeBaselineCostUsd(missingDir, FALLBACK_BASELINE_USD), FALLBACK_BASELINE_USD);

  const emptyDir = mkdtempSync(join(tmpdir(), 'cost-guard-empty-'));
  try {
    writeFileSync(
      join(emptyDir, 'run-1.json'),
      JSON.stringify({ status: 'aborted_budget_exceeded', totalCostUsd: 0.5, timestamp: '2026-01-01T00:00:00.000Z' }),
    );
    assert.equal(computeBaselineCostUsd(emptyDir), null);
    assert.equal(computeBaselineCostUsd(emptyDir, FALLBACK_BASELINE_USD), FALLBACK_BASELINE_USD);

    const oddCosts = [0.04, 0.01, 0.02];
    oddCosts.forEach((costUsd, offset) => {
      writeFileSync(
        join(emptyDir, `valid-${offset}.json`),
        JSON.stringify({
          status: 'pr_opened',
          totalCostUsd: costUsd,
          timestamp: `2026-02-0${offset + 1}T00:00:00.000Z`,
        }),
      );
    });
    assert.equal(computeBaselineCostUsd(emptyDir, FALLBACK_BASELINE_USD), 0.02);
    assert.equal(HISTORY_LIMIT, 20);
  } finally {
    rmSync(emptyDir, { recursive: true, force: true });
  }
});

test('resolveEffectiveCostCap picks 100x spike cap when lower than MAX_COST_USD and falls back otherwise', () => {
  const spikeResult = resolveEffectiveCostCap({
    maxCostUsd: 0.5,
    baselineCostUsd: 0.0012,
    costSpikeMultiplier: SAMPLE_MULTIPLIER,
  });
  assert.equal(spikeResult.reason, 'cost_spike_10x');
  assert.ok(Math.abs(spikeResult.effectiveCapUsd - 0.12) < 1e-9);

  const maxCapResult = resolveEffectiveCostCap({
    maxCostUsd: 0.5,
    baselineCostUsd: 0.008,
    costSpikeMultiplier: SAMPLE_MULTIPLIER,
  });
  assert.deepEqual(maxCapResult, {
    effectiveCapUsd: 0.5,
    reason: 'max_cost_cap',
  });

  const equalCapResult = resolveEffectiveCostCap({
    maxCostUsd: 0.5,
    baselineCostUsd: 0.005,
    costSpikeMultiplier: SAMPLE_MULTIPLIER,
  });
  assert.deepEqual(equalCapResult, {
    effectiveCapUsd: 0.5,
    reason: 'max_cost_cap',
  });

  const noBaselineResult = resolveEffectiveCostCap({
    maxCostUsd: 0.5,
    baselineCostUsd: null,
    costSpikeMultiplier: SAMPLE_MULTIPLIER,
  });
  assert.deepEqual(noBaselineResult, {
    effectiveCapUsd: 0.5,
    reason: 'max_cost_cap',
  });
});

test('emitCostAlert emits GitHub Actions error annotation, sends Slack/Discord webhook, and tolerates failures', async () => {
  const sampleAlert: CostAlert = {
    reason: 'cost_spike_10x',
    runId: 'run-123',
    targetEngine: 'google_finance',
    spentUsd: 0.15,
    effectiveCapUsd: 0.12,
    maxCostUsd: 0.5,
    baselineCostUsd: 0.0012,
    multiplier: 100,
    modelsUsed: ['anthropic/claude-haiku-4.5'],
    timestamp: '2026-02-01T00:00:00.000Z',
  };

  const loggedLines: string[] = [];
  let capturedUrl = '';
  let capturedInit: RequestInit | undefined;

  const sentResult = await emitCostAlert(sampleAlert, {
    webhookUrl: 'https://hooks.slack.com/services/T000/B000/XXXX',
    logError: (line) => loggedLines.push(line),
    fetchImpl: async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      return new Response('ok', { status: 200 });
    },
  });

  assert.equal(sentResult.webhookSent, true);
  assert.equal(loggedLines.length, 1);
  assert.ok(loggedLines[0]?.startsWith('::error title=Cost Guard Alert::'));
  assert.ok(loggedLines[0]?.includes('cost_spike_10x'));
  assert.equal(capturedUrl, 'https://hooks.slack.com/services/T000/B000/XXXX');
  assert.equal(capturedInit?.method, 'POST');
  assert.ok(capturedInit?.signal instanceof AbortSignal);

  const parsedPayload = JSON.parse(String(capturedInit?.body ?? '{}')) as {
    text?: string;
    content?: string;
    alert?: CostAlert;
  };
  assert.ok(typeof parsedPayload.text === 'string' && parsedPayload.text.includes('run-123'));
  assert.equal(parsedPayload.content, parsedPayload.text);
  assert.deepEqual(parsedPayload.alert, sampleAlert);

  const noWebhookLogs: string[] = [];
  const skippedResult = await emitCostAlert(sampleAlert, {
    webhookUrl: '',
    logError: (line) => noWebhookLogs.push(line),
  });
  assert.equal(skippedResult.webhookSent, false);
  assert.equal(noWebhookLogs.length, 1);
  assert.ok(noWebhookLogs[0]?.startsWith('::error title=Cost Guard Alert::'));

  const errorLogs: string[] = [];
  const failedNetworkResult = await emitCostAlert(sampleAlert, {
    webhookUrl: 'https://discord.com/api/webhooks/123/abc',
    logError: (line) => errorLogs.push(line),
    fetchImpl: async () => {
      throw new Error('network unreachable');
    },
  });
  assert.equal(failedNetworkResult.webhookSent, false);
  assert.equal(errorLogs.length, 2);
  assert.ok(errorLogs[1]?.includes('network unreachable'));

  const nonOkLogs: string[] = [];
  const nonOkResult = await emitCostAlert(sampleAlert, {
    webhookUrl: 'https://discord.com/api/webhooks/123/abc',
    logError: (line) => nonOkLogs.push(line),
    fetchImpl: async () => new Response('rate limited', { status: 429 }),
  });
  assert.equal(nonOkResult.webhookSent, false);
  assert.equal(nonOkLogs.length, 2);
  assert.ok(nonOkLogs[1]?.includes('429'));
});
