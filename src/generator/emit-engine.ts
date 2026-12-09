import type { EngineSpec, SanitizedParam } from '../openapi/parse.js';
import {
  type EnumHelperKind,
  type EnumHelperName,
  type ResolvedEnumHelper,
  loadLocaleLabels,
  loadRuntimeLabels,
  resolveEnumHelper,
} from './enums.js';
import type { EngineOptionLabel, EngineParamPlan, EnginePlan } from './plan-schema.js';
import {
  autoLabelEnumValue,
  formatSingleQuoted,
  isSensitiveParamName,
  normalizeBucketName,
  optionComparator,
  optionComparatorForCollection,
  sanitizeDescription,
  sanitizeDisplayName,
  sanitizeOptionName,
  sanitizePlaceholder,
} from './sanitize.js';

export interface EmittedParamMeta {
  name: string;
  displayName: string;
  type: 'string' | 'number' | 'boolean' | 'options' | 'multiOptions';
  bucket: string;
  required: boolean;
  sensitive: boolean;
  omitWhenZero: boolean;
  defaultValue: string | number | boolean | string[];
  sampleValue: string | number | boolean | string[];
  qsKey: string;
  minValue?: number;
  maxValue?: number;
  numberPrecision?: number;
}

export interface EmittedEngineResult {
  content: string;
  params: EmittedParamMeta[];
  riskFlags: string[];
}

export interface InlineOptionItem {
  name: string;
  value: string | number;
}

export interface ResolvedEngineParam {
  meta: EmittedParamMeta;
  collectionDisplayName: string;
  description?: string;
  placeholder?: string;
  helper?: ResolvedEnumHelper;
  inlineOptions?: InlineOptionItem[];
}

const TOP_LEVEL_BUCKET = 'top_level';
const ZERO_DATA_RETENTION_BUCKET = 'zero_data_retention';
const FALLBACK_NON_COLLIDING_BUCKET = 'additional_filters';
const LIMIT_PARAM_NAME = 'limit';
const LIMIT_DEFAULT_VALUE = 50;
const SIMPLIFY_PARAM_NAME = 'simple';
const SIMPLIFY_DISPLAY_NAME = 'Simplify';
const CURRENCY_USD = 'USD';
const LAT_LON_PARAM_NAMES = new Set(['lat', 'lon', 'latitude', 'longitude']);
const FLOAT_COORD_PRECISION = 6;
const DEFAULT_INT_SAMPLE = 1;
const DEFAULT_FLOAT_SAMPLE = 12.5;
const FALLBACK_FLOAT_SAMPLE = 1.5;
const SENSITIVE_SAMPLE_TOKEN = 'eyJxIjoiY29mZmVlIiwib2Zmc2V0Ijo5fQ+/a==';
const ROUTING_VALUE_EXPR = '={{$value}}';
const ROUTING_OMIT_ZERO_EXPR = '={{$value || ""}}';
const HELPER_WRAP_LINE_WIDTH = 100;

const PAGINATION_PARAM_PATTERN = /^(?:page|num|start|offset)$|token/i;
const LOCALIZATION_PARAM_PATTERN = /^(?:gl|hl|cr|lr|currency|locale)$|_country$|_country_code$|_currency$/i;
const GEO_PARAM_PATTERN = /^(?:location|uule|ll|lat|lon|latitude|longitude)$|^lat_|^lon_/i;

export function inferDefaultBucket(paramName: string): string {
  if (PAGINATION_PARAM_PATTERN.test(paramName)) {
    return 'pagination';
  }
  if (LOCALIZATION_PARAM_PATTERN.test(paramName)) {
    return 'localization';
  }
  if (GEO_PARAM_PATTERN.test(paramName)) {
    return 'geographic_location';
  }
  return 'filters';
}

