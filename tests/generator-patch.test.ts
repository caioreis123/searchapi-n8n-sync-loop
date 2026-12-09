import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  GENERATED_TEST_HEADER,
  emitEngineTestFile,
  shouldWriteGeneratedTest,
} from '../src/generator/emit-test.js';
import {
  inspectExistingEngineForPatch,
  patchExistingEngineFile,
} from '../src/generator/patch-engine.js';
import type { EnginePlan } from '../src/generator/plan-schema.js';
import { parseOpenApiSpec, type EngineSpec } from '../src/openapi/parse.js';

const REDFIN_REPO_PATH = '/Users/caio.reis/caito/n8n-nodes-searchapi';

function createTempRepoWithLabels(): string {
  const dir = mkdtempSync(join(tmpdir(), 'patch-engine-test-'));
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
      '};',
      'export const CURRENCY_LABELS: Record<string, string> = {',
      "  'USD': 'US Dollar',",
      "  'EUR': 'Euro',",
      '};',
      'export const LOCALE_LABELS: Record<string, string> = {};',
    ].join('\n'),
    'utf8',
  );
  return dir;
}

const SAMPLE_EXISTING_ENGINE = `import { INodeProperties, INodePropertyOptions } from 'n8n-workflow';
import { countryOptions, languageOptions } from '../shared/options';

const displayOptions = {
  show: {
    resource: ['sample_engine'],
  },
};

const resource: INodePropertyOptions = {
  name: 'Sample Engine',
  value: 'sample_engine',
};

const properties: INodeProperties[] = [
  {
    displayName: 'Search Query',
    name: 'q',
    type: 'string',
    required: true,
    default: '',
    description: 'Custom hand-tuned query description',
    displayOptions,
    routing: {
      request: {
        qs: {
          q: '={{$value}}',
        },
      },
    },
  },
  {
    displayName: 'Filters',
    name: 'filters',
    type: 'collection',
    placeholder: 'Add Filters',
    default: {},
    options: [
      {
        displayName: 'Alpha Filter',
        name: 'alpha_filter',
        type: 'boolean',
        default: false,
        description: 'Whether to enable alpha filter',
        routing: {
          request: {
            qs: {
              alpha_filter: '={{$value}}',
            },
          },
        },
      },
      {
        displayName: 'Zebra Filter',
        name: 'zebra_filter',
        type: 'string',
        default: '',
        description: 'Custom zebra description',
        routing: {
          request: {
            qs: {
              zebra_filter: '={{$value}}',
            },
          },
        },
      }
    ],
    displayOptions,
  },
  {
    displayName: 'Zero Data Retention',
    name: 'zero_data_retention',
    type: 'collection',
    placeholder: 'Add Zero Data Retention',
    default: {},
    options: [
      {
        displayName: 'Zero Retention',
        name: 'zero_retention',
        type: 'boolean',
        default: false,
        description: 'Whether to disable all logging and persistent storage. No request parameters, HTML, or JSON responses are stored or logged. Suitable for high-compliance use cases. Debugging and support may be limited while enabled.',
        routing: {
          request: {
            qs: {
              zero_retention: '={{$value}}',
            },
          },
        },
      }
    ],
    displayOptions,
  }
];

export const sample_engine = {
  resource,
  properties,
  docsUrl: 'https://www.searchapi.io/docs/sample-engine',
};
`;

test('inspectExistingEngineForPatch detects eligible files and rejects spread/non-standard files', () => {
  const ok = inspectExistingEngineForPatch(SAMPLE_EXISTING_ENGINE);
  assert.equal(ok.eligible, true);
  assert.deepEqual(
    ok.existingCollections.map((c) => c.name),
    ['filters', 'zero_data_retention'],
  );

  const withSpread = inspectExistingEngineForPatch(
    SAMPLE_EXISTING_ENGINE.replace('const properties: INodeProperties[] = [', 'const properties: INodeProperties[] = [\n  ...sharedProps,'),
  );
  assert.equal(withSpread.eligible, false);

  const noDisplayOptions = inspectExistingEngineForPatch(
    SAMPLE_EXISTING_ENGINE.replace('const displayOptions =', 'const otherDisplay ='),
  );
  assert.equal(noDisplayOptions.eligible, false);
});

