import { extname } from 'node:path';
import ts from 'typescript';

export interface AstSafetyViolation {
  path: string;
  reason: string;
}

export interface AstSafetyResult {
  passed: boolean;
  violations: AstSafetyViolation[];
}

const INSPECTABLE_EXTENSIONS = new Set(['.ts', '.js', '.mjs', '.cjs']);
const NODE_PROTOCOL_PREFIX = 'node:';
const RELATIVE_CURRENT_PREFIX = './';
const RELATIVE_PARENT_PREFIX = '../';
const SLASH_SEPARATOR = '/';
const IDENTIFIER_REQUIRE = 'require';
const IDENTIFIER_CREATE_REQUIRE = 'createRequire';
const IDENTIFIER_EVAL = 'eval';
const IDENTIFIER_FUNCTION = 'Function';
const IDENTIFIER_FETCH = 'fetch';
const IDENTIFIER_PROCESS = 'process';
const PROCESS_PROP_ENV = 'env';
const PROCESS_PROP_EXIT = 'exit';
const GLOBAL_OBJECT_NAMES = new Set(['globalThis', 'window', 'self']);
const DANGEROUS_GLOBAL_ALIASES = new Set([IDENTIFIER_EVAL, IDENTIFIER_FUNCTION, IDENTIFIER_FETCH, IDENTIFIER_PROCESS]);

const FORBIDDEN_MODULES = new Set([
  'child_process',
  'fs',
  'fs/promises',
  'net',
  'http',
  'https',
  'dgram',
  'vm',
  'worker_threads',
  'os',
  'cluster',
  'dns',
  'tls',
]);

const ALLOWED_EXACT_MODULES = new Set([
  'node:test',
  'node:assert/strict',
  'node:module',
  'n8n-workflow',
]);

const DANGEROUS_PROCESS_PROPERTIES = new Set([PROCESS_PROP_ENV, PROCESS_PROP_EXIT]);

function getStaticStringValue(expression: ts.Expression): string | null {
  if (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) {
    return expression.text;
  }
  return null;
}

function unwrapExpression(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (true) {
    if (ts.isParenthesizedExpression(current)) {
      current = current.expression;
      continue;
    }
    if (
      ts.isAsExpression(current) ||
      ts.isTypeAssertionExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isSatisfiesExpression(current)
    ) {
      current = current.expression;
      continue;
    }
    if (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.CommaToken) {
      current = current.right;
      continue;
    }
    return current;
  }
}

function resolveGlobalOrIdentifierName(expression: ts.Expression): string | null {
  const unwrapped = unwrapExpression(expression);
  if (ts.isIdentifier(unwrapped)) {
    return unwrapped.text;
  }
  if (
    ts.isPropertyAccessExpression(unwrapped) &&
    ts.isIdentifier(unwrapped.expression) &&
    GLOBAL_OBJECT_NAMES.has(unwrapped.expression.text)
  ) {
    return unwrapped.name.text;
  }
  if (
    ts.isElementAccessExpression(unwrapped) &&
    ts.isIdentifier(unwrapped.expression) &&
    GLOBAL_OBJECT_NAMES.has(unwrapped.expression.text)
  ) {
    return getStaticStringValue(unwrapped.argumentExpression);
  }
  return null;
}

function validateModuleSpecifier(specifier: string): string | null {
  const normalizedWithoutNodePrefix = specifier.startsWith(NODE_PROTOCOL_PREFIX)
    ? specifier.slice(NODE_PROTOCOL_PREFIX.length)
    : specifier;

  for (const forbidden of FORBIDDEN_MODULES) {
    if (
      normalizedWithoutNodePrefix === forbidden ||
      normalizedWithoutNodePrefix.startsWith(`${forbidden}${SLASH_SEPARATOR}`)
    ) {
      return `Forbidden module "${specifier}" is not allowed`;
    }
  }

  if (ALLOWED_EXACT_MODULES.has(specifier)) {
    return null;
  }
  if (specifier.startsWith(RELATIVE_CURRENT_PREFIX) || specifier.startsWith(RELATIVE_PARENT_PREFIX)) {
    return null;
  }

  return `Disallowed module "${specifier}" is not in the safety allowlist`;
}

