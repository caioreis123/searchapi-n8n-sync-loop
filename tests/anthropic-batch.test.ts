import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { ENGINE_PLAN_SCHEMA } from '../src/generator/plan-schema.js';
import { AnthropicBatchClient, computeAnthropicBatchUsage } from '../src/llm/anthropic-batch.js';
import { ENGINE_SYNC_PATCH_SCHEMA } from '../src/llm/schema.js';
import { runReplayEvals } from '../src/evals/run-evals.js';

const TEST_API_KEY = 'sk-ant-test-key';
const TEST_BASE_URL = 'https://api.anthropic.com';
const TEST_MAX_COST_USD = 1.0;

test('AnthropicBatchClient.createBatch sends cache_control on sharedContextPrompt and required headers', async () => {
  let capturedUrl = '';
  let capturedHeaders: Record<string, string> = {};
  let capturedBody: {
    requests?: Array<{
      custom_id: string;
      params: {
        model: string;
        max_tokens: number;
        temperature: number;
        system: Array<{ type: string; text: string; cache_control?: { type: string } }>;
        tools?: Array<{ name: string; description: string; input_schema: unknown }>;
        tool_choice?: { type: string; name: string };
        messages: Array<{ role: string; content: string }>;
      };
    }>;
  } = {};

  const client = new AnthropicBatchClient({
    apiKey: TEST_API_KEY,
    baseUrl: TEST_BASE_URL,
    maxCostUsd: TEST_MAX_COST_USD,
    fetchImpl: async (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as typeof capturedBody;
      return new Response(JSON.stringify({ id: 'msgbatch_123' }), { status: 200 });
    },
  });

  const created = await client.createBatch([
    {
      customId: 'google_news',
      model: 'anthropic/claude-haiku-4.5',
      systemPrompt: 'system-rules',
      sharedContextPrompt: 'shared-catalog',
      userPrompt: 'engine-spec',
    },
  ]);

  assert.equal(created.id, 'msgbatch_123');
  assert.equal(capturedUrl, 'https://api.anthropic.com/v1/messages/batches');
  assert.equal(capturedHeaders['x-api-key'], TEST_API_KEY);
  assert.equal(capturedHeaders['anthropic-version'], '2023-06-01');
  assert.equal(capturedHeaders['content-type'], 'application/json');
  assert.equal(capturedBody.requests?.length, 1);

  const firstReq = capturedBody.requests?.[0];
  assert.equal(firstReq?.custom_id, 'google_news');
  assert.equal(firstReq?.params.model, 'claude-haiku-4-5-20251001');
  assert.equal(firstReq?.params.max_tokens, 8192);
  assert.equal(firstReq?.params.temperature, 0);
  assert.deepEqual(firstReq?.params.system, [
    { type: 'text', text: 'system-rules' },
    { type: 'text', text: 'shared-catalog', cache_control: { type: 'ephemeral' } },
  ]);
  assert.deepEqual(firstReq?.params.tools, [
    {
      name: 'emit_engine_patch',
      description: 'Emit the engine TypeScript file, unit test, and optional catalog metadata.',
      input_schema: ENGINE_SYNC_PATCH_SCHEMA,
    },
  ]);
  assert.deepEqual(firstReq?.params.tool_choice, { type: 'tool', name: 'emit_engine_patch' });
  assert.deepEqual(firstReq?.params.messages, [{ role: 'user', content: 'engine-spec' }]);
});

test('AnthropicBatchClient.pollBatch polls until processing_status is ended and returns resultsUrl', async () => {
  let pollCalls = 0;

  const client = new AnthropicBatchClient({
    apiKey: TEST_API_KEY,
    baseUrl: TEST_BASE_URL,
    maxCostUsd: TEST_MAX_COST_USD,
    fetchImpl: async (input) => {
      assert.equal(String(input), 'https://api.anthropic.com/v1/messages/batches/msgbatch_456');
      pollCalls += 1;
      if (pollCalls < 2) {
        return new Response(
          JSON.stringify({ id: 'msgbatch_456', processing_status: 'in_progress', results_url: null }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          id: 'msgbatch_456',
          processing_status: 'ended',
          results_url: 'https://api.anthropic.com/v1/messages/batches/msgbatch_456/results',
        }),
        { status: 200 },
      );
    },
  });

  const status = await client.pollBatch('msgbatch_456', { pollIntervalMs: 0, maxWaitMs: 5000 });
  assert.equal(pollCalls, 2);
  assert.equal(status.processingStatus, 'ended');
  assert.equal(status.resultsUrl, 'https://api.anthropic.com/v1/messages/batches/msgbatch_456/results');
});

