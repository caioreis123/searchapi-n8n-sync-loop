import { spawnSync } from 'node:child_process';
import type { EngineSpec } from '../openapi/parse.js';
import type { GateResult } from '../runner/verify.js';

const GIT_COMMAND = 'git';
const GH_COMMAND = 'gh';
const ORIGIN_REMOTE = 'origin';
const BOT_GIT_NAME = 'searchapi-n8n-sync-loop[bot]';
const BOT_GIT_EMAIL = 'sync-loop@users.noreply.github.com';
const BRANCH_PREFIX = 'loop/sync-';
const UTF8_ENCODING = 'utf8';
const USD_PRECISION = 4;

function runOrThrow(command: string, args: string[], cwd: string): string {
  const result = spawnSync(command, args, { cwd, encoding: UTF8_ENCODING });
  if (result.status !== 0) {
    const failureDetails = result.stderr || result.stdout || result.error?.message || '';
    throw new Error(`Command failed (${command} ${args.join(' ')}): ${failureDetails}`);
  }
  return (result.stdout ?? '').trim();
}

function buildPrBody(options: {
  spec: EngineSpec;
  summary: string;
  riskFlags: string[];
  gates: GateResult[];
  modelsUsed: string[];
  totalTokens: number;
  totalCostUsd: number;
}): string {
  const gateChecklist = options.gates
    .map((gate) => `- [${gate.passed ? 'x' : ' '}] \`${gate.name}\``)
    .join('\n');
  const riskSection =
    options.riskFlags.length > 0
      ? `### Risk Flags\n${options.riskFlags.map((flag) => `- ${flag}`).join('\n')}`
      : '### Risk Flags\n- None detected automatically.';

  return [
    '## Summary',
    options.summary || `Sync \`${options.spec.engine}\` with SearchApi OpenAPI spec.`,
    `- OpenAPI Spec: ${options.spec.openApiUrl}`,
    `- Docs URL: ${options.spec.docsUrl}`,
    '',
    '## Verification Gates',
    gateChecklist,
    '',
    riskSection,
    '',
    '## Loop Cost & Telemetry',
    `- Models used: ${options.modelsUsed.join(' -> ')}`,
    `- Total tokens: ${options.totalTokens}`,
    `- Total cost: $${options.totalCostUsd.toFixed(USD_PRECISION)}`,
  ].join('\n');
}

export async function openDraftPr(options: {
  targetRepoPath: string;
  forkRepo: string;
  spec: EngineSpec;
  summary: string;
  riskFlags: string[];
  gates: GateResult[];
  modelsUsed: string[];
  totalTokens: number;
  totalCostUsd: number;
  writtenFiles: string[];
}): Promise<string> {
  if (!options.forkRepo) {
    throw new Error('FORK_REPO is required to open a Draft PR (never push directly to upstream).');
  }

  const branchName = `${BRANCH_PREFIX}${options.spec.engine}-${Date.now()}`;
  runOrThrow(GIT_COMMAND, ['checkout', '-b', branchName], options.targetRepoPath);
  runOrThrow(GIT_COMMAND, ['add', ...options.writtenFiles], options.targetRepoPath);
  runOrThrow(
    GIT_COMMAND,
    [
      '-c',
      `user.name=${BOT_GIT_NAME}`,
      '-c',
      `user.email=${BOT_GIT_EMAIL}`,
      'commit',
      '-m',
      `feat(engines): sync ${options.spec.engine} from OpenAPI spec`,
    ],
    options.targetRepoPath,
  );
  runOrThrow(GIT_COMMAND, ['push', '-u', ORIGIN_REMOTE, branchName], options.targetRepoPath);

  const prBody = buildPrBody(options);
  return runOrThrow(
    GH_COMMAND,
    [
      'pr',
      'create',
      '--repo',
      options.forkRepo,
      '--draft',
      '--title',
      `feat(engines): sync ${options.spec.engine}`,
      '--body',
      prBody,
    ],
    options.targetRepoPath,
  );
}
