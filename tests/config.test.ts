import { resolve } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, assertLoopEnabled, assertWithinBudget } from '../src/config.js';
import { parseCliArgs, resolveEvalModels } from '../src/cli.js';

test('loadConfig defaults loopEnabled to false and sets safe defaults', () => {
  const config = loadConfig({});
  assert.equal(config.loopEnabled, false);
  assert.equal(config.llmProvider, 'openrouter');
  assert.equal(config.primaryModel, 'openai/gpt-6-luna');
  assert.equal(config.escalationModel, 'anthropic/claude-sonnet-4.5');
  assert.equal(config.maxCostUsd, 0.5);
  assert.equal(config.costSpikeMultiplier, 100);
  assert.equal(config.baselineCostUsd, undefined);
  assert.equal(config.costAlertWebhookUrl, '');
  assert.equal(config.maxRetries, 2);
  assert.equal(config.costLedgerPath, resolve(process.cwd(), 'metrics/cost-ledger.jsonl'));
  assert.equal(config.anthropicApiKey, '');
  assert.equal(config.anthropicBaseUrl, 'https://api.anthropic.com');
  assert.equal(config.searchApiKey, '');
  assert.equal(loadConfig({ SEARCH_API_KEY: '  sa-key-123  ' }).searchApiKey, 'sa-key-123');
  assert.equal(config.sandboxTests, false);
  assert.equal(config.sandboxDockerImage, 'node:22-slim');

  const sandboxConfig = loadConfig({
    SANDBOX_TESTS: 'true',
    SANDBOX_DOCKER_IMAGE: ' node:22-alpine ',
  });
  assert.equal(sandboxConfig.sandboxTests, true);
  assert.equal(sandboxConfig.sandboxDockerImage, 'node:22-alpine');
  assert.equal(loadConfig({ SANDBOX_TESTS: 'false', SANDBOX_DOCKER_IMAGE: '   ' }).sandboxTests, false);
  assert.equal(loadConfig({ SANDBOX_DOCKER_IMAGE: '   ' }).sandboxDockerImage, 'node:22-slim');
});

test('loadConfig supports LLM_PROVIDER=claude-cli with Claude defaults and rejects unknown providers', () => {
  const claudeConfig = loadConfig({ LLM_PROVIDER: 'claude-cli' });
  assert.equal(claudeConfig.llmProvider, 'claude-cli');
  assert.equal(claudeConfig.primaryModel, 'haiku');
  assert.equal(claudeConfig.escalationModel, 'sonnet');

  const overriddenClaudeConfig = loadConfig({
    LLM_PROVIDER: 'claude-cli',
    OPENROUTER_PRIMARY_MODEL: 'sonnet',
    OPENROUTER_ESCALATION_MODEL: 'opus',
  });
  assert.equal(overriddenClaudeConfig.primaryModel, 'sonnet');
  assert.equal(overriddenClaudeConfig.escalationModel, 'opus');

  assert.throws(() => loadConfig({ LLM_PROVIDER: 'invalid' }), /Invalid LLM_PROVIDER/);
});

test('loadConfig accepts MAX_COST_USD=0 and rejects invalid or negative MAX_COST_USD', () => {
  const zeroCapConfig = loadConfig({ MAX_COST_USD: '0' });
  assert.equal(zeroCapConfig.maxCostUsd, 0);
  assert.throws(() => assertWithinBudget(0, zeroCapConfig.maxCostUsd), /Budget cap exceeded/);

  assert.throws(() => loadConfig({ MAX_COST_USD: '-0.1' }), /Invalid MAX_COST_USD/);
  assert.throws(() => loadConfig({ MAX_COST_USD: 'not-a-number' }), /Invalid MAX_COST_USD/);
  assert.throws(() => loadConfig({ MAX_COST_USD: 'Infinity' }), /Invalid MAX_COST_USD/);
});

