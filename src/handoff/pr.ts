import { spawnSync } from 'node:child_process';
import type { EngineSpec } from '../openapi/parse.js';
import type { LiveSmokeEvidence } from '../runner/live-smoke.js';
import type { GateResult } from '../runner/verify.js';

const GIT_COMMAND = 'git';
const GH_COMMAND = 'gh';
const ORIGIN_REMOTE = 'origin';
const BOT_GIT_NAME = 'searchapi-n8n-sync-loop[bot]';
const BOT_GIT_EMAIL = 'sync-loop@users.noreply.github.com';
const BRANCH_PREFIX = 'loop/sync-';
const LOOP_BRANCH_ENGINE_PATTERN = /^loop\/sync-([a-z0-9_]+)-\d+$/;
const GH_OPEN_PR_STATE = 'open';
const GH_JSON_HEAD_REF_NAME = 'headRefName';
const EMPTY_JSON_ARRAY = '[]';
const UTF8_ENCODING = 'utf8';
const USD_PRECISION = 4;
const DETACHED_HEAD_REF = 'HEAD';
const TRAILING_GIT_SUFFIX_PATTERN = /(?:\.git|\/)+$/i;
const GITHUB_OWNER_REPO_PATTERN = /github\.com[:/]([^/]+\/[^/]+)$/i;

export function extractOwnerRepoFromRemoteUrl(remoteUrl: string): string | null {
  const cleanedUrl = remoteUrl.trim().replace(TRAILING_GIT_SUFFIX_PATTERN, '');
  const match = GITHUB_OWNER_REPO_PATTERN.exec(cleanedUrl);
  return match?.[1] ?? null;
}

export function extractLoopEnginesFromBranches(branchNames: string[]): Set<string> {
  const engines = new Set<string>();
  for (const branchName of branchNames) {
    const match = LOOP_BRANCH_ENGINE_PATTERN.exec(branchName.trim());
    if (match?.[1]) {
      engines.add(match[1]);
    }
  }
  return engines;
}

