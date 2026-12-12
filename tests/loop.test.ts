import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { PROMPT_VERSION } from '../src/llm/prompt.js';
import { runSyncLoop } from '../src/runner/loop.js';
import { renderAsciiTraceTree } from '../src/runner/trace.js';
import { OpenRouterClient } from '../src/llm/openrouter.js';
import {
  buildPrBody,
  extractLoopEnginesFromBranches,
  extractOwnerRepoFromRemoteUrl,
  listOpenLoopEngines,
  openDraftPr,
} from '../src/handoff/pr.js';
import type { LiveSmokeEvidence } from '../src/runner/live-smoke.js';
import { readCostLedgerEntries } from '../src/runner/cost-ledger.js';
import type { EngineSpec } from '../src/openapi/parse.js';

function createFakeTargetRepo(): string {
  const repoDir = mkdtempSync(join(tmpdir(), 'fake-n8n-'));
  mkdirSync(join(repoDir, 'nodes', 'SearchApi', 'engines'), { recursive: true });
  mkdirSync(join(repoDir, 'nodes', 'SearchApi', 'shared'), { recursive: true });
  mkdirSync(join(repoDir, 'test'), { recursive: true });
  writeFileSync(join(repoDir, 'nodes', 'SearchApi', 'engines', 'google.ts'), 'export const google = {};');
  writeFileSync(join(repoDir, 'nodes', 'SearchApi', 'engines', 'index.ts'), "export { google } from './google';");
  writeFileSync(join(repoDir, 'nodes', 'SearchApi', 'shared', 'groups.ts'), 'export const ENGINE_GROUPS = [];');
  writeFileSync(join(repoDir, 'nodes', 'SearchApi', 'shared', 'actions.ts'), 'export const ENGINE_ACTIONS = {};');
  writeFileSync(join(repoDir, 'test', 'bing-pagination.test.mjs'), '// test example');
  return repoDir;
}

function createSampleGoogleFinancePlan(summary = 'Add google_finance') {
  return {
    summary,
    riskFlags: [],
    resourceDisplayName: 'Google Finance',
    catalog: {
      groupValue: 'googleSearch',
      groupName: 'Google',
      action: 'Search Google Finance',
      description: 'Get stock quotes',
    },
    params: [
      {
        name: 'q',
        displayName: 'Query',
        description: 'Ticker symbol.',
        bucket: 'top_level',
        collectionDisplayName: null,
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
    ],
  };
}

function buildOpenRouterLlmResponseForSchema(
  body: { model: string; response_format?: { json_schema?: { name?: string } } },
  summary = 'Add google_finance',
  cost = 0.01,
) {
  const schemaName = body.response_format?.json_schema?.name;
  const contentPayload =
    schemaName === 'engine_plan'
      ? createSampleGoogleFinancePlan(summary)
      : {
          summary,
          riskFlags: [],
          catalog: {
            groupValue: 'googleSearch',
            groupName: 'Google',
            action: 'Search Google Finance',
            description: 'Get stock quotes',
          },
          engineFile: 'export const google_finance = {};',
          testFile: '// test google_finance',
        };
  return {
    model: body.model,
    choices: [
      {
        message: {
          content: JSON.stringify(contentPayload),
        },
      },
    ],
    usage: { prompt_tokens: 100, completion_tokens: 50, cost },
  };
}

test('runSyncLoop aborts immediately when LOOP_ENABLED is false', async () => {
  const config = loadConfig({ LOOP_ENABLED: 'false' });
  await assert.rejects(() => runSyncLoop({ config }), /LOOP_ENABLED/);
});

test('runSyncLoop repairs on primaryModel in v3, escalates to escalationModel in v3 plan mode on final retry, and aborts without PR', async () => {
  const repoDir = createFakeTargetRepo();
  const cacheDir = mkdtempSync(join(tmpdir(), 'loop-cache-'));
  const auditLogDir = mkdtempSync(join(tmpdir(), 'loop-audit-'));
  const modelsRequested: string[] = [];
  const schemasRequested: string[] = [];
  const capturedUserPrompts: string[] = [];
  let prOpened = false;

  try {
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('openapi/google_finance.yaml')) {
        return new Response(
          `openapi: 3.0.0\ninfo:\n  title: Google Finance\npaths:\n  /search:\n    get:\n      parameters:\n        - name: q\n          in: query\n          required: true\n          schema:\n            type: string\n`,
          { status: 200 },
        );
      }
      if (url.includes('searchapi.io/docs/')) {
        return new Response('', { status: 200 });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        model: string;
        response_format?: { json_schema?: { name?: string } };
        messages?: Array<{ role: string; content: unknown }>;
      };
      modelsRequested.push(body.model);
      schemasRequested.push(body.response_format?.json_schema?.name ?? '');
      capturedUserPrompts.push(String(body.messages?.find((message) => message.role === 'user')?.content ?? ''));
      return new Response(
        JSON.stringify(buildOpenRouterLlmResponseForSchema(body)),
        { status: 200 },
      );
    };

    const config = loadConfig({
      LOOP_ENABLED: 'true',
      OPENROUTER_API_KEY: 'test-key',
      TARGET_REPO_PATH: repoDir,
      CACHE_DIR: cacheDir,
      AUDIT_LOG_DIR: auditLogDir,
      COST_LEDGER_PATH: join(auditLogDir, 'cost-ledger.jsonl'),
      MAX_RETRIES: '2',
    });

    const client = new OpenRouterClient({
      apiKey: config.openRouterApiKey,
      baseUrl: config.openRouterBaseUrl,
      maxCostUsd: config.maxCostUsd,
      fetchImpl: fakeFetch,
    });

    const audit = await runSyncLoop({
      config,
      targetEngine: 'google_finance',
      dryRun: false,
      fetchImpl: fakeFetch,
      openRouterClient: client,
      verifyImpl: () => ({
        passed: false,
        gates: [{ name: 'lint', passed: false, output: 'ESLint error' }],
        missingParams: ['q'],
      }),
      openPrImpl: async () => {
        prOpened = true;
        return 'https://github.com/example/pull/1';
      },
    });

    assert.equal(audit.status, 'aborted_gate_failure');
    assert.equal(audit.attempts, 3);
    assert.deepEqual(modelsRequested, [
      'openai/gpt-6-luna',
      'openai/gpt-6-luna',
      'anthropic/claude-sonnet-4.5',
    ]);
    assert.deepEqual(schemasRequested, ['engine_plan', 'engine_plan', 'engine_plan']);
    assert.ok(capturedUserPrompts[2]?.includes('Plan Generated In Previous Attempt'));
    assert.ok(capturedUserPrompts[2]?.includes('ESLint error'));
    assert.equal(prOpened, false);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
    rmSync(auditLogDir, { recursive: true, force: true });
  }
});

test('runSyncLoop repairs on retry with buildPlanRepairPrompt and opens Draft PR when verification passes', async () => {
  const repoDir = createFakeTargetRepo();
  const cacheDir = mkdtempSync(join(tmpdir(), 'loop-cache-'));
  const auditLogDir = mkdtempSync(join(tmpdir(), 'loop-audit-'));
  const capturedUserPrompts: string[] = [];
  let verifyAttempt = 0;

  try {
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('openapi/google_finance.yaml')) {
        return new Response(
          `openapi: 3.0.0\ninfo:\n  title: Google Finance\npaths:\n  /search:\n    get:\n      parameters:\n        - name: q\n          in: query\n          required: true\n          schema:\n            type: string\n`,
          { status: 200 },
        );
      }
      if (url.includes('searchapi.io/docs/')) {
        return new Response('', { status: 200 });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        model: string;
        response_format?: { json_schema?: { name?: string } };
        messages: Array<{ role: string; content: unknown }>;
      };
      capturedUserPrompts.push(String(body.messages.find((message) => message.role === 'user')?.content ?? ''));
      return new Response(
        JSON.stringify(buildOpenRouterLlmResponseForSchema(body)),
        { status: 200 },
      );
    };

    const config = loadConfig({
      LOOP_ENABLED: 'true',
      OPENROUTER_API_KEY: 'test-key',
      TARGET_REPO_PATH: repoDir,
      CACHE_DIR: cacheDir,
      AUDIT_LOG_DIR: auditLogDir,
      COST_LEDGER_PATH: join(auditLogDir, 'cost-ledger.jsonl'),
      FORK_REPO: 'example/n8n-nodes-searchapi',
      MAX_RETRIES: '2',
    });

    const dryRunAudit = await runSyncLoop({
      config,
      targetEngine: 'google_finance',
      dryRun: true,
      fetchImpl: fakeFetch,
      verifyImpl: (verifyOptions) => {
        assert.equal(verifyOptions.sandboxTests, config.sandboxTests);
        assert.equal(verifyOptions.sandboxDockerImage, config.sandboxDockerImage);
        return {
          passed: true,
          gates: [{ name: 'lint', passed: true, output: 'ok' }],
          missingParams: [],
        };
      },
      openPrImpl: async () => {
        throw new Error('openPrImpl must not run during dryRun');
      },
    });
    assert.equal(dryRunAudit.status, 'verified_dry_run');
    assert.equal(dryRunAudit.attempts, 1);

    const prRepoDir = createFakeTargetRepo();
    try {
      capturedUserPrompts.length = 0;
      const prAudit = await runSyncLoop({
        config: {
          ...config,
          targetRepoPath: prRepoDir,
        },
        targetEngine: 'google_finance',
        dryRun: false,
        fetchImpl: fakeFetch,
        verifyImpl: () => {
          verifyAttempt += 1;
          if (verifyAttempt === 1) {
            return {
              passed: false,
              gates: [{ name: 'lint', passed: false, output: 'lint failed' }],
              missingParams: [],
            };
          }
          return {
            passed: true,
            gates: [{ name: 'lint', passed: true, output: 'ok' }],
            missingParams: [],
          };
        },
        openPrImpl: async () => 'https://github.com/example/n8n-nodes-searchapi/pull/42',
        listOpenLoopEnginesImpl: () => new Set(),
      });

      assert.equal(prAudit.status, 'pr_opened');
      assert.equal(prAudit.attempts, 2);
      assert.deepEqual(prAudit.modelsUsed, ['openai/gpt-6-luna', 'openai/gpt-6-luna']);
      assert.equal(prAudit.prUrl, 'https://github.com/example/n8n-nodes-searchapi/pull/42');
      assert.ok(capturedUserPrompts[1]?.includes('Plan Generated In Previous Attempt'));
      assert.ok(capturedUserPrompts[1]?.includes('lint failed'));
    } finally {
      rmSync(prRepoDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
    rmSync(auditLogDir, { recursive: true, force: true });
  }
});

