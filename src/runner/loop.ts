import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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
  PROMPT_VERSION,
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
import { inspectCodeSafety } from './ast-safety.js';
import {
  computeBaselineCostUsd,
  emitCostAlert,
  resolveEffectiveCostCap,
  type CostAlert,
} from './cost-guard.js';
import { appendCostLedgerEntry, writeCostHistoryMarkdown } from './cost-ledger.js';
import {
  classifyGateFailure,
  type FailureCategory,
  type TraceAttributeValue,
  type TraceSpan,
  type TraceSpanStatus,
} from './trace.js';
import { runLiveApiSmokeTest, type LiveSmokeEvidence } from './live-smoke.js';
import { runVerificationGates, type GateResult } from './verify.js';
import { listOpenLoopEngines, openDraftPr } from '../handoff/pr.js';

const RUN_ID_PREFIX = 'run-';
const ENGINE_FAMILY_SEPARATOR = '_';
const MAX_SIBLING_FILES = 2;
const JSON_INDENT_SPACES = 2;
const UTF8_ENCODING = 'utf8';
const ENGINES_DIR_PREFIX = 'nodes/SearchApi/engines';
const TYPESCRIPT_EXTENSION = '.ts';
const YAML_EXTENSION = '.yaml';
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
const OPENAPI_SUBDIR = 'openapi';
const GATE_AST_SAFETY = 'ast-safety';
const STATUS_SKIPPED_DUPLICATE_PR = 'skipped_duplicate_pr';
const GIT_COMMAND = 'git';
const UNKNOWN_REPO_SHA = 'unknown';
const SHA256_ALGORITHM = 'sha256';
const HEX_ENCODING = 'hex';
const DETERMINISTIC_TEMPERATURE = 0;
const STAGE_DETECT = 'detect';
const STAGE_PLAN = 'plan';
const STAGE_VALIDATE_PLAN = 'validate_plan';
const STAGE_EMIT = 'emit';
const STAGE_VERIFY = 'verify';
const STAGE_LIVE_SMOKE = 'live_smoke';
const STAGE_HANDOFF = 'handoff';
const ATTEMPT_PREFIX = 'attempt-';

export interface ReproducibilityPins {
  targetRepoSha: string;
  specSha256: string;
  promptVersion: string;
  modelId: string;
  temperature: number;
}

