import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ENGINE_PLAN_SCHEMA,
  type EnginePlan,
  normalizeEnginePlan,
} from '../src/generator/plan-schema.js';
import { emitEngineFile } from '../src/generator/emit-engine.js';
import type { EngineSpec } from '../src/openapi/parse.js';

function createTempRepoWithLabels(): string {
  const dir = mkdtempSync(join(tmpdir(), 'emit-engine-test-'));
  const sharedDir = join(dir, 'nodes', 'SearchApi', 'shared');
  mkdirSync(sharedDir, { recursive: true });
  writeFileSync(
    join(sharedDir, 'labels.ts'),
    [
      'export const COUNTRY_LABELS: Record<string, string> = {',
      "  'us': 'United States',",
      "  'gb': 'United Kingdom (gb)',",
      '};',
      'export const LANGUAGE_LABELS: Record<string, string> = {',
      "  'en': 'English',",
      "  'pt': 'Portuguese',",
      '};',
      'export const CURRENCY_LABELS: Record<string, string> = {',
      "  'usd': 'US Dollar',",
      "  'eur': 'Euro',",
      '};',
      'export const LOCALE_LABELS: Record<string, string> = {',
      "  'en_us': 'English (US)',",
      '};',
    ].join('\n'),
    'utf8',
  );
  return dir;
}

test('ENGINE_PLAN_SCHEMA and normalizeEnginePlan validate and normalize strict plans', () => {
  assert.equal(ENGINE_PLAN_SCHEMA.additionalProperties, false);
  assert.deepEqual(ENGINE_PLAN_SCHEMA.required, [
    'summary',
    'riskFlags',
    'resourceDisplayName',
    'catalog',
    'params',
  ]);

  const normalized = normalizeEnginePlan({
    summary: 'Add test engine',
    riskFlags: ['new currency'],
    resourceDisplayName: 'Test Engine',
    catalog: {
      groupValue: 'googleSearch',
      groupName: 'Google',
      action: 'Search Test Engine',
      description: 'Search test engine results',
    },
    params: [
      {
        name: 'q',
        displayName: 'Search Query',
        description: 'Terms to search',
        bucket: 'top_level',
        collectionDisplayName: null,
        placeholder: 'coffee',
        omitWhenZero: false,
        optionLabels: null,
      },
    ],
  });

  assert.equal(normalized.resourceDisplayName, 'Test Engine');
  assert.equal(normalized.params.length, 1);
  assert.equal(normalized.params[0]?.bucket, 'top_level');

  assert.throws(() => normalizeEnginePlan(null));
  assert.throws(() => normalizeEnginePlan({ resourceDisplayName: 'X', params: 'not-array' }));
  assert.throws(() =>
    normalizeEnginePlan({
      resourceDisplayName: 'X',
      catalog: { groupValue: 'bad' },
      params: [],
    }),
  );
});

