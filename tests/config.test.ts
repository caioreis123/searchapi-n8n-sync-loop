import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, assertLoopEnabled, assertWithinBudget } from '../src/config.js';

test('loadConfig defaults loopEnabled to false and sets safe defaults', () => {
  const config = loadConfig({});
  assert.equal(config.loopEnabled, false);
  assert.equal(config.primaryModel, 'anthropic/claude-haiku-4.5');
  assert.equal(config.escalationModel, 'anthropic/claude-sonnet-4.5');
  assert.equal(config.maxCostUsd, 0.5);
  assert.equal(config.maxRetries, 2);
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
