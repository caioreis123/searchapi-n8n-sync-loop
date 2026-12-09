import ts from 'typescript';
import type { EngineSpec, SanitizedParam } from '../openapi/parse.js';
import {
  type EmittedEngineResult,
  type EmittedParamMeta,
  type ResolvedEngineParam,
  collectUsedHelperNames,
  renderCollectionLines,
  renderParamPropertyLines,
  resolveParamSpecs,
} from './emit-engine.js';
import type { EnginePlan } from './plan-schema.js';
import { optionComparatorForCollection } from './sanitize.js';

export interface AstPatchEligibility {
  eligible: boolean;
  reason?: string;
  existingCollections: Array<{ name: string; displayName: string; paramNames: string[] }>;
}

interface TextEdit {
  start: number;
  end: number;
  text: string;
}

interface ParsedCollectionInfo {
  name: string;
  displayName: string;
  paramNames: string[];
  optionsArray: ts.ArrayLiteralExpression;
  itemDisplayNames: string[];
}

interface ParsedPropertiesInfo {
  sourceFile: ts.SourceFile;
  propertiesArray: ts.ArrayLiteralExpression;
  hasDisplayOptions: boolean;
  collections: ParsedCollectionInfo[];
  firstCollectionIndex: number;
  zeroDataRetentionIndex: number;
}

const VIRTUAL_FILE_NAME = 'engine.ts';
const SHARED_OPTIONS_SPECIFIER = '../shared/options';
const TOP_LEVEL_BUCKET = 'top_level';
const ZERO_DATA_RETENTION_NAME = 'zero_data_retention';
const DEFAULT_PROP_INDENT = '  ';
const DEFAULT_COLLECTION_ITEM_INDENT = '      ';
const SENSITIVE_SAMPLE_TOKEN = 'eyJxIjoiY29mZmVlIiwib2Zmc2V0Ijo5fQ+/a==';
const DEFAULT_INT_SAMPLE = 1;
const DEFAULT_FLOAT_SAMPLE = 12.5;
const FALLBACK_FLOAT_SAMPLE = 1.5;

function getPropertyNameText(name: ts.PropertyName): string | undefined {
  if (
    ts.isIdentifier(name) ||
    ts.isStringLiteral(name) ||
    ts.isNoSubstitutionTemplateLiteral(name) ||
    ts.isNumericLiteral(name)
  ) {
    return name.text;
  }
  if (
    ts.isComputedPropertyName(name) &&
    (ts.isStringLiteral(name.expression) || ts.isNoSubstitutionTemplateLiteral(name.expression))
  ) {
    return name.expression.text;
  }
  return undefined;
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function getStringLiteralValue(expr: ts.Expression | undefined): string | undefined {
  if (!expr) return undefined;
  const unwrapped = unwrapExpression(expr);
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text;
  }
  return undefined;
}

function getBooleanLiteralValue(expr: ts.Expression | undefined): boolean | undefined {
  if (!expr) return undefined;
  const unwrapped = unwrapExpression(expr);
  if (unwrapped.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (unwrapped.kind === ts.SyntaxKind.FalseKeyword) return false;
  return undefined;
}

function getNumericLiteralValue(expr: ts.Expression | undefined): number | undefined {
  if (!expr) return undefined;
  const unwrapped = unwrapExpression(expr);
  if (ts.isNumericLiteral(unwrapped)) {
    return Number(unwrapped.text);
  }
  if (
    ts.isPrefixUnaryExpression(unwrapped) &&
    unwrapped.operator === ts.SyntaxKind.MinusToken &&
    ts.isNumericLiteral(unwrapped.operand)
  ) {
    return -Number(unwrapped.operand.text);
  }
  return undefined;
}

function getPrimitiveLiteralValue(
  expr: ts.Expression | undefined,
): string | number | boolean | string[] | undefined {
  if (!expr) return undefined;
  const str = getStringLiteralValue(expr);
  if (str !== undefined) return str;
  const num = getNumericLiteralValue(expr);
  if (num !== undefined) return num;
  const bool = getBooleanLiteralValue(expr);
  if (bool !== undefined) return bool;
  const unwrapped = unwrapExpression(expr);
  if (ts.isArrayLiteralExpression(unwrapped)) {
    const items: string[] = [];
    for (const el of unwrapped.elements) {
      const text = getStringLiteralValue(el);
      if (text !== undefined) {
        items.push(text);
      }
    }
    return items;
  }
  return undefined;
}

function findObjectProperty(
  objectLiteral: ts.ObjectLiteralExpression,
  propertyName: string,
): ts.Expression | undefined {
  for (const prop of objectLiteral.properties) {
    if (ts.isPropertyAssignment(prop) && getPropertyNameText(prop.name) === propertyName) {
      return prop.initializer;
    }
  }
  return undefined;
}

function findTopLevelVariable(
  sourceFile: ts.SourceFile,
  varName: string,
): ts.VariableDeclaration | undefined {
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const decl of statement.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.name.text === varName) {
        return decl;
      }
    }
  }
  return undefined;
}

