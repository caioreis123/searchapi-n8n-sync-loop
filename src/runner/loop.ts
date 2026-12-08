import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertLoopEnabled, type LoopConfig } from '../config.js';
import { fetchOpenApiSpecs } from '../openapi/discover.js';
import { inspectTargetRepo, type RepoEngineInfo } from '../detector/inspect-repo.js';
import { detectDrift } from '../detector/drift.js';
import { OpenRouterClient } from '../llm/openrouter.js';
import { buildGenerationPrompts, buildRepairPrompt } from '../llm/prompt.js';
import { applyGeneratedFiles } from './apply.js';
import { runVerificationGates, type GateResult } from './verify.js';
import { openDraftPr } from '../handoff/pr.js';

const RUN_ID_PREFIX = 'run-';
const ENGINE_FAMILY_SEPARATOR = '_';
const MAX_SIBLING_FILES = 2;
const JSON_INDENT_SPACES = 2;
const UTF8_ENCODING = 'utf8';
const ENGINES_INDEX_PATH = 'nodes/SearchApi/engines/index.ts';
const GROUPS_CATALOG_PATH = 'nodes/SearchApi/shared/groups.ts';
const ACTIONS_CATALOG_PATH = 'nodes/SearchApi/shared/actions.ts';
const TEST_EXAMPLE_PATH = 'test/bing-pagination.test.mjs';

export interface LoopRunAudit {
  runId: string;
  timestamp: string;
  targetEngine: string | null;
  status: 'no_drift' | 'pr_opened' | 'verified_dry_run' | 'aborted_gate_failure';
  attempts: number;
  modelsUsed: string[];
  totalTokens: number;
  totalCostUsd: number;
  gates: GateResult[];
  prUrl?: string;
}

function writeAuditLog(auditLogDir: string, audit: LoopRunAudit): void {
  mkdirSync(auditLogDir, { recursive: true });
  writeFileSync(join(auditLogDir, `${audit.runId}.json`), JSON.stringify(audit, null, JSON_INDENT_SPACES), UTF8_ENCODING);
}

function selectSiblingFiles(
  selectedEngineName: string,
  repoEngines: Map<string, RepoEngineInfo>,
  targetRepoPath: string,
): Array<{ path: string; content: string }> {
  const familyPrefix = `${selectedEngineName.split(ENGINE_FAMILY_SEPARATOR)[0]}${ENGINE_FAMILY_SEPARATOR}`;
  const allRepoEngines = [...repoEngines.values()];
  const sameFamily = allRepoEngines.filter((info) => info.engine.startsWith(familyPrefix));
  const combinedCandidates = sameFamily.length >= MAX_SIBLING_FILES ? sameFamily : [...sameFamily, ...allRepoEngines];
  const siblingCandidates = combinedCandidates
    .filter((info, index, list) => list.findIndex((item) => item.engine === info.engine) === index)
    .slice(0, MAX_SIBLING_FILES);

  return siblingCandidates.map((info) => ({
    path: info.filePath,
    content: readFileSync(join(targetRepoPath, info.filePath), UTF8_ENCODING),
  }));
}

function formatGateFailures(gates: GateResult[]): string {
  return gates
    .filter((gate) => !gate.passed)
    .map((gate) => `[${gate.name}]\n${gate.output}`)
    .join('\n\n');
}

export async function runSyncLoop(options: {
  config: LoopConfig;
  targetEngine?: string;
  dryRun?: boolean;
  fetchImpl?: typeof fetch;
  openRouterClient?: OpenRouterClient;
  verifyImpl?: typeof runVerificationGates;
  openPrImpl?: typeof openDraftPr;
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
    writeAuditLog(options.config.auditLogDir, noDriftAudit);
    return noDriftAudit;
  }

  const targetSpec = specs.find((spec) => spec.engine === selectedEngineName);
  if (!targetSpec) {
    throw new Error(`OpenAPI spec not found for engine "${selectedEngineName}".`);
  }

  const siblingFiles = selectSiblingFiles(selectedEngineName, repoEngines, options.config.targetRepoPath);
  const basePrompts = buildGenerationPrompts({
    spec: targetSpec,
    siblingFiles,
    indexTs: readFileSync(join(options.config.targetRepoPath, ENGINES_INDEX_PATH), UTF8_ENCODING),
    groupsTs: readFileSync(join(options.config.targetRepoPath, GROUPS_CATALOG_PATH), UTF8_ENCODING),
    actionsTs: readFileSync(join(options.config.targetRepoPath, ACTIONS_CATALOG_PATH), UTF8_ENCODING),
    testExample: readFileSync(join(options.config.targetRepoPath, TEST_EXAMPLE_PATH), UTF8_ENCODING),
  });

  const client =
    options.openRouterClient ??
    new OpenRouterClient({
      apiKey: options.config.openRouterApiKey,
      baseUrl: options.config.openRouterBaseUrl,
      maxCostUsd: options.config.maxCostUsd,
      fetchImpl: options.fetchImpl,
    });
  const verifyFn = options.verifyImpl ?? runVerificationGates;
  const openPrFn = options.openPrImpl ?? openDraftPr;

  const modelsUsed: string[] = [];
  let totalTokens = 0;
  let currentUserPrompt = basePrompts.userPrompt;
  let lastGates: GateResult[] = [];
  let lastSummary = '';
  let lastRiskFlags: string[] = [];
  const allWrittenFiles = new Set<string>();
  const totalAttempts = options.config.maxRetries + 1;

  for (let attempt = 0; attempt < totalAttempts; attempt += 1) {
    const model = attempt === 0 ? options.config.primaryModel : options.config.escalationModel;
    modelsUsed.push(model);

    const response = await client.generateFiles({
      model,
      systemPrompt: basePrompts.systemPrompt,
      userPrompt: currentUserPrompt,
    });
    totalTokens += response.usage.promptTokens + response.usage.completionTokens;
    lastSummary = response.parsed.summary;
    lastRiskFlags = response.parsed.riskFlags;

    const writtenThisAttempt = applyGeneratedFiles(
      options.config.targetRepoPath,
      selectedEngineName,
      response.parsed.files,
    );
    for (const filePath of writtenThisAttempt) {
      allWrittenFiles.add(filePath);
    }

    const verification = verifyFn({
      targetRepoPath: options.config.targetRepoPath,
      openApiDir,
      spec: targetSpec,
    });
    lastGates = verification.gates;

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
          writtenFiles: [...allWrittenFiles],
        });
      }

      const successAudit: LoopRunAudit = {
        runId,
        timestamp,
        targetEngine: selectedEngineName,
        status: options.dryRun ? 'verified_dry_run' : 'pr_opened',
        attempts: attempt + 1,
        modelsUsed,
        totalTokens,
        totalCostUsd: client.totalSpentUsd,
        gates: lastGates,
        ...(prUrl ? { prUrl } : {}),
      };
      writeAuditLog(options.config.auditLogDir, successAudit);
      return successAudit;
    }

    currentUserPrompt = buildRepairPrompt(
      basePrompts.userPrompt,
      response.parsed.files,
      formatGateFailures(verification.gates),
    );
  }

  const failedAudit: LoopRunAudit = {
    runId,
    timestamp,
    targetEngine: selectedEngineName,
    status: 'aborted_gate_failure',
    attempts: totalAttempts,
    modelsUsed,
    totalTokens,
    totalCostUsd: client.totalSpentUsd,
    gates: lastGates,
  };
  writeAuditLog(options.config.auditLogDir, failedAudit);
  return failedAudit;
}