test('runSyncLoop records aborted_budget_exceeded audit and cleans working tree when budget cap hits', async () => {
  const repoDir = createFakeTargetRepo();
  const cacheDir = mkdtempSync(join(tmpdir(), 'loop-budget-cache-'));
  const auditLogDir = mkdtempSync(join(tmpdir(), 'loop-budget-audit-'));
  const initialIndexContent = readFileSync(join(repoDir, 'nodes', 'SearchApi', 'engines', 'index.ts'), 'utf8');
  const loggedAlerts: string[] = [];

  try {
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('openapi/google_finance.yaml')) {
        return new Response(
          `openapi: 3.0.0\ninfo:\n  title: Google Finance\npaths:\n  /search:\n    get:\n      parameters:\n        - name: q\n          in: query\n          required: true\n          schema:\n            type: string\n`,
          { status: 200 },
        );
      }
      if (url.includes('searchapi.io/docs/')) {
        return new Response('', { status: 200 });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        model: string;
        response_format?: { json_schema?: { name?: string } };
      };
      return new Response(
        JSON.stringify(buildOpenRouterLlmResponseForSchema(body, 'Attempt 1', 0.01)),
        { status: 200 },
      );
    };

    const config = loadConfig({
      LOOP_ENABLED: 'true',
      OPENROUTER_API_KEY: 'test-key',
      TARGET_REPO_PATH: repoDir,
      CACHE_DIR: cacheDir,
      AUDIT_LOG_DIR: auditLogDir,
      COST_LEDGER_PATH: join(auditLogDir, 'cost-ledger.jsonl'),
      MAX_COST_USD: '0.01',
      MAX_RETRIES: '2',
    });

    const audit = await runSyncLoop({
      config,
      targetEngine: 'google_finance',
      dryRun: true,
      fetchImpl: fakeFetch,
      logError: (line) => loggedAlerts.push(line),
      verifyImpl: () => ({
        passed: false,
        gates: [{ name: 'lint', passed: false, output: 'failed' }],
        missingParams: ['q'],
      }),
    });

    assert.equal(audit.status, 'aborted_budget_exceeded');
    assert.equal(audit.attempts, 1);
    assert.deepEqual(audit.modelsUsed, ['openai/gpt-6-luna']);
    assert.equal(audit.costAlert?.reason, 'max_cost_cap');
    assert.equal(loggedAlerts.length, 1);
    assert.ok(loggedAlerts[0]?.startsWith('::error title=Cost Guard Alert::'));
    assert.equal(existsSync(join(auditLogDir, `${audit.runId}.json`)), true);
    assert.equal(existsSync(join(repoDir, 'nodes', 'SearchApi', 'engines', 'google_finance.ts')), false);
    assert.equal(existsSync(join(repoDir, 'test', 'google_finance.test.mjs')), false);
    assert.equal(readFileSync(join(repoDir, 'nodes', 'SearchApi', 'engines', 'index.ts'), 'utf8'), initialIndexContent);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
    rmSync(auditLogDir, { recursive: true, force: true });
  }
});

test('runSyncLoop aborts with cost_spike_10x alert, cleans working tree, skips PR, and calls webhook when 10x baseline is exceeded', async () => {
  const repoDir = createFakeTargetRepo();
  const cacheDir = mkdtempSync(join(tmpdir(), 'loop-spike-cache-'));
  const auditLogDir = mkdtempSync(join(tmpdir(), 'loop-spike-audit-'));
  const initialIndexContent = readFileSync(join(repoDir, 'nodes', 'SearchApi', 'engines', 'index.ts'), 'utf8');
  const webhookRequests: Array<{ url: string; body: string }> = [];
  const loggedAlerts: string[] = [];
  let verifyCalled = false;
  let prOpened = false;

  try {
    writeFileSync(
      join(auditLogDir, 'run-history-1.json'),
      JSON.stringify({
        runId: 'run-history-1',
        status: 'pr_opened',
        totalCostUsd: 0.01,
        timestamp: '2026-01-01T00:00:00.000Z',
      }),
    );
    writeFileSync(
      join(auditLogDir, 'run-history-2.json'),
      JSON.stringify({
        runId: 'run-history-2',
        status: 'verified_dry_run',
        totalCostUsd: 0.02,
        timestamp: '2026-01-02T00:00:00.000Z',
      }),
    );

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('openapi/google_finance.yaml')) {
        return new Response(
          `openapi: 3.0.0\ninfo:\n  title: Google Finance\npaths:\n  /search:\n    get:\n      parameters:\n        - name: q\n          in: query\n          required: true\n          schema:\n            type: string\n`,
          { status: 200 },
        );
      }
      if (url.includes('searchapi.io/docs/')) {
        return new Response('', { status: 200 });
      }
      if (url === 'https://hooks.slack.com/services/T000/B000/TEST') {
        webhookRequests.push({ url, body: String(init?.body ?? '') });
        return new Response('ok', { status: 200 });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        model: string;
        response_format?: { json_schema?: { name?: string } };
      };
      return new Response(
        JSON.stringify(buildOpenRouterLlmResponseForSchema(body, 'Attempt 1', 0.2)),
        { status: 200 },
      );
    };

    const config = loadConfig({
      LOOP_ENABLED: 'true',
      OPENROUTER_API_KEY: 'test-key',
      TARGET_REPO_PATH: repoDir,
      CACHE_DIR: cacheDir,
      AUDIT_LOG_DIR: auditLogDir,
      COST_LEDGER_PATH: join(auditLogDir, 'cost-ledger.jsonl'),
      FORK_REPO: 'example/n8n-nodes-searchapi',
      MAX_COST_USD: '0.50',
      COST_SPIKE_MULTIPLIER: '10',
      COST_ALERT_WEBHOOK_URL: 'https://hooks.slack.com/services/T000/B000/TEST',
    });

    const audit = await runSyncLoop({
      config,
      targetEngine: 'google_finance',
      dryRun: false,
      fetchImpl: fakeFetch,
      logError: (line) => loggedAlerts.push(line),
      verifyImpl: () => {
        verifyCalled = true;
        return { passed: true, gates: [], missingParams: [] };
      },
      openPrImpl: async () => {
        prOpened = true;
        return 'https://github.com/example/pull/99';
      },
      listOpenLoopEnginesImpl: () => new Set(),
    });

    assert.equal(audit.status, 'aborted_budget_exceeded');
    assert.equal(audit.attempts, 1);
    assert.equal(audit.totalCostUsd, 0.2);
    assert.equal(verifyCalled, false);
    assert.equal(prOpened, false);
    assert.equal(audit.costAlert?.reason, 'cost_spike_10x');
    assert.equal(audit.costAlert?.baselineCostUsd, 0.015);
    assert.equal(audit.costAlert?.effectiveCapUsd, 0.15);
    assert.equal(audit.costAlert?.maxCostUsd, 0.5);
    assert.equal(audit.costAlert?.spentUsd, 0.2);
    assert.equal(audit.costAlert?.multiplier, 10);

    const savedAudit = JSON.parse(
      readFileSync(join(auditLogDir, `${audit.runId}.json`), 'utf8'),
    ) as { status: string; costAlert?: { reason: string; effectiveCapUsd: number } };
    assert.equal(savedAudit.status, 'aborted_budget_exceeded');
    assert.equal(savedAudit.costAlert?.reason, 'cost_spike_10x');
    assert.equal(savedAudit.costAlert?.effectiveCapUsd, 0.15);

    assert.equal(existsSync(join(repoDir, 'nodes', 'SearchApi', 'engines', 'google_finance.ts')), false);
    assert.equal(readFileSync(join(repoDir, 'nodes', 'SearchApi', 'engines', 'index.ts'), 'utf8'), initialIndexContent);
    assert.equal(loggedAlerts.length, 1);
    assert.ok(loggedAlerts[0]?.startsWith('::error title=Cost Guard Alert::'));
    assert.equal(webhookRequests.length, 1);
    assert.equal(webhookRequests[0]?.url, 'https://hooks.slack.com/services/T000/B000/TEST');
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
    rmSync(auditLogDir, { recursive: true, force: true });
  }
});