test('AnthropicBatchClient.fetchBatchResults parses succeeded and errored JSONL lines with 50% batch + 90% cache discount', async () => {
  const jsonlBody = [
    JSON.stringify({
      custom_id: 'google_news',
      result: {
        type: 'succeeded',
        message: {
          model: 'claude-haiku-4-5-20251001',
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                summary: 'Add google_news',
                riskFlags: [],
                files: [{ path: 'nodes/SearchApi/engines/google_news.ts', content: 'export const google_news = [];' }],
              }),
            },
          ],
          usage: {
            input_tokens: 1_000_000,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 1_000_000,
            output_tokens: 100_000,
          },
        },
      },
    }),
    JSON.stringify({
      custom_id: 'google_jobs',
      result: {
        type: 'errored',
        error: { type: 'invalid_request_error', message: 'Prompt too large' },
      },
    }),
    JSON.stringify({
      custom_id: 'redfin_search',
      result: {
        type: 'succeeded',
        message: {
          model: 'claude-haiku-4-5-20251001',
          content: [{ type: 'text', text: JSON.stringify({ summary: 'bad', files: [{ path: 'a.ts' }] }) }],
          usage: { input_tokens: 100, output_tokens: 10 },
        },
      },
    }),
  ].join('\n');

  const client = new AnthropicBatchClient({
    apiKey: TEST_API_KEY,
    baseUrl: TEST_BASE_URL,
    maxCostUsd: 10,
    fetchImpl: async (input, init) => {
      assert.equal(String(input), 'https://api.anthropic.com/v1/messages/batches/msgbatch_789/results');
      const headers = (init?.headers ?? {}) as Record<string, string>;
      assert.equal(headers['x-api-key'], TEST_API_KEY);
      assert.equal(headers['anthropic-version'], '2023-06-01');
      return new Response(jsonlBody, { status: 200 });
    },
  });

  const results = await client.fetchBatchResults('https://api.anthropic.com/v1/messages/batches/msgbatch_789/results');
  assert.equal(results.size, 3);

  const succeededItem = results.get('google_news');
  assert.equal(succeededItem?.succeeded, true);
  assert.equal(succeededItem?.parsed?.files.length, 1);
  assert.equal(succeededItem?.usage?.promptTokens, 2_000_000);
  assert.equal(succeededItem?.usage?.completionTokens, 100_000);
  assert.equal(succeededItem?.usage?.cachedTokens, 1_000_000);
  // Haiku: input $1/M -> $0.50, cache read $0.10/M -> $0.05, output 0.1M * $5/M * 0.5 -> $0.25 => $0.80
  assert.ok(Math.abs((succeededItem?.usage?.costUsd ?? 0) - 0.8) < 1e-9);

  const erroredItem = results.get('google_jobs');
  assert.equal(erroredItem?.succeeded, false);
  assert.equal(erroredItem?.error, 'Prompt too large');

  const invalidFilesItem = results.get('redfin_search');
  assert.equal(invalidFilesItem?.succeeded, false);
  assert.match(invalidFilesItem?.error ?? '', /files/);

  const cacheWriteUsage = computeAnthropicBatchUsage('claude-sonnet-4-5-20250929', {
    input_tokens: 0,
    cache_creation_input_tokens: 1_000_000,
    cache_read_input_tokens: 1_000_000,
    output_tokens: 0,
  });
  // Sonnet: cache write 1M * $3 * 1.25 * 0.5 = $1.875; cache read 1M * $3 * 0.1 * 0.5 = $0.15 => $2.025
  assert.ok(Math.abs(cacheWriteUsage.costUsd - 2.025) < 1e-9);
});

