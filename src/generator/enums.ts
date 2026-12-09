import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SanitizedParam } from '../openapi/parse.js';

export type EnumHelperKind = 'country' | 'language' | 'currency' | 'locale';
export type EnumHelperName =
  | 'countryOptions'
  | 'languageOptions'
  | 'currencyOptions'
  | 'localeOptions';

export interface ResolvedEnumHelper {
  kind: EnumHelperKind;
  helperName: EnumHelperName;
  values: string[];
  defaultValue: string;
  missingRuntimeLabels: string[];
}

const LABELS_RELATIVE_PATH = 'nodes/SearchApi/shared/labels.ts';
const UTF8_ENCODING = 'utf8';
const LANG_PREFIX_PATTERN = /^lang_/;
const CURRENCY_USD = 'usd';
const COUNTRY_SUFFIX = '_country';
const COUNTRY_CODE_SUFFIX = '_country_code';
const CURRENCY_SUFFIX = '_currency';

const KIND_BY_FIELD: Record<string, EnumHelperKind> = {
  gl: 'country',
  cr: 'country',
  country: 'country',
  region: 'country',
  country_code: 'country',
  hl: 'language',
  lr: 'language',
  language: 'language',
  lang: 'language',
  content_languages: 'language',
  currency: 'currency',
  locale: 'locale',
};

const HELPER_BY_KIND: Record<EnumHelperKind, EnumHelperName> = {
  country: 'countryOptions',
  language: 'languageOptions',
  currency: 'currencyOptions',
  locale: 'localeOptions',
};

const SENTINEL_LABELS: Record<string, string> = {
  '': 'Any',
  ALL: 'All',
  all: 'All',
  ANYWHERE: 'Anywhere',
};

const COUNTRY_OVERRIDES: Record<string, string> = {
  cb: 'Caribbean Nations',
  ko: 'Kosovo',
  uk: 'United Kingdom (uk)',
  gb: 'United Kingdom (gb)',
};

const LANGUAGE_OVERRIDES: Record<string, string> = {
  acm: 'Mesopotamian Arabic',
  apc: 'Levantine Arabic',
  bl: 'Bangla',
  cb: 'Sorani Kurdish',
  ci: 'Sicilian',
  ck: 'Cherokee',
  cx: 'Cebuano',
  dr: 'Dari',
  jp: 'Japanese',
  mv: 'Maldivian',
  ns: 'Northern Sotho',
  ry: 'Rusyn',
  sy: 'Syriac',
  sz: 'Silesian',
  tz: 'Tamazight',
  vu: 'Vanuatu',
  wy: 'Waray',
  xx: 'Unknown',
  zz: 'Zazaki',
};

const regionDisplayNames = new Intl.DisplayNames(['en'], { type: 'region' });
const languageDisplayNames = new Intl.DisplayNames(['en'], { type: 'language' });
const currencyDisplayNames = new Intl.DisplayNames(['en'], { type: 'currency' });

function normalizeValue(kind: EnumHelperKind, value: string): string {
  return kind === 'language' ? value.replace(LANG_PREFIX_PATTERN, '').toLowerCase() : value.toLowerCase();
}

function getSentinelLabel(value: string): string | undefined {
  const lowerValue = value.toLowerCase();
  const matchedKey = Object.keys(SENTINEL_LABELS).find((key) => key.toLowerCase() === lowerValue);
  return matchedKey === undefined ? undefined : SENTINEL_LABELS[matchedKey];
}

function inferEnumHelperKind(paramName: string): EnumHelperKind | null {
  const directKind = KIND_BY_FIELD[paramName];
  if (directKind) {
    return directKind;
  }
  if (paramName.endsWith(COUNTRY_SUFFIX) || paramName.endsWith(COUNTRY_CODE_SUFFIX)) {
    return 'country';
  }
  if (paramName.endsWith(CURRENCY_SUFFIX)) {
    return 'currency';
  }
  return null;
}

