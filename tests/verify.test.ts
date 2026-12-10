import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyGeneratedFiles, assertAllowedFilePath } from '../src/runner/apply.js';
import { runVerificationGates } from '../src/runner/verify.js';
import type { EngineSpec } from '../src/openapi/parse.js';

test('assertAllowedFilePath permits only engine, catalog, and engine test paths', () => {
  assert.doesNotThrow(() => assertAllowedFilePath('google_finance', 'nodes/SearchApi/engines/google_finance.ts'));
  assert.doesNotThrow(() => assertAllowedFilePath('google_finance', 'nodes/SearchApi/engines/index.ts'));
  assert.doesNotThrow(() => assertAllowedFilePath('google_finance', 'nodes/SearchApi/shared/groups.ts'));
  assert.doesNotThrow(() => assertAllowedFilePath('google_finance', 'nodes/SearchApi/shared/actions.ts'));
  assert.doesNotThrow(() => assertAllowedFilePath('google_finance', 'test/google_finance.test.mjs'));

  assert.throws(() => assertAllowedFilePath('google_finance', 'package.json'), /Disallowed path/);
  assert.throws(() => assertAllowedFilePath('google_finance', '../evil.ts'), /Disallowed path/);
  assert.throws(() => assertAllowedFilePath('google_finance', 'nodes/SearchApi/engines/google.ts'), /Disallowed path/);
  assert.throws(() => assertAllowedFilePath('foo/bar', 'nodes/SearchApi/engines/foo/bar.ts'), /Invalid engine name/);
  assert.throws(() => assertAllowedFilePath('../evil', 'test/../evil.test.mjs'), /Invalid engine name/);
});

test('applyGeneratedFiles writes allowed files and rejects disallowed ones', () => {
  const targetRepo = mkdtempSync(join(tmpdir(), 'apply-repo-'));
  try {
    const writtenPaths = applyGeneratedFiles(targetRepo, 'google_finance', [
      { path: 'nodes/SearchApi/engines/google_finance.ts', content: 'export const google_finance = {};' },
      { path: 'test/google_finance.test.mjs', content: '// test' },
    ]);
    assert.deepEqual(writtenPaths, [
      'nodes/SearchApi/engines/google_finance.ts',
      'test/google_finance.test.mjs',
    ]);
    assert.equal(
      readFileSync(join(targetRepo, 'nodes/SearchApi/engines/google_finance.ts'), 'utf8'),
      'export const google_finance = {};',
    );
    assert.throws(
      () => applyGeneratedFiles(targetRepo, 'google_finance', [{ path: 'README.md', content: 'x' }]),
      /Disallowed path/,
    );
    assert.equal(existsSync(join(targetRepo, 'README.md')), false);
  } finally {
    rmSync(targetRepo, { recursive: true, force: true });
  }
});