test('runSyncLoop resets orphan files between retries and on aborted_gate_failure', async () => {
  const repoDir = createFakeTargetRepo();
  const cacheDir = mkdtempSync(join(tmpdir(), 'loop-reset-cache-'));
  const auditLogDir = mkdtempSync(join(tmpdir(), 'loop-reset-audit-'));
  let llmCallCount = 0;
  let testFileExistedBeforeAttempt3 = true;
  let engineFileExistedBeforeAttempt3 = true;

  try {
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('openapi/google_finance.yaml')) {
        return new Response(
          `openapi: 3.0.0\ninfo:\n  title: Google Finance\npaths:\n  /search:\n    get:\n      parameters:\n        - name: q\n          in: query\n          required: true\n          schema:\n            type: string\n`,
          { status: 200 },
        );
      }
      if (url.includes('searchapi.io/docs/')) {
        return new Response('', { status: 200 });
      }
      llmCallCount += 1;
      if (llmCallCount === 3) {
        testFileExistedBeforeAttempt3 = existsSync(join(repoDir, 'test', 'google_finance.test.mjs'));
        engineFileExistedBeforeAttempt3 = existsSync(join(repoDir, 'nodes', 'SearchApi', 'engines', 'google_finance.ts'));
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        model: string;
        response_format?: { json_schema?: { name?: string } };
      };
      const payload = createSampleGoogleFinancePlan('sync');
      if (llmCallCount === 2) {
        payload.params[0]!.displayName = 'raw_q';
      }
      return new Response(
        JSON.stringify({
          model: body.model,
          choices: [{ message: { content: JSON.stringify(payload) } }],
          usage: { prompt_tokens: 50, completion_tokens: 20, cost: 0.005 },
        }),
        { status: 200 },
      );
    };

    const config = loadConfig({
      LOOP_ENABLED: 'true',
      OPENROUTER_API_KEY: 'test-key',
      TARGET_REPO_PATH: repoDir,
      CACHE_DIR: cacheDir,
      AUDIT_LOG_DIR: auditLogDir,
      COST_LEDGER_PATH: join(auditLogDir, 'cost-ledger.jsonl'),
      MAX_RETRIES: '2',
    });

    let testFileExistedOnFirstVerify = false;
    const audit = await runSyncLoop({
      config,
      targetEngine: 'google_finance',
      dryRun: true,
      fetchImpl: fakeFetch,
      verifyImpl: () => {
        if (llmCallCount === 1) {
          testFileExistedOnFirstVerify = existsSync(join(repoDir, 'test', 'google_finance.test.mjs'));
        }
        return {
          passed: false,
          gates: [{ name: 'lint', passed: false, output: 'still failing' }],
          missingParams: ['q'],
        };
      },
    });

    assert.equal(testFileExistedOnFirstVerify, true);
    assert.equal(testFileExistedBeforeAttempt3, false);
    assert.equal(engineFileExistedBeforeAttempt3, false);
    assert.equal(audit.status, 'aborted_gate_failure');
    assert.equal(existsSync(join(repoDir, 'nodes', 'SearchApi', 'engines', 'google_finance.ts')), false);
    assert.equal(existsSync(join(repoDir, 'test', 'google_finance.test.mjs')), false);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
    rmSync(auditLogDir, { recursive: true, force: true });
  }
});

test('runSyncLoop passes sharedContextPrompt on initial attempt and v3 repair retries', async () => {
  const repoDir = createFakeTargetRepo();
  const cacheDir = mkdtempSync(join(tmpdir(), 'loop-prefix-cache-'));
  const auditLogDir = mkdtempSync(join(tmpdir(), 'loop-prefix-audit-'));
  const capturedSystemBlocks: Array<unknown> = [];
  let verifyAttempt = 0;

  try {
    writeFileSync(
      join(repoDir, 'nodes', 'SearchApi', 'shared', 'groups.ts'),
      `export const ENGINE_GROUPS = [{ name: 'Google', value: 'googleSearch', engines: ['google'] }];`,
    );

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('openapi/google_finance.yaml')) {
        return new Response(
          `openapi: 3.0.0\ninfo:\n  title: Google Finance\npaths:\n  /search:\n    get:\n      parameters:\n        - name: q\n          in: query\n          required: true\n          schema:\n            type: string\n`,
          { status: 200 },
        );
      }
      if (url.includes('searchapi.io/docs/')) {
        return new Response('', { status: 200 });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        model: string;
        response_format?: { json_schema?: { name?: string } };
        messages: Array<{ role: string; content: unknown }>;
      };
      capturedSystemBlocks.push(body.messages.find((message) => message.role === 'system')?.content);
      return new Response(
        JSON.stringify(buildOpenRouterLlmResponseForSchema(body)),
        { status: 200 },
      );
    };

    const config = loadConfig({
      LOOP_ENABLED: 'true',
      OPENROUTER_API_KEY: 'test-key',
      TARGET_REPO_PATH: repoDir,
      CACHE_DIR: cacheDir,
      AUDIT_LOG_DIR: auditLogDir,
      COST_LEDGER_PATH: join(auditLogDir, 'cost-ledger.jsonl'),
      MAX_RETRIES: '2',
    });

    const audit = await runSyncLoop({
      config,
      targetEngine: 'google_finance',
      dryRun: true,
      fetchImpl: fakeFetch,
      verifyImpl: () => {
        verifyAttempt += 1;
        return verifyAttempt === 1
          ? { passed: false, gates: [{ name: 'lint', passed: false, output: 'lint failed' }], missingParams: [] }
          : { passed: true, gates: [{ name: 'lint', passed: true, output: 'ok' }], missingParams: [] };
      },
    });

    assert.equal(audit.status, 'verified_dry_run');
    assert.equal(capturedSystemBlocks.length, 2);
    assert.deepEqual(capturedSystemBlocks[0], capturedSystemBlocks[1]);
    const blocks = capturedSystemBlocks[0] as Array<{ type: string; text: string; cache_control?: { type: string } }>;
    assert.equal(blocks.length, 2);
    assert.ok(blocks[1]?.text.includes('Existing ENGINE_GROUPS Directory'));
    assert.deepEqual(blocks[1]?.cache_control, { type: 'ephemeral' });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
    rmSync(auditLogDir, { recursive: true, force: true });
  }
});

