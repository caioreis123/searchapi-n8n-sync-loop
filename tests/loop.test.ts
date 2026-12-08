import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { runSyncLoop } from '../src/runner/loop.js';
import { OpenRouterClient } from '../src/llm/openrouter.js';
import { extractOwnerRepoFromRemoteUrl, openDraftPr } from '../src/handoff/pr.js';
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

test('runSyncLoop aborts immediately when LOOP_ENABLED is false', async () => {
  const config = loadConfig({ LOOP_ENABLED: 'false' });
  await assert.rejects(() => runSyncLoop({ config }), /LOOP_ENABLED/);
});

test('runSyncLoop escalates model on gate failure and aborts after maxRetries without opening PR', async () => {
  const repoDir = createFakeTargetRepo();
  const cacheDir = mkdtempSync(join(tmpdir(), 'loop-cache-'));
  const auditLogDir = mkdtempSync(join(tmpdir(), 'loop-audit-'));
  const modelsRequested: string[] = [];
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
      const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
      modelsRequested.push(body.model);
      return new Response(
        JSON.stringify({
          model: body.model,
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: 'Add google_finance',
                  riskFlags: [],
                  files: [
                    { path: 'nodes/SearchApi/engines/google_finance.ts', content: 'export const google_finance = {};' },
                  ],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 50, cost: 0.01 },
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
      'anthropic/claude-haiku-4.5',
      'anthropic/claude-sonnet-4.5',
      'anthropic/claude-sonnet-4.5',
    ]);
    assert.equal(prOpened, false);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
    rmSync(auditLogDir, { recursive: true, force: true });
  }
});

test('runSyncLoop repairs on retry and opens Draft PR when verification passes', async () => {
  const repoDir = createFakeTargetRepo();
  const cacheDir = mkdtempSync(join(tmpdir(), 'loop-cache-'));
  const auditLogDir = mkdtempSync(join(tmpdir(), 'loop-audit-'));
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
      const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
      return new Response(
        JSON.stringify({
          model: body.model,
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: 'Add google_finance',
                  riskFlags: [],
                  files: [
                    { path: 'nodes/SearchApi/engines/google_finance.ts', content: 'export const google_finance = {};' },
                  ],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 50, cost: 0.01 },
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
      FORK_REPO: 'example/n8n-nodes-searchapi',
      MAX_RETRIES: '2',
    });

    const dryRunAudit = await runSyncLoop({
      config,
      targetEngine: 'google_finance',
      dryRun: true,
      fetchImpl: fakeFetch,
      verifyImpl: () => ({
        passed: true,
        gates: [{ name: 'lint', passed: true, output: 'ok' }],
        missingParams: [],
      }),
      openPrImpl: async () => {
        throw new Error('openPrImpl must not run during dryRun');
      },
    });
    assert.equal(dryRunAudit.status, 'verified_dry_run');
    assert.equal(dryRunAudit.attempts, 1);

    const prAudit = await runSyncLoop({
      config,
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
    });

    assert.equal(prAudit.status, 'pr_opened');
    assert.equal(prAudit.attempts, 2);
    assert.deepEqual(prAudit.modelsUsed, ['anthropic/claude-haiku-4.5', 'anthropic/claude-sonnet-4.5']);
    assert.equal(prAudit.prUrl, 'https://github.com/example/n8n-nodes-searchapi/pull/42');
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
      const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
      return new Response(
        JSON.stringify({
          model: body.model,
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: 'Attempt 1',
                  riskFlags: [],
                  files: [
                    { path: 'nodes/SearchApi/engines/google_finance.ts', content: 'export const broken = true;' },
                    { path: 'nodes/SearchApi/engines/index.ts', content: 'export const mutated = true;' },
                    { path: 'test/google_finance.test.mjs', content: '// orphan test' },
                  ],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 50, cost: 0.01 },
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
    assert.deepEqual(audit.modelsUsed, ['anthropic/claude-haiku-4.5']);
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
      const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
      return new Response(
        JSON.stringify({
          model: body.model,
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: 'Attempt 1',
                  riskFlags: [],
                  files: [
                    { path: 'nodes/SearchApi/engines/google_finance.ts', content: 'export const spiked = true;' },
                    { path: 'nodes/SearchApi/engines/index.ts', content: 'export const mutated = true;' },
                  ],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 1000, completion_tokens: 500, cost: 0.2 },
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
      const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
      const files =
        llmCallCount === 1
          ? [
              { path: 'nodes/SearchApi/engines/google_finance.ts', content: 'export const v1 = 1;' },
              { path: 'test/google_finance.test.mjs', content: '// broken orphan test' },
            ]
          : [{ path: 'nodes/SearchApi/engines/google_finance.ts', content: 'export const v2 = 2;' }];
      return new Response(
        JSON.stringify({
          model: body.model,
          choices: [{ message: { content: JSON.stringify({ summary: 'sync', riskFlags: [], files }) } }],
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
      MAX_RETRIES: '1',
    });

    let testFileExistedOnSecondVerify = true;
    const audit = await runSyncLoop({
      config,
      targetEngine: 'google_finance',
      dryRun: true,
      fetchImpl: fakeFetch,
      verifyImpl: () => {
        if (llmCallCount === 2) {
          testFileExistedOnSecondVerify = existsSync(join(repoDir, 'test', 'google_finance.test.mjs'));
        }
        return {
          passed: false,
          gates: [{ name: 'lint', passed: false, output: 'still failing' }],
          missingParams: ['q'],
        };
      },
    });

    assert.equal(testFileExistedOnSecondVerify, false);
    assert.equal(audit.status, 'aborted_gate_failure');
    assert.equal(existsSync(join(repoDir, 'nodes', 'SearchApi', 'engines', 'google_finance.ts')), false);
    assert.equal(existsSync(join(repoDir, 'test', 'google_finance.test.mjs')), false);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
    rmSync(auditLogDir, { recursive: true, force: true });
  }
});

test('runSyncLoop passes sharedContextPrompt on initial attempt and repair retries', async () => {
  const repoDir = createFakeTargetRepo();
  const cacheDir = mkdtempSync(join(tmpdir(), 'loop-prefix-cache-'));
  const auditLogDir = mkdtempSync(join(tmpdir(), 'loop-prefix-audit-'));
  const capturedSystemBlocks: Array<unknown> = [];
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
        messages: Array<{ role: string; content: unknown }>;
      };
      capturedSystemBlocks.push(body.messages.find((message) => message.role === 'system')?.content);
      return new Response(
        JSON.stringify({
          model: body.model,
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: 'Add google_finance',
                  riskFlags: [],
                  files: [
                    { path: 'nodes/SearchApi/engines/google_finance.ts', content: 'export const google_finance = {};' },
                  ],
                }),
              },
            },
          ],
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
      MAX_RETRIES: '1',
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
    assert.ok(blocks[1]?.text.includes('test/bing-pagination.test.mjs'));
    assert.deepEqual(blocks[1]?.cache_control, { type: 'ephemeral' });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
    rmSync(auditLogDir, { recursive: true, force: true });
  }
});