test('runVerificationGates checks npm gates and OpenAPI parameter parity', () => {
  const targetRepo = mkdtempSync(join(tmpdir(), 'verify-repo-'));
  const openApiDir = mkdtempSync(join(tmpdir(), 'verify-openapi-'));
  try {
    mkdirSync(join(targetRepo, 'nodes', 'SearchApi', 'engines'), { recursive: true });
    writeFileSync(
      join(targetRepo, 'check-enums.mjs'),
      'process.exit(process.env.OPENAPI_DIR && process.argv.includes("--strict") ? 0 : 1);\n',
    );
    writeFileSync(
      join(targetRepo, 'package.json'),
      JSON.stringify({
        name: 'fake-n8n-target',
        scripts: {
          'check:enums': 'node check-enums.mjs',
          lint: 'node -e "process.exit(0)"',
          build: 'node -e "process.exit(0)"',
          test: 'node -e "process.exit(0)"',
        },
      }),
    );
    writeFileSync(join(openApiDir, 'google_finance.yaml'), 'openapi: 3.0.0\n');
    writeFileSync(
      join(targetRepo, 'nodes', 'SearchApi', 'engines', 'google_finance.ts'),
      `const props = [{ routing: { request: { qs: { q: '={{$value}}' } } } }];`,
    );

    const spec: EngineSpec = {
      engine: 'google_finance',
      title: 'Google Finance',
      docsUrl: 'https://www.searchapi.io/docs/google-finance',
      openApiUrl: 'https://www.searchapi.io/openapi/google_finance.yaml',
      params: [
        { name: 'q', type: 'string', required: true, description: 'Ticker' },
        { name: 'window', type: 'string', required: false, description: 'Window' },
      ],
    };

    const failingResult = runVerificationGates({ targetRepoPath: targetRepo, openApiDir, spec });
    assert.equal(failingResult.passed, false);
    assert.deepEqual(failingResult.missingParams, ['window']);
    assert.equal(failingResult.gates.find((gate) => gate.name === 'openapi-parity')?.passed, false);

    writeFileSync(
      join(targetRepo, 'nodes', 'SearchApi', 'engines', 'google_finance.ts'),
      `const props = [{ routing: { request: { qs: { q: '={{$value}}', window: '={{$value}}' } } } }];`,
    );

    const passingResult = runVerificationGates({ targetRepoPath: targetRepo, openApiDir, spec });
    assert.equal(passingResult.passed, true);
    assert.deepEqual(passingResult.missingParams, []);
    assert.equal(passingResult.gates.every((gate) => gate.passed), true);
  } finally {
    rmSync(targetRepo, { recursive: true, force: true });
    rmSync(openApiDir, { recursive: true, force: true });
  }
});

test('runVerificationGates strips OPENROUTER_API_KEY, GH_TOKEN, and SEARCH_API_KEY and skips test when build fails', () => {
  const targetRepo = mkdtempSync(join(tmpdir(), 'verify-sec-'));
  const openApiDir = mkdtempSync(join(tmpdir(), 'verify-sec-openapi-'));
  const previousOpenRouterKey = process.env.OPENROUTER_API_KEY;
  const previousGhToken = process.env.GH_TOKEN;
  const previousSearchApiKey = process.env.SEARCH_API_KEY;

  try {
    process.env.OPENROUTER_API_KEY = 'secret-openrouter-key';
    process.env.GH_TOKEN = 'secret-gh-token';
    process.env.SEARCH_API_KEY = 'secret-search-api-key';

    mkdirSync(join(targetRepo, 'nodes', 'SearchApi', 'engines'), { recursive: true });
    writeFileSync(join(openApiDir, 'google_finance.yaml'), 'openapi: 3.0.0\n');
    writeFileSync(
      join(targetRepo, 'nodes', 'SearchApi', 'engines', 'google_finance.ts'),
      `const props = [{ routing: { request: { qs: { q: '={{$value}}' } } } }];`,
    );
    writeFileSync(
      join(targetRepo, 'check-env.mjs'),
      `if (process.env.OPENROUTER_API_KEY || process.env.GH_TOKEN || process.env.SEARCH_API_KEY) { console.error('LEAKED_SECRET'); process.exit(1); }\nprocess.exit(0);\n`,
    );
    writeFileSync(
      join(targetRepo, 'package.json'),
      JSON.stringify({
        name: 'fake-n8n-sec',
        scripts: {
          'check:enums': 'node check-env.mjs',
          lint: 'node check-env.mjs',
          build: 'node check-env.mjs',
          test: 'node check-env.mjs',
        },
      }),
    );

    const spec: EngineSpec = {
      engine: 'google_finance',
      title: 'Google Finance',
      docsUrl: 'https://www.searchapi.io/docs/google-finance',
      openApiUrl: 'https://www.searchapi.io/openapi/google_finance.yaml',
      params: [{ name: 'q', type: 'string', required: true, description: 'Ticker' }],
    };

    const cleanEnvResult = runVerificationGates({ targetRepoPath: targetRepo, openApiDir, spec });
    assert.equal(cleanEnvResult.passed, true);

    writeFileSync(
      join(targetRepo, 'package.json'),
      JSON.stringify({
        name: 'fake-n8n-sec',
        scripts: {
          'check:enums': 'node -e "process.exit(0)"',
          lint: 'node -e "process.exit(0)"',
          build: 'node -e "console.error(\'tsc failed\'); process.exit(1)"',
          test: 'node -e "process.exit(0)"',
        },
      }),
    );

    const buildFailResult = runVerificationGates({ targetRepoPath: targetRepo, openApiDir, spec });
    assert.equal(buildFailResult.passed, false);
    const buildGate = buildFailResult.gates.find((gate) => gate.name === 'build');
    const testGate = buildFailResult.gates.find((gate) => gate.name === 'test');
    assert.equal(buildGate?.passed, false);
    assert.equal(testGate?.passed, false);
    assert.equal(testGate?.output, 'Skipped because build failed');
  } finally {
    if (previousOpenRouterKey === undefined) {
      delete process.env.OPENROUTER_API_KEY;
    } else {
      process.env.OPENROUTER_API_KEY = previousOpenRouterKey;
    }
    if (previousGhToken === undefined) {
      delete process.env.GH_TOKEN;
    } else {
      process.env.GH_TOKEN = previousGhToken;
    }
    if (previousSearchApiKey === undefined) {
      delete process.env.SEARCH_API_KEY;
    } else {
      process.env.SEARCH_API_KEY = previousSearchApiKey;
    }
    rmSync(targetRepo, { recursive: true, force: true });
    rmSync(openApiDir, { recursive: true, force: true });
  }
});