test('patchExistingEngineFile performs surgical bottom-up AST edits and merges imports', () => {
  const repoDir = createTempRepoWithLabels();
  try {
    const spec: EngineSpec = {
      engine: 'sample_engine',
      title: 'Sample Engine API',
      docsUrl: 'https://www.searchapi.io/docs/sample-engine',
      openApiUrl: 'https://www.searchapi.io/openapi/sample_engine.yaml',
      params: [
        { name: 'q', type: 'string', required: true, description: 'OpenAPI q' },
        { name: 'alpha_filter', type: 'boolean', required: false, description: 'Alpha' },
        { name: 'zebra_filter', type: 'string', required: false, description: 'Zebra' },
        { name: 'engine_mode', type: 'string', required: true, description: 'Mode of operation.' },
        { name: 'middle_limit', type: 'integer', required: false, description: 'Middle limit.', minimum: 1 },
        {
          name: 'currency',
          type: 'string',
          required: false,
          description: 'Currency code.',
          enumValues: ['USD', 'EUR'],
          defaultValue: 'USD',
        },
      ],
    };

    const plan: EnginePlan = {
      summary: 'Add drift params',
      riskFlags: [],
      resourceDisplayName: 'Sample Engine',
      catalog: null,
      params: [
        {
          name: 'engine_mode',
          displayName: 'Engine Mode',
          description: 'Mode of operation.',
          bucket: 'top_level',
          collectionDisplayName: null,
          placeholder: null,
          omitWhenZero: false,
          optionLabels: null,
        },
        {
          name: 'middle_limit',
          displayName: 'Middle Limit',
          description: 'Middle limit.',
          bucket: 'filters',
          collectionDisplayName: 'Filters',
          placeholder: null,
          omitWhenZero: true,
          optionLabels: null,
        },
        {
          name: 'currency',
          displayName: 'Currency',
          description: 'Currency code.',
          bucket: 'localization',
          collectionDisplayName: 'Localization',
          placeholder: null,
          omitWhenZero: false,
          optionLabels: null,
        },
      ],
    };

    const result = patchExistingEngineFile(
      SAMPLE_EXISTING_ENGINE,
      spec,
      plan,
      ['engine_mode', 'middle_limit', 'currency'],
      { targetRepoPath: repoDir },
    );

    assert.ok(result.content.includes("description: 'Custom hand-tuned query description'"));
    assert.ok(result.content.includes("description: 'Custom zebra description'"));
    assert.match(
      result.content,
      /import \{ countryOptions, currencyOptions, languageOptions \} from '\.\.\/shared\/options';/,
    );

    const engineModeIdx = result.content.indexOf("name: 'engine_mode'");
    const filtersIdx = result.content.indexOf("name: 'filters'");
    const localizationIdx = result.content.indexOf("name: 'localization'");
    const zdrIdx = result.content.indexOf("name: 'zero_data_retention'");
    assert.ok(engineModeIdx < filtersIdx);
    assert.ok(filtersIdx < localizationIdx);
    assert.ok(localizationIdx < zdrIdx);

    const alphaIdx = result.content.indexOf("displayName: 'Alpha Filter'");
    const middleIdx = result.content.indexOf("displayName: 'Middle Limit'");
    const zebraIdx = result.content.indexOf("displayName: 'Zebra Filter'");
    assert.ok(alphaIdx < middleIdx && middleIdx < zebraIdx);

    assert.equal(result.params.length, 7);
    const middleMeta = result.params.find((p) => p.name === 'middle_limit');
    assert.equal(middleMeta?.omitWhenZero, true);
    assert.equal(middleMeta?.bucket, 'filters');

    const unchanged = patchExistingEngineFile(SAMPLE_EXISTING_ENGINE, spec, plan, [], {
      targetRepoPath: repoDir,
    });
    assert.equal(unchanged.content, SAMPLE_EXISTING_ENGINE);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('patchExistingEngineFile preserves sold_within_days displayOptions and multiOptions on real redfin_search.ts', (t) => {
  const redfinYamlPath = join(process.cwd(), '.cache', 'openapi', 'redfin_search.yaml');
  if (!existsSync(REDFIN_REPO_PATH) || !existsSync(redfinYamlPath)) {
    t.skip('Local n8n-nodes-searchapi or .cache/openapi/redfin_search.yaml not available.');
    return;
  }

  const redfinSource = execFileSync(
    'git',
    ['-C', REDFIN_REPO_PATH, 'show', 'HEAD:nodes/SearchApi/engines/redfin_search.ts'],
    { encoding: 'utf8' },
  );

  const eligibility = inspectExistingEngineForPatch(redfinSource);
  assert.equal(eligibility.eligible, true);

  const baseSpec = parseOpenApiSpec('redfin_search', '# mocked\n');
  const augmentedSpec: EngineSpec = {
    ...baseSpec,
    params: [
      {
        name: 'garage_spaces_min',
        type: 'integer',
        required: false,
        description: 'Minimum number of garage spaces.',
        minimum: 1,
      },
      {
        name: 'gl',
        type: 'string',
        required: false,
        description: 'Country code.',
        enumValues: ['us', 'ca'],
        defaultValue: 'us',
      },
    ],
  };

  const plan: EnginePlan = {
    summary: 'Add garage_spaces_min and gl',
    riskFlags: [],
    resourceDisplayName: 'Redfin Search',
    catalog: null,
    params: [
      {
        name: 'garage_spaces_min',
        displayName: 'Garage Spaces Min',
        description: 'Minimum number of garage spaces.',
        bucket: 'filters',
        collectionDisplayName: 'Filters',
        placeholder: null,
        omitWhenZero: true,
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
    ],
  };

  const patched = patchExistingEngineFile(
    redfinSource,
    augmentedSpec,
    plan,
    ['garage_spaces_min', 'gl'],
    { targetRepoPath: REDFIN_REPO_PATH },
  );

  assert.ok(patched.content.includes("'/listing_status': ['sold']"));
  assert.ok(patched.content.includes("type: 'multiOptions'"));
  assert.ok(patched.content.includes("import { countryOptions } from '../shared/options';"));

  const daysOnRedfinIdx = patched.content.indexOf("displayName: 'Days On Redfin'");
  const garageIdx = patched.content.indexOf("displayName: 'Garage Spaces Min'");
  const hoaIdx = patched.content.indexOf("displayName: 'HOA Max'");
  assert.ok(daysOnRedfinIdx < garageIdx && garageIdx < hoaIdx);

  const listingStatusMeta = patched.params.find((p) => p.name === 'listing_status');
  assert.equal(listingStatusMeta?.sampleValue, 'sold');
  assert.ok(patched.params.some((p) => p.name === 'home_type' && p.type === 'multiOptions'));
  assert.ok(patched.params.some((p) => p.name === 'garage_spaces_min' && p.omitWhenZero));
});

test('shouldWriteGeneratedTest and emitEngineTestFile respect @generated header and emit all test blocks', () => {
  assert.equal(shouldWriteGeneratedTest(null), true);
  assert.equal(shouldWriteGeneratedTest(`${GENERATED_TEST_HEADER}\nimport ...`), true);
  assert.equal(shouldWriteGeneratedTest('// Custom hand-written test\nimport ...'), false);

  const spec: EngineSpec = {
    engine: 'demo_engine',
    title: 'Demo Engine API',
    docsUrl: 'https://www.searchapi.io/docs/demo-engine',
    openApiUrl: 'https://www.searchapi.io/openapi/demo_engine.yaml',
    params: [],
  };

  const withOmitZero = emitEngineTestFile(spec, [
    {
      name: 'q',
      displayName: 'Search Query',
      type: 'string',
      bucket: 'top_level',
      required: true,
      sensitive: false,
      omitWhenZero: false,
      defaultValue: '',
      sampleValue: 'sample_q',
      qsKey: 'q',
    },
    {
      name: 'min_beds',
      displayName: 'Min Beds',
      type: 'number',
      bucket: 'filters',
      required: false,
      sensitive: false,
      omitWhenZero: true,
      defaultValue: 0,
      sampleValue: 1,
      qsKey: 'min_beds',
      minValue: 0,
      numberPrecision: 0,
    },
  ]);

  assert.ok(withOmitZero.startsWith(GENERATED_TEST_HEADER));
  assert.ok(withOmitZero.includes('is registered in v1 and v2 catalog with docs notices'));
  assert.ok(withOmitZero.includes('preserves 100% of parameters when loaded in v2 and v1 workflows'));
  assert.ok(withOmitZero.includes('evaluates routing.request.qs for 100% of parameters'));
  assert.ok(withOmitZero.includes('omits zero values for omitWhenZero parameters'));

  const withoutOmitZero = emitEngineTestFile(spec, [
    {
      name: 'q',
      displayName: 'Search Query',
      type: 'string',
      bucket: 'top_level',
      required: true,
      sensitive: false,
      omitWhenZero: false,
      defaultValue: '',
      sampleValue: 'sample_q',
      qsKey: 'q',
    },
  ]);
  assert.ok(!withoutOmitZero.includes('omits zero values for omitWhenZero parameters'));
});