export function listOpenLoopEngines(forkRepo: string, cwd: string): Set<string> {
  const normalizedForkRepo = forkRepo.trim();
  if (!normalizedForkRepo) {
    return new Set();
  }

  const rawOutput = runOrThrow(
    GH_COMMAND,
    ['pr', 'list', '--repo', normalizedForkRepo, '--state', GH_OPEN_PR_STATE, '--json', GH_JSON_HEAD_REF_NAME],
    cwd,
  );

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawOutput || EMPTY_JSON_ARRAY);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to parse open PR list JSON for "${normalizedForkRepo}": ${message}`);
  }

  if (!Array.isArray(parsed)) {
    throw new Error(`Unexpected open PR list response for "${normalizedForkRepo}": expected an array.`);
  }

  const branchNames = parsed
    .map((entry) =>
      entry &&
      typeof entry === 'object' &&
      typeof (entry as { headRefName?: unknown }).headRefName === 'string'
        ? (entry as { headRefName: string }).headRefName
        : null,
    )
    .filter((branchName): branchName is string => branchName !== null);

  return extractLoopEnginesFromBranches(branchNames);
}

function runOrThrow(command: string, args: string[], cwd: string): string {
  const result = spawnSync(command, args, { cwd, encoding: UTF8_ENCODING });
  if (result.status !== 0) {
    const failureDetails = result.stderr || result.stdout || result.error?.message || '';
    throw new Error(`Command failed (${command} ${args.join(' ')}): ${failureDetails}`);
  }
  return (result.stdout ?? '').trim();
}

export function buildPrBody(options: {
  spec: EngineSpec;
  summary: string;
  riskFlags: string[];
  gates: GateResult[];
  modelsUsed: string[];
  totalTokens: number;
  totalCostUsd: number;
  liveSmokeEvidence?: LiveSmokeEvidence;
}): string {
  const gateChecklist = options.gates
    .map((gate) => `- [${gate.passed ? 'x' : ' '}] \`${gate.name}\``)
    .join('\n');
  const riskSection =
    options.riskFlags.length > 0
      ? `### Risk Flags\n${options.riskFlags.map((flag) => `- ${flag}`).join('\n')}`
      : '### Risk Flags\n- None detected automatically.';

  const sections = [
    '## Summary',
    options.summary || `Sync \`${options.spec.engine}\` with SearchApi OpenAPI spec.`,
    `- OpenAPI Spec: ${options.spec.openApiUrl}`,
    `- Docs URL: ${options.spec.docsUrl}`,
    '',
    '## Verification Gates',
    gateChecklist,
    '',
    riskSection,
  ];

  if (options.liveSmokeEvidence) {
    const evidence = options.liveSmokeEvidence;
    const warningsLines =
      evidence.staleSpecWarnings.length > 0
        ? evidence.staleSpecWarnings.map((warning) => `  - ${warning}`)
        : ['  - None'];
    sections.push(
      '',
      '## Live API Smoke Evidence',
      `- Engine: \`${evidence.engine}\``,
      `- Status: HTTP ${evidence.httpStatus}${evidence.searchStatus ? ` (${evidence.searchStatus})` : ''}`,
      `- \`search_metadata.id\`: \`${evidence.searchId ?? 'n/a'}\``,
      `- \`total_time_taken\`: ${evidence.totalTimeTaken !== undefined ? `${evidence.totalTimeTaken}s` : 'n/a'}`,
      `- \`sentParams\`: \`${JSON.stringify(evidence.sentParams)}\``,
      '- `staleSpecWarnings`:',
      ...warningsLines,
    );
  }

  sections.push(
    '',
    '## Loop Cost & Telemetry',
    `- Models used: ${options.modelsUsed.join(' -> ')}`,
    `- Total tokens: ${options.totalTokens}`,
    `- Total cost: $${options.totalCostUsd.toFixed(USD_PRECISION)}`,
  );

  return sections.join('\n');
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
  liveSmokeEvidence?: LiveSmokeEvidence;
}): Promise<string> {
  if (!options.forkRepo) {
    throw new Error('FORK_REPO is required to open a Draft PR (never push directly to upstream).');
  }

  const originUrl = runOrThrow(GIT_COMMAND, ['remote', 'get-url', ORIGIN_REMOTE], options.targetRepoPath);
  const resolvedForkRepo = extractOwnerRepoFromRemoteUrl(originUrl);
  if (!resolvedForkRepo || resolvedForkRepo.toLowerCase() !== options.forkRepo.toLowerCase()) {
    throw new Error(
      `Remote "${ORIGIN_REMOTE}" (${originUrl}) does not match FORK_REPO "${options.forkRepo}".`,
    );
  }

  const currentBranch = runOrThrow(GIT_COMMAND, ['rev-parse', '--abbrev-ref', DETACHED_HEAD_REF], options.targetRepoPath);
  const previousRef =
    currentBranch === DETACHED_HEAD_REF
      ? runOrThrow(GIT_COMMAND, ['rev-parse', DETACHED_HEAD_REF], options.targetRepoPath)
      : currentBranch;

  const branchName = `${BRANCH_PREFIX}${options.spec.engine}-${Date.now()}`;
  runOrThrow(GIT_COMMAND, ['checkout', '-b', branchName], options.targetRepoPath);
  try {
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
  } catch (error) {
    spawnSync(GIT_COMMAND, ['reset', 'HEAD'], { cwd: options.targetRepoPath, encoding: UTF8_ENCODING });
    spawnSync(GIT_COMMAND, ['checkout', previousRef], { cwd: options.targetRepoPath, encoding: UTF8_ENCODING });
    spawnSync(GIT_COMMAND, ['branch', '-D', branchName], { cwd: options.targetRepoPath, encoding: UTF8_ENCODING });
    throw error;
  }
}