function parseLabelKeys(sourceText: string, exportName: string): Set<string> {
  const blockMatch = new RegExp(
    `export const ${exportName}: Record<string, string> = \\{([\\s\\S]*?)\\n\\};`,
  ).exec(sourceText);
  if (!blockMatch?.[1]) {
    return new Set();
  }
  const keys = new Set<string>();
  const entryPattern = /'((?:[^'\\]|\\.)*)':\s*'((?:[^'\\]|\\.)*)',/g;
  for (const match of blockMatch[1].matchAll(entryPattern)) {
    if (match[1] !== undefined) {
      keys.add(match[1].replace(/\\'/g, "'"));
    }
  }
  return keys;
}

function readLabelsSource(targetRepoPath: string): string | null {
  const labelsPath = join(targetRepoPath, LABELS_RELATIVE_PATH);
  if (!existsSync(labelsPath)) {
    return null;
  }
  return readFileSync(labelsPath, UTF8_ENCODING);
}

export function loadLocaleLabels(targetRepoPath: string): Set<string> {
  const sourceText = readLabelsSource(targetRepoPath);
  if (!sourceText) {
    return new Set();
  }
  return parseLabelKeys(sourceText, 'LOCALE_LABELS');
}

export function loadRuntimeLabels(targetRepoPath: string): Record<EnumHelperKind, Set<string>> {
  const sourceText = readLabelsSource(targetRepoPath);
  if (!sourceText) {
    return {
      country: new Set(),
      language: new Set(),
      currency: new Set(),
      locale: new Set(),
    };
  }
  return {
    country: parseLabelKeys(sourceText, 'COUNTRY_LABELS'),
    language: parseLabelKeys(sourceText, 'LANGUAGE_LABELS'),
    currency: parseLabelKeys(sourceText, 'CURRENCY_LABELS'),
    locale: parseLabelKeys(sourceText, 'LOCALE_LABELS'),
  };
}

export function hasCanonicalLabel(
  kind: EnumHelperKind,
  value: string,
  localeLabels: Set<string>,
): boolean {
  if (kind === 'locale') {
    return value === '' || localeLabels.has(value);
  }
  if (kind !== 'currency' && getSentinelLabel(value) !== undefined) {
    return true;
  }
  const code = normalizeValue(kind, value);
  if (kind === 'country' && COUNTRY_OVERRIDES[code]) {
    return true;
  }
  if (kind === 'language' && LANGUAGE_OVERRIDES[code]) {
    return true;
  }
  let resolvedLabel: string | undefined;
  try {
    if (kind === 'country') {
      resolvedLabel = regionDisplayNames.of(code.toUpperCase());
    } else if (kind === 'language') {
      resolvedLabel = languageDisplayNames.of(code);
    } else {
      resolvedLabel = currencyDisplayNames.of(code.toUpperCase());
    }
  } catch {
    return false;
  }
  return Boolean(resolvedLabel && resolvedLabel.toLowerCase() !== code);
}

export function resolveEnumHelper(
  param: SanitizedParam,
  options: { localeLabels: Set<string>; runtimeLabels?: Record<EnumHelperKind, Set<string>> },
): ResolvedEnumHelper | null {
  if (!param.enumValues || param.enumValues.length === 0) {
    return null;
  }
  const kind = inferEnumHelperKind(param.name);
  if (!kind) {
    return null;
  }
  const allCanonical = param.enumValues.every((value) =>
    hasCanonicalLabel(kind, value, options.localeLabels),
  );
  if (!allCanonical) {
    return null;
  }

  const values = [...param.enumValues];
  let defaultValue: string | undefined;

  if (param.defaultValue !== undefined) {
    const targetDefault = String(param.defaultValue).toLowerCase();
    defaultValue = values.find((value) => value.toLowerCase() === targetDefault);
  }

  if (defaultValue === undefined) {
    if (kind === 'currency') {
      const usdValue = values.find((value) => value.toLowerCase() === CURRENCY_USD);
      defaultValue = usdValue ?? values[0]!;
    } else if (!param.required) {
      if (!values.includes('')) {
        values.unshift('');
      }
      defaultValue = '';
    } else {
      defaultValue = values[0]!;
    }
  }

  const missingRuntimeLabels: string[] = [];
  const runtimeSet = options.runtimeLabels?.[kind];
  if (runtimeSet) {
    for (const value of values) {
      if (kind !== 'currency' && getSentinelLabel(value) !== undefined) {
        continue;
      }
      if (!runtimeSet.has(normalizeValue(kind, value))) {
        missingRuntimeLabels.push(value);
      }
    }
  }

  return {
    kind,
    helperName: HELPER_BY_KIND[kind],
    values,
    defaultValue,
    missingRuntimeLabels,
  };
}
