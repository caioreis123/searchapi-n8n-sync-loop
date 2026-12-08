import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

export interface RepoEngineInfo {
  engine: string;
  filePath: string;
  queryParams: string[];
}

const QS_PROPERTY_NAME = 'qs';
const IGNORED_QS_KEYS = new Set(['engine', 'api_key']);
const NODES_DIR_NAME = 'nodes';
const SEARCH_API_DIR_NAME = 'SearchApi';
const ENGINES_DIR_NAME = 'engines';
const INDEX_FILE_NAME = 'index.ts';
const TYPESCRIPT_EXTENSION = '.ts';
const TYPESCRIPT_EXTENSION_PATTERN = /\.ts$/;
const VIRTUAL_SOURCE_NAME = 'engine.ts';
const FILE_ENCODING = 'utf8';

function getPropertyNameText(propertyName: ts.PropertyName): string | undefined {
  if (
    ts.isIdentifier(propertyName) ||
    ts.isStringLiteral(propertyName) ||
    ts.isNoSubstitutionTemplateLiteral(propertyName) ||
    ts.isNumericLiteral(propertyName)
  ) {
    return propertyName.text;
  }
  if (
    ts.isComputedPropertyName(propertyName) &&
    (ts.isStringLiteral(propertyName.expression) || ts.isNoSubstitutionTemplateLiteral(propertyName.expression))
  ) {
    return propertyName.expression.text;
  }
  return undefined;
}

function unwrapObjectLiteral(expression: ts.Expression): ts.ObjectLiteralExpression | undefined {
  let current: ts.Expression = expression;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }
  return ts.isObjectLiteralExpression(current) ? current : undefined;
}

export function extractQueryParamsFromEngineSource(sourceCode: string): string[] {
  const sourceFile = ts.createSourceFile(VIRTUAL_SOURCE_NAME, sourceCode, ts.ScriptTarget.Latest, true);
  const params = new Set<string>();

  function visit(node: ts.Node): void {
    if (ts.isPropertyAssignment(node) && getPropertyNameText(node.name) === QS_PROPERTY_NAME) {
      const qsObject = unwrapObjectLiteral(node.initializer);
      if (qsObject) {
        for (const property of qsObject.properties) {
          if (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) {
            const paramName = getPropertyNameText(property.name);
            if (paramName && !IGNORED_QS_KEYS.has(paramName)) {
              params.add(paramName);
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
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