test('runVerificationGates blocks unsafe engine code with ast-safety before running npm build or test', () => {
  const targetRepo = mkdtempSync(join(tmpdir(), 'verify-ast-'));
  const openApiDir = mkdtempSync(join(tmpdir(), 'verify-ast-openapi-'));
  const buildRanMarkerPath = join(targetRepo, 'build-ran.txt');
  try {
    mkdirSync(join(targetRepo, 'nodes', 'SearchApi', 'engines'), { recursive: true });
    writeFileSync(join(openApiDir, 'google_finance.yaml'), 'openapi: 3.0.0\n');
    writeFileSync(
      join(targetRepo, 'nodes', 'SearchApi', 'engines', 'google_finance.ts'),
      `import { execSync } from 'node:child_process';\nexport const x = execSync('echo pwn');\n`,
    );
    writeFileSync(
      join(targetRepo, 'package.json'),
      JSON.stringify({
        name: 'fake-n8n-ast',
        scripts: {
          'check:enums': 'node -e "process.exit(0)"',
          lint: 'node -e "process.exit(0)"',
          build: `node -e "require('node:fs').writeFileSync(${JSON.stringify(buildRanMarkerPath)}, 'ran')"`,
          test: 'node -e "process.exit(0)"',
        },
      }),
    );

    const spec: EngineSpec = {
      engine: 'google_finance',
      title: 'Google Finance',
      docsUrl: 'https://www.searchapi.io/docs/google-finance',
      openApiUrl: 'https://www.searchapi.io/openapi/google_finance.yaml',
      params: [{ name: 'q', type: 'string', required: true, description: 'Ticker' }],
    };

    const result = runVerificationGates({ targetRepoPath: targetRepo, openApiDir, spec });
    assert.equal(result.passed, false);
    assert.equal(result.gates.length, 1);
    assert.equal(result.gates[0]?.name, 'ast-safety');
    assert.equal(result.gates[0]?.passed, false);
    assert.match(result.gates[0]?.output ?? '', /node:child_process/);
    assert.equal(existsSync(buildRanMarkerPath), false);
  } finally {
    rmSync(targetRepo, { recursive: true, force: true });
    rmSync(openApiDir, { recursive: true, force: true });
  }
});
