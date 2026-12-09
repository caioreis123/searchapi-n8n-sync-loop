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
      paramRecall: 1,
      paramPrecision: 1,
      attempts: 1,
      costUsd: 0.062,
      durationMs: 6100,
    },
  ]);

  assert.match(markdown, /anthropic\/claude-haiku-4\.5/);
  assert.match(markdown, /anthropic\/claude-sonnet-4\.5/);
  assert.match(markdown, /\$0\.0150/);
  assert.match(markdown, /PASS/);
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
      "export const ENGINE_GROUPS = [{ name: 'Google', engines: ['google_news', 'google_jobs'] }];\n",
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
      paramRecall: number;
      paramPrecision: number;
    }>;
    assert.equal(savedResults.length, 2);
    assert.equal(savedResults[0]?.engine, 'google_news');
    assert.equal(savedResults[0]?.passedGates, false);
    assert.equal(savedResults[0]?.paramPrecision, 0);
    assert.equal(requestedSchemaName, 'engine_plan');
    assert.equal(savedResults[1]?.engine, 'google_jobs');
    assert.equal(savedResults[1]?.passedGates, true);
    assert.equal(savedResults[1]?.paramRecall, 1);
    assert.equal(savedResults[1]?.paramPrecision, 1);
  } finally {
    rmSync(gitRepoDir, { recursive: true, force: true });
    rmSync(outputDir, { recursive: true, force: true });
  }
});
