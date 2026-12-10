import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { loadConfig } from '../src/config.js';
import {
  computeParamMetrics,
  renderScorecardMarkdown,
  runReplayEvals,
  stripEngineFromCatalog,
} from '../src/evals/run-evals.js';
import { REPLAY_EVAL_FIXTURES } from '../src/evals/fixtures.js';
import { AnthropicBatchClient } from '../src/llm/anthropic-batch.js';

test('REPLAY_EVAL_FIXTURES defines five real engines from simple to complex', () => {
  assert.equal(REPLAY_EVAL_FIXTURES.length, 5);
  assert.deepEqual(
    REPLAY_EVAL_FIXTURES.map((fixture) => fixture.engine),
    ['google_ai_overview', 'google_news', 'google_jobs', 'redfin_search', 'youtube_comments'],
  );
});

test('computeParamMetrics calculates exact recall and precision while ignoring excluded extra params', () => {
  const metrics = computeParamMetrics(['q', 'gl', 'hl', 'page'], ['q', 'gl', 'hl', 'extra', 'zero_retention']);
  assert.equal(metrics.recall, 0.75);
  assert.equal(metrics.precision, 0.75);
});

test('computeParamMetrics handles empty expected and actual parameter sets', () => {
  const emptyMetrics = computeParamMetrics([], []);
  assert.equal(emptyMetrics.recall, 1);
  assert.equal(emptyMetrics.precision, 1);

  const failedRunMetrics = computeParamMetrics(['q', 'gl'], []);
  assert.equal(failedRunMetrics.recall, 0);
  assert.equal(failedRunMetrics.precision, 0);

  const unexpectedExtrasMetrics = computeParamMetrics([], ['q']);
  assert.equal(unexpectedExtrasMetrics.recall, 1);
  assert.equal(unexpectedExtrasMetrics.precision, 0);
});

