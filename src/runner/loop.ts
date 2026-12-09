import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  assertLoopEnabled,
  assertWithinBudget,
  BudgetExceededError,
  LLM_PROVIDER_CLAUDE_CLI,
  type LoopConfig,
} from '../config.js';
import { fetchOpenApiSpecs } from '../openapi/discover.js';
import { inspectTargetRepo, type RepoEngineInfo } from '../detector/inspect-repo.js';
import { detectDrift } from '../detector/drift.js';
import { OpenRouterClient } from '../llm/openrouter.js';
import { ClaudeCliClient } from '../llm/claude-cli.js';
import type { LlmClient, LlmGenerationMode } from '../llm/types.js';
import {
  buildGenerationPrompts,
  buildPlanPrompts,
  buildPlanRepairPrompt,
  buildRepairPrompt,
  type ExistingCollectionSummary,
  type GenerationPrompts,
} from '../llm/prompt.js';
import { resolveGeneratedFiles } from '../llm/schema.js';
import { emitEngineFile } from '../generator/emit-engine.js';
import { emitEngineTestFile, shouldWriteGeneratedTest } from '../generator/emit-test.js';
import {
  inspectExistingEngineForPatch,
  patchExistingEngineFile,
  type AstPatchEligibility,
} from '../generator/patch-engine.js';
import { validateEnginePlan } from '../generator/validate-plan.js';
import type { EngineSpec } from '../openapi/parse.js';
import { applyGeneratedFiles, getAllowedFilePaths, patchCatalogFiles } from './apply.js';
import {
  computeBaselineCostUsd,
  emitCostAlert,
  resolveEffectiveCostCap,
  type CostAlert,
} from './cost-guard.js';
import { appendCostLedgerEntry, writeCostHistoryMarkdown } from './cost-ledger.js';
import { runVerificationGates, type GateResult } from './verify.js';
import { openDraftPr } from '../handoff/pr.js';

const RUN_ID_PREFIX = 'run-';
const ENGINE_FAMILY_SEPARATOR = '_';
const MAX_SIBLING_FILES = 2;
const JSON_INDENT_SPACES = 2;
const UTF8_ENCODING = 'utf8';
const ENGINES_DIR_PREFIX = 'nodes/SearchApi/engines';
const TYPESCRIPT_EXTENSION = '.ts';
const ENGINES_INDEX_PATH = `${ENGINES_DIR_PREFIX}/index.ts`;
const GROUPS_CATALOG_PATH = 'nodes/SearchApi/shared/groups.ts';
const ACTIONS_CATALOG_PATH = 'nodes/SearchApi/shared/actions.ts';
const TEST_EXAMPLE_PATH = 'test/bing-pagination.test.mjs';
const TEST_DIR_NAME = 'test';
const TEST_EXTENSION = '.test.mjs';
const MODE_PLAN: LlmGenerationMode = 'plan';
const MODE_PATCH: LlmGenerationMode = 'patch';
const BUDGET_CAP_ERROR_PREFIX = 'Budget cap exceeded';
const COST_LEDGER_FILENAME = 'cost-ledger.jsonl';

export interface LoopRunAudit {
  runId: string;
  timestamp: string;
  targetEngine: string | null;
  status: 'no_drift' | 'pr_opened' | 'verified_dry_run' | 'aborted_gate_failure' | 'aborted_budget_exceeded';
  attempts: number;
  modelsUsed: string[];
  totalTokens: number;
  totalCostUsd: number;
  gates: GateResult[];
  prUrl?: string;
  costAlert?: CostAlert;
}

function writeAuditLog(auditLogDir: string, audit: LoopRunAudit): void {
  mkdirSync(auditLogDir, { recursive: true });
  writeFileSync(join(auditLogDir, `${audit.runId}.json`), JSON.stringify(audit, null, JSON_INDENT_SPACES), UTF8_ENCODING);
}