function inspectPropertiesAst(sourceText: string): {
  parsed?: ParsedPropertiesInfo;
  reason?: string;
  existingCollections: Array<{ name: string; displayName: string; paramNames: string[] }>;
} {
  const sourceFile = ts.createSourceFile(VIRTUAL_FILE_NAME, sourceText, ts.ScriptTarget.Latest, true);
  const displayOptionsDecl = findTopLevelVariable(sourceFile, 'displayOptions');
  if (!displayOptionsDecl || !displayOptionsDecl.initializer) {
    return { reason: 'Missing top-level const displayOptions declaration.', existingCollections: [] };
  }

  const propertiesDecl = findTopLevelVariable(sourceFile, 'properties');
  if (!propertiesDecl || !propertiesDecl.initializer) {
    return { reason: 'Missing top-level const properties declaration.', existingCollections: [] };
  }

  const propertiesInit = unwrapExpression(propertiesDecl.initializer);
  if (!ts.isArrayLiteralExpression(propertiesInit)) {
    return { reason: 'Top-level properties initializer is not an array literal.', existingCollections: [] };
  }

  const collections: ParsedCollectionInfo[] = [];
  const existingCollections: Array<{ name: string; displayName: string; paramNames: string[] }> = [];
  let firstCollectionIndex = -1;
  let zeroDataRetentionIndex = -1;

  for (let index = 0; index < propertiesInit.elements.length; index += 1) {
    const element = propertiesInit.elements[index]!;
    if (ts.isSpreadElement(element)) {
      return {
        reason: 'Top-level properties array contains a spread element.',
        existingCollections: [],
      };
    }
    const obj = unwrapExpression(element);
    if (!ts.isObjectLiteralExpression(obj)) {
      return {
        reason: `Top-level properties[${index}] is not an object literal.`,
        existingCollections: [],
      };
    }

    const typeVal = getStringLiteralValue(findObjectProperty(obj, 'type'));
    const nameVal = getStringLiteralValue(findObjectProperty(obj, 'name')) ?? '';
    const displayNameVal = getStringLiteralValue(findObjectProperty(obj, 'displayName')) ?? '';

    if (typeVal === 'collection') {
      if (firstCollectionIndex === -1) {
        firstCollectionIndex = index;
      }
      if (nameVal === ZERO_DATA_RETENTION_NAME) {
        zeroDataRetentionIndex = index;
      }

      const optionsExpr = findObjectProperty(obj, 'options');
      const unwrappedOptions = optionsExpr ? unwrapExpression(optionsExpr) : undefined;
      if (!unwrappedOptions || !ts.isArrayLiteralExpression(unwrappedOptions)) {
        return {
          reason: `Collection "${nameVal || index}" does not have a plain array literal for options.`,
          existingCollections: [],
        };
      }

      const paramNames: string[] = [];
      const itemDisplayNames: string[] = [];
      for (const item of unwrappedOptions.elements) {
        if (ts.isSpreadElement(item)) {
          return {
            reason: `Collection "${nameVal}" options contains a spread element.`,
            existingCollections: [],
          };
        }
        const itemObj = unwrapExpression(item);
        if (!ts.isObjectLiteralExpression(itemObj)) {
          return {
            reason: `Collection "${nameVal}" contains a non-object option entry.`,
            existingCollections: [],
          };
        }
        const itemName = getStringLiteralValue(findObjectProperty(itemObj, 'name'));
        const itemDisplayName = getStringLiteralValue(findObjectProperty(itemObj, 'displayName'));
        if (!itemName || !itemDisplayName) {
          return {
            reason: `Collection "${nameVal}" contains an option missing literal name or displayName.`,
            existingCollections: [],
          };
        }
        paramNames.push(itemName);
        itemDisplayNames.push(itemDisplayName);
      }

      collections.push({
        name: nameVal,
        displayName: displayNameVal,
        paramNames,
        optionsArray: unwrappedOptions,
        itemDisplayNames,
      });
      existingCollections.push({
        name: nameVal,
        displayName: displayNameVal,
        paramNames,
      });
    }
  }

  return {
    parsed: {
      sourceFile,
      propertiesArray: propertiesInit,
      hasDisplayOptions: true,
      collections,
      firstCollectionIndex,
      zeroDataRetentionIndex,
    },
    existingCollections,
  };
}