test('emitEngineFile emits check-enums adjacency, sorted items, password: true, omitWhenZero, and zero_data_retention', () => {
  const repoDir = createTempRepoWithLabels();
  try {
    const spec: EngineSpec = {
      engine: 'demo_search',
      title: 'Demo Search API',
      docsUrl: 'https://www.searchapi.io/docs/demo-search',
      openApiUrl: 'https://www.searchapi.io/openapi/demo_search.yaml',
      params: [
        {
          name: 'q',
          type: 'string',
          required: true,
          description: 'Search query.',
        },
        {
          name: 'next_page_token',
          type: 'string',
          required: false,
          description: 'Token for next page',
        },
        {
          name: 'gl',
          type: 'string',
          required: false,
          description: 'Country code',
          enumValues: ['us', 'gb'],
          defaultValue: 'us',
        },
        {
          name: 'hl',
          type: 'string',
          required: false,
          description: 'Language code',
          enumValues: ['en', 'pt'],
          defaultValue: 'en',
        },
        {
          name: 'parking_spots',
          type: 'integer',
          required: false,
          description: 'Minimum parking spots.',
          minimum: 1,
        },
        {
          name: 'days_on_site',
          type: 'integer',
          required: false,
          description: 'Days listed.',
          enumValues: ['1', '3', '7', '14', '30'],
          enumNumeric: true,
        },
        {
          name: 'is_verified',
          type: 'boolean',
          required: false,
          description: 'keep verified results only.',
        },
      ],
    };

    const plan: EnginePlan = {
      summary: 'Implement demo_search',
      riskFlags: [],
      resourceDisplayName: 'Demo Search',
      catalog: null,
      params: [
        {
          name: 'q',
          displayName: 'search query',
          description: 'search query terms.',
          bucket: 'filters',
          collectionDisplayName: 'Filters',
          placeholder: null,
          omitWhenZero: false,
          optionLabels: null,
        },
        {
          name: 'next_page_token',
          displayName: 'Next Page Token',
          description: 'Token for pagination.',
          bucket: 'pagination',
          collectionDisplayName: 'Pagination',
          placeholder: null,
          omitWhenZero: false,
          optionLabels: null,
        },
        {
          name: 'gl',
          displayName: 'Country',
          description: 'Country code.',
          bucket: 'localization',
          collectionDisplayName: 'Localization',
          placeholder: null,
          omitWhenZero: false,
          optionLabels: null,
        },
        {
          name: 'hl',
          displayName: 'Language',
          description: 'Language code.',
          bucket: 'localization',
          collectionDisplayName: 'Localization',
          placeholder: null,
          omitWhenZero: false,
          optionLabels: null,
        },
        {
          name: 'parking_spots',
          displayName: 'Parking Spots',
          description: 'Minimum parking spots.',
          bucket: 'filters',
          collectionDisplayName: 'Filters',
          placeholder: null,
          omitWhenZero: true,
          optionLabels: null,
        },
        {
          name: 'days_on_site',
          displayName: 'Days On Site',
          description: 'Keeps items listed for at most this many days.',
          bucket: 'filters',
          collectionDisplayName: 'Filters',
          placeholder: null,
          omitWhenZero: false,
          optionLabels: [
            { value: '1', label: '1 Day' },
            { value: '3', label: '3 Days' },
            { value: '7', label: '7 Days' },
            { value: '14', label: '14 Days' },
            { value: '30', label: '30 Days' },
          ],
        },
        {
          name: 'is_verified',
          displayName: 'Is Verified',
          description: 'keep verified results only.',
          bucket: 'filters',
          collectionDisplayName: 'Filters',
          placeholder: null,
          omitWhenZero: false,
          optionLabels: null,
        },
        {
          name: 'hallucinated_param',
          displayName: 'Hallucinated',
          description: 'Should be dropped.',
          bucket: 'filters',
          collectionDisplayName: 'Filters',
          placeholder: null,
          omitWhenZero: false,
          optionLabels: null,
        },
      ],
    };

    const result = emitEngineFile(spec, plan, { targetRepoPath: repoDir });

    assert.match(result.content, /^import \{ INodeProperties, INodePropertyOptions \} from 'n8n-workflow';/m);
    assert.match(result.content, /^import \{ countryOptions, languageOptions \} from '\.\.\/shared\/options';/m);
    assert.ok(!result.content.includes('hallucinated_param'));

    assert.match(
      result.content,
      /name: 'gl',\n\s*type: 'options',\n\s*options: countryOptions\(\[\n[\s\S]*?\]\),\n\s*default: 'us',/,
    );
    assert.match(
      result.content,
      /name: 'hl',\n\s*type: 'options',\n\s*options: languageOptions\(\[\n[\s\S]*?\]\),\n\s*default: 'en',/,
    );

    assert.match(result.content, /name: 'next_page_token',\n\s*type: 'string',\n\s*typeOptions: \{ password: true \},/);
    assert.match(result.content, /parking_spots: '=\{\{\$value \|\| ""\}\}'/);
    assert.match(result.content, /minValue: 0,/);

    assert.match(result.content, /description: 'Whether to keep verified results only'/);
    assert.match(result.content, /\{ name: '1 Day', value: 1 \},/);
    assert.match(result.content, /\{ name: 'Any', value: '' \},/);

    const daysIdx = result.content.indexOf("displayName: 'Days On Site'");
    const verifiedIdx = result.content.indexOf("displayName: 'Is Verified'");
    const parkingIdx = result.content.indexOf("displayName: 'Parking Spots'");
    assert.ok(daysIdx !== -1 && verifiedIdx !== -1 && parkingIdx !== -1);
    assert.ok(daysIdx < verifiedIdx && verifiedIdx < parkingIdx);

    const qMeta = result.params.find((p) => p.name === 'q');
    assert.equal(qMeta?.bucket, 'top_level');
    assert.equal(qMeta?.required, true);

    const parkingMeta = result.params.find((p) => p.name === 'parking_spots');
    assert.equal(parkingMeta?.omitWhenZero, true);
    assert.equal(parkingMeta?.defaultValue, 0);
    assert.equal(parkingMeta?.sampleValue, 1);

    const zdrIndex = result.content.indexOf("name: 'zero_data_retention'");
    const filtersIndex = result.content.indexOf("name: 'filters'");
    assert.ok(zdrIndex > filtersIndex);
    assert.ok(result.params.some((p) => p.name === 'zero_retention'));
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('emitEngineFile falls back deterministically for omitted params and enforces limit/simple/email rules', () => {
  const repoDir = createTempRepoWithLabels();
  try {
    const spec: EngineSpec = {
      engine: 'fallback_engine',
      title: 'Fallback Engine API',
      docsUrl: 'https://www.searchapi.io/docs/fallback-engine',
      openApiUrl: 'https://www.searchapi.io/openapi/fallback_engine.yaml',
      params: [
        {
          name: 'email',
          type: 'string',
          required: false,
          description: 'Contact email address.',
        },
        {
          name: 'limit',
          type: 'integer',
          required: false,
          description: 'Number of results.',
          defaultValue: 20,
          minimum: 1,
          maximum: 100,
        },
        {
          name: 'simple',
          type: 'boolean',
          required: false,
          description: 'Simplify response.',
          defaultValue: false,
        },
        {
          name: 'lat',
          type: 'number',
          required: false,
          description: 'Latitude',
          minimum: -90,
          maximum: 90,
        },
      ],
    };

    const emptyPlan: EnginePlan = {
      summary: 'Fallback test',
      riskFlags: [],
      resourceDisplayName: '',
      catalog: null,
      params: [],
    };

    const result = emitEngineFile(spec, emptyPlan, { targetRepoPath: repoDir });

    assert.match(result.content, /placeholder: 'name@email\.com',/);
    assert.match(
      result.content,
      /name: 'limit',\n\s*type: 'number',\n\s*typeOptions: \{\n\s*minValue: 1,\n\s*numberPrecision: 0,\n\s*\},\n\s*default: 50,\n\s*description: 'Max number of results to return',/,
    );
    assert.ok(!result.content.includes('maxValue: 100'));
    assert.ok(result.riskFlags.some((flag) => flag.includes('limit')));

    assert.match(
      result.content,
      /displayName: 'Simplify',\n\s*name: 'simple',\n\s*type: 'boolean',\n\s*default: true,\n\s*description: 'Whether to return a simplified version of the response instead of the raw data',/,
    );
    assert.match(result.content, /numberPrecision: 6,/);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});