test('AnthropicBatchClient enforces budget cap before creating a batch', async () => {
  const client = new AnthropicBatchClient({
    apiKey: TEST_API_KEY,
    baseUrl: TEST_BASE_URL,
    maxCostUsd: 0,
    fetchImpl: async () => {
      throw new Error('fetch should not be called when budget is exceeded');
    },
  });

  await assert.rejects(
    () =>
      client.createBatch([
        {
          customId: 'google_news',
          model: 'claude-haiku-4-5-20251001',
          systemPrompt: 'sys',
          userPrompt: 'usr',
        },
      ]),
    /Budget cap exceeded/,
  );
});

test('runReplayEvals with batch: true submits all fixtures in a single batch and verifies each worktree', async () => {
  const gitRepoDir = mkdtempSync(join(tmpdir(), 'eval-batch-repo-'));
  const outputDir = mkdtempSync(join(tmpdir(), 'eval-batch-out-'));
  const engines = ['google_ai_overview', 'google_news', 'google_jobs', 'redfin_search', 'youtube_comments'];

  try {
    mkdirSync(join(gitRepoDir, 'nodes', 'SearchApi', 'engines'), { recursive: true });
    mkdirSync(join(gitRepoDir, 'nodes', 'SearchApi', 'shared'), { recursive: true });
    mkdirSync(join(gitRepoDir, 'test'), { recursive: true });

    for (const engine of engines) {
      writeFileSync(
        join(gitRepoDir, 'nodes', 'SearchApi', 'engines', `${engine}.ts`),
        `export const ${engine} = [{ routing: { request: { qs: { q: '={{$value}}' } } } }];`,
      );
    }
    writeFileSync(
      join(gitRepoDir, 'nodes', 'SearchApi', 'engines', 'index.ts'),
      engines.map((engine) => `export { ${engine} } from './${engine}';`).join('\n'),
    );
    writeFileSync(
      join(gitRepoDir, 'nodes', 'SearchApi', 'shared', 'groups.ts'),
      `export const ENGINE_GROUPS = [{ name: 'All', value: 'all', engines: ${JSON.stringify(engines)} }];\n`,
    );
    writeFileSync(
      join(gitRepoDir, 'nodes', 'SearchApi', 'shared', 'actions.ts'),
      `export const ENGINE_ACTIONS = { ${engines.map((engine) => `${engine}: []`).join(', ')} };\n`,
    );
    writeFileSync(join(gitRepoDir, 'test', 'bing-pagination.test.mjs'), '// example');

    spawnSync('git', ['init'], { cwd: gitRepoDir });
    spawnSync('git', ['config', 'user.name', 'Test'], { cwd: gitRepoDir });
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitRepoDir });
    spawnSync('git', ['add', '.'], { cwd: gitRepoDir });
    spawnSync('git', ['commit', '-m', 'init'], { cwd: gitRepoDir });

    let createBatchCalls = 0;
    let submittedBatchSize = 0;
    let submittedToolNames: string[] = [];

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('searchapi.io/docs/')) {
        return new Response('', { status: 200 });
      }
      if (url.includes('searchapi.io/openapi/')) {
        return new Response(
          `openapi: 3.0.0\ninfo:\n  title: Engine\npaths:\n  /search:\n    get:\n      parameters:\n        - name: q\n          in: query\n          required: true\n          schema:\n            type: string\n`,
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/messages/batches') && init?.method === 'POST') {
        createBatchCalls += 1;
        const body = JSON.parse(String(init.body ?? '{}')) as {
          requests: Array<{ params: { tool_choice?: { name?: string } } }>;
        };
        submittedBatchSize = body.requests.length;
        submittedToolNames = body.requests.map((req) => req.params.tool_choice?.name ?? '');
        return new Response(JSON.stringify({ id: 'msgbatch_eval_1' }), { status: 200 });
      }
      if (url.endsWith('/v1/messages/batches/msgbatch_eval_1')) {
        return new Response(
          JSON.stringify({
            id: 'msgbatch_eval_1',
            processing_status: 'ended',
            results_url: 'https://api.anthropic.com/v1/messages/batches/msgbatch_eval_1/results',
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/messages/batches/msgbatch_eval_1/results')) {
        const lines = engines.map((engine) => {
          if (engine === 'youtube_comments') {
            return JSON.stringify({
              custom_id: engine,
              result: { type: 'errored', error: { message: 'timeout' } },
            });
          }
          return JSON.stringify({
            custom_id: engine,
            result: {
              type: 'succeeded',
              message: {
                model: 'claude-haiku-4-5-20251001',
                content: [
                  {
                    type: 'tool_use',
                    name: 'emit_engine_plan',
                    input: {
                      summary: `Add ${engine}`,
                      riskFlags: [],
                      resourceDisplayName: engine,
                      catalog: {
                        groupValue: 'all',
                        groupName: 'All',
                        action: `Search ${engine}`,
                        description: `Search ${engine} results`,
                      },
                      params: [
                        {
                          name: 'q',
                          displayName: 'Query',
                          description: 'Search query.',
                          bucket: 'top_level',
                          collectionDisplayName: null,
                          placeholder: null,
                          omitWhenZero: false,
                          optionLabels: null,
                        },
                      ],
                    },
                  },
                ],
                usage: {
                  input_tokens: 1000,
                  cache_read_input_tokens: 15000,
                  output_tokens: 300,
                },
              },
            },
          });
        });
        return new Response(lines.join('\n'), { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const config = loadConfig({
      TARGET_REPO_PATH: gitRepoDir,
      ANTHROPIC_API_KEY: TEST_API_KEY,
    });

    const mockBatchClient = new AnthropicBatchClient({
      apiKey: config.anthropicApiKey,
      baseUrl: config.anthropicBaseUrl,
      maxCostUsd: config.maxCostUsd,
      fetchImpl: fakeFetch,
    });

    const scorecardPath = await runReplayEvals({
      config,
      models: ['claude-haiku-4-5-20251001'],
      outputDir,
      fetchImpl: fakeFetch,
      batch: true,
      batchClient: mockBatchClient,
      verifyImpl: () => ({
        passed: true,
        gates: [{ name: 'lint', passed: true, output: 'ok' }],
        missingParams: [],
      }),
    });

    assert.equal(createBatchCalls, 1);
    assert.equal(submittedBatchSize, 5);
    assert.deepEqual(submittedToolNames, Array(5).fill('emit_engine_plan'));
    assert.equal(existsSync(scorecardPath), true);

    const savedResults = JSON.parse(readFileSync(join(outputDir, 'eval-results.json'), 'utf8')) as Array<{
      engine: string;
      passedGates: boolean;
      paramRecall: number;
      paramPrecision: number;
      attempts: number;
      costUsd: number;
    }>;

    assert.equal(savedResults.length, 5);
    assert.equal(savedResults[0]?.engine, 'google_ai_overview');
    assert.equal(savedResults[0]?.passedGates, true);
    assert.equal(savedResults[0]?.paramRecall, 1);
    assert.equal(savedResults[0]?.paramPrecision, 1);
    assert.equal(savedResults[0]?.attempts, 1);
    assert.ok((savedResults[0]?.costUsd ?? 0) > 0);

    const failedCase = savedResults.find((entry) => entry.engine === 'youtube_comments');
    assert.equal(failedCase?.passedGates, false);
    assert.equal(failedCase?.paramRecall, 0);
    assert.equal(failedCase?.paramPrecision, 0);
    assert.equal(failedCase?.attempts, 1);

    const worktreeList = spawnSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: gitRepoDir,
      encoding: 'utf8',
    });
    assert.equal(worktreeList.stdout.match(/^worktree /gm)?.length ?? 0, 1);
  } finally {
    rmSync(gitRepoDir, { recursive: true, force: true });
    rmSync(outputDir, { recursive: true, force: true });
  }
});

test('AnthropicBatchClient.fetchBatchResults parses emit_engine_patch tool_use block and batch eval applies catalog patch', async () => {
  const jsonlBody = JSON.stringify({
    custom_id: 'google_news',
    result: {
      type: 'succeeded',
      message: {
        model: 'claude-haiku-4-5-20251001',
        content: [
          {
            type: 'tool_use',
            name: 'emit_engine_patch',
            input: {
              summary: 'Add google_news',
              riskFlags: [],
              catalog: {
                groupValue: 'googleSearch',
                groupName: 'Google',
                action: 'Search Google News',
                description: 'Get Google News articles',
              },
              engineFile: 'export const google_news = [];',
              testFile: 'import test from "node:test";',
            },
          },
        ],
        usage: { input_tokens: 500, output_tokens: 150 },
      },
    },
  });

  const client = new AnthropicBatchClient({
    apiKey: TEST_API_KEY,
    baseUrl: TEST_BASE_URL,
    maxCostUsd: TEST_MAX_COST_USD,
    fetchImpl: async () => new Response(jsonlBody, { status: 200 }),
  });

  const results = await client.fetchBatchResults('https://api.anthropic.com/v1/messages/batches/msgbatch_tool/results');
  const item = results.get('google_news');
  assert.equal(item?.succeeded, true);
  assert.equal(item?.parsed?.summary, 'Add google_news');
  assert.equal(item?.parsed?.catalog?.groupValue, 'googleSearch');
  assert.equal(item?.parsed?.engineFile, 'export const google_news = [];');
  assert.equal(item?.parsed?.testFile, 'import test from "node:test";');

  const gitRepoDir = mkdtempSync(join(tmpdir(), 'eval-batch-compact-repo-'));
  const outputDir = mkdtempSync(join(tmpdir(), 'eval-batch-compact-out-'));
  try {
    mkdirSync(join(gitRepoDir, 'nodes', 'SearchApi', 'engines'), { recursive: true });
    mkdirSync(join(gitRepoDir, 'nodes', 'SearchApi', 'shared'), { recursive: true });
    mkdirSync(join(gitRepoDir, 'test'), { recursive: true });
    writeFileSync(
      join(gitRepoDir, 'nodes', 'SearchApi', 'engines', 'google_news.ts'),
      `export const google_news = [{ routing: { request: { qs: { q: '={{$value}}' } } } }];`,
    );
    writeFileSync(
      join(gitRepoDir, 'nodes', 'SearchApi', 'engines', 'index.ts'),
      "export { google_news } from './google_news';\n",
    );
    writeFileSync(
      join(gitRepoDir, 'nodes', 'SearchApi', 'shared', 'groups.ts'),
      "export const ENGINE_GROUPS = [{ name: 'Google', value: 'googleSearch', engines: ['google_news'] }];\n",
    );
    writeFileSync(
      join(gitRepoDir, 'nodes', 'SearchApi', 'shared', 'actions.ts'),
      "export const ENGINE_ACTIONS = { google_news: { action: 'Search Google News', description: 'News' } };\n",
    );
    writeFileSync(join(gitRepoDir, 'test', 'bing-pagination.test.mjs'), '// example');
    spawnSync('git', ['init'], { cwd: gitRepoDir });
    spawnSync('git', ['config', 'user.name', 'Test'], { cwd: gitRepoDir });
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitRepoDir });
    spawnSync('git', ['add', '.'], { cwd: gitRepoDir });
    spawnSync('git', ['commit', '-m', 'init'], { cwd: gitRepoDir });

    let verifiedCatalogPatched = false;
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('searchapi.io/docs/')) return new Response('', { status: 200 });
      if (url.includes('searchapi.io/openapi/')) {
        return new Response(
          `openapi: 3.0.0\ninfo:\n  title: Google News\npaths:\n  /search:\n    get:\n      parameters:\n        - name: q\n          in: query\n          required: true\n          schema:\n            type: string\n`,
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/messages/batches') && init?.method === 'POST') {
        return new Response(JSON.stringify({ id: 'msgbatch_compact' }), { status: 200 });
      }
      if (url.endsWith('/v1/messages/batches/msgbatch_compact')) {
        return new Response(
          JSON.stringify({
            id: 'msgbatch_compact',
            processing_status: 'ended',
            results_url: 'https://api.anthropic.com/v1/messages/batches/msgbatch_compact/results',
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/messages/batches/msgbatch_compact/results')) {
        return new Response(
          JSON.stringify({
            custom_id: 'google_news',
            result: {
              type: 'succeeded',
              message: {
                model: 'claude-haiku-4-5-20251001',
                content: [
                  {
                    type: 'tool_use',
                    name: 'emit_engine_plan',
                    input: {
                      summary: 'Add google_news',
                      riskFlags: [],
                      resourceDisplayName: 'Google News',
                      catalog: {
                        groupValue: 'googleSearch',
                        groupName: 'Google',
                        action: 'Search Google News',
                        description: 'Get Google News articles',
                      },
                      params: [
                        {
                          name: 'q',
                          displayName: 'Search Query',
                          description: 'Search query for news.',
                          bucket: 'top_level',
                          collectionDisplayName: null,
                          placeholder: null,
                          omitWhenZero: false,
                          optionLabels: null,
                        },
                      ],
                    },
                  },
                ],
                usage: { input_tokens: 100, output_tokens: 50 },
              },
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const config = loadConfig({ TARGET_REPO_PATH: gitRepoDir, ANTHROPIC_API_KEY: TEST_API_KEY });
    await runReplayEvals({
      config,
      models: ['claude-haiku-4-5-20251001'],
      fixtures: [{ engine: 'google_news', complexity: 'simple' }],
      outputDir,
      fetchImpl: fakeFetch,
      batch: true,
      verifyImpl: ({ targetRepoPath }) => {
        const indexText = readFileSync(join(targetRepoPath, 'nodes', 'SearchApi', 'engines', 'index.ts'), 'utf8');
        const groupsText = readFileSync(join(targetRepoPath, 'nodes', 'SearchApi', 'shared', 'groups.ts'), 'utf8');
        const actionsText = readFileSync(join(targetRepoPath, 'nodes', 'SearchApi', 'shared', 'actions.ts'), 'utf8');
        const testText = readFileSync(join(targetRepoPath, 'test', 'google_news.test.mjs'), 'utf8');
        verifiedCatalogPatched =
          indexText.includes("export { google_news } from './google_news';") &&
          groupsText.includes("'google_news'") &&
          actionsText.includes('google_news:') &&
          testText.startsWith('// @generated by searchapi-n8n-sync-loop');
        return { passed: true, gates: [{ name: 'lint', passed: true, output: 'ok' }], missingParams: [] };
      },
    });

    assert.equal(verifiedCatalogPatched, true);
  } finally {
    rmSync(gitRepoDir, { recursive: true, force: true });
    rmSync(outputDir, { recursive: true, force: true });
  }
});

test('AnthropicBatchClient supports mode plan with emit_engine_plan tool and ENGINE_PLAN_SCHEMA', async () => {
  let capturedCreateBody: {
    requests?: Array<{
      params: {
        tools?: Array<{ name: string; input_schema: unknown }>;
        tool_choice?: { type: string; name: string };
      };
    }>;
  } = {};

  const planInput = {
    summary: 'Add google_finance',
    riskFlags: [],
    resourceDisplayName: 'Google Finance',
    catalog: {
      groupValue: 'googleSearch',
      groupName: 'Google',
      action: 'Search Google Finance',
      description: 'Get market data',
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

  const client = new AnthropicBatchClient({
    apiKey: TEST_API_KEY,
    baseUrl: TEST_BASE_URL,
    maxCostUsd: TEST_MAX_COST_USD,
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url.endsWith('/v1/messages/batches') && init?.method === 'POST') {
        capturedCreateBody = JSON.parse(String(init.body ?? '{}')) as typeof capturedCreateBody;
        return new Response(JSON.stringify({ id: 'msgbatch_plan_1' }), { status: 200 });
      }
      if (url.endsWith('/results')) {
        return new Response(
          JSON.stringify({
            custom_id: 'google_finance',
            result: {
              type: 'succeeded',
              message: {
                model: 'claude-haiku-4-5-20251001',
                content: [{ type: 'tool_use', name: 'emit_engine_plan', input: planInput }],
                usage: { input_tokens: 200, output_tokens: 100 },
              },
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  await client.createBatch([
    {
      customId: 'google_finance',
      model: 'haiku',
      mode: 'plan',
      systemPrompt: 'sys',
      userPrompt: 'usr',
    },
  ]);

  const firstReq = capturedCreateBody.requests?.[0];
  assert.equal(firstReq?.params.tools?.[0]?.name, 'emit_engine_plan');
  assert.deepEqual(firstReq?.params.tools?.[0]?.input_schema, ENGINE_PLAN_SCHEMA);
  assert.deepEqual(firstReq?.params.tool_choice, { type: 'tool', name: 'emit_engine_plan' });

  const results = await client.fetchBatchResults('https://api.anthropic.com/v1/messages/batches/msgbatch_plan_1/results');
  const item = results.get('google_finance');
  assert.equal(item?.succeeded, true);
  assert.deepEqual(item?.parsed?.plan, planInput);
  assert.deepEqual(item?.parsed?.files, []);
});
