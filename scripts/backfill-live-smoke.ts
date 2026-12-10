import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseOpenApiSpec } from '../src/openapi/parse.js';
import { runLiveApiSmokeTest, type LiveSmokeEvidence } from '../src/runner/live-smoke.js';

interface OpenPr {
  number: number;
  headRefName: string;
  body: string;
}

function runGh(args: string[]): string {
  const result = spawnSync('gh', args, { encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`gh ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return (result.stdout ?? '').trim();
}

function formatLiveSmokeSection(evidence: LiveSmokeEvidence): string {
  const statusText = evidence.searchStatus
    ? `HTTP ${evidence.httpStatus} (${evidence.searchStatus})`
    : `HTTP ${evidence.httpStatus}`;
  const warningLines =
    evidence.staleSpecWarnings.length > 0
      ? evidence.staleSpecWarnings.map((warning) => `  - ${warning}`).join('\n')
      : '  - None';

  return [
    '## Live API Smoke Evidence',
    `- Engine: \`${evidence.engine}\``,
    `- Status: ${statusText}`,
    ...(evidence.searchId ? [`- \`search_metadata.id\`: \`${evidence.searchId}\``] : []),
    ...(evidence.totalTimeTaken !== undefined ? [`- \`total_time_taken\`: ${evidence.totalTimeTaken}s`] : []),
    `- \`sentParams\`: \`${JSON.stringify(evidence.sentParams)}\``,
    `- \`staleSpecWarnings\`:`,
    warningLines,
  ].join('\n');
}

function injectLiveSmokeIntoBody(body: string, evidence: LiveSmokeEvidence): string {
  let updated = body;
  if (!updated.includes('`live-api-smoke`')) {
    updated = updated.replace(
      /(## Verification Gates[\s\S]*?)(\n\n### Risk Flags)/,
      '$1\n- [x] `live-api-smoke`$2',
    );
  }
  const section = formatLiveSmokeSection(evidence);
  if (updated.includes('## Loop Cost & Telemetry')) {
    return updated.replace('## Loop Cost & Telemetry', `${section}\n\n## Loop Cost & Telemetry`);
  }
  return `${updated}\n\n${section}`;
}

async function main(): Promise<void> {
  const searchApiKey = process.env.SEARCH_API_KEY ?? '';
  const forkRepo = process.env.FORK_REPO ?? 'caioreis123/n8n-nodes-searchapi';
  const openApiDir = join(process.cwd(), '.cache', 'openapi');

  if (!searchApiKey) {
    throw new Error('SEARCH_API_KEY env var is required.');
  }

  const rawJson = runGh([
    'pr',
    'list',
    '--repo',
    forkRepo,
    '--state',
    'open',
    '--limit',
    '30',
    '--json',
    'number,headRefName,body',
  ]);
  const prs = JSON.parse(rawJson) as OpenPr[];

  let updatedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;

  for (const pr of prs) {
    if (pr.body.includes('## Live API Smoke Evidence')) {
      console.log(`PR #${pr.number}: already has Live API Smoke Evidence (skipped)`);
      skippedCount += 1;
      continue;
    }

    const match = /^loop\/sync-([a-z0-9_]+)-\d+$/.exec(pr.headRefName);
    if (!match?.[1]) {
      console.log(`PR #${pr.number}: non-loop branch ${pr.headRefName} (skipped)`);
      skippedCount += 1;
      continue;
    }

    const engine = match[1];
    const yamlPath = join(openApiDir, `${engine}.yaml`);
    if (!existsSync(yamlPath)) {
      console.log(`PR #${pr.number} (${engine}): missing ${yamlPath} (skipped)`);
      skippedCount += 1;
      continue;
    }

    const spec = parseOpenApiSpec(engine, readFileSync(yamlPath, 'utf8'));
    const smoke = await runLiveApiSmokeTest({ spec, searchApiKey });

    if (smoke.skipped || !smoke.evidence) {
      console.log(`PR #${pr.number} (${engine}): skipped — ${smoke.gate.output}`);
      skippedCount += 1;
      continue;
    }

    if (!smoke.gate.passed) {
      console.log(`PR #${pr.number} (${engine}): FAILED — ${smoke.gate.output}`);
      failedCount += 1;
      continue;
    }

    const newBody = injectLiveSmokeIntoBody(pr.body, smoke.evidence);
    runGh(['pr', 'edit', String(pr.number), '--repo', forkRepo, '--body', newBody]);
    console.log(
      `PR #${pr.number} (${engine}): UPDATED — HTTP ${smoke.evidence.httpStatus} (${smoke.evidence.searchStatus}), id=${smoke.evidence.searchId ?? 'n/a'}`,
    );
    updatedCount += 1;
  }

  console.log(`\nDone: updated=${updatedCount}, skipped=${skippedCount}, failed=${failedCount}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