test('loadConfig parses COST_SPIKE_MULTIPLIER, BASELINE_COST_USD, and COST_ALERT_WEBHOOK_URL and rejects invalid values', () => {
  const customConfig = loadConfig({
    COST_SPIKE_MULTIPLIER: '5',
    BASELINE_COST_USD: '0.025',
    COST_ALERT_WEBHOOK_URL: ' https://hooks.slack.com/services/A/B/C ',
  });
  assert.equal(customConfig.costSpikeMultiplier, 5);
  assert.equal(customConfig.baselineCostUsd, 0.025);
  assert.equal(customConfig.costAlertWebhookUrl, 'https://hooks.slack.com/services/A/B/C');

  const customLedgerConfig = loadConfig({
    COST_LEDGER_PATH: '/tmp/custom-ledger.jsonl',
  });
  assert.equal(customLedgerConfig.costLedgerPath, '/tmp/custom-ledger.jsonl');

  assert.throws(() => loadConfig({ COST_SPIKE_MULTIPLIER: '0' }), /Invalid COST_SPIKE_MULTIPLIER/);
  assert.throws(() => loadConfig({ COST_SPIKE_MULTIPLIER: '-2' }), /Invalid COST_SPIKE_MULTIPLIER/);
  assert.throws(() => loadConfig({ COST_SPIKE_MULTIPLIER: 'abc' }), /Invalid COST_SPIKE_MULTIPLIER/);
  assert.throws(() => loadConfig({ COST_SPIKE_MULTIPLIER: 'Infinity' }), /Invalid COST_SPIKE_MULTIPLIER/);

  assert.throws(() => loadConfig({ BASELINE_COST_USD: '0' }), /Invalid BASELINE_COST_USD/);
  assert.throws(() => loadConfig({ BASELINE_COST_USD: '-0.01' }), /Invalid BASELINE_COST_USD/);
  assert.throws(() => loadConfig({ BASELINE_COST_USD: 'nan' }), /Invalid BASELINE_COST_USD/);
  assert.throws(() => loadConfig({ BASELINE_COST_USD: 'Infinity' }), /Invalid BASELINE_COST_USD/);
});

test('assertLoopEnabled throws when LOOP_ENABLED is not true', () => {
  const disabledConfig = loadConfig({ LOOP_ENABLED: 'false' });
  assert.throws(() => assertLoopEnabled(disabledConfig), /LOOP_ENABLED/);

  const enabledConfig = loadConfig({ LOOP_ENABLED: 'true' });
  assert.doesNotThrow(() => assertLoopEnabled(enabledConfig));
});

test('assertWithinBudget throws when spentUsd meets or exceeds maxCostUsd', () => {
  assert.doesNotThrow(() => assertWithinBudget(0.12, 0.5));
  assert.throws(() => assertWithinBudget(0.5, 0.5), /Budget cap exceeded/);
  assert.throws(() => assertWithinBudget(0.75, 0.5), /Budget cap exceeded/);
});

