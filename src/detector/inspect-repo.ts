import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface RepoEngineInfo {
  engine: string;
  filePath: string;
  queryParams: string[];
}

const QS_BLOCK_PATTERN = /qs\s*:\s*\{((?:[^{}]|\{\{[^}]*\}\}|\{[^}]*\})*)\}/g;
const QS_KEY_PATTERN = /['"]?([a-zA-Z0-9_]+)['"]?\s*:/g;
const IGNORED_QS_KEYS = new Set(['engine', 'api_key']);
const NODES_DIR_NAME = 'nodes';
const SEARCH_API_DIR_NAME = 'SearchApi';
const ENGINES_DIR_NAME = 'engines';
const INDEX_FILE_NAME = 'index.ts';
const TYPESCRIPT_EXTENSION = '.ts';
const TYPESCRIPT_EXTENSION_PATTERN = /\.ts$/;
const FILE_ENCODING = 'utf8';

export function extractQueryParamsFromEngineSource(sourceCode: string): string[] {
  const params = new Set<string>();
  for (const blockMatch of sourceCode.matchAll(QS_BLOCK_PATTERN)) {
    const blockBody = blockMatch[1] ?? '';
    for (const keyMatch of blockBody.matchAll(QS_KEY_PATTERN)) {
      const paramName = keyMatch[1];
      if (paramName && !IGNORED_QS_KEYS.has(paramName)) {
        params.add(paramName);
      }
    }
  }
  return [...params].sort();
}

export function inspectTargetRepo(targetRepoPath: string): Map<string, RepoEngineInfo> {
  const enginesDir = join(targetRepoPath, NODES_DIR_NAME, SEARCH_API_DIR_NAME, ENGINES_DIR_NAME);
  const fileNames = readdirSync(enginesDir)
    .filter((fileName) => fileName.endsWith(TYPESCRIPT_EXTENSION) && fileName !== INDEX_FILE_NAME)
    .sort();

  const engines = new Map<string, RepoEngineInfo>();
  for (const fileName of fileNames) {
    const engine = fileName.replace(TYPESCRIPT_EXTENSION_PATTERN, '');
    const relativePath = join(NODES_DIR_NAME, SEARCH_API_DIR_NAME, ENGINES_DIR_NAME, fileName);
    const sourceCode = readFileSync(join(enginesDir, fileName), FILE_ENCODING);
    engines.set(engine, {
      engine,
      filePath: relativePath,
      queryParams: extractQueryParamsFromEngineSource(sourceCode),
    });
  }
  return engines;
}