function collectRequireAliases(sourceFile: ts.SourceFile): Set<string> {
  const aliases = new Set<string>([IDENTIFIER_REQUIRE]);

  function visit(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const unwrappedInit = unwrapExpression(node.initializer);
      if (ts.isCallExpression(unwrappedInit)) {
        const calleeName = resolveGlobalOrIdentifierName(unwrappedInit.expression);
        if (calleeName === IDENTIFIER_CREATE_REQUIRE) {
          aliases.add(node.name.text);
        }
      } else {
        const initName = resolveGlobalOrIdentifierName(unwrappedInit);
        if (initName === IDENTIFIER_REQUIRE) {
          aliases.add(node.name.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return aliases;
}

function inspectSourceFile(filePath: string, content: string): AstSafetyViolation[] {
  const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
  const violations: AstSafetyViolation[] = [];
  const requireAliases = collectRequireAliases(sourceFile);

  function recordViolation(reason: string): void {
    violations.push({ path: filePath, reason });
  }

  function checkModuleExpression(expression: ts.Expression, contextLabel: string): void {
    const specifier = getStaticStringValue(unwrapExpression(expression));
    if (specifier === null) {
      recordViolation(`Non-literal ${contextLabel} specifier is not allowed`);
      return;
    }
    const validationError = validateModuleSpecifier(specifier);
    if (validationError) {
      recordViolation(validationError);
    }
  }

  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node)) {
      checkModuleExpression(node.moduleSpecifier, 'import');
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      checkModuleExpression(node.moduleSpecifier, 'export');
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      checkModuleExpression(node.moduleReference.expression, 'import=');
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const firstArg = node.arguments[0];
        if (!firstArg) {
          recordViolation('Dynamic import() without a module specifier is not allowed');
        } else {
          checkModuleExpression(firstArg, 'dynamic import()');
        }
      } else {
        const calleeName = resolveGlobalOrIdentifierName(node.expression);
        if (calleeName && requireAliases.has(calleeName)) {
          const firstArg = node.arguments[0];
          if (!firstArg) {
            recordViolation('require() without a module specifier is not allowed');
          } else {
            checkModuleExpression(firstArg, 'require()');
          }
        } else if (calleeName === IDENTIFIER_EVAL) {
          recordViolation('Dangerous call to eval() is not allowed');
        } else if (calleeName === IDENTIFIER_FUNCTION) {
          recordViolation('Dangerous call to Function() is not allowed');
        } else if (calleeName === IDENTIFIER_FETCH) {
          recordViolation('Network call to fetch() is not allowed');
        }
      }
    } else if (ts.isNewExpression(node)) {
      const ctorName = resolveGlobalOrIdentifierName(node.expression);
      if (ctorName === IDENTIFIER_FUNCTION) {
        recordViolation('Dangerous construction new Function() is not allowed');
      }
    } else if (ts.isPropertyAccessExpression(node)) {
      if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === IDENTIFIER_PROCESS &&
        DANGEROUS_PROCESS_PROPERTIES.has(node.name.text)
      ) {
        recordViolation(`Dangerous access to process.${node.name.text} is not allowed`);
      } else if (
        ts.isIdentifier(node.expression) &&
        GLOBAL_OBJECT_NAMES.has(node.expression.text) &&
        node.name.text === IDENTIFIER_PROCESS
      ) {
        recordViolation(`Dangerous access to ${node.expression.text}.process is not allowed`);
      }
    } else if (ts.isElementAccessExpression(node)) {
      const targetName = resolveGlobalOrIdentifierName(node.expression);
      const propertyName = getStaticStringValue(node.argumentExpression);
      if (targetName === IDENTIFIER_PROCESS && (!propertyName || DANGEROUS_PROCESS_PROPERTIES.has(propertyName))) {
        recordViolation(`Dangerous access to process[${propertyName ?? 'dynamic'}] is not allowed`);
      } else if (
        ts.isIdentifier(node.expression) &&
        GLOBAL_OBJECT_NAMES.has(node.expression.text) &&
        propertyName === IDENTIFIER_PROCESS
      ) {
        recordViolation(`Dangerous access to ${node.expression.text}['process'] is not allowed`);
      }
    } else if (ts.isVariableDeclaration(node) && node.initializer) {
      const initializedFromGlobal = resolveGlobalOrIdentifierName(node.initializer);
      if (initializedFromGlobal && DANGEROUS_GLOBAL_ALIASES.has(initializedFromGlobal)) {
        recordViolation(`Aliasing global ${initializedFromGlobal} is not allowed`);
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return violations;
}

export function inspectCodeSafety(files: Array<{ path: string; content: string }>): AstSafetyResult {
  const violations: AstSafetyViolation[] = [];
  for (const file of files) {
    const extension = extname(file.path).toLowerCase();
    if (!INSPECTABLE_EXTENSIONS.has(extension)) {
      continue;
    }
    violations.push(...inspectSourceFile(file.path, file.content));
  }
  return {
    passed: violations.length === 0,
    violations,
  };
}
