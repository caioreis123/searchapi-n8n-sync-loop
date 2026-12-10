import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { fetchOpenApiSpecs } from './openapi/discover.js';
import { assertValidEngineName } from './openapi/parse.js';
import { inspectTargetRepo } from './detector/inspect-repo.js';
import { detectDrift } from './detector/drift.js';
import { runSyncLoop, type LoopRunAudit } from './runner/loop.js';
import { renderAsciiTraceTree } from './runner/trace.js';
import { runReplayEvals } from './evals/run-evals.js';

const COMMAND_DETECT = 'detect';
const COMMAND_RUN = 'run';
const COMMAND_EVAL = 'eval';
const COMMAND_TRACE = 'trace';
const FLAG_ENGINE = '--engine';
const FLAG_ENGINE_EQUALS = '--engine=';
const FLAG_DRY_RUN = '--dry-run';
const FLAG_BATCH = '--batch';
const FLAG_OFFLINE = '--offline';
const FLAG_MODELS = '--models';
const FLAG_MODELS_EQUALS = '--models=';
const FLAG_RUNS = '--runs';
const FLAG_RUNS_EQUALS = '--runs=';
const FLAG_MIN_PASS_RATE = '--min-pass-rate';
const FLAG_MIN_PASS_RATE_EQUALS = '--min-pass-rate=';
const FLAG_PREFIX = '--';
const MODEL_LIST_SEPARATOR = ',';
const DEFAULT_EVAL_RUNS = 1;
const MIN_PASS_RATE_MIN = 0;
const MIN_PASS_RATE_MAX = 1;
const JSON_INDENT_SPACES = 2;
const UTF8_ENCODING = 'utf8';
const EXIT_CODE_FAILURE = 1;
const STATUS_ABORTED_GATE_FAILURE = 'aborted_gate_failure';
const STATUS_ABORTED_BUDGET_EXCEEDED = 'aborted_budget_exceeded';

export interface ParsedCliArgs {
  command: string | undefined;
  targetEngine: string | undefined;
  dryRun: boolean;
  batch: boolean;
  offline: boolean;
  models: string[] | undefined;
  runs: number;
  minPassRate: number | undefined;
  traceFilePath: string | undefined;
}

function parseModelsList(rawValue: string, flagLabel: string): string[] {
  const models = rawValue
    .split(MODEL_LIST_SEPARATOR)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (models.length === 0) {
    throw new Error(`Flag ${flagLabel} requires at least one model name (e.g., --models haiku,sonnet).`);
  }
  return models;
}

function parseRunsValue(rawValue: string, flagLabel: string): number {
  const trimmed = rawValue.trim();
  const parsed = Number(trimmed);
  if (!trimmed || !Number.isInteger(parsed) || parsed < DEFAULT_EVAL_RUNS) {
    throw new Error(`Flag ${flagLabel} requires an integer >= 1 (got "${rawValue}").`);
  }
  return parsed;
}

function parseMinPassRateValue(rawValue: string, flagLabel: string): number {
  const trimmed = rawValue.trim();
  const parsed = Number(trimmed);
  if (!trimmed || !Number.isFinite(parsed) || parsed < MIN_PASS_RATE_MIN || parsed > MIN_PASS_RATE_MAX) {
    throw new Error(`Flag ${flagLabel} requires a number between 0 and 1 (got "${rawValue}").`);
  }
  return parsed;
}