test('renderScorecardMarkdown renders a comparison table grouped by model', () => {
  const markdown = renderScorecardMarkdown([
    {
      engine: 'google_news',
      model: 'anthropic/claude-haiku-4.5',
      passedGates: true,
      groupMatch: true,
      paramRecall: 1,
      paramPrecision: 1,
      attempts: 1,
      costUsd: 0.015,
      durationMs: 4200,
    },
    {
      engine: 'google_news',
      model: 'anthropic/claude-sonnet-4.5',
      passedGates: true,
      groupMatch: false,
      paramRecall: 1,
      paramPrecision: 1,
      attempts: 1,
      costUsd: 0.062,
      durationMs: 6100,
    },
  ]);

  assert.match(markdown, /\| Group Match \|/);
  assert.match(markdown, /\| Pass Rate \(95% CI\) \|/);
  assert.match(markdown, /\| Avg Duration \/ Engine \(ms\) \|/);
  assert.match(markdown, /\| Est\. Batch \(50%\) \|/);
  assert.match(markdown, /## Per-Model Summary/);
  assert.match(markdown, /anthropic\/claude-haiku-4\.5/);
  assert.match(markdown, /anthropic\/claude-sonnet-4\.5/);
  assert.match(markdown, /\$0\.0150/);
  assert.match(markdown, /\$0\.0075/);
  assert.match(markdown, /\| PASS \| PASS \|/);
  assert.match(markdown, /\| PASS \| FAIL \|/);
  assert.ok(!markdown.includes('| Std Cost |'));

  const multiRunMarkdown = renderScorecardMarkdown(
    [
      {
        engine: 'google_news',
        model: 'anthropic/claude-haiku-4.5',
        passedGates: true,
        groupMatch: true,
        paramRecall: 1,
        paramPrecision: 1,
        attempts: 1,
        costUsd: 0.01,
        durationMs: 4000,
        runIndex: 0,
      },
      {
        engine: 'google_news',
        model: 'anthropic/claude-haiku-4.5',
        passedGates: false,
        groupMatch: true,
        paramRecall: 1,
        paramPrecision: 1,
        attempts: 2,
        costUsd: 0.03,
        durationMs: 6000,
        runIndex: 1,
      },
    ],
    { runs: 2 },
  );
  assert.match(multiRunMarkdown, /\| Std Cost \|/);
  assert.match(multiRunMarkdown, /\$0\.0100/);
  assert.match(multiRunMarkdown, /50\.0% \[/);
});

test('stripEngineFromCatalog removes multi-line ENGINE_ACTIONS entries and solitary ENGINE_GROUPS entries cleanly', () => {
  const worktreeDir = mkdtempSync(join(tmpdir(), 'eval-strip-'));
  try {
    mkdirSync(join(worktreeDir, 'nodes', 'SearchApi', 'engines'), { recursive: true });
    mkdirSync(join(worktreeDir, 'nodes', 'SearchApi', 'shared'), { recursive: true });
    mkdirSync(join(worktreeDir, 'test'), { recursive: true });

    writeFileSync(
      join(worktreeDir, 'nodes', 'SearchApi', 'engines', 'index.ts'),
      "export { google } from './google';\nexport { youtube_comments } from './youtube_comments';\n",
    );
    writeFileSync(
      join(worktreeDir, 'nodes', 'SearchApi', 'shared', 'groups.ts'),
      `export const ENGINE_GROUPS = [
  {
    name: 'Google',
    engines: ['google', 'google_news'],
  },
  {
    name: 'YouTube',
    engines: ['youtube_comments'],
  },
];
`,
    );
    writeFileSync(
      join(worktreeDir, 'nodes', 'SearchApi', 'shared', 'actions.ts'),
      `export const ENGINE_ACTIONS = {
  google: [{ name: 'Search', value: 'search' }],
  youtube_comments: [
    {
      name: 'Get Comments',
      value: 'get',
      action: 'Get comments',
    },
  ],
  google_news: [{ name: 'Search News', value: 'search' }],
};
`,
    );
    writeFileSync(join(worktreeDir, 'test', 'youtube_comments.test.mjs'), '// test');

    stripEngineFromCatalog(worktreeDir, 'youtube_comments');

    const actionsAfter = readFileSync(
      join(worktreeDir, 'nodes', 'SearchApi', 'shared', 'actions.ts'),
      'utf8',
    );
    assert.ok(!actionsAfter.includes('youtube_comments'));
    assert.ok(!actionsAfter.includes('Get Comments'));
    assert.ok(actionsAfter.includes('google_news'));
    const actionsCheck = ts.transpileModule(actionsAfter, { reportDiagnostics: true });
    assert.equal(actionsCheck.diagnostics?.length ?? 0, 0);

    const groupsAfter = readFileSync(
      join(worktreeDir, 'nodes', 'SearchApi', 'shared', 'groups.ts'),
      'utf8',
    );
    assert.ok(!groupsAfter.includes('youtube_comments'));
    assert.ok(!groupsAfter.includes("name: 'YouTube'"));
    assert.ok(groupsAfter.includes("name: 'Google'"));
    const groupsCheck = ts.transpileModule(groupsAfter, { reportDiagnostics: true });
    assert.equal(groupsCheck.diagnostics?.length ?? 0, 0);

    assert.equal(existsSync(join(worktreeDir, 'test', 'youtube_comments.test.mjs')), false);
  } finally {
    rmSync(worktreeDir, { recursive: true, force: true });
  }
});

test('runReplayEvals isolates per-case failures and cleans temp directories when worktree creation fails', async () => {
  const nonGitDir = mkdtempSync(join(tmpdir(), 'eval-nongit-'));
  const outputDir = mkdtempSync(join(tmpdir(), 'eval-out-'));
  const beforeCacheEntries = new Set(readdirSync(tmpdir()).filter((entry) => entry.startsWith('eval-cache-')));
  const beforeAuditEntries = new Set(readdirSync(tmpdir()).filter((entry) => entry.startsWith('eval-audit-')));

  try {
    const config = loadConfig({
      TARGET_REPO_PATH: nonGitDir,
      OPENROUTER_API_KEY: 'test-key',
    });
    const scorecardPath = await runReplayEvals({
      config,
      models: ['anthropic/claude-haiku-4.5'],
      fixtures: [
        { engine: 'google_news', complexity: 'simple' },
        { engine: 'google_jobs', complexity: 'medium' },
      ],
      outputDir,
    });

    assert.equal(existsSync(scorecardPath), true);
    const savedResults = JSON.parse(readFileSync(join(outputDir, 'eval-results.json'), 'utf8')) as Array<{
      engine: string;
      passedGates: boolean;
      paramPrecision: number;
    }>;
    assert.equal(savedResults.length, 2);
    assert.equal(savedResults[0]?.passedGates, false);
    assert.equal(savedResults[0]?.paramPrecision, 0);
    assert.equal(savedResults[1]?.passedGates, false);

    const afterCacheEntries = readdirSync(tmpdir()).filter(
      (entry) => entry.startsWith('eval-cache-') && !beforeCacheEntries.has(entry),
    );
    const afterAuditEntries = readdirSync(tmpdir()).filter(
      (entry) => entry.startsWith('eval-audit-') && !beforeAuditEntries.has(entry),
    );
    assert.deepEqual(afterCacheEntries, []);
    assert.deepEqual(afterAuditEntries, []);
  } finally {
    rmSync(nonGitDir, { recursive: true, force: true });
    rmSync(outputDir, { recursive: true, force: true });
  }
});

test('runReplayEvals completes remaining cases when one case errors in a real git repo', async () => {
  const gitRepoDir = mkdtempSync(join(tmpdir(), 'eval-gitrepo-'));
  const outputDir = mkdtempSync(join(tmpdir(), 'eval-gitout-'));

  try {
    mkdirSync(join(gitRepoDir, 'nodes', 'SearchApi', 'engines'), { recursive: true });
    mkdirSync(join(gitRepoDir, 'nodes', 'SearchApi', 'shared'), { recursive: true });
    mkdirSync(join(gitRepoDir, 'test'), { recursive: true });

    writeFileSync(
      join(gitRepoDir, 'nodes', 'SearchApi', 'engines', 'google_news.ts'),
      `export const google_news = [{ routing: { request: { qs: { q: '={{$value}}' } } } }];`,
    );
    writeFileSync(
      join(gitRepoDir, 'nodes', 'SearchApi', 'engines', 'google_jobs.ts'),
      `export const google_jobs = [{ routing: { request: { qs: { q: '={{$value}}' } } } }];`,
    );
    writeFileSync(
      join(gitRepoDir, 'nodes', 'SearchApi', 'engines', 'index.ts'),
      "export { google_news } from './google_news';\nexport { google_jobs } from './google_jobs';\n",
    );
    writeFileSync(
      join(gitRepoDir, 'nodes', 'SearchApi', 'shared', 'groups.ts'),
      "export const ENGINE_GROUPS = [{ name: 'Google', value: 'googleSearch', engines: ['google_news', 'google_jobs'] }];\n",
    );
    writeFileSync(
      join(gitRepoDir, 'nodes', 'SearchApi', 'shared', 'actions.ts'),
      "export const ENGINE_ACTIONS = { google_news: [], google_jobs: [] };\n",
    );
    writeFileSync(join(gitRepoDir, 'test', 'bing-pagination.test.mjs'), '// example');

    spawnSync('git', ['init'], { cwd: gitRepoDir });
    spawnSync('git', ['config', 'user.name', 'Test'], { cwd: gitRepoDir });
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitRepoDir });
    spawnSync('git', ['add', '.'], { cwd: gitRepoDir });
    spawnSync('git', ['commit', '-m', 'init'], { cwd: gitRepoDir });

    let requestedSchemaName = '';
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('openapi/google_news.yaml')) {
        return new Response('HTTP 500', { status: 500 });
      }
      if (url.includes('openapi/google_jobs.yaml')) {
        return new Response(
          `openapi: 3.0.0\ninfo:\n  title: Google Jobs\npaths:\n  /search:\n    get:\n      parameters:\n        - name: q\n          in: query\n          required: true\n          schema:\n            type: string\n`,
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
      requestedSchemaName = body.response_format?.json_schema?.name ?? '';
      return new Response(
        JSON.stringify({
          model: body.model,
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: 'Add google_jobs',
                  riskFlags: [],
                  resourceDisplayName: 'Google Jobs',
                  catalog: {
                    groupValue: 'googleSearch',
                    groupName: 'Google',
                    action: 'Search Google Jobs',
                    description: 'Get job listings',
                  },
                  params: [
                    {
                      name: 'q',
                      displayName: 'Query',
                      description: 'Job search query.',
                      bucket: 'top_level',
                      collectionDisplayName: null,
                      placeholder: null,
                      omitWhenZero: false,
                      optionLabels: null,
                    },
                  ],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 40, cost: 0.004 },
        }),
        { status: 200 },
      );
    };

    const config = loadConfig({
      TARGET_REPO_PATH: gitRepoDir,
      OPENROUTER_API_KEY: 'test-key',
    });

    await runReplayEvals({
      config,
      models: ['anthropic/claude-haiku-4.5'],
      fixtures: [
        { engine: 'google_news', complexity: 'simple' },
        { engine: 'google_jobs', complexity: 'medium' },
      ],
      outputDir,
      fetchImpl: fakeFetch,
      verifyImpl: () => ({
        passed: true,
        gates: [{ name: 'lint', passed: true, output: 'ok' }],
        missingParams: [],
      }),
    });

    const savedResults = JSON.parse(readFileSync(join(outputDir, 'eval-results.json'), 'utf8')) as Array<{
      engine: string;
      passedGates: boolean;
      groupMatch: boolean;
      paramRecall: number;
      paramPrecision: number;
    }>;
    assert.equal(savedResults.length, 2);
    assert.equal(savedResults[0]?.engine, 'google_news');
    assert.equal(savedResults[0]?.passedGates, false);
    assert.equal(savedResults[0]?.groupMatch, false);
    assert.equal(savedResults[0]?.paramPrecision, 0);
    assert.equal(requestedSchemaName, 'engine_plan');
    assert.equal(savedResults[1]?.engine, 'google_jobs');
    assert.equal(savedResults[1]?.passedGates, true);
    assert.equal(savedResults[1]?.groupMatch, true);
    assert.equal(savedResults[1]?.paramRecall, 1);
    assert.equal(savedResults[1]?.paramPrecision, 1);
  } finally {
    rmSync(gitRepoDir, { recursive: true, force: true });
    rmSync(outputDir, { recursive: true, force: true });
  }
});