function resolveBucketName(specParam: SanitizedParam, planParam: EngineParamPlan | undefined): string {
  if (specParam.required) {
    return TOP_LEVEL_BUCKET;
  }
  const normalized = planParam?.bucket
    ? normalizeBucketName(planParam.bucket)
    : inferDefaultBucket(specParam.name);
  if (normalized === ZERO_DATA_RETENTION_BUCKET) {
    return FALLBACK_NON_COLLIDING_BUCKET;
  }
  return normalized;
}

function buildOptionLabelLookup(optionLabels: EngineOptionLabel[] | null | undefined): {
  exact: Map<string, string>;
  lower: Map<string, string>;
} {
  const exact = new Map<string, string>();
  const lower = new Map<string, string>();
  if (!optionLabels) {
    return { exact, lower };
  }
  for (const entry of optionLabels) {
    if (!exact.has(entry.value)) {
      exact.set(entry.value, entry.label);
    }
    const lowerKey = entry.value.toLowerCase();
    if (!lower.has(lowerKey)) {
      lower.set(lowerKey, entry.label);
    }
  }
  return { exact, lower };
}

function buildInlineOptions(
  specParam: SanitizedParam,
  planParam: EngineParamPlan | undefined,
): { options: InlineOptionItem[]; defaultValue: string | number } {
  const labelLookup = buildOptionLabelLookup(planParam?.optionLabels);
  const rawEnumValues = specParam.enumValues ?? [];
  const dedupedByValue = new Map<string | number, InlineOptionItem>();

  for (const rawValue of rawEnumValues) {
    const optionValue: string | number = specParam.enumNumeric ? Number(rawValue) : rawValue;
    if (dedupedByValue.has(optionValue)) {
      continue;
    }
    const plannedLabel =
      labelLookup.exact.get(rawValue) ?? labelLookup.lower.get(rawValue.toLowerCase());
    const sanitizedPlanned = plannedLabel ? sanitizeOptionName(plannedLabel) : '';
    const optionName = sanitizedPlanned || autoLabelEnumValue(rawValue);
    dedupedByValue.set(optionValue, { name: optionName, value: optionValue });
  }

  let matchedDefault: string | number | undefined;
  if (specParam.defaultValue !== undefined) {
    if (specParam.enumNumeric) {
      const numericDefault = Number(specParam.defaultValue);
      if (dedupedByValue.has(numericDefault)) {
        matchedDefault = numericDefault;
      }
    } else {
      const targetStr = String(specParam.defaultValue);
      if (dedupedByValue.has(targetStr)) {
        matchedDefault = targetStr;
      } else {
        const lowerTarget = targetStr.toLowerCase();
        for (const key of dedupedByValue.keys()) {
          if (String(key).toLowerCase() === lowerTarget) {
            matchedDefault = key;
            break;
          }
        }
      }
    }
  }

  if (matchedDefault === undefined && !specParam.required) {
    if (!dedupedByValue.has('')) {
      dedupedByValue.set('', { name: 'Any', value: '' });
    }
    matchedDefault = '';
  }

  const seenNames = new Map<string, number>();
  const disambiguated: InlineOptionItem[] = [];
  for (const item of dedupedByValue.values()) {
    const baseName = item.name;
    const lowerName = baseName.toLowerCase();
    const count = seenNames.get(lowerName) ?? 0;
    seenNames.set(lowerName, count + 1);
    if (count === 0) {
      disambiguated.push(item);
    } else {
      const disambiguatedName =
        sanitizeDisplayName(`${baseName} (${item.value})`) || `${baseName} (${item.value})`;
      disambiguated.push({ name: disambiguatedName, value: item.value });
    }
  }

  const sortedOptions = [...disambiguated].sort(optionComparator);
  const resolvedDefault = matchedDefault ?? sortedOptions[0]?.value ?? '';
  return { options: sortedOptions, defaultValue: resolvedDefault };
}

