import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  classifyGateFailure,
  renderAsciiTraceTree,
  type TraceSpan,
} from '../src/runner/trace.js';
import { computeWilsonInterval } from '../src/evals/run-evals.js';

test('classifyGateFailure maps every gate and failure output to FailureCategory', () => {
  assert.equal(classifyGateFailure('catalog-group'), 'catalog_group');
  assert.equal(classifyGateFailure('omit-when-zero'), 'omit_when_zero');
  assert.equal(classifyGateFailure('ux-quality'), 'ux_quality');
  assert.equal(classifyGateFailure('check:enums'), 'enum_strict');
  assert.equal(classifyGateFailure('lint'), 'eslint');
  assert.equal(classifyGateFailure('build'), 'tsc_build');
  assert.equal(classifyGateFailure('test'), 'unit_test');
  assert.equal(classifyGateFailure('openapi-parity'), 'openapi_parity');
  assert.equal(classifyGateFailure('ast-safety'), 'ast_safety');
  assert.equal(classifyGateFailure('live-api-smoke'), 'live_api_smoke');
  assert.equal(classifyGateFailure('live_api_smoke'), 'live_api_smoke');
  assert.equal(classifyGateFailure('budget'), 'budget_cap');
  assert.equal(classifyGateFailure('schema'), 'schema_parse');
  assert.equal(classifyGateFailure('json-parse'), 'schema_parse');
  assert.equal(classifyGateFailure('llm', 'Invalid JSON schema response'), 'schema_parse');
  assert.equal(classifyGateFailure('custom-gate', 'unexpected error'), 'unknown');
});

test('renderAsciiTraceTree renders 3-level spans with hierarchy, status, durations, and attributes', () => {
  assert.equal(renderAsciiTraceTree([]), '(no trace spans)');

  const spans: TraceSpan[] = [
    {
      spanId: 'run-1:run',
      parentSpanId: null,
      level: 'run',
      name: 'run-1',
      startedAt: '2026-12-09T00:00:00.000Z',
      durationMs: 250,
      status: 'ok',
      attributes: { engine: 'google_finance' },
    },
    {
      spanId: 'run-1:stage:detect',
      parentSpanId: 'run-1:run',
      level: 'stage',
      name: 'detect',
      startedAt: '2026-12-09T00:00:00.010Z',
      durationMs: 20,
      status: 'ok',
    },
    {
      spanId: 'run-1:stage:plan',
      parentSpanId: 'run-1:run',
      level: 'stage',
      name: 'plan',
      startedAt: '2026-12-09T00:00:00.030Z',
      durationMs: 180,
      status: 'ok',
    },
    {
      spanId: 'run-1:stage:plan:attempt-0',
      parentSpanId: 'run-1:stage:plan',
      level: 'attempt',
      name: 'attempt-0',
      startedAt: '2026-12-09T00:00:00.030Z',
      durationMs: 80,
      status: 'error',
      attributes: { model: 'haiku' },
    },
    {
      spanId: 'run-1:stage:plan:attempt-1',
      parentSpanId: 'run-1:stage:plan',
      level: 'attempt',
      name: 'attempt-1',
      startedAt: '2026-12-09T00:00:00.110Z',
      durationMs: 100,
      status: 'ok',
      attributes: { model: 'sonnet' },
    },
  ];

  const tree = renderAsciiTraceTree(spans);
  const lines = tree.split('\n');
  assert.equal(lines.length, 5);
  assert.equal(lines[0], '[run] run-1 (ok, 250ms) {engine=google_finance}');
  assert.equal(lines[1], '├─ [stage] detect (ok, 20ms)');
  assert.equal(lines[2], '└─ [stage] plan (ok, 180ms)');
  assert.equal(lines[3], '   ├─ [attempt] attempt-0 (error, 80ms) {model=haiku}');
  assert.equal(lines[4], '   └─ [attempt] attempt-1 (ok, 100ms) {model=sonnet}');
});

test('computeWilsonInterval calculates accurate 95% confidence intervals across edge cases', () => {
  assert.deepEqual(computeWilsonInterval(0, 0), { lower: 0, upper: 0 });

  const allPassed = computeWilsonInterval(5, 5);
  assert.ok(allPassed.lower > 0.56 && allPassed.lower < 0.57);
  assert.equal(allPassed.upper, 1);

  const nonePassed = computeWilsonInterval(0, 5);
  assert.equal(nonePassed.lower, 0);
  assert.ok(nonePassed.upper > 0.43 && nonePassed.upper < 0.44);

  const halfPassed = computeWilsonInterval(5, 10);
  assert.ok(Math.abs(halfPassed.lower - 0.2366) < 0.001);
  assert.ok(Math.abs(halfPassed.upper - 0.7634) < 0.001);

  const highN = computeWilsonInterval(95, 100);
  assert.ok(highN.lower > 0.88 && highN.lower < 0.9);
  assert.ok(highN.upper > 0.97 && highN.upper < 0.99);
});

test('CLI trace command reads audit JSON and prints ASCII trace tree', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'cli-trace-'));
  try {
    const auditPath = join(tempDir, 'run-cli.json');
    writeFileSync(
      auditPath,
      JSON.stringify({
        runId: 'run-cli',
        trace: [
          {
            spanId: 'run-cli:run',
            parentSpanId: null,
            level: 'run',
            name: 'run-cli',
            startedAt: '2026-12-09T00:00:00.000Z',
            durationMs: 42,
            status: 'ok',
          },
          {
            spanId: 'run-cli:stage:detect',
            parentSpanId: 'run-cli:run',
            level: 'stage',
            name: 'detect',
            startedAt: '2026-12-09T00:00:00.005Z',
            durationMs: 12,
            status: 'ok',
          },
        ],
      }),
      'utf8',
    );

    const result = spawnSync('npx', ['tsx', 'src/cli.ts', 'trace', auditPath], {
      cwd: process.cwd(),
      encoding: 'utf8',
    });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /\[run\] run-cli \(ok, 42ms\)/);
    assert.match(result.stdout, /└─ \[stage\] detect \(ok, 12ms\)/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