export function inspectExistingEngineForPatch(sourceText: string): AstPatchEligibility {
  const inspected = inspectPropertiesAst(sourceText);
  if (!inspected.parsed) {
    return {
      eligible: false,
      reason: inspected.reason,
      existingCollections: inspected.existingCollections,
    };
  }
  return {
    eligible: true,
    existingCollections: inspected.existingCollections,
  };
}

function detectLineEnding(sourceText: string): string {
  return sourceText.includes('\r\n') ? '\r\n' : '\n';
}

function getLineIndentAt(sourceText: string, pos: number): string {
  const lineStart = Math.max(sourceText.lastIndexOf('\n', pos - 1), sourceText.lastIndexOf('\r', pos - 1)) + 1;
  const slice = sourceText.slice(lineStart, pos);
  return /^[ \t]*$/.test(slice) ? slice : '';
}

function detectArrayElementIndent(
  sourceText: string,
  sourceFile: ts.SourceFile,
  arrayNode: ts.ArrayLiteralExpression,
  fallbackIndent: string,
): string {
  if (arrayNode.elements.length > 0) {
    const firstStart = arrayNode.elements[0]!.getStart(sourceFile);
    const detected = getLineIndentAt(sourceText, firstStart);
    if (detected) {
      return detected;
    }
  }
  return fallbackIndent;
}

function buildImportEdit(
  sourceFile: ts.SourceFile,
  neededHelpers: string[],
  eol: string,
): TextEdit | undefined {
  if (neededHelpers.length === 0) {
    return undefined;
  }

  let sharedImport: ts.ImportDeclaration | undefined;
  let lastImport: ts.ImportDeclaration | undefined;

  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement)) {
      continue;
    }
    lastImport = statement;
    if (getStringLiteralValue(statement.moduleSpecifier) === SHARED_OPTIONS_SPECIFIER) {
      sharedImport = statement;
    }
  }

  if (sharedImport && sharedImport.importClause?.namedBindings && ts.isNamedImports(sharedImport.importClause.namedBindings)) {
    const namedBindings = sharedImport.importClause.namedBindings;
    const existingNames = new Set<string>();
    const renderedSpecifiers: string[] = [];

    for (const specifier of namedBindings.elements) {
      existingNames.add(specifier.name.text);
      if (specifier.propertyName) {
        renderedSpecifiers.push(`${specifier.propertyName.text} as ${specifier.name.text}`);
      } else {
        renderedSpecifiers.push(specifier.name.text);
      }
    }

    const added = neededHelpers.filter((helper) => !existingNames.has(helper));
    if (added.length === 0) {
      return undefined;
    }

    const merged = [...renderedSpecifiers, ...added].sort((left, right) => left.localeCompare(right));
    return {
      start: namedBindings.getStart(sourceFile),
      end: namedBindings.getEnd(),
      text: `{ ${merged.join(', ')} }`,
    };
  }

  const sortedHelpers = [...new Set(neededHelpers)].sort((left, right) => left.localeCompare(right));
  const importStatement = `import { ${sortedHelpers.join(', ')} } from '${SHARED_OPTIONS_SPECIFIER}';`;

  if (lastImport) {
    return {
      start: lastImport.getEnd(),
      end: lastImport.getEnd(),
      text: `${eol}${importStatement}`,
    };
  }

  return {
    start: 0,
    end: 0,
    text: `${importStatement}${eol}${eol}`,
  };
}