function computeNumberSampleValue(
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
    const nonZeroFallback = isFloat ? FALLBACK_FLOAT_SAMPLE : DEFAULT_INT_SAMPLE;
    if (maxValue === undefined || nonZeroFallback <= maxValue) {
      sample = nonZeroFallback;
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

export function resolveParamSpecs(
  params: SanitizedParam[],
  plan: EnginePlan,
  options: { targetRepoPath: string },
): { resolvedParams: ResolvedEngineParam[]; riskFlags: string[] } {
  const localeLabels = loadLocaleLabels(options.targetRepoPath);
  const runtimeLabels = loadRuntimeLabels(options.targetRepoPath);
  const riskFlags = [...plan.riskFlags];

  const planByName = new Map<string, EngineParamPlan>();
  for (const entry of plan.params) {
    if (!planByName.has(entry.name)) {
      planByName.set(entry.name, entry);
    }
  }

  const resolvedParams: ResolvedEngineParam[] = [];

  for (const specParam of params) {
    const planParam = planByName.get(specParam.name);
    const bucket = resolveBucketName(specParam, planParam);
    const collectionDisplayName =
      bucket === TOP_LEVEL_BUCKET
        ? ''
        : sanitizeDisplayName(planParam?.collectionDisplayName || '') ||
          sanitizeDisplayName(bucket.replace(/_/g, ' ')) ||
          bucket;

    const isSimplifyBoolean =
      specParam.type === 'boolean' && specParam.name === SIMPLIFY_PARAM_NAME && !specParam.enumValues?.length;
    const displayName = isSimplifyBoolean
      ? SIMPLIFY_DISPLAY_NAME
      : sanitizeDisplayName(planParam?.displayName || '') ||
        sanitizeDisplayName(specParam.name.replace(/_/g, ' ')) ||
        specParam.name;

    const rawDescription =
      planParam?.description && planParam.description.trim().length > 0
        ? planParam.description
        : specParam.description;

    const enumHelper = resolveEnumHelper(specParam, { localeLabels, runtimeLabels });
    if (enumHelper && enumHelper.missingRuntimeLabels.length > 0) {
      const preview = enumHelper.missingRuntimeLabels.slice(0, 5).join(', ');
      const suffix = enumHelper.missingRuntimeLabels.length > 5 ? ', ...' : '';
      riskFlags.push(
        `Missing runtime labels in labels.ts for ${specParam.name} (${enumHelper.kind}): ${preview}${suffix}`,
      );
    }

    if (enumHelper) {
      const sampleValue =
        enumHelper.values.find((value) => value !== '') ?? enumHelper.defaultValue;
      const description = sanitizeDescription(rawDescription, {
        type: 'options',
        name: specParam.name,
        displayName,
      });
      resolvedParams.push({
        meta: {
          name: specParam.name,
          displayName,
          type: 'options',
          bucket,
          required: specParam.required,
          sensitive: false,
          omitWhenZero: false,
          defaultValue: enumHelper.defaultValue,
          sampleValue,
          qsKey: specParam.name,
        },
        collectionDisplayName,
        ...(description !== undefined ? { description } : {}),
        helper: enumHelper,
      });
      continue;
    }

    if (specParam.enumValues && specParam.enumValues.length > 0) {
      const { options: inlineOptions, defaultValue } = buildInlineOptions(specParam, planParam);
      const nonEmptyOption = inlineOptions.find((item) => item.value !== '');
      const sampleValue = nonEmptyOption ? nonEmptyOption.value : (inlineOptions[0]?.value ?? '');
      const description = sanitizeDescription(rawDescription, {
        type: 'options',
        name: specParam.name,
        displayName,
      });
      resolvedParams.push({
        meta: {
          name: specParam.name,
          displayName,
          type: 'options',
          bucket,
          required: specParam.required,
          sensitive: false,
          omitWhenZero: false,
          defaultValue,
          sampleValue,
          qsKey: specParam.name,
        },
        collectionDisplayName,
        ...(description !== undefined ? { description } : {}),
        inlineOptions,
      });
      continue;
    }

    if (specParam.type === 'boolean') {
      const defaultValue = isSimplifyBoolean
        ? true
        : typeof specParam.defaultValue === 'boolean'
          ? specParam.defaultValue
          : false;
      const description = sanitizeDescription(rawDescription, {
        type: 'boolean',
        name: specParam.name,
        displayName,
      });
      resolvedParams.push({
        meta: {
          name: specParam.name,
          displayName,
          type: 'boolean',
          bucket,
          required: specParam.required,
          sensitive: false,
          omitWhenZero: false,
          defaultValue,
          sampleValue: true,
          qsKey: specParam.name,
        },
        collectionDisplayName,
        ...(description !== undefined ? { description } : {}),
      });
      continue;
    }

    if (specParam.type === 'integer' || specParam.type === 'number') {
      const isLimit = specParam.name === LIMIT_PARAM_NAME;
      const numberPrecision =
        specParam.type === 'integer'
          ? 0
          : LAT_LON_PARAM_NAMES.has(specParam.name)
            ? FLOAT_COORD_PRECISION
            : undefined;

      if (isLimit) {
        if (specParam.defaultValue !== undefined && specParam.defaultValue !== LIMIT_DEFAULT_VALUE) {
          riskFlags.push(
            `Parameter "limit" default adjusted from ${String(specParam.defaultValue)} to ${LIMIT_DEFAULT_VALUE} for n8n lint compliance.`,
          );
        }
        const minValue = Math.max(1, specParam.minimum ?? 1);
        const description = sanitizeDescription(rawDescription, {
          type: 'number',
          name: specParam.name,
          displayName,
        });
        resolvedParams.push({
          meta: {
            name: specParam.name,
            displayName,
            type: 'number',
            bucket,
            required: specParam.required,
            sensitive: false,
            omitWhenZero: false,
            defaultValue: LIMIT_DEFAULT_VALUE,
            sampleValue: computeNumberSampleValue(minValue, undefined, numberPrecision),
            qsKey: specParam.name,
            minValue,
            ...(numberPrecision !== undefined ? { numberPrecision } : {}),
          },
          collectionDisplayName,
          ...(description !== undefined ? { description } : {}),
        });
        continue;
      }

      const canOmitWhenZero =
        Boolean(planParam?.omitWhenZero) &&
        !specParam.required &&
        specParam.defaultValue === undefined;
      const defaultValue =
        typeof specParam.defaultValue === 'number'
          ? specParam.defaultValue
          : canOmitWhenZero
            ? 0
            : (specParam.minimum ?? 0);
      const omitWhenZero = canOmitWhenZero && defaultValue === 0;
      const minValue = omitWhenZero
        ? specParam.minimum !== undefined && specParam.minimum < 0
          ? specParam.minimum
          : 0
        : specParam.minimum;
      const maxValue = specParam.maximum;
      const description = sanitizeDescription(rawDescription, {
        type: 'number',
        name: specParam.name,
        displayName,
      });

      resolvedParams.push({
        meta: {
          name: specParam.name,
          displayName,
          type: 'number',
          bucket,
          required: specParam.required,
          sensitive: false,
          omitWhenZero,
          defaultValue,
          sampleValue: computeNumberSampleValue(minValue, maxValue, numberPrecision),
          qsKey: specParam.name,
          ...(minValue !== undefined ? { minValue } : {}),
          ...(maxValue !== undefined ? { maxValue } : {}),
          ...(numberPrecision !== undefined ? { numberPrecision } : {}),
        },
        collectionDisplayName,
        ...(description !== undefined ? { description } : {}),
      });
      continue;
    }

    const sensitive = isSensitiveParamName(specParam.name);
    const defaultValue = specParam.defaultValue !== undefined ? String(specParam.defaultValue) : '';
    const placeholder = sanitizePlaceholder(planParam?.placeholder, {
      type: 'string',
      name: specParam.name,
    });
    const description = sanitizeDescription(rawDescription, {
      type: 'string',
      name: specParam.name,
      displayName,
    });
    const sampleValue = sensitive
      ? SENSITIVE_SAMPLE_TOKEN
      : specParam.example ?? (specParam.name === 'email' ? 'name@email.com' : `sample_${specParam.name}`);

    resolvedParams.push({
      meta: {
        name: specParam.name,
        displayName,
        type: 'string',
        bucket,
        required: specParam.required,
        sensitive,
        omitWhenZero: false,
        defaultValue,
        sampleValue,
        qsKey: specParam.name,
      },
      collectionDisplayName,
      ...(description !== undefined ? { description } : {}),
      ...(placeholder !== undefined ? { placeholder } : {}),
    });
  }

  return { resolvedParams, riskFlags };
}

function formatLiteralValue(value: string | number | boolean): string {
  if (typeof value === 'string') {
    return formatSingleQuoted(value);
  }
  return String(value);
}

function formatWrappedHelperValues(values: string[], indent: string): string[] {
  const lines: string[] = [];
  let currentLine = '';
  for (const value of values) {
    const token = `${formatSingleQuoted(value)},`;
    if (!currentLine) {
      currentLine = `${indent}${token}`;
    } else if (currentLine.length + 1 + token.length <= HELPER_WRAP_LINE_WIDTH) {
      currentLine = `${currentLine} ${token}`;
    } else {
      lines.push(currentLine);
      currentLine = `${indent}${token}`;
    }
  }
  if (currentLine) {
    lines.push(currentLine);
  }
  return lines;
}

export function renderParamPropertyLines(
  param: ResolvedEngineParam,
  indent: string,
  includeDisplayOptions: boolean,
): string[] {
  const innerIndent = `${indent}  `;
  const deepIndent = `${innerIndent}  `;
  const lines: string[] = [`${indent}{`];
  const { meta } = param;

  lines.push(`${innerIndent}displayName: ${formatSingleQuoted(meta.displayName)},`);
  lines.push(`${innerIndent}name: ${formatSingleQuoted(meta.name)},`);
  lines.push(`${innerIndent}type: ${formatSingleQuoted(meta.type)},`);

  if (meta.required && !param.helper) {
    lines.push(`${innerIndent}required: true,`);
  }

  if (meta.sensitive) {
    lines.push(`${innerIndent}typeOptions: { password: true },`);
  } else if (
    meta.type === 'number' &&
    (meta.minValue !== undefined || meta.maxValue !== undefined || meta.numberPrecision !== undefined)
  ) {
    lines.push(`${innerIndent}typeOptions: {`);
    if (meta.minValue !== undefined) {
      lines.push(`${deepIndent}minValue: ${meta.minValue},`);
    }
    if (meta.maxValue !== undefined) {
      lines.push(`${deepIndent}maxValue: ${meta.maxValue},`);
    }
    if (meta.numberPrecision !== undefined) {
      lines.push(`${deepIndent}numberPrecision: ${meta.numberPrecision},`);
    }
    lines.push(`${innerIndent}},`);
  }

  if (param.helper) {
    lines.push(`${innerIndent}options: ${param.helper.helperName}([`);
    lines.push(...formatWrappedHelperValues(param.helper.values, deepIndent));
    lines.push(`${innerIndent}]),`);
  } else if (param.inlineOptions) {
    lines.push(`${innerIndent}options: [`);
    for (const option of param.inlineOptions) {
      lines.push(
        `${deepIndent}{ name: ${formatSingleQuoted(option.name)}, value: ${formatLiteralValue(option.value)} },`,
      );
    }
    lines.push(`${innerIndent}],`);
  }

  const defaultLiteral = Array.isArray(meta.defaultValue)
    ? '[]'
    : formatLiteralValue(meta.defaultValue);
  lines.push(`${innerIndent}default: ${defaultLiteral},`);

  if (meta.required && param.helper) {
    lines.push(`${innerIndent}required: true,`);
  }

  if (param.placeholder !== undefined) {
    lines.push(`${innerIndent}placeholder: ${formatSingleQuoted(param.placeholder)},`);
  }

  if (param.description !== undefined) {
    lines.push(`${innerIndent}description: ${formatSingleQuoted(param.description)},`);
  }

  if (includeDisplayOptions) {
    lines.push(`${innerIndent}displayOptions,`);
  }

  const routingExpr = meta.omitWhenZero ? ROUTING_OMIT_ZERO_EXPR : ROUTING_VALUE_EXPR;
  lines.push(`${innerIndent}routing: {`);
  lines.push(`${deepIndent}request: {`);
  lines.push(`${deepIndent}  qs: {`);
  lines.push(`${deepIndent}    ${meta.qsKey}: ${formatSingleQuoted(routingExpr)},`);
  lines.push(`${deepIndent}  },`);
  lines.push(`${deepIndent}},`);
  lines.push(`${innerIndent}},`);
  lines.push(`${indent}},`);
  return lines;
}

export function renderCollectionLines(
  bucketName: string,
  collectionDisplayName: string,
  params: ResolvedEngineParam[],
  indent: string,
): string[] {
  const innerIndent = `${indent}  `;
  const itemIndent = `${innerIndent}  `;
  const sortedParams = [...params].sort((left, right) =>
    optionComparatorForCollection(
      { displayName: left.meta.displayName },
      { displayName: right.meta.displayName },
    ),
  );
  const lines: string[] = [
    `${indent}{`,
    `${innerIndent}displayName: ${formatSingleQuoted(collectionDisplayName)},`,
    `${innerIndent}name: ${formatSingleQuoted(bucketName)},`,
    `${innerIndent}type: 'collection',`,
    `${innerIndent}placeholder: ${formatSingleQuoted(`Add ${collectionDisplayName}`)},`,
    `${innerIndent}default: {},`,
    `${innerIndent}options: [`,
  ];
  for (const param of sortedParams) {
    lines.push(...renderParamPropertyLines(param, itemIndent, false));
  }
  lines.push(`${innerIndent}],`);
  lines.push(`${innerIndent}displayOptions,`);
  lines.push(`${indent}},`);
  return lines;
}

function renderZeroDataRetentionLines(indent: string): string[] {
  const innerIndent = `${indent}  `;
  const itemIndent = `${innerIndent}  `;
  const itemInnerIndent = `${itemIndent}  `;
  const deepIndent = `${itemInnerIndent}  `;
  return [
    `${indent}{`,
    `${innerIndent}displayName: 'Zero Data Retention',`,
    `${innerIndent}name: 'zero_data_retention',`,
    `${innerIndent}type: 'collection',`,
    `${innerIndent}placeholder: 'Add Zero Data Retention',`,
    `${innerIndent}default: {},`,
    `${innerIndent}options: [`,
    `${itemIndent}{`,
    `${itemInnerIndent}displayName: 'Zero Retention',`,
    `${itemInnerIndent}name: 'zero_retention',`,
    `${itemInnerIndent}type: 'boolean',`,
    `${itemInnerIndent}default: false,`,
    `${itemInnerIndent}description: 'Whether to disable all logging and persistent storage. No request parameters, HTML, or JSON responses are stored or logged. Suitable for high-compliance use cases. Debugging and support may be limited while enabled.',`,
    `${itemInnerIndent}routing: {`,
    `${deepIndent}request: {`,
    `${deepIndent}  qs: {`,
    `${deepIndent}    zero_retention: '={{$value}}',`,
    `${deepIndent}  },`,
    `${deepIndent}},`,
    `${itemInnerIndent}},`,
    `${itemIndent}},`,
    `${innerIndent}],`,
    `${innerIndent}displayOptions,`,
    `${indent}},`,
  ];
}

export function createZeroRetentionMeta(): EmittedParamMeta {
  return {
    name: 'zero_retention',
    displayName: 'Zero Retention',
    type: 'boolean',
    bucket: ZERO_DATA_RETENTION_BUCKET,
    required: false,
    sensitive: false,
    omitWhenZero: false,
    defaultValue: false,
    sampleValue: true,
    qsKey: 'zero_retention',
  };
}

export function collectUsedHelperNames(resolvedParams: ResolvedEngineParam[]): EnumHelperName[] {
  const used = new Set<EnumHelperName>();
  for (const param of resolvedParams) {
    if (param.helper) {
      used.add(param.helper.helperName);
    }
  }
  return [...used].sort();
}

export function emitEngineFile(
  spec: EngineSpec,
  plan: EnginePlan,
  options: { targetRepoPath: string },
): EmittedEngineResult {
  const { resolvedParams, riskFlags } = resolveParamSpecs(spec.params, plan, options);
  const usedHelpers = collectUsedHelperNames(resolvedParams);

  const fallbackResourceTitle = spec.title.replace(/\s+API$/i, '').trim() || spec.engine.replace(/_/g, ' ');
  const resourceDisplayName =
    sanitizeDisplayName(plan.resourceDisplayName) ||
    sanitizeDisplayName(fallbackResourceTitle) ||
    spec.engine;

  const topLevelParams = resolvedParams.filter((param) => param.meta.bucket === TOP_LEVEL_BUCKET);
  const collectionOrder: string[] = [];
  const collectionDisplayNames = new Map<string, string>();
  const collectionParams = new Map<string, ResolvedEngineParam[]>();

  for (const param of resolvedParams) {
    const bucket = param.meta.bucket;
    if (bucket === TOP_LEVEL_BUCKET) {
      continue;
    }
    if (!collectionParams.has(bucket)) {
      collectionOrder.push(bucket);
      collectionParams.set(bucket, []);
      collectionDisplayNames.set(bucket, param.collectionDisplayName);
    }
    collectionParams.get(bucket)!.push(param);
  }

  const lines: string[] = [
    `import { INodeProperties, INodePropertyOptions } from 'n8n-workflow';`,
  ];
  if (usedHelpers.length > 0) {
    lines.push(`import { ${usedHelpers.join(', ')} } from '../shared/options';`);
  }
  lines.push('');
  lines.push('const displayOptions = {');
  lines.push('  show: {');
  lines.push(`    resource: [${formatSingleQuoted(spec.engine)}],`);
  lines.push('  },');
  lines.push('};');
  lines.push('');
  lines.push('const resource: INodePropertyOptions = {');
  lines.push(`  name: ${formatSingleQuoted(resourceDisplayName)},`);
  lines.push(`  value: ${formatSingleQuoted(spec.engine)},`);
  lines.push('};');
  lines.push('');
  lines.push('const properties: INodeProperties[] = [');

  for (const param of topLevelParams) {
    lines.push(...renderParamPropertyLines(param, '  ', true));
  }
  for (const bucket of collectionOrder) {
    const items = collectionParams.get(bucket)!;
    const colDisplayName = collectionDisplayNames.get(bucket)!;
    lines.push(...renderCollectionLines(bucket, colDisplayName, items, '  '));
  }
  lines.push(...renderZeroDataRetentionLines('  '));
  lines.push('];');
  lines.push('');
  lines.push(`export const ${spec.engine} = {`);
  lines.push('  resource,');
  lines.push('  properties,');
  lines.push(`  docsUrl: ${formatSingleQuoted(spec.docsUrl)},`);
  lines.push('};');
  lines.push('');

  const allMetas: EmittedParamMeta[] = [
    ...resolvedParams.map((param) => param.meta),
    createZeroRetentionMeta(),
  ];

  return {
    content: lines.join('\n'),
    params: allMetas,
    riskFlags,
  };
}
