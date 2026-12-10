import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { EnginePlan } from '../src/generator/plan-schema.js';
import { validateEnginePlan } from '../src/generator/validate-plan.js';
import type { EngineSpec, SanitizedParam } from '../src/openapi/parse.js';

const SAMPLE_GROUPS_TS = `
export const ENGINE_GROUPS = [
  { name: 'Google', value: 'googleSearch', engines: ['google', 'google_news'] },
  { name: 'Google Maps', value: 'googleMaps', engines: ['google_maps'] },
  { name: 'Google Shopping', value: 'googleShopping', engines: ['google_shopping'] },
  { name: 'Google Flights & Hotels', value: 'googleTravel', engines: ['google_flights', 'google_hotels'] },
  { name: 'Google Ads Transparency', value: 'googleAds', engines: ['google_ads_transparency_center'] },
  { name: 'Bing', value: 'bingSearch', engines: ['bing'] },
  { name: 'YouTube', value: 'youTube', engines: ['youtube'] },
  { name: 'TikTok', value: 'tikTok', engines: ['tiktok_profile'] },
  { name: 'DuckDuckGo', value: 'duckDuckGo', engines: ['duckduckgo'] },
  { name: 'Yandex', value: 'yandexSearch', engines: ['yandex'] },
  { name: 'Baidu', value: 'baiduSearch', engines: ['baidu'] },
];
`;

const GROUPS_WITH_META_ADS = `
export const ENGINE_GROUPS = [
  { name: 'Meta Ad Library', value: 'metaAds', engines: ['meta_ad_library'] },
];
`;

const GROUPS_WITH_META_AD_LIBRARY = `
export const ENGINE_GROUPS = [
  { name: 'Meta Ad Library', value: 'metaAdLibrary', engines: ['meta_ad_library'] },
];
`;

function makeParam(overrides: Partial<SanitizedParam> & { name: string }): SanitizedParam {
  return {
    type: 'string',
    required: false,
    description: 'Parameter description',
    ...overrides,
  };
}

function makeSpec(engine: string, params: SanitizedParam[]): EngineSpec {
  return {
    engine,
    title: engine,
    docsUrl: `https://www.searchapi.io/docs/${engine}`,
    openApiUrl: `https://www.searchapi.io/openapi/${engine}.yaml`,
    params,
  };
}