function createArrayInsertionEdit(
  sourceText: string,
  sourceFile: ts.SourceFile,
  arrayNode: ts.ArrayLiteralExpression,
  insertIndex: number,
  blocksLines: string[][],
  itemIndent: string,
  eol: string,
): TextEdit {
  const joinedBlocksWithIndent = blocksLines.map((lines) => lines.join(eol)).join(eol);

  if (arrayNode.elements.length === 0) {
    const closeBracketPos = arrayNode.getEnd() - 1;
    const closingIndent = itemIndent.length >= 2 ? itemIndent.slice(0, -2) : '';
    return {
      start: closeBracketPos,
      end: closeBracketPos,
      text: `${eol}${joinedBlocksWithIndent}${eol}${closingIndent}`,
    };
  }

  if (insertIndex < arrayNode.elements.length) {
    const targetElem = arrayNode.elements[insertIndex]!;
    const targetStart = targetElem.getStart(sourceFile);
    const actualIndent = getLineIndentAt(sourceText, targetStart) || itemIndent;
    const strippedLeading = joinedBlocksWithIndent.startsWith(itemIndent)
      ? joinedBlocksWithIndent.slice(itemIndent.length)
      : joinedBlocksWithIndent.trimStart();
    return {
      start: targetStart,
      end: targetStart,
      text: `${strippedLeading}${eol}${actualIndent}`,
    };
  }

  const lastElem = arrayNode.elements[arrayNode.elements.length - 1]!;
  const afterLast = sourceText.slice(lastElem.getEnd(), arrayNode.getEnd() - 1);
  const commaMatch = /^[ \t]*,/.exec(afterLast);
  if (commaMatch) {
    const insertPos = lastElem.getEnd() + commaMatch[0].length;
    return {
      start: insertPos,
      end: insertPos,
      text: `${eol}${joinedBlocksWithIndent}`,
    };
  }

  const insertPos = lastElem.getEnd();
  return {
    start: insertPos,
    end: insertPos,
    text: `,${eol}${joinedBlocksWithIndent}`,
  };
}

function applyTextEditsBottomUp(sourceText: string, edits: TextEdit[]): string {
  const sorted = [...edits].sort((left, right) => {
    if (right.start !== left.start) {
      return right.start - left.start;
    }
    return right.end - left.end;
  });

  let prevStart = sourceText.length + 1;
  let updated = sourceText;
  for (const edit of sorted) {
    if (edit.end > prevStart) {
      throw new Error(`Overlapping AST patch edits detected at offset ${edit.start}..${edit.end}.`);
    }
    updated = `${updated.slice(0, edit.start)}${edit.text}${updated.slice(edit.end)}`;
    prevStart = edit.start;
  }
  return updated;
}

function computeExtractedNumberSample(
  minValue: number | undefined,
  maxValue: number | undefined,
  numberPrecision: number | undefined,
): number {
  const isFloat = numberPrecision === undefined || numberPrecision > 0;
  let sample = isFloat ? DEFAULT_FLOAT_SAMPLE : DEFAULT_INT_SAMPLE;
  if (minValue !== undefined && sample < minValue) {
    sample = minValue;
  }
  if (sample === 0) {
    const fallback = isFloat ? FALLBACK_FLOAT_SAMPLE : DEFAULT_INT_SAMPLE;
    if (maxValue === undefined || fallback <= maxValue) {
      sample = fallback;
    }
  }
  if (maxValue !== undefined && sample > maxValue) {
    sample = maxValue;
  }
  if (!isFloat) {
    sample = Math.trunc(sample);
  }
  return sample;
}