test('parseCliArgs supports --engine, --dry-run, --batch, --offline, --models, --runs, --min-pass-rate, and trace path and rejects invalid values', () => {
  assert.deepEqual(parseCliArgs(['node', 'cli.ts', 'detect', '--engine', 'google_finance']), {
    command: 'detect',
    targetEngine: 'google_finance',
    dryRun: false,
    batch: false,
    offline: false,
    models: undefined,
    runs: 1,
    minPassRate: undefined,
    traceFilePath: undefined,
  });
  assert.deepEqual(parseCliArgs(['node', 'cli.ts', 'run', '--engine=google_jobs', '--dry-run', '--offline']), {
    command: 'run',
    targetEngine: 'google_jobs',
    dryRun: true,
    batch: false,
    offline: true,
    models: undefined,
    runs: 1,
    minPassRate: undefined,
    traceFilePath: undefined,
  });
  assert.deepEqual(parseCliArgs(['node', 'cli.ts', 'eval', '--batch', '--runs', '3', '--min-pass-rate', '0.8']), {
    command: 'eval',
    targetEngine: undefined,
    dryRun: false,
    batch: true,
    offline: false,
    models: undefined,
    runs: 3,
    minPassRate: 0.8,
    traceFilePath: undefined,
  });
  assert.deepEqual(
    parseCliArgs(['node', 'cli.ts', 'eval', '--models', 'haiku, sonnet ,opus', '--runs=2', '--min-pass-rate=1']),
    {
      command: 'eval',
      targetEngine: undefined,
      dryRun: false,
      batch: false,
      offline: false,
      models: ['haiku', 'sonnet', 'opus'],
      runs: 2,
      minPassRate: 1,
      traceFilePath: undefined,
    },
  );
  assert.deepEqual(
    parseCliArgs(['node', 'cli.ts', 'eval', '--models=anthropic/claude-haiku-4.5,openai/gpt-4o']),
    {
      command: 'eval',
      targetEngine: undefined,
      dryRun: false,
      batch: false,
      offline: false,
      models: ['anthropic/claude-haiku-4.5', 'openai/gpt-4o'],
      runs: 1,
      minPassRate: undefined,
      traceFilePath: undefined,
    },
  );
  assert.deepEqual(parseCliArgs(['node', 'cli.ts', 'trace', 'audit-logs/run-123.json']), {
    command: 'trace',
    targetEngine: undefined,
    dryRun: false,
    batch: false,
    offline: false,
    models: undefined,
    runs: 1,
    minPassRate: undefined,
    traceFilePath: 'audit-logs/run-123.json',
  });

  assert.throws(() => parseCliArgs(['node', 'cli.ts', 'run', '--engine']), /--engine requires a value/);
  assert.throws(() => parseCliArgs(['node', 'cli.ts', 'run', '--engine', '--dry-run']), /--engine requires a value/);
  assert.throws(() => parseCliArgs(['node', 'cli.ts', 'run', '--engine=']), /--engine= requires a non-empty value/);
  assert.throws(() => parseCliArgs(['node', 'cli.ts', 'run', '--engine', '../evil']), /Invalid engine name/);
  assert.throws(() => parseCliArgs(['node', 'cli.ts', 'run', '--engine=Google-Jobs']), /Invalid engine name/);
  assert.throws(() => parseCliArgs(['node', 'cli.ts', 'eval', '--models']), /--models requires a value/);
  assert.throws(() => parseCliArgs(['node', 'cli.ts', 'eval', '--models', '--batch']), /--models requires a value/);
  assert.throws(() => parseCliArgs(['node', 'cli.ts', 'eval', '--models=']), /--models= requires a non-empty value/);
  assert.throws(() => parseCliArgs(['node', 'cli.ts', 'eval', '--models', ' , ']), /--models requires at least one model/);
  assert.throws(() => parseCliArgs(['node', 'cli.ts', 'eval', '--runs']), /--runs requires an integer/);
  assert.throws(() => parseCliArgs(['node', 'cli.ts', 'eval', '--runs', '0']), /integer >= 1/);
  assert.throws(() => parseCliArgs(['node', 'cli.ts', 'eval', '--runs=1.5']), /integer >= 1/);
  assert.throws(() => parseCliArgs(['node', 'cli.ts', 'eval', '--runs=']), /--runs= requires a non-empty value/);
  assert.throws(() => parseCliArgs(['node', 'cli.ts', 'eval', '--min-pass-rate']), /--min-pass-rate requires a value/);
  assert.throws(() => parseCliArgs(['node', 'cli.ts', 'eval', '--min-pass-rate', '1.2']), /between 0 and 1/);
  assert.throws(() => parseCliArgs(['node', 'cli.ts', 'eval', '--min-pass-rate=-0.1']), /between 0 and 1/);
  assert.throws(() => parseCliArgs(['node', 'cli.ts', 'eval', '--min-pass-rate=']), /--min-pass-rate= requires a non-empty value/);
});

test('resolveEvalModels prefers CLI --models and falls back to EVAL_MODELS env var', () => {
  assert.deepEqual(resolveEvalModels(['sonnet'], { EVAL_MODELS: 'haiku,opus' }), ['sonnet']);
  assert.deepEqual(resolveEvalModels(undefined, { EVAL_MODELS: 'haiku, sonnet, opus' }), [
    'haiku',
    'sonnet',
    'opus',
  ]);
  assert.equal(resolveEvalModels(undefined, { EVAL_MODELS: '  ' }), undefined);
  assert.equal(resolveEvalModels(undefined, {}), undefined);
});
