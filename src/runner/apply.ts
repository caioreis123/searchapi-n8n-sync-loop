import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { assertValidEngineName } from '../openapi/parse.js';

const ENGINES_DIR_PREFIX = 'nodes/SearchApi/engines';
const SHARED_DIR_PREFIX = 'nodes/SearchApi/shared';
const TEST_DIR_PREFIX = 'test';
const INDEX_FILE_PATH = `${ENGINES_DIR_PREFIX}/index.ts`;
const GROUPS_FILE_PATH = `${SHARED_DIR_PREFIX}/groups.ts`;
const ACTIONS_FILE_PATH = `${SHARED_DIR_PREFIX}/actions.ts`;
const BACKSLASH_PATTERN = /\\/g;
const FORWARD_SLASH = '/';
const UTF8_ENCODING = 'utf8';

function normalizeRelativePath(relativePath: string): string {
  return normalize(relativePath).replace(BACKSLASH_PATTERN, FORWARD_SLASH);
}

export function getAllowedFilePaths(engine: string): string[] {
  assertValidEngineName(engine);
  return [
    `${ENGINES_DIR_PREFIX}/${engine}.ts`,
    INDEX_FILE_PATH,
    GROUPS_FILE_PATH,
    ACTIONS_FILE_PATH,
    `${TEST_DIR_PREFIX}/${engine}.test.mjs`,
  ];
}

export function assertAllowedFilePath(engine: string, relativePath: string): void {
  const allowedPaths = new Set(getAllowedFilePaths(engine));
  const normalizedPath = normalizeRelativePath(relativePath);
  if (!allowedPaths.has(normalizedPath)) {
    throw new Error(`Disallowed path write attempted: "${relativePath}" for engine "${engine}".`);
  }
}

export function applyGeneratedFiles(
  targetRepoPath: string,
  engine: string,
  files: Array<{ path: string; content: string }>,
): string[] {
  assertValidEngineName(engine);
  const writtenPaths: string[] = [];
  for (const file of files) {
    assertAllowedFilePath(engine, file.path);
    const normalizedPath = normalizeRelativePath(file.path);
    const absolutePath = join(targetRepoPath, normalizedPath);
    mkdirSync(dirname(absolutePath), { recursive: true });
    writeFileSync(absolutePath, file.content, UTF8_ENCODING);
    writtenPaths.push(normalizedPath);
  }
  return writtenPaths;
}