function recordRunAudit(config: LoopConfig, audit: LoopRunAudit): void {
  writeAuditLog(config.auditLogDir, audit);
  if (audit.targetEngine !== null) {
    appendCostLedgerEntry(config.costLedgerPath, audit);
    if (config.costLedgerPath.endsWith(COST_LEDGER_FILENAME)) {
      writeCostHistoryMarkdown(config.costLedgerPath);
    }
  }
}

function selectCurrentEngineFiles(
  selectedEngineName: string,
  repoEngines: Map<string, RepoEngineInfo>,
  targetRepoPath: string,
): Array<{ path: string; content: string }> {
  const existingEngine = repoEngines.get(selectedEngineName);
  if (!existingEngine) {
    return [];
  }

  const currentFiles: Array<{ path: string; content: string }> = [
    {
      path: existingEngine.filePath,
      content: readFileSync(join(targetRepoPath, existingEngine.filePath), UTF8_ENCODING),
    },
  ];
  const engineTestRelativePath = `${TEST_DIR_NAME}/${selectedEngineName}${TEST_EXTENSION}`;
  const engineTestAbsolutePath = join(targetRepoPath, engineTestRelativePath);
  if (existsSync(engineTestAbsolutePath)) {
    currentFiles.push({
      path: engineTestRelativePath,
      content: readFileSync(engineTestAbsolutePath, UTF8_ENCODING),
    });
  }
  return currentFiles;
}

function selectSiblingFiles(
  selectedEngineName: string,
  repoEngines: Map<string, RepoEngineInfo>,
  targetRepoPath: string,
): Array<{ path: string; content: string }> {
  const familyPrefix = `${selectedEngineName.split(ENGINE_FAMILY_SEPARATOR)[0]}${ENGINE_FAMILY_SEPARATOR}`;
  const otherRepoEngines = [...repoEngines.values()].filter((info) => info.engine !== selectedEngineName);
  const sameFamily = otherRepoEngines.filter((info) => info.engine.startsWith(familyPrefix));
  const combinedCandidates = sameFamily.length >= MAX_SIBLING_FILES ? sameFamily : [...sameFamily, ...otherRepoEngines];
  const siblingCandidates = combinedCandidates
    .filter((info, index, list) => list.findIndex((item) => item.engine === info.engine) === index)
    .slice(0, MAX_SIBLING_FILES);

  return siblingCandidates.map((info) => ({
    path: info.filePath,
    content: readFileSync(join(targetRepoPath, info.filePath), UTF8_ENCODING),
  }));
}

function captureSnapshot(targetRepoPath: string, relativePaths: string[]): Map<string, string | null> {
  const snapshot = new Map<string, string | null>();
  for (const relativePath of relativePaths) {
    const absolutePath = join(targetRepoPath, relativePath);
    snapshot.set(relativePath, existsSync(absolutePath) ? readFileSync(absolutePath, UTF8_ENCODING) : null);
  }
  return snapshot;
}

function restoreSnapshot(targetRepoPath: string, snapshot: Map<string, string | null>): void {
  for (const [relativePath, originalContent] of snapshot.entries()) {
    const absolutePath = join(targetRepoPath, relativePath);
    if (originalContent === null) {
      rmSync(absolutePath, { force: true });
    } else {
      mkdirSync(dirname(absolutePath), { recursive: true });
      writeFileSync(absolutePath, originalContent, UTF8_ENCODING);
    }
  }
}

function isBudgetExceededError(error: unknown): boolean {
  return (
    error instanceof BudgetExceededError ||
    (error instanceof Error && error.message.startsWith(BUDGET_CAP_ERROR_PREFIX))
  );
}

function formatGateFailures(gates: GateResult[]): string {
  return gates
    .filter((gate) => !gate.passed)
    .map((gate) => `[${gate.name}]\n${gate.output}`)
    .join('\n\n');
}