test('runReplayEvals records groupMatch false when fixture registers under a different groupValue', async () => {
  const gitRepoDir = mkdtempSync(join(tmpdir(), 'eval-groupmatch-repo-'));
  const outputDir = mkdtempSync(join(tmpdir(), 'eval-groupmatch-out-'));

  try {
    mkdirSync(join(gitRepoDir, 'nodes', 'SearchApi', 'engines'), { recursive: true });
    mkdirSync(join(gitRepoDir, 'nodes', 'SearchApi', 'shared'), { recursive: true });
    mkdirSync(join(gitRepoDir, 'test'), { recursive: true });

    writeFileSync(
      join(gitRepoDir, 'nodes', 'SearchApi', 'engines', 'redfin_search.ts'),
      `export const redfin_search = [{ routing: { request: { qs: { q: '={{$value}}' } } } }];`,
    );
    writeFileSync(
      join(gitRepoDir, 'nodes', 'SearchApi', 'engines', 'index.ts'),
      "export { redfin_search } from './redfin_search';\n",
    );
    writeFileSync(
      join(gitRepoDir, 'nodes', 'SearchApi', 'shared', 'groups.ts'),
      "export const ENGINE_GROUPS = [{ name: 'Real Estate', value: 'realEstate', engines: ['redfin_search'] }];\n",
    );
    writeFileSync(
      join(gitRepoDir, 'nodes', 'SearchApi', 'shared', 'actions.ts'),
      "export const ENGINE_ACTIONS = { redfin_search: [] };\n",
    );
    writeFileSync(join(gitRepoDir, 'test', 'bing-pagination.test.mjs'), '// example');

    spawnSync('git', ['init'], { cwd: gitRepoDir });
    spawnSync('git', ['config', 'user.name', 'Test'], { cwd: gitRepoDir });
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitRepoDir });
    spawnSync('git', ['add', '.'], { cwd: gitRepoDir });
    spawnSync('git', ['commit', '-m', 'init'], { cwd: gitRepoDir });

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('openapi/redfin_search.yaml')) {
        return new Response(
          `openapi: 3.0.0\ninfo:\n  title: Redfin Search\npaths:\n  /search:\n    get:\n      parameters:\n        - name: q\n          in: query\n          required: true\n          schema:\n            type: string\n`,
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
                  summary: 'Add redfin_search',
                  riskFlags: [],
                  resourceDisplayName: 'Redfin Search',
                  catalog: {
                    groupValue: 'propertySearch',
                    groupName: 'Property Search',
                    action: 'Search Redfin',
                    description: 'Search Redfin listings',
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
                }),
              },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 40, cost: 0.004 },
        }),
        { status: 200 },
      );
    };

    const config = loadConfig({
      TARGET_REPO_PATH: gitRepoDir,
      OPENROUTER_API_KEY: 'test-key',
    });

    await runReplayEvals({
      config,
      models: ['anthropic/claude-haiku-4.5'],
      fixtures: [{ engine: 'redfin_search', complexity: 'medium' }],
      outputDir,
      fetchImpl: fakeFetch,
      verifyImpl: () => ({
        passed: true,
        gates: [{ name: 'lint', passed: true, output: 'ok' }],
        missingParams: [],
      }),
    });

    const savedResults = JSON.parse(readFileSync(join(outputDir, 'eval-results.json'), 'utf8')) as Array<{
      engine: string;
      passedGates: boolean;
      groupMatch: boolean;
    }>;
    assert.equal(savedResults.length, 1);
    assert.equal(savedResults[0]?.passedGates, true);
    assert.equal(savedResults[0]?.groupMatch, false);
  } finally {
    rmSync(gitRepoDir, { recursive: true, force: true });
    rmSync(outputDir, { recursive: true, force: true });
  }
});