export function resolveEvalModels(
  cliModels: string[] | undefined,
  env: Record<string, string | undefined> = process.env,
): string[] | undefined {
  if (cliModels && cliModels.length > 0) {
    return cliModels;
  }
  const rawEnvModels = env.EVAL_MODELS;
  if (!rawEnvModels || !rawEnvModels.trim()) {
    return undefined;
  }
  const parsed = rawEnvModels
    .split(MODEL_LIST_SEPARATOR)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return parsed.length > 0 ? parsed : undefined;
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const command = argv[2];
  let targetEngine: string | undefined;
  let dryRun = false;
  let batch = false;
  let offline = false;
  let models: string[] | undefined;
  let runs = DEFAULT_EVAL_RUNS;
  let minPassRate: number | undefined;
  let traceFilePath: string | undefined;

  const optionArgs = argv.slice(3);
  for (let index = 0; index < optionArgs.length; index += 1) {
    const arg = optionArgs[index]!;
    if (arg === FLAG_DRY_RUN) {
      dryRun = true;
      continue;
    }
    if (arg === FLAG_BATCH) {
      batch = true;
      continue;
    }
    if (arg === FLAG_OFFLINE) {
      offline = true;
      continue;
    }
    if (arg === FLAG_MODELS) {
      const nextArg = optionArgs[index + 1];
      if (!nextArg || nextArg.startsWith(FLAG_PREFIX)) {
        throw new Error('Flag --models requires a value (e.g., --models haiku,sonnet).');
      }
      models = parseModelsList(nextArg, FLAG_MODELS);
      index += 1;
      continue;
    }
    if (arg.startsWith(FLAG_MODELS_EQUALS)) {
      const rawValue = arg.slice(FLAG_MODELS_EQUALS.length);
      if (!rawValue.trim()) {
        throw new Error('Flag --models= requires a non-empty value.');
      }
      models = parseModelsList(rawValue, FLAG_MODELS_EQUALS);
      continue;
    }
    if (arg === FLAG_RUNS) {
      const nextArg = optionArgs[index + 1];
      if (!nextArg || nextArg.startsWith(FLAG_PREFIX)) {
        throw new Error('Flag --runs requires an integer value >= 1.');
      }
      runs = parseRunsValue(nextArg, FLAG_RUNS);
      index += 1;
      continue;
    }
    if (arg.startsWith(FLAG_RUNS_EQUALS)) {
      const rawValue = arg.slice(FLAG_RUNS_EQUALS.length);
      if (!rawValue.trim()) {
        throw new Error('Flag --runs= requires a non-empty value.');
      }
      runs = parseRunsValue(rawValue, FLAG_RUNS_EQUALS);
      continue;
    }
    if (arg === FLAG_MIN_PASS_RATE) {
      const nextArg = optionArgs[index + 1];
      if (!nextArg || nextArg.startsWith(FLAG_PREFIX)) {
        throw new Error('Flag --min-pass-rate requires a value between 0 and 1.');
      }
      minPassRate = parseMinPassRateValue(nextArg, FLAG_MIN_PASS_RATE);
      index += 1;
      continue;
    }
    if (arg.startsWith(FLAG_MIN_PASS_RATE_EQUALS)) {
      const rawValue = arg.slice(FLAG_MIN_PASS_RATE_EQUALS.length);
      if (!rawValue.trim()) {
        throw new Error('Flag --min-pass-rate= requires a non-empty value.');
      }
      minPassRate = parseMinPassRateValue(rawValue, FLAG_MIN_PASS_RATE_EQUALS);
      continue;
    }
    if (arg === FLAG_ENGINE) {
      const nextArg = optionArgs[index + 1];
      if (!nextArg || nextArg.startsWith(FLAG_PREFIX)) {
        throw new Error('Flag --engine requires a value (e.g., --engine google_finance).');
      }
      targetEngine = assertValidEngineName(nextArg);
      index += 1;
      continue;
    }
    if (arg.startsWith(FLAG_ENGINE_EQUALS)) {
      const rawValue = arg.slice(FLAG_ENGINE_EQUALS.length);
      if (!rawValue) {
        throw new Error('Flag --engine= requires a non-empty value.');
      }
      targetEngine = assertValidEngineName(rawValue);
      continue;
    }
    if (command === COMMAND_TRACE && !arg.startsWith(FLAG_PREFIX) && traceFilePath === undefined) {
      traceFilePath = arg;
    }
  }

  return { command, targetEngine, dryRun, batch, offline, models, runs, minPassRate, traceFilePath };
}

async function main(): Promise<void> {
  const { command, targetEngine, dryRun, batch, offline, models, runs, minPassRate, traceFilePath } =
    parseCliArgs(process.argv);

  if (command === COMMAND_TRACE) {
    if (!traceFilePath) {
      console.error('Usage: tsx src/cli.ts trace <audit-json-path>');
      process.exitCode = EXIT_CODE_FAILURE;
      return;
    }
    const resolvedAuditPath = resolve(traceFilePath);
    if (!existsSync(resolvedAuditPath)) {
      throw new Error(`Audit log file not found: ${resolvedAuditPath}`);
    }
    const audit = JSON.parse(readFileSync(resolvedAuditPath, UTF8_ENCODING)) as Partial<LoopRunAudit>;
    if (!Array.isArray(audit.trace)) {
      throw new Error(`Audit log ${resolvedAuditPath} does not contain a trace array.`);
    }
    console.log(renderAsciiTraceTree(audit.trace));
    return;
  }

  const config = loadConfig();

  if (command === COMMAND_DETECT) {
    const { specs } = await fetchOpenApiSpecs({
      cacheDir: config.cacheDir,
      engines: targetEngine ? [targetEngine] : undefined,
      offline,
    });
    const repoEngines = inspectTargetRepo(config.targetRepoPath);
    const report = detectDrift(specs, repoEngines);
    console.log(JSON.stringify(report, null, JSON_INDENT_SPACES));
    return;
  }

  if (command === COMMAND_RUN) {
    const audit = await runSyncLoop({ config, targetEngine, dryRun, offline });
    console.log(JSON.stringify(audit, null, JSON_INDENT_SPACES));
    if (audit.status === STATUS_ABORTED_GATE_FAILURE || audit.status === STATUS_ABORTED_BUDGET_EXCEEDED) {
      process.exitCode = EXIT_CODE_FAILURE;
    }
    return;
  }

  if (command === COMMAND_EVAL) {
    const evalModels = resolveEvalModels(models);
    const scorecardPath = await runReplayEvals({
      config,
      models: evalModels,
      batch,
      offline,
      runs,
      minPassRate,
    });
    console.log(scorecardPath);
    return;
  }

  console.error(
    'Usage: tsx src/cli.ts <detect|run|eval|trace> [--engine <name>] [--dry-run] [--batch] [--offline] [--models <m1,m2>] [--runs <N>] [--min-pass-rate <0..1>] [<audit-json-path>]',
  );
  process.exitCode = EXIT_CODE_FAILURE;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = EXIT_CODE_FAILURE;
  });
}
