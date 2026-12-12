import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import type { LoopConfig } from '../config.js';
import { IGNORED_EXTRA_PARAMS } from '../detector/drift.js';
import { extractQueryParamsFromEngineSource, inspectTargetRepo } from '../detector/inspect-repo.js';
import { emitEngineFile } from '../generator/emit-engine.js';
import { emitEngineTestFile } from '../generator/emit-test.js';
import { parseGroupsTsContent, validateEnginePlan } from '../generator/validate-plan.js';
import { AnthropicBatchClient } from '../llm/anthropic-batch.js';
import type { GenerationPrompts } from '../llm/prompt.js';
import { resolveGeneratedFiles } from '../llm/schema.js';
import { fetchOpenApiSpecs } from '../openapi/discover.js';
import type { EngineSpec } from '../openapi/parse.js';
import { applyGeneratedFiles, patchCatalogFiles } from '../runner/apply.js';
import { buildPlanPromptsForRepo, runSyncLoop } from '../runner/loop.js';
import { runVerificationGates } from '../runner/verify.js';
import { REPLAY_EVAL_FIXTURES, type EvalFixture } from './fixtures.js';

const GIT_COMMAND = 'git';
const UTF8_ENCODING = 'utf8';
const EVAL_OUTPUT_DIR_NAME = 'eval-output';
const EVAL_RESULTS_FILE_NAME = 'eval-results.json';
const SCORECARD_FILE_NAME = 'scorecard.md';
const COST_LEDGER_FILE_NAME = 'cost-ledger.jsonl';
const WORKTREE_PREFIX = 'eval-';
const CACHE_PREFIX = 'eval-cache-';
const AUDIT_PREFIX = 'eval-audit-';
const NODE_MODULES_DIR_NAME = 'node_modules';
const SYMLINK_DIR_TYPE = 'dir';
const NODES_DIR_NAME = 'nodes';
const SEARCH_API_DIR_NAME = 'SearchApi';
const ENGINES_DIR_NAME = 'engines';
const SHARED_DIR_NAME = 'shared';
const TEST_DIR_NAME = 'test';
const INDEX_FILE_NAME = 'index.ts';
const GROUPS_FILE_NAME = 'groups.ts';
const ACTIONS_FILE_NAME = 'actions.ts';
const TYPESCRIPT_EXTENSION = '.ts';
const TEST_EXTENSION = '.test.mjs';
const STATUS_VERIFIED_DRY_RUN = 'verified_dry_run';
const PERCENT_MULTIPLIER = 100;
const PERCENT_PRECISION = 0;
const PASS_RATE_PRECISION = 1;
const USD_PRECISION = 4;
const JSON_INDENT_SPACES = 2;
const LABEL_PASS = 'PASS';
const LABEL_FAIL = 'FAIL';
const OPENAPI_SUBDIR = 'openapi';
const YAML_EXTENSION = '.yaml';
const WILSON_Z_SCORE_95 = 1.96;
const DEFAULT_EVAL_RUNS = 1;
const HALF_DIVISOR = 2;
const QUARTER_MULTIPLIER = 4;

export interface EvalCaseResult {
  engine: string;
  model: string;
  passedGates: boolean;
  groupMatch: boolean;
  paramRecall: number;
  paramPrecision: number;
  attempts: number;
  costUsd: number;
  durationMs: number;
  runIndex?: number;
}

export function computeWilsonInterval(passes: number, total: number): { lower: number; upper: number } {
  if (total <= 0) {
    return { lower: 0, upper: 0 };
  }
  const clampedPasses = Math.max(0, Math.min(passes, total));
  const proportion = clampedPasses / total;
  const zSquared = WILSON_Z_SCORE_95 * WILSON_Z_SCORE_95;
  const denominator = 1 + zSquared / total;
  const center = (proportion + zSquared / (HALF_DIVISOR * total)) / denominator;
  const margin =
    (WILSON_Z_SCORE_95 *
      Math.sqrt((proportion * (1 - proportion)) / total + zSquared / (QUARTER_MULTIPLIER * total * total))) /
    denominator;
  return {
    lower: Math.max(0, center - margin),
    upper: Math.min(1, center + margin),
  };
}

