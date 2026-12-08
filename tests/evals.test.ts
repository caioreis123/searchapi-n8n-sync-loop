import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeParamMetrics, renderScorecardMarkdown } from '../src/evals/run-evals.js';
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
