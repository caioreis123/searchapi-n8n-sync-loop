import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EngineSpec } from '../openapi/parse.js';
import { extractQueryParamsFromEngineSource } from '../detector/inspect-repo.js';
import { inspectCodeSafety } from './ast-safety.js';

const NPM_COMMAND = 'npm';
const GATE_TIMEOUT_MS = 120_000;
const UTF8_ENCODING = 'utf8';
const TEMP_OPENAPI_PREFIX = 'openapi-';
const YAML_EXTENSION = '.yaml';
const TYPESCRIPT_EXTENSION = '.ts';
const NODES_DIR_NAME = 'nodes';
const SEARCH_API_DIR_NAME = 'SearchApi';
const ENGINES_DIR_NAME = 'engines';
const TEST_DIR_NAME = 'test';
const TEST_EXTENSION = '.test.mjs';
const GATE_AST_SAFETY = 'ast-safety';
const GATE_CHECK_ENUMS = 'check:enums';
const GATE_LINT = 'lint';
const GATE_BUILD = 'build';
const GATE_TEST = 'test';
const GATE_OPENAPI_PARITY = 'openapi-parity';
const ALL_PARAMS_WIRED_MESSAGE = 'All OpenAPI query parameters are wired.';
const SKIPPED_TEST_BUILD_FAILED_MESSAGE = 'Skipped because build failed';
const SAFE_ENV_KEYS = ['PATH', 'HOME', 'TMPDIR', 'NODE_ENV'] as const;

export interface GateResult {
  name: string;
  passed: boolean;
  output: string;
}

export interface VerificationResult {
  passed: boolean;
  gates: GateResult[];
  missingParams: string[];
}

function buildSanitizedEnv(extraEnv: Record<string, string>): Record<string, string> {
  const sanitizedEnv: Record<string, string> = {};
  for (const key of SAFE_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) {
      sanitizedEnv[key] = value;
    }
  }
  return { ...sanitizedEnv, ...extraEnv };
}

function runCommandGate(
  name: string,
  command: string,
  args: string[],
  cwd: string,
  extraEnv: Record<string, string> = {},
): GateResult {
  const result = spawnSync(command, args, {
    cwd,
    env: buildSanitizedEnv(extraEnv),
    encoding: UTF8_ENCODING,
    timeout: GATE_TIMEOUT_MS,
  });
  const combinedOutput = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim();
  const output = combinedOutput || result.error?.message || '';
  return { name, passed: result.status === 0, output };
}

export function runVerificationGates(options: {
  targetRepoPath: string;
  openApiDir: string;
  spec: EngineSpec;
}): VerificationResult {
  const relativeEnginePath = `${NODES_DIR_NAME}/${SEARCH_API_DIR_NAME}/${ENGINES_DIR_NAME}/${options.spec.engine}${TYPESCRIPT_EXTENSION}`;
  const engineFilePath = join(
    options.targetRepoPath,
    NODES_DIR_NAME,
    SEARCH_API_DIR_NAME,
    ENGINES_DIR_NAME,
    `${options.spec.engine}${TYPESCRIPT_EXTENSION}`,
  );
  const relativeTestPath = `${TEST_DIR_NAME}/${options.spec.engine}${TEST_EXTENSION}`;
  const testFilePath = join(options.targetRepoPath, TEST_DIR_NAME, `${options.spec.engine}${TEST_EXTENSION}`);
  const filesToInspect: Array<{ path: string; content: string }> = [];
  if (existsSync(engineFilePath)) {
    filesToInspect.push({ path: relativeEnginePath, content: readFileSync(engineFilePath, UTF8_ENCODING) });
  }
  if (existsSync(testFilePath)) {
    filesToInspect.push({ path: relativeTestPath, content: readFileSync(testFilePath, UTF8_ENCODING) });
  }
  const safetyResult = inspectCodeSafety(filesToInspect);
  if (!safetyResult.passed) {
    return {
      passed: false,
      gates: [
        {
          name: GATE_AST_SAFETY,
          passed: false,
          output: safetyResult.violations
            .map((violation) => `${violation.path}: ${violation.reason}`)
            .join('\n'),
        },
      ],
      missingParams: options.spec.params.map((param) => param.name),
    };
  }

  const isolatedOpenApiDir = mkdtempSync(join(tmpdir(), `${TEMP_OPENAPI_PREFIX}${options.spec.engine}-`));
  try {
    const sourceYamlPath = join(options.openApiDir, `${options.spec.engine}${YAML_EXTENSION}`);
    if (existsSync(sourceYamlPath)) {
      copyFileSync(sourceYamlPath, join(isolatedOpenApiDir, `${options.spec.engine}${YAML_EXTENSION}`));
    }

    const checkEnumsGate = runCommandGate(
      GATE_CHECK_ENUMS,
      NPM_COMMAND,
      ['run', GATE_CHECK_ENUMS, '--', '--strict'],
      options.targetRepoPath,
      { OPENAPI_DIR: isolatedOpenApiDir },
    );
    const lintGate = runCommandGate(GATE_LINT, NPM_COMMAND, ['run', GATE_LINT], options.targetRepoPath);
    const buildGate = runCommandGate(GATE_BUILD, NPM_COMMAND, ['run', GATE_BUILD], options.targetRepoPath);
    const testGate: GateResult = buildGate.passed
      ? runCommandGate(GATE_TEST, NPM_COMMAND, [GATE_TEST], options.targetRepoPath)
      : {
          name: GATE_TEST,
          passed: false,
          output: SKIPPED_TEST_BUILD_FAILED_MESSAGE,
        };

    const gates: GateResult[] = [checkEnumsGate, lintGate, buildGate, testGate];

    if (!existsSync(engineFilePath)) {
      gates.push({
        name: GATE_OPENAPI_PARITY,
        passed: false,
        output: `Missing engine file: ${relativeEnginePath}`,
      });
      return {
        passed: false,
        gates,
        missingParams: options.spec.params.map((param) => param.name),
      };
    }

    const engineSource = readFileSync(engineFilePath, UTF8_ENCODING);
    const wiredParams = new Set(extractQueryParamsFromEngineSource(engineSource));
    const missingParams = options.spec.params
      .map((param) => param.name)
      .filter((paramName) => !wiredParams.has(paramName));

    gates.push({
      name: GATE_OPENAPI_PARITY,
      passed: missingParams.length === 0,
      output:
        missingParams.length === 0
          ? ALL_PARAMS_WIRED_MESSAGE
          : `Missing params: ${missingParams.join(', ')}`,
    });

    return {
      passed: gates.every((gate) => gate.passed),
      gates,
      missingParams,
    };
  } finally {
    rmSync(isolatedOpenApiDir, { recursive: true, force: true });
  }
}
