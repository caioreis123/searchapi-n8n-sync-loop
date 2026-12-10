import ts from 'typescript';
import type { EngineSpec, SanitizedParam } from '../openapi/parse.js';
import type { GateResult } from '../runner/verify.js';
import type { EnginePlan } from './plan-schema.js';

export interface PlanValidationResult {
  passed: boolean;
  gates: GateResult[];
}

interface ParsedCatalogGroup {
  name: string;
  value: string;
  engines: string[];
}

const GATE_CATALOG_GROUP = 'catalog-group';
const GATE_OMIT_WHEN_ZERO = 'omit-when-zero';
const GATE_UX_QUALITY = 'ux-quality';

const GROUPS_VIRTUAL_FILE = 'groups.ts';
const ENGINE_GROUPS_SYMBOL = 'ENGINE_GROUPS';
const PROP_NAME = 'name';
const PROP_VALUE = 'value';
const PROP_ENGINES = 'engines';
const TOP_LEVEL_BUCKET = 'top_level';
const DEFAULT_FILTER_BUCKET = 'filters';

const CAMEL_CASE_PATTERN = /^[a-z][a-zA-Z0-9]*$/;
const PLACEHOLDER_WORD_PATTERN = /\b(tbd|todo|n\/a|unknown|placeholder)\b/i;

const PAGINATION_PARAM_PATTERN = /^(?:page|num|start|offset)$|token/i;
const LOCALIZATION_PARAM_PATTERN = /^(?:gl|hl|cr|lr|currency|locale)$|_country$|_country_code$|_currency$/i;
const GEO_PARAM_PATTERN = /^(?:location|uule|ll|lat|lon|latitude|longitude)$|^lat_|^lon_|_lat$|_lon$/i;

const MIN_OPTIONAL_PARAMS_FOR_MULTI_BUCKET = 6;
const MIN_DISTINCT_FAMILIES_FOR_MULTI_BUCKET = 2;

const ZERO_VALID_PARAM_TOKENS = [
  'lat',
  'lon',
  'latitude',
  'longitude',
  'offset',
  'start',
  'skip',
  'min_price',
  'price_min',
  'min_rating',
] as const;

interface PrefixGroupRule {
  match: (engine: string) => boolean;
  groupValue: string;
}

const PREFIX_GROUP_RULES: PrefixGroupRule[] = [
  {
    match: (engine) => engine === 'google_maps' || engine.startsWith('google_maps_'),
    groupValue: 'googleMaps',
  },
  {
    match: (engine) => engine === 'google_shopping' || engine.startsWith('google_shopping_'),
    groupValue: 'googleShopping',
  },
  {
    match: (engine) =>
      engine === 'google_flights' ||
      engine.startsWith('google_flights_') ||
      engine === 'google_hotels' ||
      engine.startsWith('google_hotels_'),
    groupValue: 'googleTravel',
  },
  {
    match: (engine) => engine === 'google_ads' || engine.startsWith('google_ads_'),
    groupValue: 'googleAds',
  },
  {
    match: (engine) => engine.startsWith('google_'),
    groupValue: 'googleSearch',
  },
  {
    match: (engine) => engine.startsWith('bing'),
    groupValue: 'bingSearch',
  },
  {
    match: (engine) => engine.startsWith('youtube'),
    groupValue: 'youTube',
  },
  {
    match: (engine) => engine.startsWith('tiktok'),
    groupValue: 'tikTok',
  },
  {
    match: (engine) => engine === 'meta_ad' || engine.startsWith('meta_ad_'),
    groupValue: 'metaAds',
  },
  {
    match: (engine) => engine.startsWith('duckduckgo'),
    groupValue: 'duckDuckGo',
  },
  {
    match: (engine) => engine.startsWith('yandex'),
    groupValue: 'yandexSearch',
  },
  {
    match: (engine) => engine.startsWith('baidu'),
    groupValue: 'baiduSearch',
  },
];

function getPropertyNameText(propertyName: ts.PropertyName): string | undefined {
  if (
    ts.isIdentifier(propertyName) ||
    ts.isStringLiteral(propertyName) ||
    ts.isNoSubstitutionTemplateLiteral(propertyName)
  ) {
    return propertyName.text;
  }
  return undefined;
}