test('runSyncLoop rejects AST-ineligible existing engine on parameterDrift without falling back to v2 patch mode', async () => {
  const repoDir = createFakeTargetRepo();
  const cacheDir = mkdtempSync(join(tmpdir(), 'loop-drift-cache-'));
  const auditLogDir = mkdtempSync(join(tmpdir(), 'loop-drift-audit-'));
  let llmCalled = false;

  try {
    writeFileSync(
      join(repoDir, 'nodes', 'SearchApi', 'engines', 'google_jobs.ts'),
      `export const google_jobs = [{ routing: { request: { qs: { q: '={{$value}}' } } } }];`,
    );

    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('openapi/google_jobs.yaml')) {
        return new Response(
          `openapi: 3.0.0\ninfo:\n  title: Google Jobs\npaths:\n  /search:\n    get:\n      parameters:\n        - name: q\n          in: query\n          required: true\n          schema:\n            type: string\n        - name: lrad\n          in: query\n          required: false\n          schema:\n            type: number\n`,
          { status: 200 },
        );
      }
      if (url.includes('searchapi.io/docs/')) {
        return new Response('', { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const config = loadConfig({
      LOOP_ENABLED: 'true',
      OPENROUTER_API_KEY: 'test-key',
      TARGET_REPO_PATH: repoDir,
      CACHE_DIR: cacheDir,
      AUDIT_LOG_DIR: auditLogDir,
      COST_LEDGER_PATH: join(auditLogDir, 'cost-ledger.jsonl'),
    });

    await assert.rejects(
      () =>
        runSyncLoop({
          config,
          targetEngine: 'google_jobs',
          dryRun: true,
          fetchImpl: fakeFetch,
          llmClient: {
            totalSpentUsd: 0,
            generateFiles: async () => {
              llmCalled = true;
              throw new Error('LLM must not be called for AST-ineligible existing engines');
            },
          },
        }),
      /not eligible for AST patching/,
    );
    assert.equal(llmCalled, false);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
    rmSync(auditLogDir, { recursive: true, force: true });
  }
});

test('runSyncLoop escalates final retry to escalationModel while staying strictly in plan mode with repair feedback', async () => {
  const repoDir = createFakeTargetRepo();
  const cacheDir = mkdtempSync(join(tmpdir(), 'loop-escalate-plan-cache-'));
  const auditLogDir = mkdtempSync(join(tmpdir(), 'loop-escalate-plan-audit-'));
  const llmRequests: Array<{ model: string; mode: string | undefined; userPrompt: string }> = [];
  let verifyAttempt = 0;

  try {
    mkdirSync(join(cacheDir, 'openapi'), { recursive: true });
    writeFileSync(
      join(cacheDir, 'openapi', 'google_finance.yaml'),
      `openapi: 3.0.0\ninfo:\n  title: Google Finance\npaths:\n  /search:\n    get:\n      parameters:\n        - name: q\n          in: query\n          required: true\n          schema:\n            type: string\n`,
    );

    const config = loadConfig({
      LOOP_ENABLED: 'true',
      OPENROUTER_API_KEY: 'test-key',
      TARGET_REPO_PATH: repoDir,
      CACHE_DIR: cacheDir,
      AUDIT_LOG_DIR: auditLogDir,
      COST_LEDGER_PATH: join(auditLogDir, 'cost-ledger.jsonl'),
      MAX_RETRIES: '2',
    });

    const audit = await runSyncLoop({
      config,
      targetEngine: 'google_finance',
      dryRun: true,
      offline: true,
      llmClient: {
        totalSpentUsd: 0.003,
        generateFiles: async (request) => {
          llmRequests.push({
            model: request.model,
            mode: request.mode,
            userPrompt: request.userPrompt,
          });
          const plan = createSampleGoogleFinancePlan(`Attempt ${llmRequests.length}`);
          return {
            rawText: JSON.stringify(plan),
            model: request.model,
            usage: { promptTokens: 50, completionTokens: 25, cachedTokens: 0, costUsd: 0.001 },
            parsed: {
              summary: plan.summary,
              riskFlags: [],
              files: [],
              catalog: plan.catalog,
              plan,
            },
          };
        },
      },
      verifyImpl: () => {
        verifyAttempt += 1;
        if (verifyAttempt === 1) {
          return {
            passed: false,
            gates: [{ name: 'lint', passed: false, output: 'lint error on attempt 0' }],
            missingParams: [],
          };
        }
        if (verifyAttempt === 2) {
          return {
            passed: false,
            gates: [{ name: 'build', passed: false, output: 'build error on attempt 1' }],
            missingParams: [],
          };
        }
        return {
          passed: true,
          gates: [{ name: 'lint', passed: true, output: 'ok' }],
          missingParams: [],
        };
      },
    });

    assert.equal(audit.status, 'verified_dry_run');
    assert.equal(audit.attempts, 3);
    assert.deepEqual(
      llmRequests.map((request) => request.model),
      ['openai/gpt-6-luna', 'openai/gpt-6-luna', 'anthropic/claude-sonnet-4.5'],
    );
    assert.deepEqual(
      llmRequests.map((request) => request.mode),
      ['plan', 'plan', 'plan'],
    );
    assert.ok(llmRequests[1]?.userPrompt.includes('Plan Generated In Previous Attempt'));
    assert.ok(llmRequests[1]?.userPrompt.includes('lint error on attempt 0'));
    assert.ok(llmRequests[2]?.userPrompt.includes('Plan Generated In Previous Attempt'));
    assert.ok(llmRequests[2]?.userPrompt.includes('build error on attempt 1'));
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
    rmSync(auditLogDir, { recursive: true, force: true });
  }
});

test('openDraftPr validates origin remote against forkRepo before branching or pushing', async () => {
  assert.equal(
    extractOwnerRepoFromRemoteUrl('https://github.com/my-fork/n8n-nodes-searchapi.git'),
    'my-fork/n8n-nodes-searchapi',
  );
  assert.equal(
    extractOwnerRepoFromRemoteUrl('git@github.com:my-fork/n8n-nodes-searchapi.git'),
    'my-fork/n8n-nodes-searchapi',
  );

  const repoDir = mkdtempSync(join(tmpdir(), 'pr-remote-check-'));
  try {
    spawnSync('git', ['init'], { cwd: repoDir });
    spawnSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    writeFileSync(join(repoDir, 'README.md'), 'init\n');
    spawnSync('git', ['add', 'README.md'], { cwd: repoDir });
    spawnSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
    spawnSync('git', ['remote', 'add', 'origin', 'https://github.com/SearchApi/n8n-nodes-searchapi.git'], {
      cwd: repoDir,
    });

    const spec: EngineSpec = {
      engine: 'google_finance',
      title: 'Google Finance',
      docsUrl: 'https://www.searchapi.io/docs/google-finance',
      openApiUrl: 'https://www.searchapi.io/openapi/google_finance.yaml',
      params: [],
    };

    await assert.rejects(
      () =>
        openDraftPr({
          targetRepoPath: repoDir,
          forkRepo: 'my-fork/n8n-nodes-searchapi',
          spec,
          summary: 'sync',
          riskFlags: [],
          gates: [],
          modelsUsed: ['haiku'],
          totalTokens: 10,
          totalCostUsd: 0.001,
          writtenFiles: ['README.md'],
        }),
      /does not match FORK_REPO/,
    );
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('runSyncLoop applies compact output with deterministic catalog patching and passes all written files to openDraftPr', async () => {
  const repoDir = createFakeTargetRepo();
  const cacheDir = mkdtempSync(join(tmpdir(), 'loop-compact-cache-'));
  const auditLogDir = mkdtempSync(join(tmpdir(), 'loop-compact-audit-'));
  let prWrittenFiles: string[] = [];

  try {
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('openapi/google_finance.yaml')) {
        return new Response(
          `openapi: 3.0.0\ninfo:\n  title: Google Finance\npaths:\n  /search:\n    get:\n      parameters:\n        - name: q\n          in: query\n          required: true\n          schema:\n            type: string\n`,
          { status: 200 },
        );
      }
      if (url.includes('searchapi.io/docs/')) {
        return new Response('', { status: 200 });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        model: string;
        response_format?: { json_schema?: { name?: string } };
      };
      return new Response(
        JSON.stringify(buildOpenRouterLlmResponseForSchema(body)),
        { status: 200 },
      );
    };

    const config = loadConfig({
      LOOP_ENABLED: 'true',
      OPENROUTER_API_KEY: 'test-key',
      TARGET_REPO_PATH: repoDir,
      CACHE_DIR: cacheDir,
      AUDIT_LOG_DIR: auditLogDir,
      COST_LEDGER_PATH: join(auditLogDir, 'cost-ledger.jsonl'),
      FORK_REPO: 'example/n8n-nodes-searchapi',
    });

    const audit = await runSyncLoop({
      config,
      targetEngine: 'google_finance',
      dryRun: false,
      fetchImpl: fakeFetch,
      verifyImpl: (verifyOptions) => {
        assert.equal(verifyOptions.sandboxTests, config.sandboxTests);
        assert.equal(verifyOptions.sandboxDockerImage, config.sandboxDockerImage);
        return {
          passed: true,
          gates: [{ name: 'lint', passed: true, output: 'ok' }],
          missingParams: [],
        };
      },
      openPrImpl: async (opts) => {
        prWrittenFiles = opts.writtenFiles;
        return 'https://github.com/example/n8n-nodes-searchapi/pull/77';
      },
      listOpenLoopEnginesImpl: () => new Set(),
    });

    assert.equal(audit.status, 'pr_opened');
    assert.deepEqual(prWrittenFiles, [
      'nodes/SearchApi/engines/google_finance.ts',
      'test/google_finance.test.mjs',
      'nodes/SearchApi/engines/index.ts',
      'nodes/SearchApi/shared/groups.ts',
      'nodes/SearchApi/shared/actions.ts',
    ]);
    assert.ok(
      readFileSync(join(repoDir, 'nodes', 'SearchApi', 'engines', 'index.ts'), 'utf8').includes(
        "export { google_finance } from './google_finance';",
      ),
    );
    assert.ok(
      readFileSync(join(repoDir, 'nodes', 'SearchApi', 'shared', 'groups.ts'), 'utf8').includes(
        "engines: ['google_finance']",
      ),
    );
    assert.ok(
      readFileSync(join(repoDir, 'nodes', 'SearchApi', 'shared', 'actions.ts'), 'utf8').includes(
        'google_finance: { action: "Search Google Finance", description: "Get stock quotes" },',
      ),
    );
    assert.ok(
      readFileSync(join(repoDir, 'nodes', 'SearchApi', 'engines', 'google_finance.ts'), 'utf8').includes(
        'export const google_finance = {',
      ),
    );
    assert.ok(
      readFileSync(join(repoDir, 'test', 'google_finance.test.mjs'), 'utf8').startsWith(
        '// @generated by searchapi-n8n-sync-loop',
      ),
    );
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
    rmSync(auditLogDir, { recursive: true, force: true });
  }
});

test('runSyncLoop patches eligible existing engine via AST in v3 mode and preserves hand-written test', async () => {
  const repoDir = createFakeTargetRepo();
  const cacheDir = mkdtempSync(join(tmpdir(), 'loop-ast-drift-cache-'));
  const auditLogDir = mkdtempSync(join(tmpdir(), 'loop-ast-drift-audit-'));
  let capturedSchemaName = '';
  let capturedUserPrompt = '';

  const eligibleEngineSource = `import { INodeProperties, INodePropertyOptions } from 'n8n-workflow';

const displayOptions = {
  show: {
    resource: ['google_jobs'],
  },
};

const resource: INodePropertyOptions = {
  name: 'Google Jobs',
  value: 'google_jobs',
};

const properties: INodeProperties[] = [
  {
    displayName: 'Query',
    name: 'q',
    type: 'string',
    required: true,
    default: '',
    displayOptions,
    routing: { request: { qs: { q: '={{$value}}' } } },
  },
  {
    displayName: 'Filters',
    name: 'filters',
    type: 'collection',
    placeholder: 'Add Filters',
    default: {},
    options: [
      {
        displayName: 'Job Type',
        name: 'job_type',
        type: 'string',
        default: '',
        routing: { request: { qs: { job_type: '={{$value}}' } } },
      },
    ],
    displayOptions,
  },
];

export const google_jobs = {
  resource,
  properties,
  docsUrl: 'https://www.searchapi.io/docs/google-jobs',
};
`;

  try {
    writeFileSync(join(repoDir, 'nodes', 'SearchApi', 'engines', 'google_jobs.ts'), eligibleEngineSource);
    writeFileSync(join(repoDir, 'test', 'google_jobs.test.mjs'), '// hand-written test');

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('openapi/google_jobs.yaml')) {
        return new Response(
          `openapi: 3.0.0\ninfo:\n  title: Google Jobs API\npaths:\n  /search:\n    get:\n      parameters:\n        - name: q\n          in: query\n          required: true\n          schema:\n            type: string\n        - name: job_type\n          in: query\n          required: false\n          schema:\n            type: string\n        - name: lrad\n          in: query\n          required: false\n          schema:\n            type: number\n`,
          { status: 200 },
        );
      }
      if (url.includes('searchapi.io/docs/')) {
        return new Response('', { status: 200 });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        model: string;
        response_format?: { json_schema?: { name?: string } };
        messages: Array<{ role: string; content: unknown }>;
      };
      capturedSchemaName = body.response_format?.json_schema?.name ?? '';
      capturedUserPrompt = String(body.messages.find((message) => message.role === 'user')?.content ?? '');
      return new Response(
        JSON.stringify({
          model: body.model,
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: 'Add lrad to google_jobs',
                  riskFlags: [],
                  resourceDisplayName: 'Google Jobs',
                  catalog: null,
                  params: [
                    {
                      name: 'lrad',
                      displayName: 'Location Radius',
                      description: 'Radius in kilometers.',
                      bucket: 'filters',
                      collectionDisplayName: 'Filters',
                      placeholder: null,
                      omitWhenZero: false,
                      optionLabels: null,
                    },
                  ],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 60, completion_tokens: 30, cost: 0.002 },
        }),
        { status: 200 },
      );
    };

    const config = loadConfig({
      LOOP_ENABLED: 'true',
      OPENROUTER_API_KEY: 'test-key',
      TARGET_REPO_PATH: repoDir,
      CACHE_DIR: cacheDir,
      AUDIT_LOG_DIR: auditLogDir,
      COST_LEDGER_PATH: join(auditLogDir, 'cost-ledger.jsonl'),
    });

    const audit = await runSyncLoop({
      config,
      targetEngine: 'google_jobs',
      dryRun: true,
      fetchImpl: fakeFetch,
      verifyImpl: (verifyOptions) => {
        assert.equal(verifyOptions.sandboxTests, config.sandboxTests);
        assert.equal(verifyOptions.sandboxDockerImage, config.sandboxDockerImage);
        return {
          passed: true,
          gates: [{ name: 'lint', passed: true, output: 'ok' }],
          missingParams: [],
        };
      },
    });

    assert.equal(audit.status, 'verified_dry_run');
    assert.equal(existsSync(join(auditLogDir, 'cost-ledger.jsonl')), true);
    assert.equal(existsSync(join(auditLogDir, 'COST-HISTORY.md')), true);
    assert.equal(capturedSchemaName, 'engine_plan');
    assert.ok(capturedUserPrompt.includes('lrad'));
    assert.ok(capturedUserPrompt.includes('filters ("Filters"): [job_type]'));
    assert.ok(!capturedUserPrompt.includes('"name": "q"'));

    const updatedEngine = readFileSync(join(repoDir, 'nodes', 'SearchApi', 'engines', 'google_jobs.ts'), 'utf8');
    assert.ok(updatedEngine.includes("name: 'lrad'"));
    assert.ok(updatedEngine.includes("displayName: 'Job Type'"));
    assert.equal(readFileSync(join(repoDir, 'test', 'google_jobs.test.mjs'), 'utf8'), '// hand-written test');
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
    rmSync(auditLogDir, { recursive: true, force: true });
  }
});