function createLlmClient(config: LoopConfig, effectiveCapUsd: number, fetchImpl?: typeof fetch): LlmClient {
  if (config.llmProvider === LLM_PROVIDER_CLAUDE_CLI) {
    return new ClaudeCliClient({ maxCostUsd: effectiveCapUsd });
  }
  return new OpenRouterClient({
    apiKey: config.openRouterApiKey,
    baseUrl: config.openRouterBaseUrl,
    maxCostUsd: effectiveCapUsd,
    fetchImpl,
  });
}

export function buildEnginePromptsForRepo(options: {
  targetRepoPath: string;
  spec: EngineSpec;
  repoEngines: Map<string, RepoEngineInfo>;
}): GenerationPrompts {
  const currentFiles = selectCurrentEngineFiles(options.spec.engine, options.repoEngines, options.targetRepoPath);
  const siblingFiles = selectSiblingFiles(options.spec.engine, options.repoEngines, options.targetRepoPath);
  return buildGenerationPrompts({
    spec: options.spec,
    currentFiles,
    siblingFiles,
    indexTs: readFileSync(join(options.targetRepoPath, ENGINES_INDEX_PATH), UTF8_ENCODING),
    groupsTs: readFileSync(join(options.targetRepoPath, GROUPS_CATALOG_PATH), UTF8_ENCODING),
    actionsTs: readFileSync(join(options.targetRepoPath, ACTIONS_CATALOG_PATH), UTF8_ENCODING),
    testExample: readFileSync(join(options.targetRepoPath, TEST_EXAMPLE_PATH), UTF8_ENCODING),
  });
}

export function buildPlanPromptsForRepo(options: {
  targetRepoPath: string;
  spec: EngineSpec;
  repoEngines: Map<string, RepoEngineInfo>;
  missingParams?: string[];
  existingCollections?: ExistingCollectionSummary[];
}): GenerationPrompts {
  const isDriftUpdate = Array.isArray(options.missingParams) && options.missingParams.length > 0;
  const siblingFiles = isDriftUpdate
    ? []
    : selectSiblingFiles(options.spec.engine, options.repoEngines, options.targetRepoPath);
  const groupsPath = join(options.targetRepoPath, GROUPS_CATALOG_PATH);
  const actionsPath = join(options.targetRepoPath, ACTIONS_CATALOG_PATH);
  const groupsTs = !isDriftUpdate && existsSync(groupsPath) ? readFileSync(groupsPath, UTF8_ENCODING) : '';
  const actionsTs = !isDriftUpdate && existsSync(actionsPath) ? readFileSync(actionsPath, UTF8_ENCODING) : '';

  return buildPlanPrompts({
    spec: options.spec,
    siblingFiles,
    groupsTs,
    actionsTs,
    targetRepoPath: options.targetRepoPath,
    missingParams: options.missingParams,
    existingCollections: options.existingCollections,
  });
}

