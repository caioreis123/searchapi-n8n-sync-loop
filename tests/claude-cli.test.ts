import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeCliClient, normalizeClaudeModel, type ClaudeCliExecFn } from '../src/llm/claude-cli.js';
import { ENGINE_PLAN_SCHEMA } from '../src/generator/plan-schema.js';
import { ENGINE_SYNC_PATCH_SCHEMA } from '../src/llm/schema.js';
import { loadConfig } from '../src/config.js';
import { runSyncLoop } from '../src/runner/loop.js';

const TEST_MAX_COST_USD = 0.5;
const SAMPLE_INPUT_TOKENS = 500;
const SAMPLE_CACHE_CREATION_TOKENS = 300;
const SAMPLE_CACHE_READ_TOKENS = 400;
const SAMPLE_OUTPUT_TOKENS = 250;
const SAMPLE_COST_USD = 0.0234;

test('normalizeClaudeModel maps OpenRouter Claude slugs and passes through Claude aliases and IDs', () => {
  assert.equal(normalizeClaudeModel('anthropic/claude-haiku-4.5'), 'haiku');
  assert.equal(normalizeClaudeModel('anthropic/claude-sonnet-4.5'), 'sonnet');
  assert.equal(normalizeClaudeModel('anthropic/claude-opus-4.5'), 'opus');
  assert.equal(normalizeClaudeModel('haiku'), 'haiku');
  assert.equal(normalizeClaudeModel('sonnet'), 'sonnet');
  assert.equal(normalizeClaudeModel('opus'), 'opus');
  assert.equal(normalizeClaudeModel('claude-sonnet-4-5-20250929'), 'claude-sonnet-4-5-20250929');
  assert.equal(normalizeClaudeModel('anthropic/claude-3-7-sonnet'), 'claude-3-7-sonnet');
  assert.throws(() => normalizeClaudeModel('   '), /non-empty/);
});

test('ClaudeCliClient invokes claude -p with isolation flags, stdin prompt, and tracks tokens and cost', async () => {
  let capturedCommand = '';
  let capturedArgs: string[] = [];
  let capturedInput = '';

  const mockExec: ClaudeCliExecFn = (command, args, options) => {
    capturedCommand = command;
    capturedArgs = args;
    capturedInput = options.input;
    return {
      status: 0,
      stderr: '',
      stdout: JSON.stringify({
        is_error: false,
        result: JSON.stringify({
          summary: 'Add google_finance engine',
          riskFlags: ['pagination'],
          files: [
            {
              path: 'nodes/SearchApi/engines/google_finance.ts',
              content: 'export const google_finance = {};',
            },
          ],
        }),
        total_cost_usd: SAMPLE_COST_USD,
        usage: {
          input_tokens: SAMPLE_INPUT_TOKENS,
          cache_creation_input_tokens: SAMPLE_CACHE_CREATION_TOKENS,
          cache_read_input_tokens: SAMPLE_CACHE_READ_TOKENS,
          output_tokens: SAMPLE_OUTPUT_TOKENS,
        },
      }),
    };
  };

  const client = new ClaudeCliClient({
    maxCostUsd: TEST_MAX_COST_USD,
    execImpl: mockExec,
  });

  const response = await client.generateFiles({
    model: 'anthropic/claude-haiku-4.5',
    systemPrompt: 'system rules',
    userPrompt: 'generate engine',
  });

  assert.equal(capturedCommand, 'claude');
  assert.deepEqual(capturedArgs, [
    '-p',
    '--output-format',
    'json',
    '--json-schema',
    JSON.stringify(ENGINE_SYNC_PATCH_SCHEMA),
    '--no-session-persistence',
    '--disable-slash-commands',
    '--strict-mcp-config',
    '--mcp-config',
    '{"mcpServers":{}}',
    '--tools',
    '',
    '--model',
    'haiku',
    '--system-prompt',
    'system rules',
  ]);
  assert.equal(capturedInput, 'generate engine');
  assert.equal(response.model, 'haiku');
  assert.equal(response.parsed.files.length, 1);
  assert.equal(response.parsed.summary, 'Add google_finance engine');
  assert.deepEqual(response.parsed.riskFlags, ['pagination']);
  assert.equal(
    response.usage.promptTokens,
    SAMPLE_INPUT_TOKENS + SAMPLE_CACHE_CREATION_TOKENS + SAMPLE_CACHE_READ_TOKENS,
  );
  assert.equal(response.usage.completionTokens, SAMPLE_OUTPUT_TOKENS);
  assert.equal(response.usage.cachedTokens, SAMPLE_CACHE_READ_TOKENS);
  assert.equal(response.usage.costUsd, SAMPLE_COST_USD);
  assert.equal(client.totalSpentUsd, SAMPLE_COST_USD);
});