export function findEngineGroupValue(groupsTsContent: string, engine: string): string | null {
  const groups = parseGroupsTsContent(groupsTsContent);
  for (const group of groups) {
    if (group.engines.includes(engine)) {
      return group.value || null;
    }
  }
  return null;
}

export function computeParamMetrics(
  expectedParams: string[],
  actualParams: string[],
): { recall: number; precision: number } {
  const expectedSet = new Set(expectedParams.filter((paramName) => !IGNORED_EXTRA_PARAMS.has(paramName)));
  const actualSet = new Set(actualParams.filter((paramName) => !IGNORED_EXTRA_PARAMS.has(paramName)));
  const matchedCount = [...expectedSet].filter((paramName) => actualSet.has(paramName)).length;
  const recall = expectedSet.size === 0 ? 1 : matchedCount / expectedSet.size;
  const precision =
    actualSet.size === 0 ? (expectedSet.size === 0 ? 1 : 0) : matchedCount / actualSet.size;
  return { recall, precision };
}

interface TextSpan {
  start: number;
  end: number;
}

function advancePastOptionalComma(sourceText: string, position: number): number {
  let cursor = position;
  while (cursor < sourceText.length && (sourceText[cursor] === ' ' || sourceText[cursor] === '\t')) {
    cursor += 1;
  }
  if (sourceText[cursor] === ',') {
    return cursor + 1;
  }
  return position;
}

function createNodeRemovalSpan(
  sourceText: string,
  items: readonly ts.Node[],
  targetIndex: number,
): TextSpan {
  const targetNode = items[targetIndex]!;
  if (items.length === 1 || targetIndex < items.length - 1) {
    return {
      start: targetNode.getFullStart(),
      end: advancePastOptionalComma(sourceText, targetNode.getEnd()),
    };
  }
  const previousNode = items[targetIndex - 1]!;
  return {
    start: previousNode.getEnd(),
    end: targetNode.getEnd(),
  };
}

function applyTextRemovals(sourceText: string, spans: TextSpan[]): string {
  const sortedSpans = [...spans].sort((left, right) => right.start - left.start);
  let updated = sourceText;
  for (const span of sortedSpans) {
    updated = `${updated.slice(0, span.start)}${updated.slice(span.end)}`;
  }
  return updated;
}

function getObjectPropertyName(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
    return name.text;
  }
  return undefined;
}