test('runSyncLoop includes current engine and test files and excludes self from siblings on parameterDrift', async () => {
  const repoDir = createFakeTargetRepo();
  const cacheDir = mkdtempSync(join(tmpdir(), 'loop-drift-cache-'));
  const auditLogDir = mkdtempSync(join(tmpdir(), 'loop-drift-audit-'));
  let capturedUserPrompt = '';

  try {
    writeFileSync(
      join(repoDir, 'nodes', 'SearchApi', 'engines', 'google_jobs.ts'),
      `export const google_jobs = [{ routing: { request: { qs: { q: '={{$value}}' } } } }];`,
    );
    writeFileSync(
      join(repoDir, 'nodes', 'SearchApi', 'engines', 'google_news.ts'),
      `export const google_news = [{ routing: { request: { qs: { q: '={{$value}}' } } } }];`,
    );
    writeFileSync(join(repoDir, 'test', 'google_jobs.test.mjs'), '// existing google_jobs test');

    const fakeFetch: typeof fetch = async (input, init) => {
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
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        model: string;
        messages: Array<{ role: string; content: unknown }>;
      };
      capturedUserPrompt = String(body.messages.find((message) => message.role === 'user')?.content ?? '');
      return new Response(
        JSON.stringify({
          model: body.model,
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: 'Update google_jobs',
                  riskFlags: [],
                  files: [
                    { path: 'nodes/SearchApi/engines/google_jobs.ts', content: 'export const updated = true;' },
                  ],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 30, cost: 0.005 },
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
    });

    const audit = await runSyncLoop({
      config,
      targetEngine: 'google_jobs',
      dryRun: true,
      fetchImpl: fakeFetch,
      verifyImpl: () => ({
        passed: true,
        gates: [{ name: 'lint', passed: true, output: 'ok' }],
        missingParams: [],
      }),
    });

    assert.equal(audit.status, 'verified_dry_run');
    assert.ok(capturedUserPrompt.includes('### Current file to update: nodes/SearchApi/engines/google_jobs.ts'));
    assert.ok(capturedUserPrompt.includes('### Current file to update: test/google_jobs.test.mjs'));
    assert.ok(capturedUserPrompt.includes('### Reference file: nodes/SearchApi/engines/google_news.ts'));
    assert.ok(!capturedUserPrompt.includes('### Reference file: nodes/SearchApi/engines/google_jobs.ts'));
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
    const fakeFetch: typeof fetch = async (input) => {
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
      return new Response(
        JSON.stringify({
          model: 'anthropic/claude-haiku-4.5',
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: 'Add google_finance',
                  riskFlags: [],
                  catalog: {
                    groupValue: 'googleSearch',
                    groupName: 'Google',
                    action: 'Search Google Finance',
                    description: 'Get stock quotes',
                  },
                  engineFile: 'export const google_finance = {};',
                  testFile: '// test google_finance',
                }),
              },
            },
          ],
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
      FORK_REPO: 'example/n8n-nodes-searchapi',
    });

    const audit = await runSyncLoop({
      config,
      targetEngine: 'google_finance',
      dryRun: false,
      fetchImpl: fakeFetch,
      verifyImpl: () => ({
        passed: true,
        gates: [{ name: 'lint', passed: true, output: 'ok' }],
        missingParams: [],
      }),
      openPrImpl: async (opts) => {
        prWrittenFiles = opts.writtenFiles;
        return 'https://github.com/example/n8n-nodes-searchapi/pull/77';
      },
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
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
    rmSync(auditLogDir, { recursive: true, force: true });
  }
});
