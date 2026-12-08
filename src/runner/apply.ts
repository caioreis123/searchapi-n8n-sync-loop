import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import ts from 'typescript';
import type { CatalogRegistration } from '../llm/schema.js';
import { assertValidEngineName } from '../openapi/parse.js';

const ENGINES_DIR_PREFIX = 'nodes/SearchApi/engines';
const SHARED_DIR_PREFIX = 'nodes/SearchApi/shared';
const TEST_DIR_PREFIX = 'test';
const INDEX_FILE_PATH = `${ENGINES_DIR_PREFIX}/index.ts`;
const GROUPS_FILE_PATH = `${SHARED_DIR_PREFIX}/groups.ts`;
const ACTIONS_FILE_PATH = `${SHARED_DIR_PREFIX}/actions.ts`;
const ENGINE_GROUPS_SYMBOL = 'ENGINE_GROUPS';
const ENGINE_ACTIONS_SYMBOL = 'ENGINE_ACTIONS';
const GROUP_VALUE_PROPERTY = 'value';
const GROUP_ENGINES_PROPERTY = 'engines';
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

function formatSingleQuotedLiteral(value: string): string {
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
  return `'${escaped}'`;
}

function getPropertyNameText(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
    return name.text;
  }
  return undefined;
}

function getStringLiteralText(node: ts.Expression): string | undefined {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return undefined;
}

