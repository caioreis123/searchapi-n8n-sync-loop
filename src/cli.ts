import { loadConfig } from './config.js';
import { fetchOpenApiSpecs } from './openapi/discover.js';
import { inspectTargetRepo } from './detector/inspect-repo.js';
import { detectDrift } from './detector/drift.js';
import { runSyncLoop } from './runner/loop.js';
import { runReplayEvals } from './evals/run-evals.js';

const COMMAND_DETECT = 'detect';
const COMMAND_RUN = 'run';
const COMMAND_EVAL = 'eval';
const FLAG_ENGINE = '--engine';
const FLAG_DRY_RUN = '--dry-run';
const FLAG_PREFIX = '--';
const JSON_INDENT_SPACES = 2;
const EXIT_CODE_FAILURE = 1;
const STATUS_ABORTED_GATE_FAILURE = 'aborted_gate_failure';

async function main(): Promise<void> {
  const command = process.argv[2];
  const engineFlagIndex = process.argv.indexOf(FLAG_ENGINE);
  const rawEngineArg = engineFlagIndex !== -1 ? process.argv[engineFlagIndex + 1] : undefined;
  const targetEngine = rawEngineArg && !rawEngineArg.startsWith(FLAG_PREFIX) ? rawEngineArg : undefined;
  const dryRun = process.argv.includes(FLAG_DRY_RUN);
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
    if (audit.status === STATUS_ABORTED_GATE_FAILURE) {
      process.exitCode = EXIT_CODE_FAILURE;
    }
    return;
  }

  if (command === COMMAND_EVAL) {
    const scorecardPath = await runReplayEvals({ config });
    console.log(scorecardPath);
    return;
  }

  console.error('Usage: tsx src/cli.ts <detect|run|eval> [--engine <name>] [--dry-run]');
  process.exitCode = EXIT_CODE_FAILURE;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = EXIT_CODE_FAILURE;
});
