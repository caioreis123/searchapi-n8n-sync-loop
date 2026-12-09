import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { fetchOpenApiSpecs } from './openapi/discover.js';
import { assertValidEngineName } from './openapi/parse.js';
import { inspectTargetRepo } from './detector/inspect-repo.js';
import { detectDrift } from './detector/drift.js';
import { runSyncLoop } from './runner/loop.js';
import { runReplayEvals } from './evals/run-evals.js';

const COMMAND_DETECT = 'detect';
const COMMAND_RUN = 'run';
const COMMAND_EVAL = 'eval';
const FLAG_ENGINE = '--engine';
const FLAG_ENGINE_EQUALS = '--engine=';
const FLAG_DRY_RUN = '--dry-run';
const FLAG_BATCH = '--batch';
const FLAG_MODELS = '--models';
const FLAG_MODELS_EQUALS = '--models=';
const FLAG_PREFIX = '--';
const MODEL_LIST_SEPARATOR = ',';
const JSON_INDENT_SPACES = 2;
const EXIT_CODE_FAILURE = 1;
const STATUS_ABORTED_GATE_FAILURE = 'aborted_gate_failure';
const STATUS_ABORTED_BUDGET_EXCEEDED = 'aborted_budget_exceeded';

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

export function parseCliArgs(argv: string[]): {
  command: string | undefined;
  targetEngine: string | undefined;
  dryRun: boolean;
  batch: boolean;
  models: string[] | undefined;
} {
  const command = argv[2];
  let targetEngine: string | undefined;
  let dryRun = false;
  let batch = false;
  let models: string[] | undefined;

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
    }
  }

  return { command, targetEngine, dryRun, batch, models };
}

async function main(): Promise<void> {
  const { command, targetEngine, dryRun, batch, models } = parseCliArgs(process.argv);
  const config = loadConfig();

  if (command === COMMAND_DETECT) {
    const { specs } = await fetchOpenApiSpecs({
      cacheDir: config.cacheDir,
      engines: targetEngine ? [targetEngine] : undefined,
    });
    const repoEngines = inspectTargetRepo(config.targetRepoPath);
    const report = detectDrift(specs, repoEngines);
    console.log(JSON.stringify(report, null, JSON_INDENT_SPACES));
    return;
  }

  if (command === COMMAND_RUN) {
    const audit = await runSyncLoop({ config, targetEngine, dryRun });
    console.log(JSON.stringify(audit, null, JSON_INDENT_SPACES));
    if (audit.status === STATUS_ABORTED_GATE_FAILURE || audit.status === STATUS_ABORTED_BUDGET_EXCEEDED) {
      process.exitCode = EXIT_CODE_FAILURE;
    }
    return;
  }

  if (command === COMMAND_EVAL) {
    const evalModels = resolveEvalModels(models);
    const scorecardPath = await runReplayEvals({ config, models: evalModels, batch });
    console.log(scorecardPath);
    return;
  }

  console.error(
    'Usage: tsx src/cli.ts <detect|run|eval> [--engine <name>] [--dry-run] [--batch] [--models <m1,m2>]',
  );
  process.exitCode = EXIT_CODE_FAILURE;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = EXIT_CODE_FAILURE;
  });
}
