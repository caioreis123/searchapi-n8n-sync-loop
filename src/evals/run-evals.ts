import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import type { LoopConfig } from '../config.js';
import { IGNORED_EXTRA_PARAMS } from '../detector/drift.js';
import { extractQueryParamsFromEngineSource } from '../detector/inspect-repo.js';
import { runSyncLoop } from '../runner/loop.js';
import type { runVerificationGates } from '../runner/verify.js';
import { REPLAY_EVAL_FIXTURES, type EvalFixture } from './fixtures.js';

const GIT_COMMAND = 'git';
const UTF8_ENCODING = 'utf8';
const EVAL_OUTPUT_DIR_NAME = 'eval-output';
const EVAL_RESULTS_FILE_NAME = 'eval-results.json';
const SCORECARD_FILE_NAME = 'scorecard.md';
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
const USD_PRECISION = 4;
const JSON_INDENT_SPACES = 2;
const LABEL_PASS = 'PASS';
const LABEL_FAIL = 'FAIL';

export interface EvalCaseResult {
  engine: string;
  model: string;
  passedGates: boolean;
  paramRecall: number;
  paramPrecision: number;
  attempts: number;
  costUsd: number;
  durationMs: number;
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

export function renderScorecardMarkdown(results: EvalCaseResult[]): string {
  const header = [
    '# Replay Eval Scorecard',
    '',
    '| Model | Engine | Gates Passed | Param Recall | Param Precision | Attempts | Cost (USD) | Duration (ms) |',
    '|---|---|---|---:|---:|---:|---:|---:|',
  ];
  const rows = results.map((entry) => {
    const gateLabel = entry.passedGates ? LABEL_PASS : LABEL_FAIL;
    const recallPercent = (entry.paramRecall * PERCENT_MULTIPLIER).toFixed(PERCENT_PRECISION);
    const precisionPercent = (entry.paramPrecision * PERCENT_MULTIPLIER).toFixed(PERCENT_PRECISION);
    const formattedCost = entry.costUsd.toFixed(USD_PRECISION);
    return `| \`${entry.model}\` | \`${entry.engine}\` | ${gateLabel} | ${recallPercent}% | ${precisionPercent}% | ${entry.attempts} | $${formattedCost} | ${entry.durationMs} |`;
  });
  return [...header, ...rows, ''].join('\n');
}

export async function runReplayEvals(options: {
  config: LoopConfig;
  models?: string[];
  fixtures?: EvalFixture[];
  outputDir?: string;
  fetchImpl?: typeof fetch;
  verifyImpl?: typeof runVerificationGates;
}): Promise<string> {
  const models = options.models ?? [options.config.primaryModel, options.config.escalationModel];
  const fixtures = options.fixtures ?? REPLAY_EVAL_FIXTURES;
  const outputDir = options.outputDir ?? join(process.cwd(), EVAL_OUTPUT_DIR_NAME);
  mkdirSync(outputDir, { recursive: true });
  const results: EvalCaseResult[] = [];

  for (const model of models) {
    for (const fixture of fixtures) {
      const uniqueSuffix = `${fixture.engine}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const worktreeDir = join(tmpdir(), `${WORKTREE_PREFIX}${uniqueSuffix}`);
      const startedAt = Date.now();
      let isolatedCacheDir: string | undefined;
      let isolatedAuditDir: string | undefined;
      let worktreeCreated = false;

      try {
        isolatedCacheDir = mkdtempSync(join(tmpdir(), `${CACHE_PREFIX}${fixture.engine}-`));
        isolatedAuditDir = mkdtempSync(join(tmpdir(), `${AUDIT_PREFIX}${fixture.engine}-`));

        const addWorktree = spawnSync(
          GIT_COMMAND,
          ['worktree', 'add', '--detach', worktreeDir, 'HEAD'],
          {
            cwd: options.config.targetRepoPath,
            encoding: UTF8_ENCODING,
          },
        );
        if (addWorktree.status !== 0) {
          throw new Error(`Failed to create eval worktree: ${addWorktree.stderr}`);
        }
        worktreeCreated = true;

        const sourceNodeModules = join(options.config.targetRepoPath, NODE_MODULES_DIR_NAME);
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
        rmSync(expectedPath);
        stripEngineFromCatalog(worktreeDir, fixture.engine);

        const audit = await runSyncLoop({
          config: {
            ...options.config,
            loopEnabled: true,
            primaryModel: model,
            escalationModel: model,
            targetRepoPath: worktreeDir,
            cacheDir: isolatedCacheDir,
            auditLogDir: isolatedAuditDir,
          },
          targetEngine: fixture.engine,
          dryRun: true,
          fetchImpl: options.fetchImpl,
          verifyImpl: options.verifyImpl,
        });
        const durationMs = Date.now() - startedAt;

        const actualParams =
          audit.status === STATUS_VERIFIED_DRY_RUN
            ? extractQueryParamsFromEngineSource(readFileSync(expectedPath, UTF8_ENCODING))
            : [];
        const metrics = computeParamMetrics(expectedParams, actualParams);

        results.push({
          engine: fixture.engine,
          model,
          passedGates: audit.status === STATUS_VERIFIED_DRY_RUN,
          paramRecall: metrics.recall,
          paramPrecision: metrics.precision,
          attempts: audit.attempts,
          costUsd: audit.totalCostUsd,
          durationMs,
        });
      } catch {
        results.push({
          engine: fixture.engine,
          model,
          passedGates: false,
          paramRecall: 0,
          paramPrecision: 0,
          attempts: 0,
          costUsd: 0,
          durationMs: Date.now() - startedAt,
        });
      } finally {
        if (worktreeCreated) {
          spawnSync(GIT_COMMAND, ['worktree', 'remove', '--force', worktreeDir], {
            cwd: options.config.targetRepoPath,
          });
        }
        if (isolatedCacheDir) {
          rmSync(isolatedCacheDir, { recursive: true, force: true });
        }
        if (isolatedAuditDir) {
          rmSync(isolatedAuditDir, { recursive: true, force: true });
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
  writeFileSync(scorecardPath, renderScorecardMarkdown(results), UTF8_ENCODING);
  return scorecardPath;
}