test('ClaudeCliClient strips markdown code fences from result', async () => {
  const fencedResult = '```json\n{"summary":"ok","riskFlags":[],"files":[]}\n```';
  const client = new ClaudeCliClient({
    maxCostUsd: TEST_MAX_COST_USD,
    execImpl: () => ({
      status: 0,
      stderr: '',
      stdout: JSON.stringify({
        is_error: false,
        result: fencedResult,
        total_cost_usd: 0.005,
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
    }),
  });

  const response = await client.generateFiles({
    model: 'sonnet',
    systemPrompt: 'sys',
    userPrompt: 'usr',
  });

  assert.equal(response.parsed.summary, 'ok');
  assert.deepEqual(response.parsed.files, []);
  assert.equal(response.usage.promptTokens, 10);
  assert.equal(response.usage.cachedTokens, 0);
});

test('ClaudeCliClient rejects is_error: true, invalid files shape, missing total_cost_usd, and CLI errors', async () => {
  const isErrorClient = new ClaudeCliClient({
    maxCostUsd: TEST_MAX_COST_USD,
    execImpl: () => ({
      status: 0,
      stderr: '',
      stdout: JSON.stringify({
        is_error: true,
        result: 'Not logged in',
        total_cost_usd: 0,
      }),
    }),
  });
  await assert.rejects(
    () => isErrorClient.generateFiles({ model: 'haiku', systemPrompt: 'sys', userPrompt: 'usr' }),
    /Not logged in/,
  );

  const invalidFilesClient = new ClaudeCliClient({
    maxCostUsd: TEST_MAX_COST_USD,
    execImpl: () => ({
      status: 0,
      stderr: '',
      stdout: JSON.stringify({
        is_error: false,
        result: JSON.stringify({ summary: 'bad', files: [{ path: 'a.ts' }] }),
        total_cost_usd: 0.001,
      }),
    }),
  });
  await assert.rejects(
    () => invalidFilesClient.generateFiles({ model: 'haiku', systemPrompt: 'sys', userPrompt: 'usr' }),
    /files/,
  );

  const missingCostClient = new ClaudeCliClient({
    maxCostUsd: TEST_MAX_COST_USD,
    execImpl: () => ({
      status: 0,
      stderr: '',
      stdout: JSON.stringify({
        is_error: false,
        result: JSON.stringify({ summary: 'ok', riskFlags: [], files: [] }),
      }),
    }),
  });
  await assert.rejects(
    () => missingCostClient.generateFiles({ model: 'haiku', systemPrompt: 'sys', userPrompt: 'usr' }),
    /total_cost_usd/,
  );

  const exitFailureClient = new ClaudeCliClient({
    maxCostUsd: TEST_MAX_COST_USD,
    execImpl: () => ({
      status: 1,
      stderr: 'claude binary failed',
      stdout: '',
    }),
  });
  await assert.rejects(
    () => exitFailureClient.generateFiles({ model: 'haiku', systemPrompt: 'sys', userPrompt: 'usr' }),
    /claude binary failed/,
  );
});

test('ClaudeCliClient enforces MAX_COST_USD before invoking claude CLI', async () => {
  let execCount = 0;
  const client = new ClaudeCliClient({
    maxCostUsd: TEST_MAX_COST_USD,
    execImpl: () => {
      execCount += 1;
      return {
        status: 0,
        stderr: '',
        stdout: JSON.stringify({
          is_error: false,
          result: JSON.stringify({ summary: 'ok', riskFlags: [], files: [] }),
          total_cost_usd: TEST_MAX_COST_USD,
          usage: { input_tokens: 10, output_tokens: 10 },
        }),
      };
    },
  });

  await client.generateFiles({ model: 'haiku', systemPrompt: 'sys', userPrompt: 'usr' });
  await assert.rejects(
    () => client.generateFiles({ model: 'sonnet', systemPrompt: 'sys', userPrompt: 'usr' }),
    /Budget cap exceeded/,
  );
  assert.equal(execCount, 1);
});

test('runSyncLoop works with ClaudeCliClient passed via llmClient and uses claude-cli model defaults', async () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'claude-loop-repo-'));
  const cacheDir = mkdtempSync(join(tmpdir(), 'claude-loop-cache-'));
  const auditLogDir = mkdtempSync(join(tmpdir(), 'claude-loop-audit-'));
  const modelsPassed: string[] = [];

  try {
    mkdirSync(join(repoDir, 'nodes', 'SearchApi', 'engines'), { recursive: true });
    mkdirSync(join(repoDir, 'nodes', 'SearchApi', 'shared'), { recursive: true });
    mkdirSync(join(repoDir, 'test'), { recursive: true });
    writeFileSync(join(repoDir, 'nodes', 'SearchApi', 'engines', 'google.ts'), 'export const google = {};');
    writeFileSync(join(repoDir, 'nodes', 'SearchApi', 'engines', 'index.ts'), "export { google } from './google';");
    writeFileSync(join(repoDir, 'nodes', 'SearchApi', 'shared', 'groups.ts'), 'export const ENGINE_GROUPS = [];');
    writeFileSync(join(repoDir, 'nodes', 'SearchApi', 'shared', 'actions.ts'), 'export const ENGINE_ACTIONS = {};');
    writeFileSync(join(repoDir, 'test', 'bing-pagination.test.mjs'), '// test example');

    const config = loadConfig({
      LOOP_ENABLED: 'true',
      LLM_PROVIDER: 'claude-cli',
      TARGET_REPO_PATH: repoDir,
      CACHE_DIR: cacheDir,
      AUDIT_LOG_DIR: auditLogDir,
      COST_LEDGER_PATH: join(auditLogDir, 'cost-ledger.jsonl'),
    });

    const schemasPassed: string[] = [];
    const client = new ClaudeCliClient({
      maxCostUsd: config.maxCostUsd,
      execImpl: (_command, args) => {
        const modelIndex = args.indexOf('--model');
        modelsPassed.push(args[modelIndex + 1] ?? '');
        const schemaIndex = args.indexOf('--json-schema');
        schemasPassed.push(args[schemaIndex + 1] ?? '');
        return {
          status: 0,
          stderr: '',
          stdout: JSON.stringify({
            is_error: false,
            result: JSON.stringify({
              summary: 'Add google_finance',
              riskFlags: [],
              resourceDisplayName: 'Google Finance',
              catalog: {
                groupValue: 'googleSearch',
                groupName: 'Google',
                action: 'Search Google Finance',
                description: 'Get financial market data',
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
            }),
            total_cost_usd: 0.01,
            usage: { input_tokens: 100, output_tokens: 50 },
          }),
        };
      },
    });

    const audit = await runSyncLoop({
      config,
      targetEngine: 'google_finance',
      dryRun: true,
      fetchImpl: async () =>
        new Response(
          `openapi: 3.0.0\ninfo:\n  title: Google Finance\npaths:\n  /search:\n    get:\n      parameters:\n        - name: q\n          in: query\n          required: true\n          schema:\n            type: string\n`,
          { status: 200 },
        ),
      llmClient: client,
      verifyImpl: () => ({
        passed: true,
        gates: [{ name: 'build', passed: true, output: 'ok' }],
        missingParams: [],
      }),
    });

    assert.equal(audit.status, 'verified_dry_run');
    assert.deepEqual(modelsPassed, ['haiku']);
    assert.deepEqual(schemasPassed, [JSON.stringify(ENGINE_PLAN_SCHEMA)]);
    assert.equal(audit.totalCostUsd, 0.01);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
    rmSync(auditLogDir, { recursive: true, force: true });
  }
});