export interface LoopRunAudit {
  runId: string;
  timestamp: string;
  targetEngine: string | null;
  status:
    | 'no_drift'
    | 'pr_opened'
    | 'verified_dry_run'
    | 'skipped_duplicate_pr'
    | 'aborted_gate_failure'
    | 'aborted_budget_exceeded';
  attempts: number;
  modelsUsed: string[];
  totalTokens: number;
  totalCostUsd: number;
  gates: GateResult[];
  prUrl?: string;
  liveSmokeEvidence?: LiveSmokeEvidence;
  costAlert?: CostAlert;
  pins?: ReproducibilityPins;
  trace?: TraceSpan[];
  failureCategories?: FailureCategory[];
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

function resolveTargetRepoSha(targetRepoPath: string): string {
  const result = spawnSync(GIT_COMMAND, ['rev-parse', 'HEAD'], {
    cwd: targetRepoPath,
    encoding: UTF8_ENCODING,
  });
  const sha = result.stdout?.trim();
  return result.status === 0 && sha ? sha : UNKNOWN_REPO_SHA;
}

function computeSpecSha256(
  openApiDir: string,
  targetSpec: EngineSpec | undefined,
  fallbackSpecs: EngineSpec[],
  engineName?: string,
): string {
  const resolvedEngine = targetSpec?.engine ?? engineName;
  if (resolvedEngine) {
    const yamlPath = join(openApiDir, `${resolvedEngine}${YAML_EXTENSION}`);
    if (existsSync(yamlPath)) {
      return createHash(SHA256_ALGORITHM)
        .update(readFileSync(yamlPath, UTF8_ENCODING), UTF8_ENCODING)
        .digest(HEX_ENCODING);
    }
    if (targetSpec) {
      return createHash(SHA256_ALGORITHM)
        .update(JSON.stringify(targetSpec), UTF8_ENCODING)
        .digest(HEX_ENCODING);
    }
  }
  return createHash(SHA256_ALGORITHM).update(JSON.stringify(fallbackSpecs), UTF8_ENCODING).digest(HEX_ENCODING);
}

function collectFailureCategories(gates: GateResult[], includeBudgetCap = false): FailureCategory[] {
  const categories: FailureCategory[] = [];
  for (const gate of gates) {
    if (!gate.passed) {
      const category = classifyGateFailure(gate.name, gate.output);
      if (!categories.includes(category)) {
        categories.push(category);
      }
    }
  }
  if (includeBudgetCap && !categories.includes('budget_cap')) {
    categories.push('budget_cap');
  }
  return categories;
}

interface StageTraceAccumulator {
  stageName: string;
  stageSpanId: string;
  startedAt: string;
  startedMs: number;
  endedMs: number;
  status: TraceSpanStatus;
  attributes?: Record<string, TraceAttributeValue>;
  attempts: TraceSpan[];
}

function createTraceCollector(runId: string, runStartedMs: number) {
  const runSpanId = `${runId}:run`;
  const runStartedAt = new Date(runStartedMs).toISOString();
  const stageOrder = [
    STAGE_DETECT,
    STAGE_PLAN,
    STAGE_VALIDATE_PLAN,
    STAGE_EMIT,
    STAGE_VERIFY,
    STAGE_LIVE_SMOKE,
    STAGE_HANDOFF,
  ];
  const stages = new Map<string, StageTraceAccumulator>();

  function ensureStage(stageName: string, startedMs: number): StageTraceAccumulator {
    const existing = stages.get(stageName);
    if (existing) {
      return existing;
    }
    const created: StageTraceAccumulator = {
      stageName,
      stageSpanId: `${runId}:stage:${stageName}`,
      startedAt: new Date(startedMs).toISOString(),
      startedMs,
      endedMs: startedMs,
      status: 'ok',
      attempts: [],
    };
    stages.set(stageName, created);
    return created;
  }

  function recordStageSpan(
    stageName: string,
    startedMs: number,
    endedMs: number,
    status: TraceSpanStatus,
    attributes?: Record<string, TraceAttributeValue>,
  ): void {
    const stage = ensureStage(stageName, startedMs);
    stage.endedMs = endedMs;
    stage.status = status;
    stage.attributes = attributes;
  }

  function recordAttemptSpan(
    stageName: string,
    attemptIndex: number,
    startedMs: number,
    endedMs: number,
    status: TraceSpanStatus,
    attributes?: Record<string, TraceAttributeValue>,
  ): void {
    const stage = ensureStage(stageName, startedMs);
    stage.endedMs = endedMs;
    stage.status = status;
    stage.attempts.push({
      spanId: `${stage.stageSpanId}:${ATTEMPT_PREFIX}${attemptIndex}`,
      parentSpanId: stage.stageSpanId,
      level: 'attempt',
      name: `${ATTEMPT_PREFIX}${attemptIndex}`,
      startedAt: new Date(startedMs).toISOString(),
      durationMs: Math.max(0, endedMs - startedMs),
      status,
      ...(attributes ? { attributes } : {}),
    });
  }

  function buildSpans(
    runStatus: TraceSpanStatus,
    runAttributes?: Record<string, TraceAttributeValue>,
  ): TraceSpan[] {
    const completedMs = Date.now();
    const result: TraceSpan[] = [
      {
        spanId: runSpanId,
        parentSpanId: null,
        level: 'run',
        name: runId,
        startedAt: runStartedAt,
        durationMs: Math.max(0, completedMs - runStartedMs),
        status: runStatus,
        ...(runAttributes ? { attributes: runAttributes } : {}),
      },
    ];

    for (const stageName of stageOrder) {
      const stage = stages.get(stageName);
      if (!stage) {
        continue;
      }
      result.push({
        spanId: stage.stageSpanId,
        parentSpanId: runSpanId,
        level: 'stage',
        name: stage.stageName,
        startedAt: stage.startedAt,
        durationMs: Math.max(0, stage.endedMs - stage.startedMs),
        status: stage.status,
        ...(stage.attributes ? { attributes: stage.attributes } : {}),
      });
      result.push(...stage.attempts);
    }

    return result;
  }

  return { recordStageSpan, recordAttemptSpan, buildSpans };
}

function applyRepairPromptUpdate(options: {
  attemptMode: LlmGenerationMode;
  plan?: Parameters<typeof buildPlanRepairPrompt>[1];
  filesToApply: Array<{ path: string; content: string }>;
  gateFailuresText: string;
  planUserPrompt?: string;
  getV2Prompts: () => GenerationPrompts;
  setPlanUserPrompt: (prompt: string) => void;
  setPatchUserPrompt: (prompt: string) => void;
}): void {
  if (options.attemptMode === MODE_PLAN) {
    if (options.plan && options.planUserPrompt !== undefined) {
      options.setPlanUserPrompt(
        buildPlanRepairPrompt(options.planUserPrompt, options.plan, options.gateFailuresText),
      );
      return;
    }
    if (options.planUserPrompt !== undefined) {
      options.setPlanUserPrompt(
        buildRepairPrompt(options.planUserPrompt, options.filesToApply, options.gateFailuresText),
      );
      return;
    }
  }
  const v2Prompts = options.getV2Prompts();
  options.setPatchUserPrompt(
    buildRepairPrompt(v2Prompts.userPrompt, options.filesToApply, options.gateFailuresText),
  );
}

export async function runSyncLoop(options: {
  config: LoopConfig;
  targetEngine?: string;
  dryRun?: boolean;
  offline?: boolean;
  fetchImpl?: typeof fetch;
  llmClient?: LlmClient;
  openRouterClient?: OpenRouterClient;
  verifyImpl?: typeof runVerificationGates;
  liveSmokeImpl?: typeof runLiveApiSmokeTest;
  openPrImpl?: typeof openDraftPr;
  listOpenLoopEnginesImpl?: (forkRepo: string, cwd: string) => Set<string>;
  logError?: (line: string) => void;
}): Promise<LoopRunAudit> {
  assertLoopEnabled(options.config);

  const runStartedMs = Date.now();
  const runId = `${RUN_ID_PREFIX}${runStartedMs}`;
  const timestamp = new Date(runStartedMs).toISOString();
  const traceCollector = createTraceCollector(runId, runStartedMs);
  const targetRepoSha = resolveTargetRepoSha(options.config.targetRepoPath);

  const detectStartedMs = Date.now();
  const listOpenLoopEnginesFn = options.listOpenLoopEnginesImpl ?? listOpenLoopEngines;
  const openLoopEngines =
    !options.dryRun && options.config.forkRepo
      ? listOpenLoopEnginesFn(options.config.forkRepo, options.config.targetRepoPath)
      : new Set<string>();

  if (options.targetEngine && openLoopEngines.has(options.targetEngine)) {
    traceCollector.recordStageSpan(STAGE_DETECT, detectStartedMs, Date.now(), 'ok', {
      selectedEngine: options.targetEngine,
      openPrCount: openLoopEngines.size,
      duplicatePr: true,
    });
    const skippedAudit: LoopRunAudit = {
      runId,
      timestamp,
      targetEngine: options.targetEngine,
      status: STATUS_SKIPPED_DUPLICATE_PR,
      attempts: 0,
      modelsUsed: [],
      totalTokens: 0,
      totalCostUsd: 0,
      gates: [],
      pins: {
        targetRepoSha,
        specSha256: computeSpecSha256(
          join(options.config.cacheDir, OPENAPI_SUBDIR),
          undefined,
          [],
          options.targetEngine,
        ),
        promptVersion: PROMPT_VERSION,
        modelId: options.config.primaryModel,
        temperature: DETERMINISTIC_TEMPERATURE,
      },
      trace: traceCollector.buildSpans('ok', {
        engine: options.targetEngine,
        status: STATUS_SKIPPED_DUPLICATE_PR,
      }),
      failureCategories: [],
    };
    recordRunAudit(options.config, skippedAudit);
    return skippedAudit;
  }

  const { specs, openApiDir } = await fetchOpenApiSpecs({
    cacheDir: options.config.cacheDir,
    engines: options.targetEngine ? [options.targetEngine] : undefined,
    fetchImpl: options.fetchImpl,
    offline: options.offline,
  });

  const repoEngines = inspectTargetRepo(options.config.targetRepoPath);
  const drift = detectDrift(specs, repoEngines);

  const pendingMissingEngines = drift.missingEngines.filter((engine) => !openLoopEngines.has(engine));
  const pendingParameterDrift = drift.parameterDrift.filter((entry) => !openLoopEngines.has(entry.engine));
  const selectedEngineName =
    options.targetEngine ?? pendingMissingEngines[0] ?? pendingParameterDrift[0]?.engine ?? null;
  traceCollector.recordStageSpan(STAGE_DETECT, detectStartedMs, Date.now(), 'ok', {
    selectedEngine: selectedEngineName,
    specCount: specs.length,
    missingCount: pendingMissingEngines.length,
    driftCount: pendingParameterDrift.length,
    openPrCount: openLoopEngines.size,
  });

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
      pins: {
        targetRepoSha,
        specSha256: computeSpecSha256(openApiDir, undefined, specs),
        promptVersion: PROMPT_VERSION,
        modelId: options.config.primaryModel,
        temperature: DETERMINISTIC_TEMPERATURE,
      },
      trace: traceCollector.buildSpans('ok', { status: 'no_drift' }),
      failureCategories: [],
    };
    recordRunAudit(options.config, noDriftAudit);
    return noDriftAudit;
  }

  const targetSpec = specs.find((spec) => spec.engine === selectedEngineName);
  if (!targetSpec) {
    throw new Error(`OpenAPI spec not found for engine "${selectedEngineName}".`);
  }
  const specSha256 = computeSpecSha256(openApiDir, targetSpec, specs);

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
  const liveSmokeFn = options.liveSmokeImpl ?? runLiveApiSmokeTest;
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

  const buildPins = (): ReproducibilityPins => ({
    targetRepoSha,
    specSha256,
    promptVersion: PROMPT_VERSION,
    modelId: modelsUsed[modelsUsed.length - 1] ?? options.config.primaryModel,
    temperature: DETERMINISTIC_TEMPERATURE,
  });

  try {
    for (let attempt = 0; attempt < totalAttempts; attempt += 1) {
      const shouldUsePrimary = attempt === 0 || (attempt === 1 && options.config.maxRetries >= 2);
      const model = shouldUsePrimary ? options.config.primaryModel : options.config.escalationModel;
      const isFinalRetryFallback = canUseV3 && attempt > 0 && attempt === options.config.maxRetries;
      const attemptMode: LlmGenerationMode = canUseV3 && !isFinalRetryFallback ? MODE_PLAN : MODE_PATCH;
      const attemptPrompts = attemptMode === MODE_PLAN ? planPrompts! : getV2Prompts();
      const userPrompt =
        attemptMode === MODE_PLAN
          ? currentPlanUserPrompt
          : (currentPatchUserPrompt ?? attemptPrompts.userPrompt);

      const planAttemptStartedMs = Date.now();
      let response;
      try {
        assertWithinBudget(client.totalSpentUsd, effectiveCapUsd);

        response = await client.generateFiles({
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
        traceCollector.recordAttemptSpan(STAGE_PLAN, attempt, planAttemptStartedMs, Date.now(), 'ok', {
          model,
          mode: attemptMode,
          tokens: response.usage.promptTokens + response.usage.completionTokens,
        });
      } catch (planError) {
        traceCollector.recordAttemptSpan(STAGE_PLAN, attempt, planAttemptStartedMs, Date.now(), 'error', {
          model,
          mode: attemptMode,
          error: isBudgetExceededError(planError) ? 'budget_cap' : 'error',
        });
        throw planError;
      }

      lastSummary = response.parsed.summary;
      lastRiskFlags = response.parsed.riskFlags;

      if (attempt > 0) {
        restoreSnapshot(options.config.targetRepoPath, initialSnapshot);
      }

      let semanticGates: GateResult[] = [];
      let filesToApply: Array<{ path: string; content: string }>;
      const emitStartedMs = Date.now();
      if (response.parsed.plan) {
        const validateStartedMs = Date.now();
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
        traceCollector.recordAttemptSpan(
          STAGE_VALIDATE_PLAN,
          attempt,
          validateStartedMs,
          Date.now(),
          planValidation.passed ? 'ok' : 'error',
          { passed: planValidation.passed },
        );

        if (!planValidation.passed) {
          lastGates = planValidation.gates;
          applyRepairPromptUpdate({
            attemptMode,
            plan: response.parsed.plan,
            filesToApply: [],
            gateFailuresText: formatGateFailures(planValidation.gates),
            planUserPrompt: planPrompts?.userPrompt,
            getV2Prompts,
            setPlanUserPrompt: (nextPrompt) => {
              currentPlanUserPrompt = nextPrompt;
            },
            setPatchUserPrompt: (nextPrompt) => {
              currentPatchUserPrompt = nextPrompt;
            },
          });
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

      const safetyResult = inspectCodeSafety(filesToApply);
      if (!safetyResult.passed) {
        const astSafetyGate: GateResult = {
          name: GATE_AST_SAFETY,
          passed: false,
          output: safetyResult.violations
            .map((violation) => `${violation.path}: ${violation.reason}`)
            .join('\n'),
        };
        lastGates = [astSafetyGate, ...semanticGates];
        traceCollector.recordAttemptSpan(STAGE_EMIT, attempt, emitStartedMs, Date.now(), 'error', {
          astSafetyPassed: false,
          violationsCount: safetyResult.violations.length,
        });
        applyRepairPromptUpdate({
          attemptMode,
          plan: response.parsed.plan,
          filesToApply,
          gateFailuresText: formatGateFailures([astSafetyGate]),
          planUserPrompt: planPrompts?.userPrompt,
          getV2Prompts,
          setPlanUserPrompt: (nextPrompt) => {
            currentPlanUserPrompt = nextPrompt;
          },
          setPatchUserPrompt: (nextPrompt) => {
            currentPatchUserPrompt = nextPrompt;
          },
        });
        continue;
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
      traceCollector.recordAttemptSpan(STAGE_EMIT, attempt, emitStartedMs, Date.now(), 'ok', {
        filesCount: allWrittenFiles.length,
      });

      const verifyStartedMs = Date.now();
      const verification = verifyFn({
        targetRepoPath: options.config.targetRepoPath,
        openApiDir,
        spec: targetSpec,
      });
      lastGates = [...verification.gates, ...semanticGates];
      traceCollector.recordAttemptSpan(
        STAGE_VERIFY,
        attempt,
        verifyStartedMs,
        Date.now(),
        verification.passed ? 'ok' : 'error',
        { passed: verification.passed },
      );

      if (verification.passed) {
        let liveSmokeEvidence: LiveSmokeEvidence | undefined;
        if (options.config.searchApiKey) {
          const liveSmokeStartedMs = Date.now();
          const liveSmokeResult = await liveSmokeFn({
            spec: targetSpec,
            searchApiKey: options.config.searchApiKey,
            fetchImpl: options.fetchImpl,
          });
          lastGates = [...lastGates, liveSmokeResult.gate];
          liveSmokeEvidence = liveSmokeResult.evidence;
          traceCollector.recordAttemptSpan(
            STAGE_LIVE_SMOKE,
            attempt,
            liveSmokeStartedMs,
            Date.now(),
            liveSmokeResult.gate.passed ? 'ok' : 'error',
            {
              passed: liveSmokeResult.gate.passed,
              skipped: Boolean(liveSmokeResult.skipped),
              httpStatus: liveSmokeResult.evidence?.httpStatus ?? null,
              warningsCount: liveSmokeResult.evidence?.staleSpecWarnings.length ?? 0,
            },
          );

          if (!liveSmokeResult.gate.passed) {
            applyRepairPromptUpdate({
              attemptMode,
              plan: response.parsed.plan,
              filesToApply,
              gateFailuresText: formatGateFailures([liveSmokeResult.gate]),
              planUserPrompt: planPrompts?.userPrompt,
              getV2Prompts,
              setPlanUserPrompt: (nextPrompt) => {
                currentPlanUserPrompt = nextPrompt;
              },
              setPatchUserPrompt: (nextPrompt) => {
                currentPatchUserPrompt = nextPrompt;
              },
            });
            continue;
          }
        }

        const handoffStartedMs = Date.now();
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
            ...(liveSmokeEvidence ? { liveSmokeEvidence } : {}),
          });
        }
        traceCollector.recordStageSpan(STAGE_HANDOFF, handoffStartedMs, Date.now(), 'ok', {
          dryRun: Boolean(options.dryRun),
          prUrl: prUrl ?? null,
        });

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
          ...(liveSmokeEvidence ? { liveSmokeEvidence } : {}),
          pins: buildPins(),
          trace: traceCollector.buildSpans('ok', { engine: selectedEngineName }),
          failureCategories: [],
        };
        recordRunAudit(options.config, successAudit);
        return successAudit;
      }

      applyRepairPromptUpdate({
        attemptMode,
        plan: response.parsed.plan,
        filesToApply,
        gateFailuresText: formatGateFailures(verification.gates),
        planUserPrompt: planPrompts?.userPrompt,
        getV2Prompts,
        setPlanUserPrompt: (nextPrompt) => {
          currentPlanUserPrompt = nextPrompt;
        },
        setPatchUserPrompt: (nextPrompt) => {
          currentPatchUserPrompt = nextPrompt;
        },
      });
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
      pins: buildPins(),
      trace: traceCollector.buildSpans('error', { engine: selectedEngineName, status: 'aborted_gate_failure' }),
      failureCategories: collectFailureCategories(lastGates),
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
        pins: buildPins(),
        trace: traceCollector.buildSpans('error', { engine: selectedEngineName, status: 'aborted_budget_exceeded' }),
        failureCategories: collectFailureCategories(lastGates, true),
      };
      recordRunAudit(options.config, budgetAudit);
      return budgetAudit;
    }
    throw error;
  }
}