function extractRoutingInfo(
  obj: ts.ObjectLiteralExpression,
  paramName: string,
): { qsKey: string; omitWhenZero: boolean } {
  const routingExpr = findObjectProperty(obj, 'routing');
  const routingObj = routingExpr ? unwrapExpression(routingExpr) : undefined;
  const requestExpr =
    routingObj && ts.isObjectLiteralExpression(routingObj)
      ? findObjectProperty(routingObj, 'request')
      : undefined;
  const requestObj = requestExpr ? unwrapExpression(requestExpr) : undefined;
  const qsExpr =
    requestObj && ts.isObjectLiteralExpression(requestObj)
      ? findObjectProperty(requestObj, 'qs')
      : undefined;
  const qsObj = qsExpr ? unwrapExpression(qsExpr) : undefined;

  if (qsObj && ts.isObjectLiteralExpression(qsObj)) {
    for (const prop of qsObj.properties) {
      if (ts.isPropertyAssignment(prop)) {
        const qsKey = getPropertyNameText(prop.name) ?? paramName;
        const exprText = getStringLiteralValue(prop.initializer) ?? '';
        const omitWhenZero = exprText.includes('|| ""') || exprText.includes("|| ''");
        return { qsKey, omitWhenZero };
      }
    }
  }

  return { qsKey: paramName, omitWhenZero: false };
}

function extractOptionValues(optionsExpr: ts.Expression | undefined): Array<string | number> {
  if (!optionsExpr) return [];
  const unwrapped = unwrapExpression(optionsExpr);
  if (ts.isArrayLiteralExpression(unwrapped)) {
    const values: Array<string | number> = [];
    for (const element of unwrapped.elements) {
      const elemObj = unwrapExpression(element);
      if (!ts.isObjectLiteralExpression(elemObj)) continue;
      const valueExpr = findObjectProperty(elemObj, 'value');
      const strVal = getStringLiteralValue(valueExpr);
      if (strVal !== undefined) {
        values.push(strVal);
        continue;
      }
      const numVal = getNumericLiteralValue(valueExpr);
      if (numVal !== undefined) {
        values.push(numVal);
      }
    }
    return values;
  }

  if (ts.isCallExpression(unwrapped) && unwrapped.arguments.length > 0) {
    const firstArg = unwrapExpression(unwrapped.arguments[0]!);
    if (ts.isArrayLiteralExpression(firstArg)) {
      const values: string[] = [];
      for (const element of firstArg.elements) {
        const strVal = getStringLiteralValue(element);
        if (strVal !== undefined) {
          values.push(strVal);
        }
      }
      return values;
    }
  }

  return [];
}