test('ClaudeCliClient prepends sharedContextPrompt before userPrompt in stdin', async () => {
  let capturedInput = '';
  const client = new ClaudeCliClient({
    maxCostUsd: TEST_MAX_COST_USD,
    execImpl: (_command, _args, options) => {
      capturedInput = options.input;
      return {
        status: 0,
        stderr: '',
        stdout: JSON.stringify({
          is_error: false,
          result: JSON.stringify({ summary: 'ok', riskFlags: [], files: [] }),
          total_cost_usd: 0.002,
          usage: { input_tokens: 100, cache_read_input_tokens: 80, output_tokens: 20 },
        }),
      };
    },
  });

  await client.generateFiles({
    model: 'haiku',
    systemPrompt: 'sys',
    sharedContextPrompt: 'shared-prefix',
    userPrompt: 'target-user',
  });

  assert.equal(capturedInput, 'shared-prefix\n\ntarget-user');
});

test('ClaudeCliClient reads structured_output compact payload with catalog and engineFile/testFile', async () => {
  const client = new ClaudeCliClient({
    maxCostUsd: TEST_MAX_COST_USD,
    execImpl: () => ({
      status: 0,
      stderr: '',
      stdout: JSON.stringify({
        is_error: false,
        structured_output: {
          summary: 'Add google_finance',
          riskFlags: ['currency'],
          catalog: {
            groupValue: 'googleSearch',
            groupName: 'Google',
            action: 'Search Google Finance',
            description: 'Get stock quotes',
          },
          engineFile: 'export const google_finance = [];',
          testFile: 'import test from "node:test";',
        },
        result: '',
        total_cost_usd: 0.008,
        usage: { input_tokens: 120, output_tokens: 60 },
      }),
    }),
  });

  const response = await client.generateFiles({
    model: 'haiku',
    engine: 'google_finance',
    systemPrompt: 'sys',
    userPrompt: 'usr',
  });

  assert.equal(response.parsed.summary, 'Add google_finance');
  assert.deepEqual(response.parsed.riskFlags, ['currency']);
  assert.equal(response.parsed.catalog?.action, 'Search Google Finance');
  assert.equal(response.parsed.engineFile, 'export const google_finance = [];');
  assert.equal(response.parsed.testFile, 'import test from "node:test";');
  assert.deepEqual(response.parsed.files, [
    { path: 'nodes/SearchApi/engines/google_finance.ts', content: 'export const google_finance = [];' },
    { path: 'test/google_finance.test.mjs', content: 'import test from "node:test";' },
  ]);
});