test('runReplayEvals batch mode runs validateEnginePlan before emitting files and fails invalid plans', async () => {
  const gitRepoDir = mkdtempSync(join(tmpdir(), 'eval-batch-sem-repo-'));
  const outputDir = mkdtempSync(join(tmpdir(), 'eval-batch-sem-out-'));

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
      "export const ENGINE_GROUPS = [{ name: 'Google', value: 'googleSearch', engines: ['google', 'google_news'] }];\n",
    );
    writeFileSync(
      join(gitRepoDir, 'nodes', 'SearchApi', 'shared', 'actions.ts'),
      "export const ENGINE_ACTIONS = { google_news: [] };\n",
    );
    writeFileSync(join(gitRepoDir, 'test', 'bing-pagination.test.mjs'), '// example');

    spawnSync('git', ['init'], { cwd: gitRepoDir });
    spawnSync('git', ['config', 'user.name', 'Test'], { cwd: gitRepoDir });
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitRepoDir });
    spawnSync('git', ['add', '.'], { cwd: gitRepoDir });
    spawnSync('git', ['commit', '-m', 'init'], { cwd: gitRepoDir });

    let verifyCalled = false;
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
        return new Response(JSON.stringify({ id: 'msgbatch_sem_1' }), { status: 200 });
      }
      if (url.endsWith('/v1/messages/batches/msgbatch_sem_1')) {
        return new Response(
          JSON.stringify({
            id: 'msgbatch_sem_1',
            processing_status: 'ended',
            results_url: 'https://api.anthropic.com/v1/messages/batches/msgbatch_sem_1/results',
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/messages/batches/msgbatch_sem_1/results')) {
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
                      summary: 'Bad group plan',
                      riskFlags: [],
                      resourceDisplayName: 'Google News',
                      catalog: {
                        groupValue: 'wrongGroup',
                        groupName: 'Wrong',
                        action: 'Search Google News',
                        description: 'News',
                      },
                      params: [
                        {
                          name: 'q',
                          displayName: 'Query',
                          description: 'Query.',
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
                usage: { input_tokens: 100, output_tokens: 40 },
              },
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const config = loadConfig({
      TARGET_REPO_PATH: gitRepoDir,
      ANTHROPIC_API_KEY: 'sk-ant-test',
    });
    const batchClient = new AnthropicBatchClient({
      apiKey: config.anthropicApiKey,
      baseUrl: config.anthropicBaseUrl,
      maxCostUsd: config.maxCostUsd,
      fetchImpl: fakeFetch,
    });

    await runReplayEvals({
      config,
      models: ['claude-haiku-4-5-20251001'],
      fixtures: [{ engine: 'google_news', complexity: 'simple' }],
      outputDir,
      fetchImpl: fakeFetch,
      batch: true,
      batchClient,
      verifyImpl: () => {
        verifyCalled = true;
        return { passed: true, gates: [], missingParams: [] };
      },
    });

    assert.equal(verifyCalled, false);
    const savedResults = JSON.parse(readFileSync(join(outputDir, 'eval-results.json'), 'utf8')) as Array<{
      passedGates: boolean;
      groupMatch: boolean;
      attempts: number;
    }>;
    assert.equal(savedResults.length, 1);
    assert.equal(savedResults[0]?.passedGates, false);
    assert.equal(savedResults[0]?.groupMatch, false);
    assert.equal(savedResults[0]?.attempts, 1);
  } finally {
    rmSync(gitRepoDir, { recursive: true, force: true });
    rmSync(outputDir, { recursive: true, force: true });
  }
});

test('runReplayEvals supports runs > 1, offline: true, and fails minPassRate gate after writing scorecard', async () => {
  const gitRepoDir = mkdtempSync(join(tmpdir(), 'eval-variance-repo-'));
  const cacheDir = mkdtempSync(join(tmpdir(), 'eval-variance-cache-'));
  const outputDir = mkdtempSync(join(tmpdir(), 'eval-variance-out-'));

  try {
    mkdirSync(join(gitRepoDir, 'nodes', 'SearchApi', 'engines'), { recursive: true });
    mkdirSync(join(gitRepoDir, 'nodes', 'SearchApi', 'shared'), { recursive: true });
    mkdirSync(join(gitRepoDir, 'test'), { recursive: true });
    mkdirSync(join(cacheDir, 'openapi'), { recursive: true });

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
      "export const ENGINE_ACTIONS = { google_news: [] };\n",
    );
    writeFileSync(join(gitRepoDir, 'test', 'bing-pagination.test.mjs'), '// example');
    writeFileSync(
      join(cacheDir, 'openapi', 'google_news.yaml'),
      `openapi: 3.0.0\ninfo:\n  title: Google News\npaths:\n  /search:\n    get:\n      parameters:\n        - name: q\n          in: query\n          required: true\n          schema:\n            type: string\n`,
      'utf8',
    );

    spawnSync('git', ['init'], { cwd: gitRepoDir });
    spawnSync('git', ['config', 'user.name', 'Test'], { cwd: gitRepoDir });
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitRepoDir });
    spawnSync('git', ['add', '.'], { cwd: gitRepoDir });
    spawnSync('git', ['commit', '-m', 'init'], { cwd: gitRepoDir });

    let openApiNetworkCalls = 0;
    let verifyCounter = 0;
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('searchapi.io/')) {
        openApiNetworkCalls += 1;
        throw new Error('searchapi.io must not be fetched when offline: true');
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
      return new Response(
        JSON.stringify({
          model: body.model,
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: 'Add google_news',
                  riskFlags: [],
                  resourceDisplayName: 'Google News',
                  catalog: {
                    groupValue: 'googleSearch',
                    groupName: 'Google',
                    action: 'Search Google News',
                    description: 'Search news',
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
                }),
              },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 40, cost: 0.002 },
        }),
        { status: 200 },
      );
    };

    const config = loadConfig({
      TARGET_REPO_PATH: gitRepoDir,
      CACHE_DIR: cacheDir,
      OPENROUTER_API_KEY: 'test-key',
      MAX_RETRIES: '0',
    });

    await assert.rejects(
      () =>
        runReplayEvals({
          config,
          models: ['anthropic/claude-haiku-4.5'],
          fixtures: [{ engine: 'google_news', complexity: 'simple' }],
          outputDir,
          runs: 2,
          offline: true,
          minPassRate: 0.8,
          fetchImpl: fakeFetch,
          verifyImpl: () => {
            verifyCounter += 1;
            const passed = verifyCounter === 1;
            return {
              passed,
              gates: [{ name: 'lint', passed, output: passed ? 'ok' : 'lint failed' }],
              missingParams: [],
            };
          },
        }),
      /Eval pass-rate gate failed/,
    );

    assert.equal(openApiNetworkCalls, 0);
    const savedResults = JSON.parse(readFileSync(join(outputDir, 'eval-results.json'), 'utf8')) as Array<{
      runIndex?: number;
      passedGates: boolean;
    }>;
    assert.equal(savedResults.length, 2);
    assert.deepEqual(
      savedResults.map((entry) => entry.runIndex),
      [0, 1],
    );
    assert.deepEqual(
      savedResults.map((entry) => entry.passedGates),
      [true, false],
    );

    const scorecard = readFileSync(join(outputDir, 'scorecard.md'), 'utf8');
    assert.match(scorecard, /\| Pass Rate \(95% CI\) \|/);
    assert.match(scorecard, /\| Std Cost \|/);
    assert.match(scorecard, /\| Avg Duration \/ Engine \(ms\) \|/);
    assert.match(scorecard, /50\.0% \[/);
  } finally {
    rmSync(gitRepoDir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
    rmSync(outputDir, { recursive: true, force: true });
  }
});