function makeValidPlan(overrides: Partial<EnginePlan> = {}): EnginePlan {
  return {
    summary: 'Add engine',
    riskFlags: [],
    resourceDisplayName: 'Test Engine',
    catalog: {
      groupValue: 'googleSearch',
      groupName: 'Google',
      action: 'Search Test',
      description: 'Search test results.',
    },
    params: [
      {
        name: 'q',
        displayName: 'Query',
        description: 'Search query.',
        bucket: 'top_level',
        collectionDisplayName: null,
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
    ],
    ...overrides,
  };
}

test('catalog-group gate enforces null catalog on existing engines and non-null on new engines', () => {
  const spec = makeSpec('google_jobs', [makeParam({ name: 'q', required: true })]);

  const existingWithCatalog = validateEnginePlan({
    spec,
    plan: makeValidPlan(),
    groupsTsContent: SAMPLE_GROUPS_TS,
    isNewEngine: false,
  });
  assert.equal(existingWithCatalog.passed, false);
  assert.equal(existingWithCatalog.gates.find((g) => g.name === 'catalog-group')?.passed, false);

  const existingWithNullCatalog = validateEnginePlan({
    spec,
    plan: makeValidPlan({ catalog: null }),
    groupsTsContent: SAMPLE_GROUPS_TS,
    isNewEngine: false,
  });
  assert.equal(existingWithNullCatalog.passed, true);

  const newWithNullCatalog = validateEnginePlan({
    spec,
    plan: makeValidPlan({ catalog: null }),
    groupsTsContent: SAMPLE_GROUPS_TS,
    isNewEngine: true,
  });
  assert.equal(newWithNullCatalog.passed, false);
  assert.equal(newWithNullCatalog.gates.find((g) => g.name === 'catalog-group')?.passed, false);
});

test('catalog-group gate maps known engine prefixes to existing groups when present in groups.ts', () => {
  const prefixCases: Array<{ engine: string; expectedGroup: string; wrongGroup: string; groupsTs: string }> = [
    { engine: 'google_maps_reviews', expectedGroup: 'googleMaps', wrongGroup: 'googleSearch', groupsTs: SAMPLE_GROUPS_TS },
    { engine: 'google_shopping_filters', expectedGroup: 'googleShopping', wrongGroup: 'googleSearch', groupsTs: SAMPLE_GROUPS_TS },
    { engine: 'google_flights_calendar', expectedGroup: 'googleTravel', wrongGroup: 'googleSearch', groupsTs: SAMPLE_GROUPS_TS },
    { engine: 'google_hotels_autocomplete', expectedGroup: 'googleTravel', wrongGroup: 'googleSearch', groupsTs: SAMPLE_GROUPS_TS },
    { engine: 'google_ads_advertiser_info', expectedGroup: 'googleAds', wrongGroup: 'googleSearch', groupsTs: SAMPLE_GROUPS_TS },
    { engine: 'google_ai_overview', expectedGroup: 'googleSearch', wrongGroup: 'aiOverview', groupsTs: SAMPLE_GROUPS_TS },
    { engine: 'bing_images', expectedGroup: 'bingSearch', wrongGroup: 'bing', groupsTs: SAMPLE_GROUPS_TS },
    { engine: 'youtube_comments', expectedGroup: 'youTube', wrongGroup: 'youtubeSearch', groupsTs: SAMPLE_GROUPS_TS },
    { engine: 'tiktok_ads_library', expectedGroup: 'tikTok', wrongGroup: 'tiktokAds', groupsTs: SAMPLE_GROUPS_TS },
    { engine: 'meta_ad_details', expectedGroup: 'metaAds', wrongGroup: 'facebook', groupsTs: GROUPS_WITH_META_ADS },
    { engine: 'duckduckgo_news', expectedGroup: 'duckDuckGo', wrongGroup: 'duckduckgo', groupsTs: SAMPLE_GROUPS_TS },
    { engine: 'yandex_images', expectedGroup: 'yandexSearch', wrongGroup: 'yandex', groupsTs: SAMPLE_GROUPS_TS },
    { engine: 'baidu_news', expectedGroup: 'baiduSearch', wrongGroup: 'baidu', groupsTs: SAMPLE_GROUPS_TS },
  ];

  for (const testCase of prefixCases) {
    const spec = makeSpec(testCase.engine, [makeParam({ name: 'q', required: true })]);
    const valid = validateEnginePlan({
      spec,
      plan: makeValidPlan({
        catalog: {
          groupValue: testCase.expectedGroup,
          groupName: 'Existing Group',
          action: 'Search',
          description: 'Search results',
        },
      }),
      groupsTsContent: testCase.groupsTs,
      isNewEngine: true,
    });
    assert.equal(valid.passed, true, `Expected ${testCase.engine} -> ${testCase.expectedGroup} to pass`);

    const invalid = validateEnginePlan({
      spec,
      plan: makeValidPlan({
        catalog: {
          groupValue: testCase.wrongGroup,
          groupName: 'Wrong Group',
          action: 'Search',
          description: 'Search results',
        },
      }),
      groupsTsContent: testCase.groupsTs,
      isNewEngine: true,
    });
    assert.equal(
      invalid.gates.find((g) => g.name === 'catalog-group')?.passed,
      false,
      `Expected ${testCase.engine} with ${testCase.wrongGroup} instead of ${testCase.expectedGroup} to fail`,
    );
  }

  const metaFallback = validateEnginePlan({
    spec: makeSpec('meta_ad_details', [makeParam({ name: 'q', required: true })]),
    plan: makeValidPlan({
      catalog: {
        groupValue: 'metaAdLibrary',
        groupName: 'Meta Ad Library',
        action: 'Search Meta Ads',
        description: 'Get Meta Ad details',
      },
    }),
    groupsTsContent: GROUPS_WITH_META_AD_LIBRARY,
    isNewEngine: true,
  });
  assert.equal(metaFallback.passed, true);
});

test('catalog-group gate rejects non-camelCase new groupValue, duplicate groupName, and engine collision', () => {
  const spec = makeSpec('zillow', [makeParam({ name: 'q', required: true })]);

  const snakeCaseGroup = validateEnginePlan({
    spec,
    plan: makeValidPlan({
      catalog: {
        groupValue: 'real_estate',
        groupName: 'Real Estate',
        action: 'Search Zillow',
        description: 'Search Zillow listings',
      },
    }),
    groupsTsContent: SAMPLE_GROUPS_TS,
    isNewEngine: true,
  });
  assert.equal(snakeCaseGroup.gates.find((g) => g.name === 'catalog-group')?.passed, false);

  const duplicateGroupName = validateEnginePlan({
    spec,
    plan: makeValidPlan({
      catalog: {
        groupValue: 'googleExtras',
        groupName: 'google',
        action: 'Search Zillow',
        description: 'Search Zillow listings',
      },
    }),
    groupsTsContent: SAMPLE_GROUPS_TS,
    isNewEngine: true,
  });
  assert.equal(duplicateGroupName.gates.find((g) => g.name === 'catalog-group')?.passed, false);

  const collidingGroupValue = validateEnginePlan({
    spec,
    plan: makeValidPlan({
      catalog: {
        groupValue: 'zillow',
        groupName: 'Zillow',
        action: 'Search Zillow',
        description: 'Search Zillow listings',
      },
    }),
    groupsTsContent: SAMPLE_GROUPS_TS,
    isNewEngine: true,
  });
  assert.equal(collidingGroupValue.gates.find((g) => g.name === 'catalog-group')?.passed, false);

  const validNewGroup = validateEnginePlan({
    spec,
    plan: makeValidPlan({
      catalog: {
        groupValue: 'realEstate',
        groupName: 'Real Estate',
        action: 'Search Zillow',
        description: 'Search Zillow listings',
      },
    }),
    groupsTsContent: SAMPLE_GROUPS_TS,
    isNewEngine: true,
  });
  assert.equal(validNewGroup.passed, true);
});

test('omit-when-zero gate rejects omitWhenZero: true on zero-valid params and allows positive-only params', () => {
  const zeroValidParams: SanitizedParam[] = [
    makeParam({ name: 'lat', type: 'number' }),
    makeParam({ name: 'origin_lon', type: 'number' }),
    makeParam({ name: 'latitude', type: 'number' }),
    makeParam({ name: 'longitude', type: 'number' }),
    makeParam({ name: 'offset', type: 'integer' }),
    makeParam({ name: 'start', type: 'integer' }),
    makeParam({ name: 'skip', type: 'integer' }),
    makeParam({ name: 'min_price', type: 'number' }),
    makeParam({ name: 'price_min', type: 'number' }),
    makeParam({ name: 'min_rating', type: 'number' }),
    makeParam({ name: 'radius', type: 'integer', minimum: 0 }),
    makeParam({ name: 'depth', type: 'integer', minimum: -5 }),
    makeParam({ name: 'retry_count', type: 'integer', defaultValue: 0 }),
    makeParam({ name: 'max_results', type: 'integer', minimum: 1 }),
  ];
  const spec = makeSpec('redfin_search', zeroValidParams);

  for (const badParam of zeroValidParams.slice(0, 13)) {
    const result = validateEnginePlan({
      spec,
      plan: makeValidPlan({
        catalog: {
          groupValue: 'realEstate',
          groupName: 'Real Estate',
          action: 'Search Redfin',
          description: 'Search Redfin properties',
        },
        params: [
          {
            name: badParam.name,
            displayName: 'Test Param',
            description: 'Desc.',
            bucket: 'filters',
            collectionDisplayName: 'Filters',
            placeholder: null,
            omitWhenZero: true,
            optionLabels: null,
          },
        ],
      }),
      groupsTsContent: SAMPLE_GROUPS_TS,
      isNewEngine: true,
      targetParams: [badParam],
    });
    assert.equal(
      result.gates.find((g) => g.name === 'omit-when-zero')?.passed,
      false,
      `Expected omitWhenZero: true on "${badParam.name}" to fail`,
    );
  }

  const validPositiveResult = validateEnginePlan({
    spec,
    plan: makeValidPlan({
      catalog: {
        groupValue: 'realEstate',
        groupName: 'Real Estate',
        action: 'Search Redfin',
        description: 'Search Redfin properties',
      },
      params: [
        {
          name: 'max_results',
          displayName: 'Max Results',
          description: 'Maximum results.',
          bucket: 'filters',
          collectionDisplayName: 'Filters',
          placeholder: null,
          omitWhenZero: true,
          optionLabels: null,
        },
        {
          name: 'offset',
          displayName: 'Offset',
          description: 'Results offset.',
          bucket: 'pagination',
          collectionDisplayName: 'Pagination',
          placeholder: null,
          omitWhenZero: false,
          optionLabels: null,
        },
      ],
    }),
    groupsTsContent: SAMPLE_GROUPS_TS,
    isNewEngine: true,
  });
  assert.equal(validPositiveResult.passed, true);
});

test('ux-quality gate rejects raw snake_case, empty labels, placeholders, missing collectionDisplayName, and single-bucket sprawl', () => {
  const spec = makeSpec('redfin_search', [
    makeParam({ name: 'q', required: true }),
    makeParam({ name: 'page', type: 'integer' }),
    makeParam({ name: 'gl' }),
    makeParam({ name: 'hl' }),
    makeParam({ name: 'location' }),
    makeParam({ name: 'sort_by' }),
    makeParam({ name: 'property_type' }),
  ]);

  const catalog = {
    groupValue: 'realEstate',
    groupName: 'Real Estate',
    action: 'Search Redfin',
    description: 'Search Redfin properties',
  };

  const snakeCaseDisplay = validateEnginePlan({
    spec,
    plan: makeValidPlan({
      catalog,
      params: [
        {
          name: 'sort_by',
          displayName: 'sort_by',
          description: 'Sort order.',
          bucket: 'filters',
          collectionDisplayName: 'Filters',
          placeholder: null,
          omitWhenZero: false,
          optionLabels: null,
        },
      ],
    }),
    groupsTsContent: SAMPLE_GROUPS_TS,
    isNewEngine: true,
    targetParams: [makeParam({ name: 'sort_by' })],
  });
  assert.equal(snakeCaseDisplay.gates.find((g) => g.name === 'ux-quality')?.passed, false);

  const placeholderOption = validateEnginePlan({
    spec,
    plan: makeValidPlan({
      catalog,
      params: [
        {
          name: 'sort_by',
          displayName: 'Sort By',
          description: 'Sort order.',
          bucket: 'filters',
          collectionDisplayName: 'Filters',
          placeholder: null,
          omitWhenZero: false,
          optionLabels: [
            { value: 'price', label: 'Price' },
            { value: 'other', label: 'TBD' },
          ],
        },
      ],
    }),
    groupsTsContent: SAMPLE_GROUPS_TS,
    isNewEngine: true,
    targetParams: [makeParam({ name: 'sort_by' })],
  });
  assert.equal(placeholderOption.gates.find((g) => g.name === 'ux-quality')?.passed, false);

  const emptyOption = validateEnginePlan({
    spec,
    plan: makeValidPlan({
      catalog,
      params: [
        {
          name: 'sort_by',
          displayName: 'Sort By',
          description: 'Sort order.',
          bucket: 'filters',
          collectionDisplayName: 'Filters',
          placeholder: null,
          omitWhenZero: false,
          optionLabels: [{ value: 'price', label: '   ' }],
        },
      ],
    }),
    groupsTsContent: SAMPLE_GROUPS_TS,
    isNewEngine: true,
    targetParams: [makeParam({ name: 'sort_by' })],
  });
  assert.equal(emptyOption.gates.find((g) => g.name === 'ux-quality')?.passed, false);

  const missingCollectionDisplayName = validateEnginePlan({
    spec,
    plan: makeValidPlan({
      catalog,
      params: [
        {
          name: 'sort_by',
          displayName: 'Sort By',
          description: 'Sort order.',
          bucket: 'filters',
          collectionDisplayName: null,
          placeholder: null,
          omitWhenZero: false,
          optionLabels: null,
        },
      ],
    }),
    groupsTsContent: SAMPLE_GROUPS_TS,
    isNewEngine: true,
    targetParams: [makeParam({ name: 'sort_by' })],
  });
  assert.equal(missingCollectionDisplayName.gates.find((g) => g.name === 'ux-quality')?.passed, false);

  const singleBucketSprawl = validateEnginePlan({
    spec,
    plan: makeValidPlan({
      catalog,
      params: [
        { name: 'q', displayName: 'Query', description: 'Query.', bucket: 'top_level', collectionDisplayName: null, placeholder: null, omitWhenZero: false, optionLabels: null },
        { name: 'page', displayName: 'Page', description: 'Page.', bucket: 'filters', collectionDisplayName: 'Filters', placeholder: null, omitWhenZero: false, optionLabels: null },
        { name: 'gl', displayName: 'Country', description: 'Country.', bucket: 'filters', collectionDisplayName: 'Filters', placeholder: null, omitWhenZero: false, optionLabels: null },
        { name: 'hl', displayName: 'Language', description: 'Language.', bucket: 'filters', collectionDisplayName: 'Filters', placeholder: null, omitWhenZero: false, optionLabels: null },
        { name: 'location', displayName: 'Location', description: 'Location.', bucket: 'filters', collectionDisplayName: 'Filters', placeholder: null, omitWhenZero: false, optionLabels: null },
        { name: 'sort_by', displayName: 'Sort By', description: 'Sort.', bucket: 'filters', collectionDisplayName: 'Filters', placeholder: null, omitWhenZero: false, optionLabels: null },
        { name: 'property_type', displayName: 'Property Type', description: 'Type.', bucket: 'filters', collectionDisplayName: 'Filters', placeholder: null, omitWhenZero: false, optionLabels: null },
      ],
    }),
    groupsTsContent: SAMPLE_GROUPS_TS,
    isNewEngine: true,
  });
  assert.equal(singleBucketSprawl.gates.find((g) => g.name === 'ux-quality')?.passed, false);

  const multiBucketValid = validateEnginePlan({
    spec,
    plan: makeValidPlan({
      catalog,
      params: [
        { name: 'q', displayName: 'Query', description: 'Query.', bucket: 'top_level', collectionDisplayName: null, placeholder: null, omitWhenZero: false, optionLabels: null },
        { name: 'page', displayName: 'Page', description: 'Page.', bucket: 'pagination', collectionDisplayName: 'Pagination', placeholder: null, omitWhenZero: false, optionLabels: null },
        { name: 'gl', displayName: 'Country', description: 'Country.', bucket: 'localization', collectionDisplayName: 'Localization', placeholder: null, omitWhenZero: false, optionLabels: null },
        { name: 'hl', displayName: 'Language', description: 'Language.', bucket: 'localization', collectionDisplayName: 'Localization', placeholder: null, omitWhenZero: false, optionLabels: null },
        { name: 'location', displayName: 'Location', description: 'Location.', bucket: 'geographic_location', collectionDisplayName: 'Geographic Location', placeholder: null, omitWhenZero: false, optionLabels: null },
        { name: 'sort_by', displayName: 'Sort By', description: 'Sort.', bucket: 'filters', collectionDisplayName: 'Filters', placeholder: null, omitWhenZero: false, optionLabels: null },
        { name: 'property_type', displayName: 'Property Type', description: 'Type.', bucket: 'filters', collectionDisplayName: 'Filters', placeholder: null, omitWhenZero: false, optionLabels: null },
      ],
    }),
    groupsTsContent: SAMPLE_GROUPS_TS,
    isNewEngine: true,
  });
  assert.equal(multiBucketValid.passed, true);

  const sameFamilySingleBucket = validateEnginePlan({
    spec: makeSpec('redfin_search', [
      makeParam({ name: 'filter_a' }),
      makeParam({ name: 'filter_b' }),
      makeParam({ name: 'filter_c' }),
      makeParam({ name: 'filter_d' }),
      makeParam({ name: 'filter_e' }),
      makeParam({ name: 'filter_f' }),
    ]),
    plan: makeValidPlan({
      catalog,
      params: ['filter_a', 'filter_b', 'filter_c', 'filter_d', 'filter_e', 'filter_f'].map(
        (name) => ({
          name,
          displayName: name.replace('_', ' '),
          description: 'Filter.',
          bucket: 'filters',
          collectionDisplayName: 'Filters',
          placeholder: null,
          omitWhenZero: false,
          optionLabels: null,
        }),
      ),
    }),
    groupsTsContent: SAMPLE_GROUPS_TS,
    isNewEngine: true,
  });
  assert.equal(sameFamilySingleBucket.passed, true);
});

test('ux-quality gate enforces canonical buckets for optional localization, geo, and pagination params', () => {
  const catalog = {
    groupValue: 'googleSearch',
    groupName: 'Google',
    action: 'Search Google Patents',
    description: 'Search patents on Google',
  };

  const misplaced = validateEnginePlan({
    spec: makeSpec('google_patents', [
      makeParam({ name: 'q', required: true }),
      makeParam({ name: 'language', required: false }),
      makeParam({ name: 'gl', required: false }),
      makeParam({ name: 'page', required: false }),
    ]),
    plan: makeValidPlan({
      catalog,
      params: [
        {
          name: 'q',
          displayName: 'Search Query',
          description: 'Query.',
          bucket: 'top_level',
          collectionDisplayName: null,
          placeholder: null,
          omitWhenZero: false,
          optionLabels: null,
        },
        {
          name: 'language',
          displayName: 'Language',
          description: 'Language.',
          bucket: 'filters',
          collectionDisplayName: 'Filters',
          placeholder: null,
          omitWhenZero: false,
          optionLabels: null,
        },
        {
          name: 'gl',
          displayName: 'Country',
          description: 'Country.',
          bucket: 'geographic_location',
          collectionDisplayName: 'Geographic Location',
          placeholder: null,
          omitWhenZero: false,
          optionLabels: null,
        },
        {
          name: 'page',
          displayName: 'Page',
          description: 'Page.',
          bucket: 'filters',
          collectionDisplayName: 'Filters',
          placeholder: null,
          omitWhenZero: false,
          optionLabels: null,
        },
      ],
    }),
    groupsTsContent: SAMPLE_GROUPS_TS,
    isNewEngine: true,
  });

  assert.equal(misplaced.passed, false);
  const uxGate = misplaced.gates.find((gate) => gate.name === 'ux-quality');
  assert.match(uxGate?.output ?? '', /language.*localization/);
  assert.match(uxGate?.output ?? '', /gl.*localization/);
  assert.match(uxGate?.output ?? '', /page.*pagination/);
});