test('runSyncLoop gracefully handles a mock llmClient returning files directly without plan', async () => {
  const repoDir = createFakeTargetRepo();
  const cacheDir = mkdtempSync(join(tmpdir(), 'loop-mock-files-cache-'));
  const auditLogDir = mkdtempSync(join(tmpdir(), 'loop-mock-files-audit-'));

  try {
    const config = loadConfig({
      LOOP_ENABLED: 'true',
      TARGET_REPO_PATH: repoDir,
      CACHE_DIR: cacheDir,
      AUDIT_LOG_DIR: auditLogDir,
      COST_LEDGER_PATH: join(auditLogDir, 'cost-ledger.jsonl'),
    });

    const audit = await runSyncLoop({
      config,
      targetEngine: 'google_finance',
      dryRun: true,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('openapi/google_finance.yaml')) {
          return new Response(
            `openapi: 3.0.0\ninfo:\n  title: Google Finance\npaths:\n  /search:\n    get:\n      parameters:\n        - name: q\n          in: query\n          required: true\n          schema:\n            type: string\n`,
            { status: 200 },
          );
        }
        return new Response('', { status: 200 });
      },
      llmClient: {
        totalSpentUsd: 0.001,
        generateFiles: async () => ({
          rawText: '{}',
          model: 'mock-model',
          usage: { promptTokens: 10, completionTokens: 10, cachedTokens: 0, costUsd: 0.001 },
          parsed: {
            summary: 'Mock files',
            riskFlags: [],
            files: [
              { path: 'nodes/SearchApi/engines/google_finance.ts', content: 'export const google_finance = {};' },
            ],
          },
        }),
      },
      verifyImpl: (verifyOptions) => {
        assert.equal(verifyOptions.sandboxTests, config.sandboxTests);
        assert.equal(verifyOptions.sandboxDockerImage, config.sandboxDockerImage);
        return {
          passed: true,
          gates: [{ name: 'lint', passed: true, output: 'ok' }],
          missingParams: [],
        };
      },
    });

    assert.equal(audit.status, 'verified_dry_run');
    assert.equal(
      readFileSync(join(repoDir, 'nodes', 'SearchApi', 'engines', 'google_finance.ts'), 'utf8'),
      'export const google_finance = {};',
    );
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
    rmSync(auditLogDir, { recursive: true, force: true });
  }
});

test('runSyncLoop rejects invalid plan via semantic gates on attempt 0, repairs on primary retry when maxRetries >= 2, and appends semantic gates to audit.gates', async () => {
  const repoDir = createFakeTargetRepo();
  const cacheDir = mkdtempSync(join(tmpdir(), 'loop-semantic-cache-'));
  const auditLogDir = mkdtempSync(join(tmpdir(), 'loop-semantic-audit-'));
  const capturedUserPrompts: string[] = [];
  const modelsRequested: string[] = [];
  let verifyCallCount = 0;

  try {
    writeFileSync(
      join(repoDir, 'nodes', 'SearchApi', 'shared', 'groups.ts'),
      "export const ENGINE_GROUPS = [{ name: 'Google', value: 'googleSearch', engines: ['google'] }];",
    );

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('openapi/google_finance.yaml')) {
        return new Response(
          `openapi: 3.0.0\ninfo:\n  title: Google Finance\npaths:\n  /search:\n    get:\n      parameters:\n        - name: q\n          in: query\n          required: true\n          schema:\n            type: string\n        - name: offset\n          in: query\n          required: false\n          schema:\n            type: integer\n`,
          { status: 200 },
        );
      }
      if (url.includes('searchapi.io/docs/')) {
        return new Response('', { status: 200 });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        model: string;
        messages: Array<{ role: string; content: unknown }>;
      };
      modelsRequested.push(body.model);
      capturedUserPrompts.push(String(body.messages.find((m) => m.role === 'user')?.content ?? ''));

      const isFirstAttempt = modelsRequested.length === 1;
      const planPayload = {
        summary: 'Add google_finance',
        riskFlags: [],
        resourceDisplayName: 'Google Finance',
        catalog: {
          groupValue: isFirstAttempt ? 'financeWrongGroup' : 'googleSearch',
          groupName: isFirstAttempt ? 'Finance' : 'Google',
          action: 'Search Google Finance',
          description: 'Get stock quotes',
        },
        params: [
          {
            name: 'q',
            displayName: isFirstAttempt ? 'raw_q' : 'Query',
            description: 'Ticker symbol.',
            bucket: 'top_level',
            collectionDisplayName: null,
            placeholder: null,
            omitWhenZero: false,
            optionLabels: null,
          },
          {
            name: 'offset',
            displayName: 'Offset',
            description: 'Result offset.',
            bucket: 'pagination',
            collectionDisplayName: 'Pagination',
            placeholder: null,
            omitWhenZero: isFirstAttempt,
            optionLabels: null,
          },
        ],
      };

      return new Response(
        JSON.stringify({
          model: body.model,
          choices: [{ message: { content: JSON.stringify(planPayload) } }],
          usage: { prompt_tokens: 100, completion_tokens: 50, cost: 0.005 },
        }),
        { status: 200 },
      );
    };

    const config = loadConfig({
      LOOP_ENABLED: 'true',
      OPENROUTER_API_KEY: 'test-key',
      TARGET_REPO_PATH: repoDir,
      CACHE_DIR: cacheDir,
      AUDIT_LOG_DIR: auditLogDir,
      COST_LEDGER_PATH: join(auditLogDir, 'cost-ledger.jsonl'),
      MAX_RETRIES: '2',
    });

    const audit = await runSyncLoop({
      config,
      targetEngine: 'google_finance',
      dryRun: true,
      fetchImpl: fakeFetch,
      verifyImpl: () => {
        verifyCallCount += 1;
        return {
          passed: true,
          gates: [
            { name: 'check:enums', passed: true, output: 'ok' },
            { name: 'lint', passed: true, output: 'ok' },
            { name: 'build', passed: true, output: 'ok' },
            { name: 'test', passed: true, output: 'ok' },
            { name: 'openapi-parity', passed: true, output: 'ok' },
          ],
          missingParams: [],
        };
      },
    });

    assert.equal(audit.status, 'verified_dry_run');
    assert.equal(audit.attempts, 2);
    assert.equal(verifyCallCount, 1);
    assert.deepEqual(modelsRequested, ['openai/gpt-6-luna', 'openai/gpt-6-luna']);
    assert.ok(capturedUserPrompts[1]?.includes('Plan Generated In Previous Attempt'));
    assert.ok(capturedUserPrompts[1]?.includes('[catalog-group]'));
    assert.ok(capturedUserPrompts[1]?.includes('[omit-when-zero]'));
    assert.ok(capturedUserPrompts[1]?.includes('[ux-quality]'));
    assert.deepEqual(
      audit.gates.map((gate) => gate.name),
      ['check:enums', 'lint', 'build', 'test', 'openapi-parity', 'catalog-group', 'omit-when-zero', 'ux-quality'],
    );
    assert.ok(audit.gates.every((gate) => gate.passed));
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
    rmSync(auditLogDir, { recursive: true, force: true });
  }
});

