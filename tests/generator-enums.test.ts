import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  hasCanonicalLabel,
  loadLocaleLabels,
  loadRuntimeLabels,
  resolveEnumHelper,
} from '../src/generator/enums.js';
import type { SanitizedParam } from '../src/openapi/parse.js';

function makeParam(overrides: Partial<SanitizedParam>): SanitizedParam {
  return {
    name: 'gl',
    type: 'string',
    required: false,
    description: '',
    ...overrides,
  };
}

test('resolveEnumHelper resolves country, language, currency, and locale helpers', () => {
  const localeLabels = new Set(['us-en', 'br-pt']);

  const glResolved = resolveEnumHelper(
    makeParam({ name: 'gl', enumValues: ['us', 'br', 'uk', 'cb'], required: false }),
    { localeLabels },
  );
  assert.ok(glResolved);
  assert.equal(glResolved.kind, 'country');
  assert.equal(glResolved.helperName, 'countryOptions');
  assert.deepEqual(glResolved.values, ['', 'us', 'br', 'uk', 'cb']);
  assert.equal(glResolved.defaultValue, '');

  const hlResolved = resolveEnumHelper(
    makeParam({
      name: 'hl',
      enumValues: ['en', 'pt', 'lang_zh-CN', 'xx'],
      defaultValue: 'EN',
      required: false,
    }),
    { localeLabels },
  );
  assert.ok(hlResolved);
  assert.equal(hlResolved.kind, 'language');
  assert.equal(hlResolved.helperName, 'languageOptions');
  assert.deepEqual(hlResolved.values, ['en', 'pt', 'lang_zh-CN', 'xx']);
  assert.equal(hlResolved.defaultValue, 'en');

  const crResolved = resolveEnumHelper(
    makeParam({ name: 'cr', enumValues: ['ALL', 'us', 'de'], required: true }),
    { localeLabels },
  );
  assert.ok(crResolved);
  assert.equal(crResolved.kind, 'country');
  assert.equal(crResolved.helperName, 'countryOptions');
  assert.deepEqual(crResolved.values, ['ALL', 'us', 'de']);
  assert.equal(crResolved.defaultValue, 'ALL');

  const localeResolved = resolveEnumHelper(
    makeParam({ name: 'locale', enumValues: ['us-en', 'br-pt'], required: false }),
    { localeLabels },
  );
  assert.ok(localeResolved);
  assert.equal(localeResolved.kind, 'locale');
  assert.equal(localeResolved.helperName, 'localeOptions');
  assert.deepEqual(localeResolved.values, ['', 'us-en', 'br-pt']);
  assert.equal(localeResolved.defaultValue, '');
});

test('resolveEnumHelper supports _country suffix like supplier_country', () => {
  const resolved = resolveEnumHelper(
    makeParam({ name: 'supplier_country', enumValues: ['US', 'CN', 'DE'], required: false }),
    { localeLabels: new Set() },
  );
  assert.ok(resolved);
  assert.equal(resolved.kind, 'country');
  assert.equal(resolved.helperName, 'countryOptions');
  assert.deepEqual(resolved.values, ['', 'US', 'CN', 'DE']);
  assert.equal(resolved.defaultValue, '');
});

test('resolveEnumHelper rejects github_trending.language and amazon_author.language underscore locales', () => {
  const programmingLanguages = resolveEnumHelper(
    makeParam({
      name: 'language',
      enumValues: ['1c-enterprise', 'abap', 'typescript', 'python'],
    }),
    { localeLabels: new Set() },
  );
  assert.equal(programmingLanguages, null);

  const amazonLocales = resolveEnumHelper(
    makeParam({
      name: 'language',
      enumValues: ['en_US', 'ar_SA', 'zh_CN'],
    }),
    { localeLabels: new Set() },
  );
  assert.equal(amazonLocales, null);

  const unknownLocale = resolveEnumHelper(
    makeParam({
      name: 'locale',
      enumValues: ['us-en', 'xx-unknown'],
    }),
    { localeLabels: new Set(['us-en']) },
  );
  assert.equal(unknownLocale, null);
});

test('currency never inserts empty string and treats ALL as Albanian Lek', () => {
  assert.equal(hasCanonicalLabel('currency', '', new Set()), false);
  assert.equal(hasCanonicalLabel('currency', 'ALL', new Set()), true);

  const withEmpty = resolveEnumHelper(
    makeParam({ name: 'currency', enumValues: ['', 'USD', 'BRL'] }),
    { localeLabels: new Set() },
  );
  assert.equal(withEmpty, null);

  const currencyWithAll = resolveEnumHelper(
    makeParam({ name: 'currency', enumValues: ['ALL', 'BRL', 'USD'], required: false }),
    { localeLabels: new Set() },
  );
  assert.ok(currencyWithAll);
  assert.equal(currencyWithAll.helperName, 'currencyOptions');
  assert.deepEqual(currencyWithAll.values, ['ALL', 'BRL', 'USD']);
  assert.ok(!currencyWithAll.values.includes(''));
  assert.equal(currencyWithAll.defaultValue, 'USD');

  const currencyWithoutUsd = resolveEnumHelper(
    makeParam({ name: 'billing_currency', enumValues: ['EUR', 'BRL'], required: false }),
    { localeLabels: new Set() },
  );
  assert.ok(currencyWithoutUsd);
  assert.equal(currencyWithoutUsd.defaultValue, 'EUR');
});

test('loadLocaleLabels, loadRuntimeLabels, and missingRuntimeLabels detect uncovered runtime codes', () => {
  const tempRepo = mkdtempSync(join(tmpdir(), 'labels-fixture-'));
  try {
    const sharedDir = join(tempRepo, 'nodes', 'SearchApi', 'shared');
    mkdirSync(sharedDir, { recursive: true });
    writeFileSync(
      join(sharedDir, 'labels.ts'),
      `export const COUNTRY_LABELS: Record<string, string> = {
  'us': 'United States',
  'br': 'Brazil',
};
export const LANGUAGE_LABELS: Record<string, string> = {
  'en': 'English',
};
export const CURRENCY_LABELS: Record<string, string> = {
  'usd': 'US Dollar',
};
export const LOCALE_LABELS: Record<string, string> = {
  'us-en': 'United States (English)',
};
`,
      'utf8',
    );

    const localeLabels = loadLocaleLabels(tempRepo);
    const runtimeLabels = loadRuntimeLabels(tempRepo);

    assert.deepEqual([...localeLabels], ['us-en']);
    assert.deepEqual([...runtimeLabels.country], ['us', 'br']);
    assert.deepEqual([...runtimeLabels.currency], ['usd']);

    const resolved = resolveEnumHelper(
      makeParam({ name: 'currency', enumValues: ['USD', 'GHS'] }),
      { localeLabels, runtimeLabels },
    );
    assert.ok(resolved);
    assert.deepEqual(resolved.missingRuntimeLabels, ['GHS']);
  } finally {
    rmSync(tempRepo, { recursive: true, force: true });
  }
});