export async function runSyncLoop(options: {
  config: LoopConfig;
  targetEngine?: string;
  dryRun?: boolean;
  fetchImpl?: typeof fetch;
  llmClient?: LlmClient;
  openRouterClient?: OpenRouterClient;
  verifyImpl?: typeof runVerificationGates;
  openPrImpl?: typeof openDraftPr;
  logError?: (line: string) => void;
}): Promise<LoopRunAudit> {
  assertLoopEnabled(options.config);

  const runId = `${RUN_ID_PREFIX}${Date.now()}`;
  const timestamp = new Date().toISOString();
  const { specs, openApiDir } = await fetchOpenApiSpecs({
    cacheDir: options.config.cacheDir,
    engines: options.targetEngine ? [options.targetEngine] : undefined,
    fetchImpl: options.fetchImpl,
  });

  const repoEngines = inspectTargetRepo(options.config.targetRepoPath);
  const drift = detectDrift(specs, repoEngines);

  const selectedEngineName =
    options.targetEngine ?? drift.missingEngines[0] ?? drift.parameterDrift[0]?.engine ?? null;

  if (!selectedEngineName) {
    const noDriftAudit: LoopRunAudit = {
      runId,
      timestamp,
      targetEngine: null,
      status: 'no_drift',
      attempts: 0,
      modelsUsed: [],
      totalTokens: 0,
      totalCostUsd: 0,
      gates: [],
    };
    recordRunAudit(options.config, noDriftAudit);
    return noDriftAudit;
  }

  const targetSpec = specs.find((spec) => spec.engine === selectedEngineName);
  if (!targetSpec) {
    throw new Error(`OpenAPI spec not found for engine "${selectedEngineName}".`);
  }

  const existingEngineInfo = repoEngines.get(selectedEngineName);
  const driftItem = drift.parameterDrift.find((entry) => entry.engine === selectedEngineName);
  const missingParams = driftItem?.missingParams ?? [];
  let existingEngineSource: string | undefined;
  let astPatchEligibility: AstPatchEligibility | undefined;

  if (existingEngineInfo) {
    existingEngineSource = readFileSync(join(options.config.targetRepoPath, existingEngineInfo.filePath), UTF8_ENCODING);
    astPatchEligibility = inspectExistingEngineForPatch(existingEngineSource);
  }

  const canUseV3 = !existingEngineInfo || (Boolean(astPatchEligibility?.eligible) && missingParams.length > 0);
  const planPrompts = canUseV3
    ? buildPlanPromptsForRepo({
        targetRepoPath: options.config.targetRepoPath,
        spec: targetSpec,
        repoEngines,
        missingParams: existingEngineInfo ? missingParams : undefined,
        existingCollections: existingEngineInfo ? astPatchEligibility?.existingCollections : undefined,
      })
    : undefined;

  let cachedV2Prompts: GenerationPrompts | undefined;
  const getV2Prompts = (): GenerationPrompts => {
    if (!cachedV2Prompts) {
      cachedV2Prompts = buildEnginePromptsForRepo({
        targetRepoPath: options.config.targetRepoPath,
        spec: targetSpec,
        repoEngines,
      });
    }
    return cachedV2Prompts;
  };

  const baselineCostUsd = computeBaselineCostUsd(
    options.config.auditLogDir,
    options.config.baselineCostUsd,
    options.config.costLedgerPath,
  );
  const { effectiveCapUsd, reason: costCapReason } = resolveEffectiveCostCap({
    maxCostUsd: options.config.maxCostUsd,
    baselineCostUsd,
    costSpikeMultiplier: options.config.costSpikeMultiplier,
  });

  const client: LlmClient =
    options.llmClient ??
    options.openRouterClient ??
    createLlmClient(options.config, effectiveCapUsd, options.fetchImpl);
  const verifyFn = options.verifyImpl ?? runVerificationGates;
  const openPrFn = options.openPrImpl ?? openDraftPr;

  const initialSnapshot = captureSnapshot(options.config.targetRepoPath, getAllowedFilePaths(selectedEngineName));
  const modelsUsed: string[] = [];
  let completedAttempts = 0;
  let totalTokens = 0;
  let currentPlanUserPrompt = planPrompts?.userPrompt ?? '';
  let currentPatchUserPrompt: string | undefined;
  let lastGates: GateResult[] = [];
  let lastSummary = '';
  let lastRiskFlags: string[] = [];
  const totalAttempts = options.config.maxRetries + 1;

  try {
    for (let attempt = 0; attempt < totalAttempts; attempt += 1) {
      const model = attempt === 0 ? options.config.primaryModel : options.config.escalationModel;
      const isFinalRetryFallback = canUseV3 && attempt > 0 && attempt === options.config.maxRetries;
      const attemptMode: LlmGenerationMode = canUseV3 && !isFinalRetryFallback ? MODE_PLAN : MODE_PATCH;
      const attemptPrompts = attemptMode === MODE_PLAN ? planPrompts! : getV2Prompts();
      const userPrompt =
        attemptMode === MODE_PLAN
          ? currentPlanUserPrompt
          : (currentPatchUserPrompt ?? attemptPrompts.userPrompt);

      assertWithinBudget(client.totalSpentUsd, effectiveCapUsd);

      const response = await client.generateFiles({
        model,
        engine: selectedEngineName,
        mode: attemptMode,
        systemPrompt: attemptPrompts.systemPrompt,
        sharedContextPrompt: attemptPrompts.sharedContextPrompt,
        userPrompt,
      });
      modelsUsed.push(model);
      completedAttempts += 1;
      totalTokens += response.usage.promptTokens + response.usage.completionTokens;
      assertWithinBudget(client.totalSpentUsd, effectiveCapUsd);
      lastSummary = response.parsed.summary;
      lastRiskFlags = response.parsed.riskFlags;

      if (attempt > 0) {
        restoreSnapshot(options.config.targetRepoPath, initialSnapshot);
      }

      let semanticGates: GateResult[] = [];
      let filesToApply: Array<{ path: string; content: string }>;
      if (response.parsed.plan) {
        const groupsPath = join(options.config.targetRepoPath, GROUPS_CATALOG_PATH);
        const groupsTsContent = existsSync(groupsPath) ? readFileSync(groupsPath, UTF8_ENCODING) : '';
        const isNewEngine = !existingEngineInfo;
        const missingSet = new Set(missingParams);
        const targetParams = existingEngineInfo
          ? targetSpec.params.filter((param) => missingSet.has(param.name))
          : targetSpec.params;
        const planValidation = validateEnginePlan({
          spec: targetSpec,
          plan: response.parsed.plan,
          groupsTsContent,
          isNewEngine,
          targetParams,
        });
        semanticGates = planValidation.gates;

        if (!planValidation.passed) {
          lastGates = planValidation.gates;
          const gateFailuresText = formatGateFailures(planValidation.gates);
          if (attemptMode === MODE_PLAN) {
            currentPlanUserPrompt = buildPlanRepairPrompt(
              planPrompts!.userPrompt,
              response.parsed.plan,
              gateFailuresText,
            );
          } else {
            const v2Prompts = getV2Prompts();
            currentPatchUserPrompt = buildRepairPrompt(
              v2Prompts.userPrompt,
              [],
              gateFailuresText,
            );
          }
          continue;
        }

        if (!existingEngineInfo) {
          const emittedEngine = emitEngineFile(targetSpec, response.parsed.plan, {
            targetRepoPath: options.config.targetRepoPath,
          });
          const emittedTest = emitEngineTestFile(targetSpec, emittedEngine.params);
          filesToApply = [
            {
              path: `${ENGINES_DIR_PREFIX}/${selectedEngineName}${TYPESCRIPT_EXTENSION}`,
              content: emittedEngine.content,
            },
            {
              path: `${TEST_DIR_NAME}/${selectedEngineName}${TEST_EXTENSION}`,
              content: emittedTest,
            },
          ];
          lastRiskFlags = emittedEngine.riskFlags;
        } else {
          const patchedEngine = patchExistingEngineFile(
            existingEngineSource!,
            targetSpec,
            response.parsed.plan,
            missingParams,
            { targetRepoPath: options.config.targetRepoPath },
          );
          filesToApply = [
            {
              path: existingEngineInfo.filePath,
              content: patchedEngine.content,
            },
          ];
          const engineTestRelativePath = `${TEST_DIR_NAME}/${selectedEngineName}${TEST_EXTENSION}`;
          const engineTestAbsolutePath = join(options.config.targetRepoPath, engineTestRelativePath);
          const existingTestContent = existsSync(engineTestAbsolutePath)
            ? readFileSync(engineTestAbsolutePath, UTF8_ENCODING)
            : null;
          if (shouldWriteGeneratedTest(existingTestContent)) {
            filesToApply.push({
              path: engineTestRelativePath,
              content: emitEngineTestFile(targetSpec, patchedEngine.params),
            });
          } else {
            patchedEngine.riskFlags.push(
              `Existing hand-written test ${engineTestRelativePath} was preserved without modification.`,
            );
          }
          lastRiskFlags = patchedEngine.riskFlags;
        }
      } else {
        filesToApply = resolveGeneratedFiles(response.parsed, selectedEngineName);
      }

      const writtenThisAttempt = applyGeneratedFiles(
        options.config.targetRepoPath,
        selectedEngineName,
        filesToApply,
      );
      const catalogPatchedPaths = response.parsed.catalog
        ? patchCatalogFiles(options.config.targetRepoPath, selectedEngineName, response.parsed.catalog)
        : [];
      const allWrittenFiles = [...new Set([...writtenThisAttempt, ...catalogPatchedPaths])];

      const verification = verifyFn({
        targetRepoPath: options.config.targetRepoPath,
        openApiDir,
        spec: targetSpec,
      });
      lastGates = [...verification.gates, ...semanticGates];

      if (verification.passed) {
        let prUrl: string | undefined;
        if (!options.dryRun) {
          prUrl = await openPrFn({
            targetRepoPath: options.config.targetRepoPath,
            forkRepo: options.config.forkRepo,
            spec: targetSpec,
            summary: lastSummary,
            riskFlags: lastRiskFlags,
            gates: lastGates,
            modelsUsed,
            totalTokens,
            totalCostUsd: client.totalSpentUsd,
            writtenFiles: allWrittenFiles,
          });
        }

        const successAudit: LoopRunAudit = {
          runId,
          timestamp,
          targetEngine: selectedEngineName,
          status: options.dryRun ? 'verified_dry_run' : 'pr_opened',
          attempts: completedAttempts,
          modelsUsed,
          totalTokens,
          totalCostUsd: client.totalSpentUsd,
          gates: lastGates,
          ...(prUrl ? { prUrl } : {}),
        };
        recordRunAudit(options.config, successAudit);
        return successAudit;
      }

      const gateFailuresText = formatGateFailures(verification.gates);
      if (attemptMode === MODE_PLAN) {
        if (response.parsed.plan) {
          currentPlanUserPrompt = buildPlanRepairPrompt(
            planPrompts!.userPrompt,
            response.parsed.plan,
            gateFailuresText,
          );
        } else {
          currentPlanUserPrompt = buildRepairPrompt(
            planPrompts!.userPrompt,
            filesToApply,
            gateFailuresText,
          );
        }
      } else {
        const v2Prompts = getV2Prompts();
        currentPatchUserPrompt = buildRepairPrompt(
          v2Prompts.userPrompt,
          filesToApply,
          gateFailuresText,
        );
      }
    }

    restoreSnapshot(options.config.targetRepoPath, initialSnapshot);
    const failedAudit: LoopRunAudit = {
      runId,
      timestamp,
      targetEngine: selectedEngineName,
      status: 'aborted_gate_failure',
      attempts: completedAttempts,
      modelsUsed,
      totalTokens,
      totalCostUsd: client.totalSpentUsd,
      gates: lastGates,
    };
    recordRunAudit(options.config, failedAudit);
    return failedAudit;
  } catch (error) {
    restoreSnapshot(options.config.targetRepoPath, initialSnapshot);
    if (isBudgetExceededError(error)) {
      const costAlert: CostAlert = {
        reason: costCapReason,
        runId,
        targetEngine: selectedEngineName,
        spentUsd: client.totalSpentUsd,
        effectiveCapUsd,
        maxCostUsd: options.config.maxCostUsd,
        baselineCostUsd,
        multiplier: options.config.costSpikeMultiplier,
        modelsUsed,
        timestamp: new Date().toISOString(),
      };
      await emitCostAlert(costAlert, {
        webhookUrl: options.config.costAlertWebhookUrl,
        fetchImpl: options.fetchImpl,
        logError: options.logError,
      });
      const budgetAudit: LoopRunAudit = {
        runId,
        timestamp,
        targetEngine: selectedEngineName,
        status: 'aborted_budget_exceeded',
        attempts: completedAttempts,
        modelsUsed,
        totalTokens,
        totalCostUsd: client.totalSpentUsd,
        gates: lastGates,
        costAlert,
      };
      recordRunAudit(options.config, budgetAudit);
      return budgetAudit;
    }
    throw error;
  }
}
