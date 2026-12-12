import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DEFAULT_SANDBOX_DOCKER_IMAGE } from '../config.js';
import type { EngineSpec } from '../openapi/parse.js';
import { extractQueryParamsFromEngineSource } from '../detector/inspect-repo.js';
import { inspectCodeSafety } from './ast-safety.js';

const NPM_COMMAND = 'npm';
const DOCKER_COMMAND = 'docker';
const DOCKER_RUN_SUBCOMMAND = 'run';
const DOCKER_RM_FLAG = '--rm';
const DOCKER_NETWORK_NONE_FLAG = '--network=none';
const DOCKER_READ_ONLY_FLAG = '--read-only';
const DOCKER_TMPFS_FLAG = '--tmpfs';
const DOCKER_TMPFS_SPEC = '/tmp:rw,noexec,nosuid,size=64m';
const DOCKER_CAP_DROP_ALL_FLAG = '--cap-drop=ALL';
const DOCKER_SECURITY_OPT_FLAG = '--security-opt=no-new-privileges';
const DOCKER_PIDS_LIMIT_FLAG = '--pids-limit=64';
const DOCKER_MEMORY_FLAG = '--memory=512m';
const DOCKER_ENV_FLAG = '-e';
const DOCKER_HOME_ENV = 'HOME=/tmp';
const DOCKER_NODE_ENV = 'NODE_ENV=test';
const DOCKER_VOLUME_FLAG = '-v';
const DOCKER_WORKDIR_FLAG = '-w';
const DOCKER_CONTAINER_REPO_DIR = '/repo';
const DOCKER_READ_ONLY_VOLUME_SUFFIX = ':ro';
const NODE_COMMAND = 'node';
const NODE_TEST_FLAG = '--test';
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

export interface VerifySpawnOptions {
  cwd: string;
  env: Record<string, string>;
  encoding: BufferEncoding;
  timeout: number;
}

export interface VerifySpawnResult {
  status: number | null;
  stdout: string | null;
  stderr: string | null;
  error?: Error;
}

export type VerifySpawnFn = (
  command: string,
  args: readonly string[],
  options: VerifySpawnOptions,
) => VerifySpawnResult;

function defaultVerifySpawn(command: string, args: readonly string[], options: VerifySpawnOptions): VerifySpawnResult {
  return spawnSync(command, args, options);
}

export function buildDockerTestArgs(targetRepoPath: string, dockerImage: string): string[] {
  const resolvedRepoPath = resolve(targetRepoPath);
  return [
    DOCKER_RUN_SUBCOMMAND,
    DOCKER_RM_FLAG,
    DOCKER_NETWORK_NONE_FLAG,
    DOCKER_READ_ONLY_FLAG,
    DOCKER_TMPFS_FLAG,
    DOCKER_TMPFS_SPEC,
    DOCKER_CAP_DROP_ALL_FLAG,
    DOCKER_SECURITY_OPT_FLAG,
    DOCKER_PIDS_LIMIT_FLAG,
    DOCKER_MEMORY_FLAG,
    DOCKER_ENV_FLAG,
    DOCKER_HOME_ENV,
    DOCKER_ENV_FLAG,
    DOCKER_NODE_ENV,
    DOCKER_VOLUME_FLAG,
    `${resolvedRepoPath}:${DOCKER_CONTAINER_REPO_DIR}${DOCKER_READ_ONLY_VOLUME_SUFFIX}`,
    DOCKER_WORKDIR_FLAG,
    DOCKER_CONTAINER_REPO_DIR,
    dockerImage,
    NODE_COMMAND,
    NODE_TEST_FLAG,
  ];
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
  spawnFn: VerifySpawnFn = defaultVerifySpawn,
): GateResult {
  const result = spawnFn(command, args, {
    cwd,
    env: buildSanitizedEnv(extraEnv),
    encoding: UTF8_ENCODING,
    timeout: GATE_TIMEOUT_MS,
  });
  const combinedOutput = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim();
  const output = combinedOutput || result.error?.message || '';
  return { name, passed: result.status === 0 && !result.error, output };
}

function runSandboxedTestGate(
  targetRepoPath: string,
  dockerImage: string,
  spawnFn: VerifySpawnFn,
): GateResult {
  const args = buildDockerTestArgs(targetRepoPath, dockerImage);
  const result = spawnFn(DOCKER_COMMAND, args, {
    cwd: targetRepoPath,
    env: buildSanitizedEnv({}),
    encoding: UTF8_ENCODING,
    timeout: GATE_TIMEOUT_MS,
  });
  const combinedOutput = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim();
  const passed = result.status === 0 && !result.error;
  if (passed) {
    return { name: GATE_TEST, passed: true, output: combinedOutput };
  }
  const errorDetail = result.error
    ? `Docker sandbox execution failed: ${result.error.message}`
    : combinedOutput || `Docker sandbox exited with status ${String(result.status)}.`;
  return { name: GATE_TEST, passed: false, output: errorDetail };
}

export function runVerificationGates(options: {
  targetRepoPath: string;
  openApiDir: string;
  spec: EngineSpec;
  sandboxTests?: boolean;
  sandboxDockerImage?: string;
  spawnSyncImpl?: VerifySpawnFn;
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

    const spawnFn = options.spawnSyncImpl ?? defaultVerifySpawn;
    const checkEnumsGate = runCommandGate(
      GATE_CHECK_ENUMS,
      NPM_COMMAND,
      ['run', GATE_CHECK_ENUMS, '--', '--strict'],
      options.targetRepoPath,
      { OPENAPI_DIR: isolatedOpenApiDir },
      spawnFn,
    );
    const lintGate = runCommandGate(GATE_LINT, NPM_COMMAND, ['run', GATE_LINT], options.targetRepoPath, {}, spawnFn);
    const buildGate = runCommandGate(GATE_BUILD, NPM_COMMAND, ['run', GATE_BUILD], options.targetRepoPath, {}, spawnFn);
    const dockerImage = options.sandboxDockerImage?.trim() || DEFAULT_SANDBOX_DOCKER_IMAGE;
    const testGate: GateResult = buildGate.passed
      ? options.sandboxTests
        ? runSandboxedTestGate(options.targetRepoPath, dockerImage, spawnFn)
        : runCommandGate(GATE_TEST, NPM_COMMAND, [GATE_TEST], options.targetRepoPath, {}, spawnFn)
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