test('ClaudeCliClient uses ENGINE_PLAN_SCHEMA and returns parsed.plan when mode is plan', async () => {
  let capturedSchema = '';
  const planPayload = {
    summary: 'Add google_finance',
    riskFlags: ['currency'],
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
        description: 'Stock ticker.',
        bucket: 'top_level',
        collectionDisplayName: null,
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
    ],
  };

  const client = new ClaudeCliClient({
    maxCostUsd: TEST_MAX_COST_USD,
    execImpl: (_command, args) => {
      const schemaIdx = args.indexOf('--json-schema');
      capturedSchema = args[schemaIdx + 1] ?? '';
      return {
        status: 0,
        stderr: '',
        stdout: JSON.stringify({
          is_error: false,
          structured_output: planPayload,
          result: '',
          total_cost_usd: 0.004,
          usage: { input_tokens: 90, output_tokens: 45 },
        }),
      };
    },
  });

  const response = await client.generateFiles({
    model: 'haiku',
    engine: 'google_finance',
    mode: 'plan',
    systemPrompt: 'sys',
    userPrompt: 'usr',
  });

  assert.equal(capturedSchema, JSON.stringify(ENGINE_PLAN_SCHEMA));
  assert.deepEqual(response.parsed.plan, planPayload);
  assert.equal(response.parsed.summary, 'Add google_finance');
  assert.deepEqual(response.parsed.files, []);
});