function extractShowConditions(
  obj: ts.ObjectLiteralExpression,
): Map<string, string | number | boolean> {
  const conditions = new Map<string, string | number | boolean>();
  const displayOptionsExpr = findObjectProperty(obj, 'displayOptions');
  const displayOptionsObj = displayOptionsExpr ? unwrapExpression(displayOptionsExpr) : undefined;
  if (!displayOptionsObj || !ts.isObjectLiteralExpression(displayOptionsObj)) {
    return conditions;
  }
  const showExpr = findObjectProperty(displayOptionsObj, 'show');
  const showObj = showExpr ? unwrapExpression(showExpr) : undefined;
  if (!showObj || !ts.isObjectLiteralExpression(showObj)) {
    return conditions;
  }
  for (const prop of showObj.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const rawKey = getPropertyNameText(prop.name);
    if (!rawKey || rawKey === 'resource' || rawKey === 'operation' || rawKey === '@version') {
      continue;
    }
    const targetParam = rawKey.replace(/^\//, '');
    const arrExpr = unwrapExpression(prop.initializer);
    if (ts.isArrayLiteralExpression(arrExpr) && arrExpr.elements.length > 0) {
      const firstVal = getPrimitiveLiteralValue(arrExpr.elements[0]);
      if (firstVal !== undefined && !Array.isArray(firstVal)) {
        conditions.set(targetParam, firstVal);
      }
    }
  }
  return conditions;
}

function extractParamMetaFromObject(
  obj: ts.ObjectLiteralExpression,
  bucket: string,
  specParamByName: Map<string, SanitizedParam>,
): { meta: EmittedParamMeta; showConditions: Map<string, string | number | boolean> } | undefined {
  const name = getStringLiteralValue(findObjectProperty(obj, 'name'));
  const typeVal = getStringLiteralValue(findObjectProperty(obj, 'type'));
  if (
    !name ||
    (typeVal !== 'string' &&
      typeVal !== 'number' &&
      typeVal !== 'boolean' &&
      typeVal !== 'options' &&
      typeVal !== 'multiOptions')
  ) {
    return undefined;
  }

  const displayName = getStringLiteralValue(findObjectProperty(obj, 'displayName')) ?? name;
  const required = getBooleanLiteralValue(findObjectProperty(obj, 'required')) === true;

  const typeOptionsExpr = findObjectProperty(obj, 'typeOptions');
  const typeOptionsObj = typeOptionsExpr ? unwrapExpression(typeOptionsExpr) : undefined;
  let sensitive = false;
  let minValue: number | undefined;
  let maxValue: number | undefined;
  let numberPrecision: number | undefined;

  if (typeOptionsObj && ts.isObjectLiteralExpression(typeOptionsObj)) {
    sensitive = getBooleanLiteralValue(findObjectProperty(typeOptionsObj, 'password')) === true;
    minValue = getNumericLiteralValue(findObjectProperty(typeOptionsObj, 'minValue'));
    maxValue = getNumericLiteralValue(findObjectProperty(typeOptionsObj, 'maxValue'));
    numberPrecision = getNumericLiteralValue(findObjectProperty(typeOptionsObj, 'numberPrecision'));
  }

  const { qsKey, omitWhenZero } = extractRoutingInfo(obj, name);
  const rawDefault = getPrimitiveLiteralValue(findObjectProperty(obj, 'default'));
  const optionValues = extractOptionValues(findObjectProperty(obj, 'options'));
  const specParam = specParamByName.get(name);

  let defaultValue: string | number | boolean | string[];
  let sampleValue: string | number | boolean | string[];

  if (typeVal === 'boolean') {
    defaultValue = typeof rawDefault === 'boolean' ? rawDefault : false;
    sampleValue = true;
  } else if (typeVal === 'number') {
    defaultValue = typeof rawDefault === 'number' ? rawDefault : 0;
    sampleValue = computeExtractedNumberSample(minValue, maxValue, numberPrecision);
  } else if (typeVal === 'options') {
    defaultValue =
      typeof rawDefault === 'string' || typeof rawDefault === 'number' ? rawDefault : '';
    const nonEmptyOption = optionValues.find((value) => value !== '');
    sampleValue = nonEmptyOption ?? optionValues[0] ?? defaultValue;
  } else if (typeVal === 'multiOptions') {
    defaultValue = Array.isArray(rawDefault) ? rawDefault : [];
    const firstOption = optionValues[0];
    sampleValue = firstOption !== undefined ? [String(firstOption)] : [];
  } else {
    defaultValue = typeof rawDefault === 'string' ? rawDefault : '';
    sampleValue = sensitive
      ? SENSITIVE_SAMPLE_TOKEN
      : specParam?.example ?? (name === 'email' ? 'name@email.com' : `sample_${name}`);
  }

  return {
    meta: {
      name,
      displayName,
      type: typeVal,
      bucket,
      required,
      sensitive,
      omitWhenZero,
      defaultValue,
      sampleValue,
      qsKey,
      ...(minValue !== undefined ? { minValue } : {}),
      ...(maxValue !== undefined ? { maxValue } : {}),
      ...(numberPrecision !== undefined ? { numberPrecision } : {}),
    },
    showConditions: extractShowConditions(obj),
  };
}

export function extractParamMetasFromEngineSource(
  sourceText: string,
  specParams: SanitizedParam[] = [],
): EmittedParamMeta[] {
  const inspected = inspectPropertiesAst(sourceText);
  if (!inspected.parsed) {
    return [];
  }

  const specParamByName = new Map(specParams.map((param) => [param.name, param]));
  const metas: EmittedParamMeta[] = [];
  const requiredShowValues = new Map<string, string | number | boolean>();

  for (const element of inspected.parsed.propertiesArray.elements) {
    const obj = unwrapExpression(element);
    if (!ts.isObjectLiteralExpression(obj)) continue;

    const typeVal = getStringLiteralValue(findObjectProperty(obj, 'type'));
    if (typeVal === 'collection') {
      const collectionName = getStringLiteralValue(findObjectProperty(obj, 'name')) ?? 'filters';
      const optionsExpr = findObjectProperty(obj, 'options');
      const optionsArr = optionsExpr ? unwrapExpression(optionsExpr) : undefined;
      if (optionsArr && ts.isArrayLiteralExpression(optionsArr)) {
        for (const nested of optionsArr.elements) {
          const nestedObj = unwrapExpression(nested);
          if (!ts.isObjectLiteralExpression(nestedObj)) continue;
          const extracted = extractParamMetaFromObject(nestedObj, collectionName, specParamByName);
          if (extracted) {
            metas.push(extracted.meta);
            for (const [key, val] of extracted.showConditions) {
              if (!requiredShowValues.has(key)) {
                requiredShowValues.set(key, val);
              }
            }
          }
        }
      }
      continue;
    }

    const extracted = extractParamMetaFromObject(obj, TOP_LEVEL_BUCKET, specParamByName);
    if (extracted) {
      metas.push(extracted.meta);
      for (const [key, val] of extracted.showConditions) {
        if (!requiredShowValues.has(key)) {
          requiredShowValues.set(key, val);
        }
      }
    }
  }

  for (const meta of metas) {
    const constrainedSample = requiredShowValues.get(meta.name);
    if (constrainedSample !== undefined) {
      meta.sampleValue = constrainedSample;
    }
  }

  return metas;
}

export function patchExistingEngineFile(
  sourceText: string,
  spec: EngineSpec,
  plan: EnginePlan,
  missingParams: string[],
  options: { targetRepoPath: string },
): EmittedEngineResult {
  const inspected = inspectPropertiesAst(sourceText);
  if (!inspected.parsed) {
    throw new Error(`Cannot AST-patch engine file: ${inspected.reason}`);
  }

  const missingSet = new Set(missingParams);
  const targetSpecParams = spec.params.filter((param) => missingSet.has(param.name));
  const { resolvedParams, riskFlags } = resolveParamSpecs(targetSpecParams, plan, options);

  if (resolvedParams.length === 0) {
    return {
      content: sourceText,
      params: extractParamMetasFromEngineSource(sourceText, spec.params),
      riskFlags,
    };
  }

  const eol = detectLineEnding(sourceText);
  const edits: TextEdit[] = [];

  const neededHelpers = collectUsedHelperNames(resolvedParams);
  const importEdit = buildImportEdit(inspected.parsed.sourceFile, neededHelpers, eol);
  if (importEdit) {
    edits.push(importEdit);
  }

  const existingCollectionByName = new Map(
    inspected.parsed.collections.map((collection) => [collection.name, collection]),
  );

  const topLevelAdditions: ResolvedEngineParam[] = [];
  const existingCollectionAdditions = new Map<string, ResolvedEngineParam[]>();
  const newCollectionOrder: string[] = [];
  const newCollectionDisplayNames = new Map<string, string>();
  const newCollectionAdditions = new Map<string, ResolvedEngineParam[]>();

  for (const param of resolvedParams) {
    const bucket = param.meta.bucket;
    if (bucket === TOP_LEVEL_BUCKET) {
      topLevelAdditions.push(param);
      continue;
    }
    if (existingCollectionByName.has(bucket)) {
      if (!existingCollectionAdditions.has(bucket)) {
        existingCollectionAdditions.set(bucket, []);
      }
      existingCollectionAdditions.get(bucket)!.push(param);
      continue;
    }
    if (!newCollectionAdditions.has(bucket)) {
      newCollectionOrder.push(bucket);
      newCollectionDisplayNames.set(bucket, param.collectionDisplayName);
      newCollectionAdditions.set(bucket, []);
    }
    newCollectionAdditions.get(bucket)!.push(param);
  }

  const propIndent = detectArrayElementIndent(
    sourceText,
    inspected.parsed.sourceFile,
    inspected.parsed.propertiesArray,
    DEFAULT_PROP_INDENT,
  );

  const topLevelInsertIndex =
    inspected.parsed.firstCollectionIndex !== -1
      ? inspected.parsed.firstCollectionIndex
      : inspected.parsed.zeroDataRetentionIndex !== -1
        ? inspected.parsed.zeroDataRetentionIndex
        : inspected.parsed.propertiesArray.elements.length;

  const newCollectionInsertIndex =
    inspected.parsed.zeroDataRetentionIndex !== -1
      ? inspected.parsed.zeroDataRetentionIndex
      : inspected.parsed.propertiesArray.elements.length;

  const topLevelBlocks = topLevelAdditions.map((param) =>
    renderParamPropertyLines(param, propIndent, true),
  );
  const newCollectionBlocks = newCollectionOrder.map((bucket) =>
    renderCollectionLines(
      bucket,
      newCollectionDisplayNames.get(bucket)!,
      newCollectionAdditions.get(bucket)!,
      propIndent,
    ),
  );

  if (topLevelBlocks.length > 0 && newCollectionBlocks.length > 0 && topLevelInsertIndex === newCollectionInsertIndex) {
    edits.push(
      createArrayInsertionEdit(
        sourceText,
        inspected.parsed.sourceFile,
        inspected.parsed.propertiesArray,
        topLevelInsertIndex,
        [...topLevelBlocks, ...newCollectionBlocks],
        propIndent,
        eol,
      ),
    );
  } else {
    if (topLevelBlocks.length > 0) {
      edits.push(
        createArrayInsertionEdit(
          sourceText,
          inspected.parsed.sourceFile,
          inspected.parsed.propertiesArray,
          topLevelInsertIndex,
          topLevelBlocks,
          propIndent,
          eol,
        ),
      );
    }
    if (newCollectionBlocks.length > 0) {
      edits.push(
        createArrayInsertionEdit(
          sourceText,
          inspected.parsed.sourceFile,
          inspected.parsed.propertiesArray,
          newCollectionInsertIndex,
          newCollectionBlocks,
          propIndent,
          eol,
        ),
      );
    }
  }

  for (const [collectionName, additions] of existingCollectionAdditions) {
    const collection = existingCollectionByName.get(collectionName)!;
    const itemIndent = detectArrayElementIndent(
      sourceText,
      inspected.parsed.sourceFile,
      collection.optionsArray,
      DEFAULT_COLLECTION_ITEM_INDENT,
    );

    const sortedAdditions = [...additions].sort((left, right) =>
      optionComparatorForCollection(
        { displayName: left.meta.displayName },
        { displayName: right.meta.displayName },
      ),
    );

    const groupedByInsertIndex = new Map<number, ResolvedEngineParam[]>();
    for (const addition of sortedAdditions) {
      let insertIndex = collection.itemDisplayNames.length;
      for (let i = 0; i < collection.itemDisplayNames.length; i += 1) {
        if (
          optionComparatorForCollection(
            { displayName: addition.meta.displayName },
            { displayName: collection.itemDisplayNames[i]! },
          ) < 0
        ) {
          insertIndex = i;
          break;
        }
      }
      if (!groupedByInsertIndex.has(insertIndex)) {
        groupedByInsertIndex.set(insertIndex, []);
      }
      groupedByInsertIndex.get(insertIndex)!.push(addition);
    }

    for (const [insertIndex, groupParams] of groupedByInsertIndex) {
      const blocks = groupParams.map((param) => renderParamPropertyLines(param, itemIndent, false));
      edits.push(
        createArrayInsertionEdit(
          sourceText,
          inspected.parsed.sourceFile,
          collection.optionsArray,
          insertIndex,
          blocks,
          itemIndent,
          eol,
        ),
      );
    }
  }

  const patchedContent = applyTextEditsBottomUp(sourceText, edits);
  const allMetas = extractParamMetasFromEngineSource(patchedContent, spec.params);

  return {
    content: patchedContent,
    params: allMetas,
    riskFlags,
  };
}