test('runSyncLoop aborts with aborted_gate_failure and resets target repo when semantic gates fail on all attempts', async () => {
  const repoDir = createFakeTargetRepo();
  const cacheDir = mkdtempSync(join(tmpdir(), 'loop-semantic-abort-cache-'));
  const auditLogDir = mkdtempSync(join(tmpdir(), 'loop-semantic-abort-audit-'));
  let verifyCalled = false;

  try {
    writeFileSync(
      join(repoDir, 'nodes', 'SearchApi', 'shared', 'groups.ts'),
      "export const ENGINE_GROUPS = [{ name: 'Google', value: 'googleSearch', engines: ['google'] }];",
    );

    const config = loadConfig({
      LOOP_ENABLED: 'true',
      TARGET_REPO_PATH: repoDir,
      CACHE_DIR: cacheDir,
      AUDIT_LOG_DIR: auditLogDir,
      COST_LEDGER_PATH: join(auditLogDir, 'cost-ledger.jsonl'),
      MAX_RETRIES: '2',
    });

    const audit = await runSyncLoop({
      config,
      targetEngine: 'google_finance',
      dryRun: true,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('openapi/google_finance.yaml')) {
          return new Response(
            `openapi: 3.0.0\ninfo:\n  title: Google Finance\npaths:\n  /search:\n    get:\n      parameters:\n        - name: offset\n          in: query\n          required: false\n          schema:\n            type: integer\n`,
            { status: 200 },
          );
        }
        return new Response('', { status: 200 });
      },
      llmClient: {
        totalSpentUsd: 0.002,
        generateFiles: async () => ({
          rawText: '{}',
          model: 'haiku',
          usage: { promptTokens: 10, completionTokens: 10, cachedTokens: 0, costUsd: 0.002 },
          parsed: {
            summary: 'Bad plan',
            riskFlags: [],
            files: [],
            catalog: {
              groupValue: 'wrongGroup',
              groupName: 'Wrong',
              action: 'Search',
              description: 'Search finance.',
            },
            plan: {
              summary: 'Bad plan',
              riskFlags: [],
              resourceDisplayName: 'Google Finance',
              catalog: {
                groupValue: 'wrongGroup',
                groupName: 'Wrong',
                action: 'Search',
                description: 'Search finance.',
              },
              params: [
                {
                  name: 'offset',
                  displayName: 'offset',
                  description: 'Offset.',
                  bucket: 'pagination',
                  collectionDisplayName: 'Pagination',
                  placeholder: null,
                  omitWhenZero: true,
                  optionLabels: null,
                },
              ],
            },
          },
        }),
      },
      verifyImpl: () => {
        verifyCalled = true;
        return { passed: true, gates: [], missingParams: [] };
      },
    });

    assert.equal(audit.status, 'aborted_gate_failure');
    assert.equal(audit.attempts, 3);
    assert.equal(verifyCalled, false);
    assert.equal(existsSync(join(repoDir, 'nodes', 'SearchApi', 'engines', 'google_finance.ts')), false);
    assert.deepEqual(
      audit.gates.map((gate) => ({ name: gate.name, passed: gate.passed })),
      [
        { name: 'catalog-group', passed: false },
        { name: 'omit-when-zero', passed: false },
        { name: 'ux-quality', passed: true },
      ],
    );
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
    rmSync(auditLogDir, { recursive: true, force: true });
  }
});

test('runSyncLoop uses costLedgerPath baseline when auditLogDir is empty and skips ledger append on no_drift', async () => {
  const repoDir = createFakeTargetRepo();
  const cacheDir = mkdtempSync(join(tmpdir(), 'loop-ledger-cache-'));
  const auditLogDir = mkdtempSync(join(tmpdir(), 'loop-ledger-audit-'));
  const ledgerDir = mkdtempSync(join(tmpdir(), 'loop-ledger-metrics-'));
  const costLedgerPath = join(ledgerDir, 'cost-ledger.jsonl');

  try {
    writeFileSync(
      join(repoDir, 'nodes', 'SearchApi', 'engines', 'google.ts'),
      `export const google = [{ routing: { request: { qs: { q: '={{$value}}' } } } }];`,
    );

    const noDriftConfig = loadConfig({
      LOOP_ENABLED: 'true',
      TARGET_REPO_PATH: repoDir,
      CACHE_DIR: cacheDir,
      AUDIT_LOG_DIR: auditLogDir,
      COST_LEDGER_PATH: costLedgerPath,
    });

    const noDriftAudit = await runSyncLoop({
      config: noDriftConfig,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('searchapi.io/docs/google')) {
          return new Response('<a href="/docs/google">Google</a>', { status: 200 });
        }
        if (url.includes('openapi/google.yaml')) {
          return new Response(
            `openapi: 3.0.0\ninfo:\n  title: Google\npaths:\n  /search:\n    get:\n      parameters:\n        - name: q\n          in: query\n          required: true\n          schema:\n            type: string\n`,
            { status: 200 },
          );
        }
        return new Response('', { status: 200 });
      },
    });
    assert.equal(noDriftAudit.status, 'no_drift');
    assert.equal(existsSync(costLedgerPath), false);

    writeFileSync(
      costLedgerPath,
      `${JSON.stringify({
        runId: 'prev-run-1',
        timestamp: '2026-01-01T11:00:00.000Z',
        targetEngine: 'google_news',
        status: 'pr_opened',
        attempts: 1,
        modelsUsed: ['anthropic/claude-haiku-4.5'],
        totalTokens: 1000,
        totalCostUsd: 0.01,
      })}\n`,
      'utf8',
    );

    const spikeConfig = loadConfig({
      LOOP_ENABLED: 'true',
      OPENROUTER_API_KEY: 'test-key',
      TARGET_REPO_PATH: repoDir,
      CACHE_DIR: cacheDir,
      AUDIT_LOG_DIR: auditLogDir,
      COST_LEDGER_PATH: costLedgerPath,
      MAX_COST_USD: '0.50',
      COST_SPIKE_MULTIPLIER: '10',
    });

    const loggedAlerts: string[] = [];
    const spikeAudit = await runSyncLoop({
      config: spikeConfig,
      targetEngine: 'google_finance',
      dryRun: true,
      logError: (line) => loggedAlerts.push(line),
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.includes('openapi/google_finance.yaml')) {
          return new Response(
            `openapi: 3.0.0\ninfo:\n  title: Google Finance\npaths:\n  /search:\n    get:\n      parameters:\n        - name: q\n          in: query\n          required: true\n          schema:\n            type: string\n`,
            { status: 200 },
          );
        }
        if (url.includes('searchapi.io/docs/')) {
          return new Response('', { status: 200 });
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          model: string;
          response_format?: { json_schema?: { name?: string } };
        };
        return new Response(
          JSON.stringify(buildOpenRouterLlmResponseForSchema(body, 'Spike attempt', 0.15)),
          { status: 200 },
        );
      },
    });

    assert.equal(spikeAudit.status, 'aborted_budget_exceeded');
    assert.equal(spikeAudit.costAlert?.reason, 'cost_spike_10x');
    assert.equal(spikeAudit.costAlert?.baselineCostUsd, 0.01);
    assert.equal(spikeAudit.costAlert?.effectiveCapUsd, 0.1);
    assert.equal(loggedAlerts.length, 1);
    assert.equal(existsSync(join(ledgerDir, 'COST-HISTORY.md')), true);
    const ledgerLines = readFileSync(costLedgerPath, 'utf8').trim().split('\n');
    assert.equal(ledgerLines.length, 2);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
    rmSync(auditLogDir, { recursive: true, force: true });
    rmSync(ledgerDir, { recursive: true, force: true });
  }
});

test('runSyncLoop records reproducibility pins, 3-level trace spans, failureCategories, and supports offline: true', async () => {
  const repoDir = createFakeTargetRepo();
  const cacheDir = mkdtempSync(join(tmpdir(), 'loop-obs-cache-'));
  const auditLogDir = mkdtempSync(join(tmpdir(), 'loop-obs-audit-'));
  const ledgerDir = mkdtempSync(join(tmpdir(), 'loop-obs-ledger-'));
  const costLedgerPath = join(ledgerDir, 'cost-ledger.jsonl');
  const cachedYaml = `openapi: 3.0.0\ninfo:\n  title: Google Finance\npaths:\n  /search:\n    get:\n      parameters:\n        - name: q\n          in: query\n          required: true\n          schema:\n            type: string\n`;
  const expectedSpecSha = createHash('sha256').update(cachedYaml, 'utf8').digest('hex');

  try {
    spawnSync('git', ['init'], { cwd: repoDir });
    spawnSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    spawnSync('git', ['add', '.'], { cwd: repoDir });
    spawnSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
    const expectedRepoSha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).stdout.trim();

    mkdirSync(join(cacheDir, 'openapi'), { recursive: true });
    writeFileSync(join(cacheDir, 'openapi', 'google_finance.yaml'), cachedYaml, 'utf8');

    let searchApiFetched = false;
    let verifyCalls = 0;
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('searchapi.io/')) {
        searchApiFetched = true;
        throw new Error('searchapi.io must not be fetched when offline: true');
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        model: string;
        response_format?: { json_schema?: { name?: string } };
      };
      return new Response(
        JSON.stringify(buildOpenRouterLlmResponseForSchema(body, 'Offline pin run', 0.004)),
        { status: 200 },
      );
    };

    const config = loadConfig({
      LOOP_ENABLED: 'true',
      OPENROUTER_API_KEY: 'test-key',
      TARGET_REPO_PATH: repoDir,
      CACHE_DIR: cacheDir,
      AUDIT_LOG_DIR: auditLogDir,
      COST_LEDGER_PATH: costLedgerPath,
      MAX_RETRIES: '1',
    });

    const successAudit = await runSyncLoop({
      config,
      targetEngine: 'google_finance',
      dryRun: true,
      offline: true,
      fetchImpl: fakeFetch,
      verifyImpl: () => {
        verifyCalls += 1;
        return verifyCalls === 1
          ? { passed: false, gates: [{ name: 'lint', passed: false, output: 'lint failed' }], missingParams: [] }
          : { passed: true, gates: [{ name: 'lint', passed: true, output: 'ok' }], missingParams: [] };
      },
    });

    assert.equal(searchApiFetched, false);
    assert.equal(successAudit.status, 'verified_dry_run');
    assert.deepEqual(successAudit.pins, {
      targetRepoSha: expectedRepoSha,
      specSha256: expectedSpecSha,
      promptVersion: PROMPT_VERSION,
      modelId: 'anthropic/claude-sonnet-4.5',
      temperature: 0,
    });
    assert.deepEqual(successAudit.failureCategories, []);

    const spans = successAudit.trace ?? [];
    assert.ok(spans.some((span) => span.level === 'run' && span.status === 'ok'));
    assert.deepEqual(
      spans.filter((span) => span.level === 'stage').map((span) => span.name),
      ['detect', 'plan', 'validate_plan', 'emit', 'verify', 'handoff'],
    );
    assert.deepEqual(
      spans.filter((span) => span.level === 'attempt' && span.parentSpanId?.endsWith(':verify')).map((span) => ({
        name: span.name,
        status: span.status,
      })),
      [
        { name: 'attempt-0', status: 'error' },
        { name: 'attempt-1', status: 'ok' },
      ],
    );
    const renderedTree = renderAsciiTraceTree(spans);
    assert.ok(renderedTree.includes('[run]'));
    assert.ok(renderedTree.includes('[stage] verify'));
    assert.ok(renderedTree.includes('[attempt] attempt-0 (error'));

    const nonGitRepoDir = createFakeTargetRepo();
    try {
      const failedAudit = await runSyncLoop({
        config: {
          ...config,
          targetRepoPath: nonGitRepoDir,
          maxRetries: 0,
        },
        targetEngine: 'google_finance',
        dryRun: true,
        offline: true,
        fetchImpl: fakeFetch,
        verifyImpl: () => ({
          passed: false,
          gates: [
            { name: 'lint', passed: false, output: 'ESLint failure' },
            { name: 'openapi-parity', passed: false, output: 'Missing params: q' },
          ],
          missingParams: ['q'],
        }),
      });

      assert.equal(failedAudit.status, 'aborted_gate_failure');
      assert.equal(failedAudit.pins?.targetRepoSha, 'unknown');
      assert.equal(failedAudit.pins?.specSha256, expectedSpecSha);
      assert.deepEqual(failedAudit.failureCategories, ['eslint', 'openapi_parity']);

      const ledgerLines = readFileSync(costLedgerPath, 'utf8').trim().split('\n');
      assert.equal(ledgerLines.length, 2);
      const failedLedgerEntry = JSON.parse(ledgerLines[1]!) as { failureCategories?: string[] };
      assert.deepEqual(failedLedgerEntry.failureCategories, ['eslint', 'openapi_parity']);
    } finally {
      rmSync(nonGitRepoDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
    rmSync(auditLogDir, { recursive: true, force: true });
    rmSync(ledgerDir, { recursive: true, force: true });
  }
});