function getStringLiteralText(expression: ts.Expression | undefined): string | undefined {
  if (!expression) {
    return undefined;
  }
  if (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) {
    return expression.text;
  }
  return undefined;
}

function findObjectProperty(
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

function findVariableInitializer(sourceFile: ts.SourceFile, symbolName: string): ts.Expression | undefined {
  let matched: ts.Expression | undefined;
  function visit(node: ts.Node): void {
    if (matched) {
      return;
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === symbolName &&
      node.initializer
    ) {
      matched = node.initializer;
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return matched;
}

export function parseGroupsTsContent(groupsTsContent: string): ParsedCatalogGroup[] {
  if (!groupsTsContent.trim()) {
    return [];
  }
  const sourceFile = ts.createSourceFile(
    GROUPS_VIRTUAL_FILE,
    groupsTsContent,
    ts.ScriptTarget.Latest,
    true,
  );
  const groupsInit = findVariableInitializer(sourceFile, ENGINE_GROUPS_SYMBOL);
  if (!groupsInit || !ts.isArrayLiteralExpression(groupsInit)) {
    return [];
  }

  const parsedGroups: ParsedCatalogGroup[] = [];
  for (const element of groupsInit.elements) {
    if (!ts.isObjectLiteralExpression(element)) {
      continue;
    }
    const groupName = getStringLiteralText(findObjectProperty(element, PROP_NAME)) ?? '';
    const groupValue = getStringLiteralText(findObjectProperty(element, PROP_VALUE)) ?? '';
    const enginesExpr = findObjectProperty(element, PROP_ENGINES);
    const engines: string[] = [];
    if (enginesExpr && ts.isArrayLiteralExpression(enginesExpr)) {
      for (const engineNode of enginesExpr.elements) {
        const engineName = getStringLiteralText(engineNode);
        if (engineName) {
          engines.push(engineName);
        }
      }
    }
    parsedGroups.push({ name: groupName, value: groupValue, engines });
  }

  return parsedGroups;
}

function resolveExpectedGroupValueForPrefix(
  engine: string,
  existingGroupValues: Set<string>,
): string | undefined {
  for (const rule of PREFIX_GROUP_RULES) {
    if (rule.match(engine)) {
      return existingGroupValues.has(rule.groupValue) ? rule.groupValue : undefined;
    }
  }
  return undefined;
}

function evaluateCatalogGroupGate(options: {
  spec: EngineSpec;
  plan: EnginePlan;
  groupsTsContent: string;
  isNewEngine: boolean;
}): GateResult {
  const { spec, plan, groupsTsContent, isNewEngine } = options;

  if (!isNewEngine) {
    if (plan.catalog !== null) {
      return {
        name: GATE_CATALOG_GROUP,
        passed: false,
        output: `Existing engine "${spec.engine}" update must set plan.catalog to null.`,
      };
    }
    return {
      name: GATE_CATALOG_GROUP,
      passed: true,
      output: 'Existing engine update sets plan.catalog to null.',
    };
  }

  if (plan.catalog === null) {
    return {
      name: GATE_CATALOG_GROUP,
      passed: false,
      output: `New engine "${spec.engine}" requires a non-null plan.catalog object.`,
    };
  }

  const existingGroups = parseGroupsTsContent(groupsTsContent);
  const existingGroupValues = new Set(
    existingGroups.map((group) => group.value).filter((value) => value.length > 0),
  );
  const expectedPrefixGroup = resolveExpectedGroupValueForPrefix(spec.engine, existingGroupValues);
  const errors: string[] = [];

  if (expectedPrefixGroup && plan.catalog.groupValue !== expectedPrefixGroup) {
    errors.push(
      `Engine "${spec.engine}" must use existing groupValue "${expectedPrefixGroup}", got "${plan.catalog.groupValue}".`,
    );
  }

  const isExistingGroup = existingGroupValues.has(plan.catalog.groupValue);
  if (!isExistingGroup) {
    if (!CAMEL_CASE_PATTERN.test(plan.catalog.groupValue)) {
      errors.push(
        `New catalog.groupValue "${plan.catalog.groupValue}" must be camelCase (/^[a-z][a-zA-Z0-9]*$/).`,
      );
    }
    if (plan.catalog.groupValue === spec.engine) {
      errors.push(
        `New catalog.groupValue "${plan.catalog.groupValue}" collides with engine name "${spec.engine}".`,
      );
    }
    const normalizedGroupName = plan.catalog.groupName.trim().toLowerCase();
    const duplicatedGroup = existingGroups.find(
      (group) => group.name.trim().toLowerCase() === normalizedGroupName,
    );
    if (duplicatedGroup) {
      errors.push(
        `New catalog.groupName "${plan.catalog.groupName}" duplicates existing group "${duplicatedGroup.name}" (value "${duplicatedGroup.value}").`,
      );
    }
  }

  return {
    name: GATE_CATALOG_GROUP,
    passed: errors.length === 0,
    output:
      errors.length === 0
        ? `Catalog group "${plan.catalog.groupValue}" is valid for "${spec.engine}".`
        : errors.join('\n'),
  };
}

function isZeroValidParamName(paramName: string): boolean {
  const lowerName = paramName.toLowerCase();
  return ZERO_VALID_PARAM_TOKENS.some(
    (token) => lowerName === token || lowerName.endsWith(`_${token}`),
  );
}

function evaluateOmitWhenZeroGate(options: {
  spec: EngineSpec;
  plan: EnginePlan;
  targetParams?: SanitizedParam[];
}): GateResult {
  const referenceParams = options.targetParams ?? options.spec.params;
  const specParamByName = new Map<string, SanitizedParam>();
  for (const param of options.spec.params) {
    specParamByName.set(param.name, param);
  }
  for (const param of referenceParams) {
    specParamByName.set(param.name, param);
  }

  const violations: string[] = [];
  for (const planParam of options.plan.params) {
    if (!planParam.omitWhenZero) {
      continue;
    }
    const specParam = specParamByName.get(planParam.name);
    const reasons: string[] = [];

    if (isZeroValidParamName(planParam.name)) {
      reasons.push('coordinate/offset/threshold parameter name allows 0');
    }
    if (specParam?.minimum !== undefined && specParam.minimum <= 0) {
      reasons.push(`OpenAPI minimum is ${specParam.minimum} (<= 0)`);
    }
    if (specParam?.defaultValue === 0) {
      reasons.push('OpenAPI defaultValue is 0');
    }

    if (reasons.length > 0) {
      violations.push(
        `Parameter "${planParam.name}" must set omitWhenZero: false (${reasons.join('; ')}).`,
      );
    }
  }

  return {
    name: GATE_OMIT_WHEN_ZERO,
    passed: violations.length === 0,
    output:
      violations.length === 0
        ? 'All omitWhenZero flags are valid.'
        : violations.join('\n'),
  };
}

function checkLabelQuality(label: string, contextLabel: string, violations: string[]): void {
  const trimmed = label.trim();
  if (!trimmed) {
    violations.push(`${contextLabel} is empty.`);
    return;
  }
  if (trimmed.includes('_')) {
    violations.push(`${contextLabel} "${label}" contains raw underscore "_".`);
  }
  if (PLACEHOLDER_WORD_PATTERN.test(trimmed)) {
    violations.push(`${contextLabel} "${label}" contains a placeholder word.`);
  }
}

function inferSemanticFamily(paramName: string): string {
  if (PAGINATION_PARAM_PATTERN.test(paramName)) {
    return 'pagination';
  }
  if (LOCALIZATION_PARAM_PATTERN.test(paramName)) {
    return 'localization';
  }
  if (GEO_PARAM_PATTERN.test(paramName)) {
    return 'geographic_location';
  }
  return DEFAULT_FILTER_BUCKET;
}

const CANONICAL_LOCALIZATION_PARAMS = new Set([
  'gl',
  'hl',
  'cr',
  'lr',
  'currency',
  'locale',
  'language',
  'country',
  'country_code',
]);
const CANONICAL_GEO_PARAMS = new Set([
  'location',
  'uule',
  'lat',
  'lon',
  'latitude',
  'longitude',
]);
const CANONICAL_PAGINATION_PARAMS = new Set([
  'page',
  'num',
  'page_token',
  'next_page_token',
  'conversation_token',
]);

function resolveCanonicalBucket(engine: string, paramName: string): string | null {
  if (paramName === 'language' && engine.startsWith('github_')) {
    return null;
  }
  if (CANONICAL_LOCALIZATION_PARAMS.has(paramName)) {
    return 'localization';
  }
  if (CANONICAL_GEO_PARAMS.has(paramName)) {
    return 'geographic_location';
  }
  if (CANONICAL_PAGINATION_PARAMS.has(paramName)) {
    return 'pagination';
  }
  return null;
}

function evaluateUxQualityGate(options: {
  spec: EngineSpec;
  plan: EnginePlan;
  targetParams?: SanitizedParam[];
}): GateResult {
  const violations: string[] = [];
  const referenceParams = options.targetParams ?? options.spec.params;
  const specParamByName = new Map(referenceParams.map((param) => [param.name, param]));

  for (const planParam of options.plan.params) {
    checkLabelQuality(
      planParam.displayName,
      `Parameter "${planParam.name}" displayName`,
      violations,
    );

    if (Array.isArray(planParam.optionLabels)) {
      for (const optionEntry of planParam.optionLabels) {
        checkLabelQuality(
          optionEntry.label,
          `Parameter "${planParam.name}" optionLabel for "${optionEntry.value}"`,
          violations,
        );
      }
    }

    if (planParam.bucket !== TOP_LEVEL_BUCKET) {
      const collectionName = planParam.collectionDisplayName?.trim() ?? '';
      if (!collectionName) {
        violations.push(
          `Parameter "${planParam.name}" in bucket "${planParam.bucket}" must define a non-empty collectionDisplayName.`,
        );
      }
    }

    const specParam = specParamByName.get(planParam.name);
    if (!specParam?.required) {
      const canonicalBucket = resolveCanonicalBucket(options.spec.engine, planParam.name);
      if (canonicalBucket && planParam.bucket !== canonicalBucket) {
        violations.push(
          `Optional standard parameter "${planParam.name}" must be placed in canonical bucket "${canonicalBucket}" (got "${planParam.bucket}").`,
        );
      }
    }
  }

  const optionalReferenceParams = referenceParams.filter((param) => !param.required);
  if (optionalReferenceParams.length >= MIN_OPTIONAL_PARAMS_FOR_MULTI_BUCKET) {
    const distinctFamilies = new Set(
      optionalReferenceParams.map((param) => inferSemanticFamily(param.name)),
    );
    if (distinctFamilies.size >= MIN_DISTINCT_FAMILIES_FOR_MULTI_BUCKET) {
      const requiredNames = new Set(
        referenceParams.filter((param) => param.required).map((param) => param.name),
      );
      const optionalPlanParams = options.plan.params.filter(
        (param) => !requiredNames.has(param.name),
      );
      const optionalBuckets = new Set(
        optionalPlanParams.map((param) => param.bucket.trim() || DEFAULT_FILTER_BUCKET),
      );
      if (optionalPlanParams.length > 0 && optionalBuckets.size === 1) {
        const onlyBucket = [...optionalBuckets][0];
        violations.push(
          `Plan places all ${optionalPlanParams.length} optional parameters into a single bucket "${onlyBucket}" despite distinct parameter families (${[...distinctFamilies].join(', ')}).`,
        );
      }
    }
  }

  return {
    name: GATE_UX_QUALITY,
    passed: violations.length === 0,
    output:
      violations.length === 0
        ? 'Plan display names, option labels, collections, and bucket grouping satisfy UX quality checks.'
        : violations.join('\n'),
  };
}

export function validateEnginePlan(options: {
  spec: EngineSpec;
  plan: EnginePlan;
  groupsTsContent: string;
  isNewEngine: boolean;
  targetParams?: SanitizedParam[];
}): PlanValidationResult {
  const gates: GateResult[] = [
    evaluateCatalogGroupGate(options),
    evaluateOmitWhenZeroGate(options),
    evaluateUxQualityGate(options),
  ];
  return {
    passed: gates.every((gate) => gate.passed),
    gates,
  };
}
