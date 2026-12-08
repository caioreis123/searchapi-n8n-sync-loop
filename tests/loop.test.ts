import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { runSyncLoop } from '../src/runner/loop.js';
import { OpenRouterClient } from '../src/llm/openrouter.js';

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