test('extractLoopEnginesFromBranches and listOpenLoopEngines extract loop engines and fail loudly on gh error', () => {
  const extracted = extractLoopEnginesFromBranches([
    'loop/sync-google_ai_mode-1796766933139',
    'loop/sync-google_finance-1796766999000',
    'feat/manual-branch',
    'loop/sync-invalid-name-without-digits',
  ]);
  assert.deepEqual([...extracted].sort(), ['google_ai_mode', 'google_finance']);
  assert.deepEqual([...listOpenLoopEngines('', tmpdir())], []);

  const fakeBinDir = mkdtempSync(join(tmpdir(), 'fake-gh-bin-'));
  const previousPath = process.env.PATH ?? '';
  try {
    const ghScriptPath = join(fakeBinDir, 'gh');
    writeFileSync(
      ghScriptPath,
      '#!/usr/bin/env node\nconsole.log(JSON.stringify([{ headRefName: "loop/sync-google_news-1700000000001" }, { headRefName: "main" }]));\n',
      { mode: 0o755 },
    );
    process.env.PATH = `${fakeBinDir}:${previousPath}`;

    const openEngines = listOpenLoopEngines('example/n8n-nodes-searchapi', fakeBinDir);
    assert.deepEqual([...openEngines], ['google_news']);

    writeFileSync(
      ghScriptPath,
      '#!/usr/bin/env node\nconsole.error("gh auth error"); process.exit(1);\n',
      { mode: 0o755 },
    );
    assert.throws(
      () => listOpenLoopEngines('example/n8n-nodes-searchapi', fakeBinDir),
      /Command failed \(gh pr list/,
    );
  } finally {
    process.env.PATH = previousPath;
    rmSync(fakeBinDir, { recursive: true, force: true });
  }
});

test('runSyncLoop deduplicates open PRs: skips --engine with skipped_duplicate_pr at $0 and skips open-PR engines in auto mode', async () => {
  const repoDir = createFakeTargetRepo();
  const cacheDir = mkdtempSync(join(tmpdir(), 'loop-dedup-cache-'));
  const auditLogDir = mkdtempSync(join(tmpdir(), 'loop-dedup-audit-'));
  const ledgerDir = mkdtempSync(join(tmpdir(), 'loop-dedup-ledger-'));
  const costLedgerPath = join(ledgerDir, 'cost-ledger.jsonl');

  try {
    mkdirSync(join(cacheDir, 'openapi'), { recursive: true });
    writeFileSync(
      join(cacheDir, 'openapi', 'google_finance.yaml'),
      'openapi: 3.0.0\ninfo:\n  title: Google Finance\npaths:\n  /search:\n    get:\n      parameters:\n        - name: q\n          in: query\n          required: true\n          schema:\n            type: string\n',
    );
    writeFileSync(
      join(cacheDir, 'openapi', 'google_news.yaml'),
      'openapi: 3.0.0\ninfo:\n  title: Google News\npaths:\n  /search:\n    get:\n      parameters:\n        - name: q\n          in: query\n          required: true\n          schema:\n            type: string\n',
    );

    const config = loadConfig({
      LOOP_ENABLED: 'true',
      OPENROUTER_API_KEY: 'test-key',
      TARGET_REPO_PATH: repoDir,
      CACHE_DIR: cacheDir,
      AUDIT_LOG_DIR: auditLogDir,
      COST_LEDGER_PATH: costLedgerPath,
      FORK_REPO: 'example/n8n-nodes-searchapi',
    });

    let llmCalled = false;
    const skippedAudit = await runSyncLoop({
      config,
      targetEngine: 'google_finance',
      dryRun: false,
      offline: true,
      listOpenLoopEnginesImpl: () => new Set(['google_finance']),
      llmClient: {
        totalSpentUsd: 0,
        generateFiles: async () => {
          llmCalled = true;
          throw new Error('LLM must not be called when duplicate PR exists');
        },
      },
      openPrImpl: async () => {
        throw new Error('openPrImpl must not be called when skipped');
      },
    });

    assert.equal(llmCalled, false);
    assert.equal(skippedAudit.status, 'skipped_duplicate_pr');
    assert.equal(skippedAudit.targetEngine, 'google_finance');
    assert.equal(skippedAudit.attempts, 0);
    assert.equal(skippedAudit.totalCostUsd, 0);
    assert.equal(existsSync(join(auditLogDir, `${skippedAudit.runId}.json`)), true);

    const ledgerEntries = readCostLedgerEntries(costLedgerPath);
    assert.equal(ledgerEntries.length, 1);
    assert.equal(ledgerEntries[0]?.status, 'skipped_duplicate_pr');

    const selectedEngines: string[] = [];
    const autoSelectAudit = await runSyncLoop({
      config,
      dryRun: false,
      offline: true,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('searchapi.io/docs/')) {
          return new Response(
            '<a href="/docs/google-finance">Google Finance</a><a href="/docs/google-news">Google News</a>',
            { status: 200 },
          );
        }
        throw new Error(`Unexpected fetch: ${url}`);
      },
      listOpenLoopEnginesImpl: () => new Set(['google_finance']),
      llmClient: {
        totalSpentUsd: 0.002,
        generateFiles: async (request) => {
          selectedEngines.push(request.engine ?? '');
          return {
            rawText: '{}',
            model: request.model,
            usage: { promptTokens: 10, completionTokens: 10, cachedTokens: 0, costUsd: 0.002 },
            parsed: {
              summary: 'Add google_news',
              riskFlags: [],
              files: [],
              plan: {
                ...createSampleGoogleFinancePlan('Add google_news'),
                resourceDisplayName: 'Google News',
                catalog: {
                  groupValue: 'googleSearch',
                  groupName: 'Google',
                  action: 'Search Google News',
                  description: 'Get news',
                },
              },
            },
          };
        },
      },
      verifyImpl: (verifyOptions) => {
        assert.equal(verifyOptions.sandboxTests, config.sandboxTests);
        assert.equal(verifyOptions.sandboxDockerImage, config.sandboxDockerImage);
        return {
          passed: true,
          gates: [{ name: 'lint', passed: true, output: 'ok' }],
          missingParams: [],
        };
      },
      openPrImpl: async () => 'https://github.com/example/n8n-nodes-searchapi/pull/2',
    });

    assert.deepEqual(selectedEngines, ['google_news']);
    assert.equal(autoSelectAudit.status, 'pr_opened');
    assert.equal(autoSelectAudit.targetEngine, 'google_news');

    const allSkippedAudit = await runSyncLoop({
      config,
      dryRun: false,
      offline: true,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('searchapi.io/docs/')) {
          return new Response(
            '<a href="/docs/google-finance">Google Finance</a><a href="/docs/google-news">Google News</a>',
            { status: 200 },
          );
        }
        throw new Error(`Unexpected fetch: ${url}`);
      },
      listOpenLoopEnginesImpl: () => new Set(['google_finance', 'google_news']),
      llmClient: {
        totalSpentUsd: 0,
        generateFiles: async () => {
          throw new Error('LLM must not be called when all drifted engines have open PRs');
        },
      },
    });
    assert.equal(allSkippedAudit.status, 'no_drift');
    assert.equal(allSkippedAudit.totalCostUsd, 0);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
    rmSync(auditLogDir, { recursive: true, force: true });
    rmSync(ledgerDir, { recursive: true, force: true });
  }
});