function findVariableInitializer<T extends ts.Expression>(
  sourceFile: ts.SourceFile,
  symbolName: string,
  predicate: (node: ts.Expression) => node is T,
): T | undefined {
  let matched: T | undefined;
  function visit(node: ts.Node): void {
    if (matched) {
      return;
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === symbolName &&
      node.initializer &&
      predicate(node.initializer)
    ) {
      matched = node.initializer;
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return matched;
}

function findObjectPropertyValue(
  objectLiteral: ts.ObjectLiteralExpression,
  propertyName: string,
): ts.Expression | undefined {
  for (const property of objectLiteral.properties) {
    if (ts.isPropertyAssignment(property) && getPropertyNameText(property.name) === propertyName) {
      return property.initializer;
    }
  }
  return undefined;
}

function insertEntryIntoCollection(
  sourceText: string,
  closeDelimiterPos: number,
  elements: readonly ts.Node[],
  entryLine: string,
): string {
  if (elements.length === 0) {
    return `${sourceText.slice(0, closeDelimiterPos)}\n${entryLine}\n${sourceText.slice(closeDelimiterPos)}`;
  }

  const lastElement = elements[elements.length - 1]!;
  const lastEnd = lastElement.getEnd();
  const between = sourceText.slice(lastEnd, closeDelimiterPos);
  const hasTrailingComma = between.trimStart().startsWith(',');
  const endsWithNewline = between.endsWith('\n') || between.endsWith('\r\n');

  let updated = `${sourceText.slice(0, closeDelimiterPos)}${endsWithNewline ? '' : '\n'}${entryLine}\n${sourceText.slice(closeDelimiterPos)}`;
  if (!hasTrailingComma) {
    updated = `${updated.slice(0, lastEnd)},${updated.slice(lastEnd)}`;
  }
  return updated;
}

function patchIndexFile(targetRepoPath: string, engine: string): boolean {
  const absolutePath = join(targetRepoPath, INDEX_FILE_PATH);
  const sourceText = readFileSync(absolutePath, UTF8_ENCODING);
  const sourceFile = ts.createSourceFile(INDEX_FILE_PATH, sourceText, ts.ScriptTarget.Latest, true);
  const expectedModuleSpecifier = `./${engine}`;

  for (const statement of sourceFile.statements) {
    if (!ts.isExportDeclaration(statement)) {
      continue;
    }
    if (
      statement.moduleSpecifier &&
      getStringLiteralText(statement.moduleSpecifier) === expectedModuleSpecifier
    ) {
      return false;
    }
    if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      const hasEngineExport = statement.exportClause.elements.some(
        (specifier) =>
          specifier.name.text === engine || specifier.propertyName?.text === engine,
      );
      if (hasEngineExport) {
        return false;
      }
    }
  }

  const exportLine = `export { ${engine} } from '${expectedModuleSpecifier}';`;
  const trimmed = sourceText.trimEnd();
  const updated = trimmed.length === 0 ? `${exportLine}\n` : `${trimmed}\n${exportLine}\n`;
  writeFileSync(absolutePath, updated, UTF8_ENCODING);
  return true;
}

function patchGroupsFile(
  targetRepoPath: string,
  engine: string,
  catalog: CatalogRegistration,
): boolean {
  const absolutePath = join(targetRepoPath, GROUPS_FILE_PATH);
  const sourceText = readFileSync(absolutePath, UTF8_ENCODING);
  const sourceFile = ts.createSourceFile(GROUPS_FILE_PATH, sourceText, ts.ScriptTarget.Latest, true);
  const groupsArray = findVariableInitializer(
    sourceFile,
    ENGINE_GROUPS_SYMBOL,
    ts.isArrayLiteralExpression,
  );
  if (!groupsArray) {
    throw new Error(`Could not locate ${ENGINE_GROUPS_SYMBOL} array in ${GROUPS_FILE_PATH}.`);
  }

  let targetGroupEnginesArray: ts.ArrayLiteralExpression | undefined;
  for (const element of groupsArray.elements) {
    if (!ts.isObjectLiteralExpression(element)) {
      continue;
    }
    const enginesValue = findObjectPropertyValue(element, GROUP_ENGINES_PROPERTY);
    if (enginesValue && ts.isArrayLiteralExpression(enginesValue)) {
      const alreadyPresent = enginesValue.elements.some(
        (item) => getStringLiteralText(item) === engine,
      );
      if (alreadyPresent) {
        return false;
      }
      const groupValueExpr = findObjectPropertyValue(element, GROUP_VALUE_PROPERTY);
      if (
        !targetGroupEnginesArray &&
        groupValueExpr &&
        getStringLiteralText(groupValueExpr) === catalog.groupValue
      ) {
        targetGroupEnginesArray = enginesValue;
      }
    }
  }

  let updated: string;
  const quotedEngine = formatSingleQuotedLiteral(engine);
  if (targetGroupEnginesArray) {
    if (targetGroupEnginesArray.elements.length === 0) {
      const insertPos = targetGroupEnginesArray.getEnd() - 1;
      updated = `${sourceText.slice(0, insertPos)}${quotedEngine}${sourceText.slice(insertPos)}`;
    } else {
      const lastEngineElement =
        targetGroupEnginesArray.elements[targetGroupEnginesArray.elements.length - 1]!;
      const insertPos = lastEngineElement.getEnd();
      updated = `${sourceText.slice(0, insertPos)}, ${quotedEngine}${sourceText.slice(insertPos)}`;
    }
  } else {
    const newGroupEntry = `\t{ name: ${formatSingleQuotedLiteral(catalog.groupName)}, value: ${formatSingleQuotedLiteral(catalog.groupValue)}, engines: [${quotedEngine}] },`;
    updated = insertEntryIntoCollection(
      sourceText,
      groupsArray.getEnd() - 1,
      groupsArray.elements,
      newGroupEntry,
    );
  }

  writeFileSync(absolutePath, updated, UTF8_ENCODING);
  return true;
}

function patchActionsFile(
  targetRepoPath: string,
  engine: string,
  catalog: CatalogRegistration,
): boolean {
  const absolutePath = join(targetRepoPath, ACTIONS_FILE_PATH);
  const sourceText = readFileSync(absolutePath, UTF8_ENCODING);
  const sourceFile = ts.createSourceFile(ACTIONS_FILE_PATH, sourceText, ts.ScriptTarget.Latest, true);
  const actionsObject = findVariableInitializer(
    sourceFile,
    ENGINE_ACTIONS_SYMBOL,
    ts.isObjectLiteralExpression,
  );
  if (!actionsObject) {
    throw new Error(`Could not locate ${ENGINE_ACTIONS_SYMBOL} object in ${ACTIONS_FILE_PATH}.`);
  }

  for (const property of actionsObject.properties) {
    if (
      (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) &&
      getPropertyNameText(property.name) === engine
    ) {
      return false;
    }
  }

  const actionEntry = `\t${engine}: { action: ${JSON.stringify(catalog.action)}, description: ${JSON.stringify(catalog.description)} },`;
  const updated = insertEntryIntoCollection(
    sourceText,
    actionsObject.getEnd() - 1,
    actionsObject.properties,
    actionEntry,
  );
  writeFileSync(absolutePath, updated, UTF8_ENCODING);
  return true;
}

export function patchCatalogFiles(
  targetRepoPath: string,
  engine: string,
  catalog: CatalogRegistration,
): string[] {
  assertValidEngineName(engine);
  const modifiedPaths: string[] = [];

  if (patchIndexFile(targetRepoPath, engine)) {
    modifiedPaths.push(INDEX_FILE_PATH);
  }
  if (patchGroupsFile(targetRepoPath, engine, catalog)) {
    modifiedPaths.push(GROUPS_FILE_PATH);
  }
  if (patchActionsFile(targetRepoPath, engine, catalog)) {
    modifiedPaths.push(ACTIONS_FILE_PATH);
  }

  return modifiedPaths;
}
