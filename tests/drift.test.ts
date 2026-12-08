import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectTargetRepo, extractQueryParamsFromEngineSource } from '../src/detector/inspect-repo.js';
import { detectDrift } from '../src/detector/drift.js';
import type { EngineSpec } from '../src/openapi/parse.js';

test('inspectTargetRepo extracts implemented engines and routed query params', () => {
  const tempRepo = mkdtempSync(join(tmpdir(), 'n8n-repo-'));
  try {
    const enginesDir = join(tempRepo, 'nodes', 'SearchApi', 'engines');
    mkdirSync(enginesDir, { recursive: true });
    writeFileSync(
      join(enginesDir, 'google_jobs.ts'),
      `const properties = [
        { name: 'engine', routing: { request: { qs: { engine: 'google_jobs', api_key: 'secret' } } } },
        { name: 'q', routing: { request: { qs: { q: '={{$value}}' } } } },
        { name: 'location', routing: { request: { qs: { location: '={{$value}}' } } } },
      ];`,
    );
    writeFileSync(join(enginesDir, 'index.ts'), `export { google_jobs } from './google_jobs';`);

    const engines = inspectTargetRepo(tempRepo);
    assert.equal(engines.size, 1);
    assert.equal(engines.get('google_jobs')?.filePath, join('nodes', 'SearchApi', 'engines', 'google_jobs.ts'));
    assert.deepEqual(engines.get('google_jobs')?.queryParams, ['location', 'q']);
  } finally {
    rmSync(tempRepo, { recursive: true, force: true });
  }
});

test('detectDrift finds missing engines and missing parameters while ignoring zero_retention', () => {
  const specs: EngineSpec[] = [
    {
      engine: 'google_jobs',
      title: 'Google Jobs',
      docsUrl: 'https://www.searchapi.io/docs/google-jobs',
      openApiUrl: 'https://www.searchapi.io/openapi/google_jobs.yaml',
      params: [
        { name: 'q', type: 'string', required: true, description: 'Query' },
        { name: 'lrad', type: 'number', required: false, description: 'Radius' },
      ],
    },
    {
      engine: 'google_finance',
      title: 'Google Finance',
      docsUrl: 'https://www.searchapi.io/docs/google-finance',
      openApiUrl: 'https://www.searchapi.io/openapi/google_finance.yaml',
      params: [{ name: 'q', type: 'string', required: true, description: 'Ticker' }],
    },
  ];
  const repoEngines = new Map([
    [
      'google_jobs',
      {
        engine: 'google_jobs',
        filePath: 'nodes/SearchApi/engines/google_jobs.ts',
        queryParams: ['q', 'zero_retention', 'legacy_param'],
      },
    ],
  ]);

  const report = detectDrift(specs, repoEngines);
  assert.equal(report.totalOpenApiEngines, 2);
  assert.equal(report.totalRepoEngines, 1);
  assert.deepEqual(report.missingEngines, ['google_finance']);
  assert.deepEqual(report.parameterDrift, [
    { engine: 'google_jobs', missingParams: ['lrad'], extraParams: ['legacy_param'] },
  ]);
});

test('extractQueryParamsFromEngineSource ignores ternary expressions and string colons inside qs values', () => {
  const sourceCode = `
    const properties = [
      {
        name: 'q',
        routing: {
          request: {
            qs: {
              engine: 'google_jobs',
              api_key: '={{$credentials.apiKey}}',
              q: '={{ $value ? $value : "" }}',
              time_period: '={{ $value ? "hour:1" : "day:1" }}',
              'lrad': '={{$value}}',
              // fake_comment_param: 'ignored'
            },
          },
        },
      },
    ];
  `;
  const extracted = extractQueryParamsFromEngineSource(sourceCode);
  assert.deepEqual(extracted, ['lrad', 'q', 'time_period']);
});