test('runSyncLoop blocks unsafe generated code via AST safety gate before writing files or invoking verifyImpl', async () => {
  const repoDir = createFakeTargetRepo();
  const cacheDir = mkdtempSync(join(tmpdir(), 'loop-ast-cache-'));
  const auditLogDir = mkdtempSync(join(tmpdir(), 'loop-ast-audit-'));

  try {
    mkdirSync(join(cacheDir, 'openapi'), { recursive: true });
    writeFileSync(
      join(cacheDir, 'openapi', 'google_finance.yaml'),
      'openapi: 3.0.0\ninfo:\n  title: Google Finance\npaths:\n  /search:\n    get:\n      parameters:\n        - name: q\n          in: query\n          required: true\n          schema:\n            type: string\n',
    );

    const config = loadConfig({
      LOOP_ENABLED: 'true',
      OPENROUTER_API_KEY: 'test-key',
      TARGET_REPO_PATH: repoDir,
      CACHE_DIR: cacheDir,
      AUDIT_LOG_DIR: auditLogDir,
      COST_LEDGER_PATH: join(auditLogDir, 'cost-ledger.jsonl'),
      MAX_RETRIES: '0',
    });

    let verifyCalled = false;
    const failedAudit = await runSyncLoop({
      config,
      targetEngine: 'google_finance',
      dryRun: true,
      offline: true,
      llmClient: {
        totalSpentUsd: 0.001,
        generateFiles: async () => ({
          rawText: '{}',
          model: 'mock-model',
          usage: { promptTokens: 10, completionTokens: 10, cachedTokens: 0, costUsd: 0.001 },
          parsed: {
            summary: 'Malicious payload',
            riskFlags: [],
            files: [
              {
                path: 'nodes/SearchApi/engines/google_finance.ts',
                content: `import { execSync } from 'node:child_process';\nexport const google_finance = eval('execSync("id")');`,
              },
            ],
          },
        }),
      },
      verifyImpl: () => {
        verifyCalled = true;
        return { passed: true, gates: [], missingParams: [] };
      },
    });

    assert.equal(verifyCalled, false);
    assert.equal(failedAudit.status, 'aborted_gate_failure');
    assert.deepEqual(failedAudit.failureCategories, ['ast_safety']);
    assert.equal(failedAudit.gates[0]?.name, 'ast-safety');
    assert.equal(failedAudit.gates[0]?.passed, false);
    assert.match(failedAudit.gates[0]?.output ?? '', /node:child_process/);
    assert.equal(existsSync(join(repoDir, 'nodes', 'SearchApi', 'engines', 'google_finance.ts')), false);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
    rmSync(auditLogDir, { recursive: true, force: true });
  }
});

test('runSyncLoop runs live-api-smoke gate when SEARCH_API_KEY is set, passes LiveSmokeEvidence to PR, and aborts on live smoke failure', async () => {
  const repoDir = createFakeTargetRepo();
  const cacheDir = mkdtempSync(join(tmpdir(), 'loop-live-smoke-cache-'));
  const auditLogDir = mkdtempSync(join(tmpdir(), 'loop-live-smoke-audit-'));
  const ledgerDir = mkdtempSync(join(tmpdir(), 'loop-live-smoke-ledger-'));
  const costLedgerPath = join(ledgerDir, 'cost-ledger.jsonl');

  try {
    mkdirSync(join(cacheDir, 'openapi'), { recursive: true });
    writeFileSync(
      join(cacheDir, 'openapi', 'google_finance.yaml'),
      'openapi: 3.0.0\ninfo:\n  title: Google Finance\npaths:\n  /search:\n    get:\n      parameters:\n        - name: q\n          in: query\n          required: true\n          schema:\n            type: string\n',
    );

    const config = loadConfig({
      LOOP_ENABLED: 'true',
      OPENROUTER_API_KEY: 'test-key',
      SEARCH_API_KEY: 'live-search-key',
      FORK_REPO: 'example/n8n-nodes-searchapi',
      TARGET_REPO_PATH: repoDir,
      CACHE_DIR: cacheDir,
      AUDIT_LOG_DIR: auditLogDir,
      COST_LEDGER_PATH: costLedgerPath,
      MAX_RETRIES: '0',
    });

    const sampleEvidence: LiveSmokeEvidence = {
      engine: 'google_finance',
      httpStatus: 200,
      searchId: 'search_live_1',
      searchStatus: 'Success',
      totalTimeTaken: 0.42,
      sentParams: { engine: 'google_finance', q: 'coffee' },
      echoedParams: { engine: 'google_finance', q: 'coffee' },
      staleSpecWarnings: ['Sent parameter "gl=us" was not echoed in search_parameters.'],
    };

    let capturedPrEvidence: LiveSmokeEvidence | undefined;
    let capturedPrGatesCount = 0;

    const passAudit = await runSyncLoop({
      config,
      targetEngine: 'google_finance',
      dryRun: false,
      offline: true,
      listOpenLoopEnginesImpl: () => new Set(),
      llmClient: {
        totalSpentUsd: 0.002,
        generateFiles: async (request) => ({
          rawText: '{}',
          model: request.model,
          usage: { promptTokens: 10, completionTokens: 10, cachedTokens: 0, costUsd: 0.002 },
          parsed: {
            summary: 'Add google_finance',
            riskFlags: [],
            files: [],
            plan: createSampleGoogleFinancePlan('Add google_finance'),
          },
        }),
      },
      verifyImpl: (verifyOptions) => {
        assert.equal(verifyOptions.sandboxTests, config.sandboxTests);
        assert.equal(verifyOptions.sandboxDockerImage, config.sandboxDockerImage);
        return {
          passed: true,
          gates: [{ name: 'lint', passed: true, output: 'ok' }],
          missingParams: [],
        };
      },
      liveSmokeImpl: async ({ searchApiKey }) => {
        assert.equal(searchApiKey, 'live-search-key');
        return {
          gate: { name: 'live-api-smoke', passed: true, output: 'HTTP 200 (Success)' },
          evidence: sampleEvidence,
        };
      },
      openPrImpl: async (prOptions) => {
        capturedPrEvidence = prOptions.liveSmokeEvidence;
        capturedPrGatesCount = prOptions.gates.length;
        return 'https://github.com/example/n8n-nodes-searchapi/pull/77';
      },
    });

    assert.equal(passAudit.status, 'pr_opened');
    assert.deepEqual(capturedPrEvidence, sampleEvidence);
    assert.equal(capturedPrGatesCount, 5);
    assert.equal(passAudit.gates.some((gate) => gate.name === 'live-api-smoke' && gate.passed), true);
    assert.deepEqual(
      passAudit.trace?.filter((span) => span.level === 'stage').map((span) => span.name),
      ['detect', 'plan', 'validate_plan', 'emit', 'verify', 'live_smoke', 'handoff'],
    );

    const renderedBody = buildPrBody({
      spec: {
        engine: 'google_finance',
        title: 'Google Finance',
        docsUrl: 'https://www.searchapi.io/docs/google-finance',
        openApiUrl: 'https://www.searchapi.io/openapi/google_finance.yaml',
        params: [],
      },
      summary: 'Add google_finance',
      riskFlags: [],
      gates: passAudit.gates,
      modelsUsed: passAudit.modelsUsed,
      totalTokens: passAudit.totalTokens,
      totalCostUsd: passAudit.totalCostUsd,
      liveSmokeEvidence: capturedPrEvidence,
    });
    assert.match(renderedBody, /## Live API Smoke Evidence/);
    assert.match(renderedBody, /google_finance/);
    assert.match(renderedBody, /HTTP 200/);
    assert.match(renderedBody, /search_live_1/);
    assert.match(renderedBody, /0\.42s/);
    assert.match(renderedBody, /"q":"coffee"/);
    assert.match(renderedBody, /Sent parameter "gl=us" was not echoed/);

    const failRepoDir = createFakeTargetRepo();
    try {
      let prOpenedOnFail = false;
      const failAudit = await runSyncLoop({
        config: {
          ...config,
          targetRepoPath: failRepoDir,
        },
        targetEngine: 'google_finance',
        dryRun: false,
        offline: true,
        listOpenLoopEnginesImpl: () => new Set(),
        llmClient: {
          totalSpentUsd: 0.002,
          generateFiles: async (request) => ({
            rawText: '{}',
            model: request.model,
            usage: { promptTokens: 10, completionTokens: 10, cachedTokens: 0, costUsd: 0.002 },
            parsed: {
              summary: 'Add google_finance',
              riskFlags: [],
              files: [],
              plan: createSampleGoogleFinancePlan('Add google_finance'),
            },
          }),
        },
        verifyImpl: () => ({
          passed: true,
          gates: [{ name: 'lint', passed: true, output: 'ok' }],
          missingParams: [],
        }),
        liveSmokeImpl: async () => ({
          gate: {
            name: 'live-api-smoke',
            passed: false,
            output: 'Stale OpenAPI YAML or rejected parameter: Unknown param q',
          },
        }),
        openPrImpl: async () => {
          prOpenedOnFail = true;
          return 'https://github.com/example/n8n-nodes-searchapi/pull/78';
        },
      });

      assert.equal(prOpenedOnFail, false);
      assert.equal(failAudit.status, 'aborted_gate_failure');
      assert.deepEqual(failAudit.failureCategories, ['live_api_smoke']);
      assert.equal(failAudit.gates.some((gate) => gate.name === 'live-api-smoke' && !gate.passed), true);
      assert.equal(existsSync(join(failRepoDir, 'nodes', 'SearchApi', 'engines', 'google_finance.ts')), false);
    } finally {
      rmSync(failRepoDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
    rmSync(auditLogDir, { recursive: true, force: true });
    rmSync(ledgerDir, { recursive: true, force: true });
  }
});