function stripEngineFromActionsSource(sourceText: string, filePath: string, engine: string): string {
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const spans: TextSpan[] = [];

  function visit(node: ts.Node): void {
    if (ts.isObjectLiteralExpression(node)) {
      node.properties.forEach((property, index) => {
        if (ts.isPropertyAssignment(property) && getObjectPropertyName(property.name) === engine) {
          spans.push(createNodeRemovalSpan(sourceText, node.properties, index));
        }
      });
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return spans.length > 0 ? applyTextRemovals(sourceText, spans) : sourceText;
}

function stripEngineFromGroupsSource(sourceText: string, filePath: string, engine: string): string {
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const spans: TextSpan[] = [];

  function visit(node: ts.Node): void {
    if (ts.isArrayLiteralExpression(node)) {
      node.elements.forEach((element, index) => {
        if (ts.isStringLiteral(element) && element.text === engine) {
          const parentProp = node.parent;
          const groupObject = parentProp && ts.isPropertyAssignment(parentProp) ? parentProp.parent : undefined;
          const outerArray = groupObject && ts.isObjectLiteralExpression(groupObject) ? groupObject.parent : undefined;

          if (node.elements.length === 1 && outerArray && ts.isArrayLiteralExpression(outerArray)) {
            const groupIndex = outerArray.elements.indexOf(groupObject as ts.ObjectLiteralExpression);
            if (groupIndex !== -1) {
              spans.push(createNodeRemovalSpan(sourceText, outerArray.elements, groupIndex));
              return;
            }
          }
          spans.push(createNodeRemovalSpan(sourceText, node.elements, index));
        }
      });
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return spans.length > 0 ? applyTextRemovals(sourceText, spans) : sourceText;
}

export function stripEngineFromCatalog(worktreeDir: string, engine: string): void {
  const indexPath = join(worktreeDir, NODES_DIR_NAME, SEARCH_API_DIR_NAME, ENGINES_DIR_NAME, INDEX_FILE_NAME);
  const indexBoundaryPattern = new RegExp(`\\b${engine}\\b`);
  const indexContent = readFileSync(indexPath, UTF8_ENCODING)
    .split('\n')
    .filter((line) => !indexBoundaryPattern.test(line))
    .join('\n');
  writeFileSync(indexPath, indexContent, UTF8_ENCODING);

  const groupsPath = join(worktreeDir, NODES_DIR_NAME, SEARCH_API_DIR_NAME, SHARED_DIR_NAME, GROUPS_FILE_NAME);
  const groupsContent = stripEngineFromGroupsSource(readFileSync(groupsPath, UTF8_ENCODING), groupsPath, engine);
  writeFileSync(groupsPath, groupsContent, UTF8_ENCODING);

  const actionsPath = join(worktreeDir, NODES_DIR_NAME, SEARCH_API_DIR_NAME, SHARED_DIR_NAME, ACTIONS_FILE_NAME);
  const actionsContent = stripEngineFromActionsSource(readFileSync(actionsPath, UTF8_ENCODING), actionsPath, engine);
  writeFileSync(actionsPath, actionsContent, UTF8_ENCODING);

  const existingTestPath = join(worktreeDir, TEST_DIR_NAME, `${engine}${TEST_EXTENSION}`);
  if (existsSync(existingTestPath)) {
    rmSync(existingTestPath);
  }
}

const BATCH_DISCOUNT_MULTIPLIER = 0.5;

function hasRepeatedModelEnginePairs(results: EvalCaseResult[]): boolean {
  const seenPairs = new Set<string>();
  for (const entry of results) {
    const pairKey = `${entry.model}::${entry.engine}`;
    if (seenPairs.has(pairKey)) {
      return true;
    }
    seenPairs.add(pairKey);
  }
  return false;
}

export function renderScorecardMarkdown(
  results: EvalCaseResult[],
  options: { runs?: number } = {},
): string {
  const header = [
    '# Replay Eval Scorecard',
    '',
    '| Model | Engine | Gates Passed | Group Match | Param Recall | Param Precision | Attempts | Cost (USD) | Est. Batch (50%) | Duration (ms) |',
    '|---|---|---|---|---:|---:|---:|---:|---:|---:|',
  ];
  const rows = results.map((entry) => {
    const gateLabel = entry.passedGates ? LABEL_PASS : LABEL_FAIL;
    const groupMatchLabel = entry.groupMatch ? LABEL_PASS : LABEL_FAIL;
    const recallPercent = (entry.paramRecall * PERCENT_MULTIPLIER).toFixed(PERCENT_PRECISION);
    const precisionPercent = (entry.paramPrecision * PERCENT_MULTIPLIER).toFixed(PERCENT_PRECISION);
    const formattedCost = entry.costUsd.toFixed(USD_PRECISION);
    const formattedBatchCost = (entry.costUsd * BATCH_DISCOUNT_MULTIPLIER).toFixed(USD_PRECISION);
    return `| \`${entry.model}\` | \`${entry.engine}\` | ${gateLabel} | ${groupMatchLabel} | ${recallPercent}% | ${precisionPercent}% | ${entry.attempts} | $${formattedCost} | $${formattedBatchCost} | ${entry.durationMs} |`;
  });

  const modelGroups = new Map<string, EvalCaseResult[]>();
  for (const entry of results) {
    const list = modelGroups.get(entry.model) ?? [];
    list.push(entry);
    modelGroups.set(entry.model, list);
  }

  const includeStdCost = (options.runs ?? DEFAULT_EVAL_RUNS) > DEFAULT_EVAL_RUNS || hasRepeatedModelEnginePairs(results);
  const summaryHeader = includeStdCost
    ? [
        '',
        '## Per-Model Summary',
        '',
        '| Model | Gates Passed | Group Match | Pass Rate (95% CI) | Total Sync Cost | Avg / Engine | Std Cost | Est. Batch / Engine (50%) | Avg Duration / Engine (ms) |',
        '|---|---|---|---:|---:|---:|---:|---:|---:|',
      ]
    : [
        '',
        '## Per-Model Summary',
        '',
        '| Model | Gates Passed | Group Match | Pass Rate (95% CI) | Total Sync Cost | Avg / Engine | Est. Batch / Engine (50%) | Avg Duration / Engine (ms) |',
        '|---|---|---|---:|---:|---:|---:|---:|',
      ];

  const summaryRows = [...modelGroups.entries()].map(([model, entries]) => {
    const passedCount = entries.filter((item) => item.passedGates).length;
    const groupMatchCount = entries.filter((item) => item.groupMatch).length;
    const passRate = entries.length > 0 ? passedCount / entries.length : 0;
    const wilson = computeWilsonInterval(passedCount, entries.length);
    const passRateLabel = `${(passRate * PERCENT_MULTIPLIER).toFixed(PASS_RATE_PRECISION)}% [${(wilson.lower * PERCENT_MULTIPLIER).toFixed(PASS_RATE_PRECISION)}%-${(wilson.upper * PERCENT_MULTIPLIER).toFixed(PASS_RATE_PRECISION)}%]`;
    const totalCost = entries.reduce((sum, item) => sum + item.costUsd, 0);
    const avgCost = entries.length > 0 ? totalCost / entries.length : 0;
    const stdCost =
      entries.length > 0
        ? Math.sqrt(entries.reduce((sum, item) => sum + (item.costUsd - avgCost) ** HALF_DIVISOR, 0) / entries.length)
        : 0;
    const avgBatchCost = avgCost * BATCH_DISCOUNT_MULTIPLIER;
    const avgDuration = entries.length > 0
      ? Math.round(entries.reduce((sum, item) => sum + item.durationMs, 0) / entries.length)
      : 0;
    if (includeStdCost) {
      return `| \`${model}\` | ${passedCount}/${entries.length} | ${groupMatchCount}/${entries.length} | ${passRateLabel} | $${totalCost.toFixed(USD_PRECISION)} | $${avgCost.toFixed(USD_PRECISION)} | $${stdCost.toFixed(USD_PRECISION)} | $${avgBatchCost.toFixed(USD_PRECISION)} | ${avgDuration} |`;
    }
    return `| \`${model}\` | ${passedCount}/${entries.length} | ${groupMatchCount}/${entries.length} | ${passRateLabel} | $${totalCost.toFixed(USD_PRECISION)} | $${avgCost.toFixed(USD_PRECISION)} | $${avgBatchCost.toFixed(USD_PRECISION)} | ${avgDuration} |`;
  });

  return [...header, ...rows, ...summaryHeader, ...summaryRows, ''].join('\n');
}

interface PreparedEvalWorktree {
  worktreeDir: string;
  isolatedCacheDir: string;
  isolatedAuditDir: string;
  expectedPath: string;
  expectedParams: string[];
  expectedGroupValue: string | null;
}

interface PreparedBatchCase {
  fixtureIndex: number;
  customId: string;
  fixture: EvalFixture;
  startedAt: number;
  prepared: PreparedEvalWorktree;
  spec: EngineSpec;
  openApiDir: string;
  prompts: GenerationPrompts;
}

function createFailedEvalResult(engine: string, model: string, startedAt: number, attempts = 0, costUsd = 0): EvalCaseResult {
  return {
    engine,
    model,
    passedGates: false,
    groupMatch: false,
    paramRecall: 0,
    paramPrecision: 0,
    attempts,
    costUsd,
    durationMs: Date.now() - startedAt,
  };
}

function setupEvalWorktree(targetRepoPath: string, fixture: EvalFixture): PreparedEvalWorktree {
  const uniqueSuffix = `${fixture.engine}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const worktreeDir = join(tmpdir(), `${WORKTREE_PREFIX}${uniqueSuffix}`);
  const isolatedCacheDir = mkdtempSync(join(tmpdir(), `${CACHE_PREFIX}${fixture.engine}-`));
  const isolatedAuditDir = mkdtempSync(join(tmpdir(), `${AUDIT_PREFIX}${fixture.engine}-`));
  let worktreeCreated = false;

  try {
    const addWorktree = spawnSync(
      GIT_COMMAND,
      ['worktree', 'add', '--detach', worktreeDir, 'HEAD'],
      {
        cwd: targetRepoPath,
        encoding: UTF8_ENCODING,
      },
    );
    if (addWorktree.status !== 0) {
      throw new Error(`Failed to create eval worktree: ${addWorktree.stderr}`);
    }
    worktreeCreated = true;

    const sourceNodeModules = join(targetRepoPath, NODE_MODULES_DIR_NAME);
    if (existsSync(sourceNodeModules)) {
      symlinkSync(sourceNodeModules, join(worktreeDir, NODE_MODULES_DIR_NAME), SYMLINK_DIR_TYPE);
    }

    const expectedPath = join(
      worktreeDir,
      NODES_DIR_NAME,
      SEARCH_API_DIR_NAME,
      ENGINES_DIR_NAME,
      `${fixture.engine}${TYPESCRIPT_EXTENSION}`,
    );
    const expectedParams = extractQueryParamsFromEngineSource(readFileSync(expectedPath, UTF8_ENCODING));
    const groupsPath = join(
      worktreeDir,
      NODES_DIR_NAME,
      SEARCH_API_DIR_NAME,
      SHARED_DIR_NAME,
      GROUPS_FILE_NAME,
    );
    const expectedGroupValue = existsSync(groupsPath)
      ? findEngineGroupValue(readFileSync(groupsPath, UTF8_ENCODING), fixture.engine)
      : null;
    rmSync(expectedPath);
    stripEngineFromCatalog(worktreeDir, fixture.engine);

    return {
      worktreeDir,
      isolatedCacheDir,
      isolatedAuditDir,
      expectedPath,
      expectedParams,
      expectedGroupValue,
    };
  } catch (error) {
    if (worktreeCreated) {
      spawnSync(GIT_COMMAND, ['worktree', 'remove', '--force', worktreeDir], { cwd: targetRepoPath });
    }
    rmSync(isolatedCacheDir, { recursive: true, force: true });
    rmSync(isolatedAuditDir, { recursive: true, force: true });
    throw error;
  }
}

function cleanupEvalWorktree(targetRepoPath: string, prepared: PreparedEvalWorktree): void {
  spawnSync(GIT_COMMAND, ['worktree', 'remove', '--force', prepared.worktreeDir], {
    cwd: targetRepoPath,
  });
  rmSync(prepared.isolatedCacheDir, { recursive: true, force: true });
  rmSync(prepared.isolatedAuditDir, { recursive: true, force: true });
}

function seedOfflineOpenApiCache(sourceCacheDir: string, isolatedCacheDir: string, engine: string): void {
  const sourceYamlPath = join(sourceCacheDir, OPENAPI_SUBDIR, `${engine}${YAML_EXTENSION}`);
  if (!existsSync(sourceYamlPath)) {
    return;
  }
  const targetOpenApiDir = join(isolatedCacheDir, OPENAPI_SUBDIR);
  mkdirSync(targetOpenApiDir, { recursive: true });
  copyFileSync(sourceYamlPath, join(targetOpenApiDir, `${engine}${YAML_EXTENSION}`));
}

async function runBatchEvalsForModel(options: {
  config: LoopConfig;
  model: string;
  fixtures: EvalFixture[];
  fetchImpl?: typeof fetch;
  verifyImpl?: typeof runVerificationGates;
  batchClient?: AnthropicBatchClient;
  offline?: boolean;
}): Promise<EvalCaseResult[]> {
  const modelResults: Array<EvalCaseResult | undefined> = new Array(options.fixtures.length).fill(undefined);
  const preparedCases: PreparedBatchCase[] = [];

  for (let fixtureIndex = 0; fixtureIndex < options.fixtures.length; fixtureIndex += 1) {
    const fixture = options.fixtures[fixtureIndex]!;
    const startedAt = Date.now();
    let prepared: PreparedEvalWorktree | undefined;

    try {
      prepared = setupEvalWorktree(options.config.targetRepoPath, fixture);
      if (options.offline) {
        seedOfflineOpenApiCache(options.config.cacheDir, prepared.isolatedCacheDir, fixture.engine);
      }
      const { specs, openApiDir } = await fetchOpenApiSpecs({
        cacheDir: prepared.isolatedCacheDir,
        engines: [fixture.engine],
        fetchImpl: options.fetchImpl,
        offline: options.offline,
      });
      const spec = specs.find((item) => item.engine === fixture.engine);
      if (!spec) {
        throw new Error(`OpenAPI spec not found for engine "${fixture.engine}".`);
      }
      const repoEngines = inspectTargetRepo(prepared.worktreeDir);
      const prompts = buildPlanPromptsForRepo({
        targetRepoPath: prepared.worktreeDir,
        spec,
        repoEngines,
      });
      preparedCases.push({
        fixtureIndex,
        customId: fixture.engine,
        fixture,
        startedAt,
        prepared,
        spec,
        openApiDir,
        prompts,
      });
    } catch {
      if (prepared) {
        cleanupEvalWorktree(options.config.targetRepoPath, prepared);
      }
      modelResults[fixtureIndex] = createFailedEvalResult(fixture.engine, options.model, startedAt);
    }
  }

  if (preparedCases.length === 0) {
    return modelResults.map((entry, index) => entry ?? createFailedEvalResult(options.fixtures[index]!.engine, options.model, Date.now()));
  }

  const batchClient =
    options.batchClient ??
    new AnthropicBatchClient({
      apiKey: options.config.anthropicApiKey,
      baseUrl: options.config.anthropicBaseUrl,
      maxCostUsd: options.config.maxCostUsd,
      fetchImpl: options.fetchImpl,
    });
  const verifyFn = options.verifyImpl ?? runVerificationGates;

  try {
    const { id: batchId } = await batchClient.createBatch(
      preparedCases.map((entry) => ({
        customId: entry.customId,
        model: options.model,
        mode: 'plan' as const,
        systemPrompt: entry.prompts.systemPrompt,
        sharedContextPrompt: entry.prompts.sharedContextPrompt,
        userPrompt: entry.prompts.userPrompt,
      })),
    );
    const { resultsUrl } = await batchClient.pollBatch(batchId);
    const batchResults = await batchClient.fetchBatchResults(resultsUrl);

    for (const entry of preparedCases) {
      const itemResult = batchResults.get(entry.customId);
      const costUsd = itemResult?.usage?.costUsd ?? 0;

      if (!itemResult || !itemResult.succeeded || !itemResult.parsed) {
        modelResults[entry.fixtureIndex] = createFailedEvalResult(
          entry.fixture.engine,
          options.model,
          entry.startedAt,
          itemResult ? 1 : 0,
          costUsd,
        );
        continue;
      }

      try {
        const groupsPath = join(
          entry.prepared.worktreeDir,
          NODES_DIR_NAME,
          SEARCH_API_DIR_NAME,
          SHARED_DIR_NAME,
          GROUPS_FILE_NAME,
        );
        let filesToApply: Array<{ path: string; content: string }>;
        if (itemResult.parsed.plan) {
          const groupsTsContent = existsSync(groupsPath) ? readFileSync(groupsPath, UTF8_ENCODING) : '';
          const planValidation = validateEnginePlan({
            spec: entry.spec,
            plan: itemResult.parsed.plan,
            groupsTsContent,
            isNewEngine: true,
            targetParams: entry.spec.params,
          });
          if (!planValidation.passed) {
            modelResults[entry.fixtureIndex] = createFailedEvalResult(
              entry.fixture.engine,
              options.model,
              entry.startedAt,
              1,
              costUsd,
            );
            continue;
          }
          const emittedEngine = emitEngineFile(entry.spec, itemResult.parsed.plan, {
            targetRepoPath: entry.prepared.worktreeDir,
          });
          const emittedTest = emitEngineTestFile(entry.spec, emittedEngine.params);
          filesToApply = [
            {
              path: `${NODES_DIR_NAME}/${SEARCH_API_DIR_NAME}/${ENGINES_DIR_NAME}/${entry.fixture.engine}${TYPESCRIPT_EXTENSION}`,
              content: emittedEngine.content,
            },
            {
              path: `${TEST_DIR_NAME}/${entry.fixture.engine}${TEST_EXTENSION}`,
              content: emittedTest,
            },
          ];
        } else {
          filesToApply = resolveGeneratedFiles(itemResult.parsed, entry.fixture.engine);
        }
        applyGeneratedFiles(entry.prepared.worktreeDir, entry.fixture.engine, filesToApply);
        if (itemResult.parsed.catalog) {
          patchCatalogFiles(entry.prepared.worktreeDir, entry.fixture.engine, itemResult.parsed.catalog);
        }
        const verification = verifyFn({
          targetRepoPath: entry.prepared.worktreeDir,
          openApiDir: entry.openApiDir,
          spec: entry.spec,
          sandboxTests: options.config.sandboxTests,
          sandboxDockerImage: options.config.sandboxDockerImage,
        });
        const actualParams = verification.passed
          ? extractQueryParamsFromEngineSource(readFileSync(entry.prepared.expectedPath, UTF8_ENCODING))
          : [];
        const metrics = computeParamMetrics(entry.prepared.expectedParams, actualParams);
        const actualGroupValue = existsSync(groupsPath)
          ? findEngineGroupValue(readFileSync(groupsPath, UTF8_ENCODING), entry.fixture.engine)
          : null;
        const groupMatch =
          entry.prepared.expectedGroupValue !== null &&
          actualGroupValue === entry.prepared.expectedGroupValue;

        modelResults[entry.fixtureIndex] = {
          engine: entry.fixture.engine,
          model: options.model,
          passedGates: verification.passed,
          groupMatch,
          paramRecall: metrics.recall,
          paramPrecision: metrics.precision,
          attempts: 1,
          costUsd,
          durationMs: Date.now() - entry.startedAt,
        };
      } catch {
        modelResults[entry.fixtureIndex] = createFailedEvalResult(
          entry.fixture.engine,
          options.model,
          entry.startedAt,
          1,
          costUsd,
        );
      }
    }
  } catch {
    for (const entry of preparedCases) {
      if (!modelResults[entry.fixtureIndex]) {
        modelResults[entry.fixtureIndex] = createFailedEvalResult(
          entry.fixture.engine,
          options.model,
          entry.startedAt,
        );
      }
    }
  } finally {
    for (const entry of preparedCases) {
      cleanupEvalWorktree(options.config.targetRepoPath, entry.prepared);
    }
  }

  return modelResults.map((entry, index) => entry ?? createFailedEvalResult(options.fixtures[index]!.engine, options.model, Date.now()));
}

export async function runReplayEvals(options: {
  config: LoopConfig;
  models?: string[];
  fixtures?: EvalFixture[];
  outputDir?: string;
  fetchImpl?: typeof fetch;
  verifyImpl?: typeof runVerificationGates;
  batch?: boolean;
  batchClient?: AnthropicBatchClient;
  runs?: number;
  offline?: boolean;
  minPassRate?: number;
}): Promise<string> {
  const totalRuns = options.runs ?? DEFAULT_EVAL_RUNS;
  if (!Number.isInteger(totalRuns) || totalRuns < DEFAULT_EVAL_RUNS) {
    throw new Error(`Invalid runs value "${String(options.runs)}": expected an integer >= 1.`);
  }
  if (
    options.minPassRate !== undefined &&
    (!Number.isFinite(options.minPassRate) || options.minPassRate < 0 || options.minPassRate > 1)
  ) {
    throw new Error(`Invalid minPassRate value "${String(options.minPassRate)}": expected a number between 0 and 1.`);
  }

  const models = options.models ?? [options.config.primaryModel, options.config.escalationModel];
  const fixtures = options.fixtures ?? REPLAY_EVAL_FIXTURES;
  const outputDir = options.outputDir ?? join(process.cwd(), EVAL_OUTPUT_DIR_NAME);
  mkdirSync(outputDir, { recursive: true });
  const results: EvalCaseResult[] = [];

  for (const model of models) {
    for (let runIndex = 0; runIndex < totalRuns; runIndex += 1) {
      if (options.batch) {
        const batchModelResults = await runBatchEvalsForModel({
          config: options.config,
          model,
          fixtures,
          fetchImpl: options.fetchImpl,
          verifyImpl: options.verifyImpl,
          batchClient: options.batchClient,
          offline: options.offline,
        });
        for (const item of batchModelResults) {
          results.push(totalRuns > DEFAULT_EVAL_RUNS ? { ...item, runIndex } : item);
        }
        continue;
      }

      for (const fixture of fixtures) {
        const startedAt = Date.now();
        let prepared: PreparedEvalWorktree | undefined;

        try {
          prepared = setupEvalWorktree(options.config.targetRepoPath, fixture);
          if (options.offline) {
            seedOfflineOpenApiCache(options.config.cacheDir, prepared.isolatedCacheDir, fixture.engine);
          }

          const audit = await runSyncLoop({
            config: {
              ...options.config,
              loopEnabled: true,
              primaryModel: model,
              escalationModel: model,
              targetRepoPath: prepared.worktreeDir,
              cacheDir: prepared.isolatedCacheDir,
              auditLogDir: prepared.isolatedAuditDir,
              costLedgerPath: join(prepared.isolatedAuditDir, COST_LEDGER_FILE_NAME),
            },
            targetEngine: fixture.engine,
            dryRun: true,
            offline: options.offline,
            fetchImpl: options.fetchImpl,
            verifyImpl: options.verifyImpl,
          });
          const durationMs = Date.now() - startedAt;

          const actualParams =
            audit.status === STATUS_VERIFIED_DRY_RUN
              ? extractQueryParamsFromEngineSource(readFileSync(prepared.expectedPath, UTF8_ENCODING))
              : [];
          const metrics = computeParamMetrics(prepared.expectedParams, actualParams);
          const groupsPath = join(
            prepared.worktreeDir,
            NODES_DIR_NAME,
            SEARCH_API_DIR_NAME,
            SHARED_DIR_NAME,
            GROUPS_FILE_NAME,
          );
          const actualGroupValue = existsSync(groupsPath)
            ? findEngineGroupValue(readFileSync(groupsPath, UTF8_ENCODING), fixture.engine)
            : null;
          const groupMatch =
            prepared.expectedGroupValue !== null &&
            actualGroupValue === prepared.expectedGroupValue;

          results.push({
            engine: fixture.engine,
            model,
            passedGates: audit.status === STATUS_VERIFIED_DRY_RUN,
            groupMatch,
            paramRecall: metrics.recall,
            paramPrecision: metrics.precision,
            attempts: audit.attempts,
            costUsd: audit.totalCostUsd,
            durationMs,
            ...(totalRuns > DEFAULT_EVAL_RUNS ? { runIndex } : {}),
          });
        } catch {
          const failedResult = createFailedEvalResult(fixture.engine, model, startedAt);
          results.push(totalRuns > DEFAULT_EVAL_RUNS ? { ...failedResult, runIndex } : failedResult);
        } finally {
          if (prepared) {
            cleanupEvalWorktree(options.config.targetRepoPath, prepared);
          }
        }
      }
    }
  }

  const scorecardPath = join(outputDir, SCORECARD_FILE_NAME);
  writeFileSync(
    join(outputDir, EVAL_RESULTS_FILE_NAME),
    JSON.stringify(results, null, JSON_INDENT_SPACES),
    UTF8_ENCODING,
  );
  writeFileSync(scorecardPath, renderScorecardMarkdown(results, { runs: totalRuns }), UTF8_ENCODING);

  if (options.minPassRate !== undefined) {
    const failingModels: string[] = [];
    for (const model of models) {
      const modelResults = results.filter((entry) => entry.model === model);
      const passedCount = modelResults.filter((entry) => entry.passedGates).length;
      const passRate = modelResults.length > 0 ? passedCount / modelResults.length : 0;
      if (passRate < options.minPassRate) {
        failingModels.push(
          `${model} (${(passRate * PERCENT_MULTIPLIER).toFixed(PASS_RATE_PRECISION)}% < ${(options.minPassRate * PERCENT_MULTIPLIER).toFixed(PASS_RATE_PRECISION)}%)`,
        );
      }
    }
    if (failingModels.length > 0) {
      throw new Error(
        `Eval pass-rate gate failed: ${failingModels.join(', ')}. Scorecard saved at ${scorecardPath}.`,
      );
    }
  }

  return scorecardPath;
}
