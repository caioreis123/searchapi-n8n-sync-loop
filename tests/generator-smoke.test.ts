import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { stripEngineFromCatalog } from '../src/evals/run-evals.js';
import { emitEngineFile } from '../src/generator/emit-engine.js';
import { emitEngineTestFile } from '../src/generator/emit-test.js';
import type { EnginePlan } from '../src/generator/plan-schema.js';
import { parseOpenApiSpec } from '../src/openapi/parse.js';
import { applyGeneratedFiles, patchCatalogFiles } from '../src/runner/apply.js';
import { runVerificationGates } from '../src/runner/verify.js';

const TARGET_REPO_PATH = '/Users/caio.reis/caito/n8n-nodes-searchapi';
const OPENAPI_CACHE_DIR = join(process.cwd(), '.cache', 'openapi');

const EVAL_PLANS: Record<string, EnginePlan> = {
  google_ai_overview: {
    summary: 'Add google_ai_overview engine',
    riskFlags: [],
    resourceDisplayName: 'Google AI Overview',
    catalog: {
      groupValue: 'googleSearch',
      groupName: 'Google',
      action: 'Get a Google AI Overview',
      description: 'Get the AI Overview Google shows for a query',
    },
    params: [
      {
        name: 'page_token',
        displayName: 'Page Token',
        description: 'Base64-encoded page token for fetching the AI Overview content.',
        bucket: 'top_level',
        collectionDisplayName: null,
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
    ],
  },
  google_news: {
    summary: 'Add google_news engine',
    riskFlags: [],
    resourceDisplayName: 'Google News',
    catalog: {
      groupValue: 'googleSearch',
      groupName: 'Google',
      action: 'Search Google News',
      description: 'Get news articles for a query',
    },
    params: [
      {
        name: 'q',
        displayName: 'Search Query',
        description: 'Terms to search on Google News.',
        bucket: 'top_level',
        collectionDisplayName: null,
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
      {
        name: 'device',
        displayName: 'Device',
        description: 'Device type for search results.',
        bucket: 'device',
        collectionDisplayName: 'Device',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: [
          { value: 'desktop', label: 'Desktop' },
          { value: 'mobile', label: 'Mobile' },
          { value: 'tablet', label: 'Tablet' },
        ],
      },
      {
        name: 'location',
        displayName: 'Location',
        description: 'Location for localized search results.',
        bucket: 'geographic_location',
        collectionDisplayName: 'Geographic Location',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
      {
        name: 'uule',
        displayName: 'UULE',
        description: 'Google-encoded location parameter.',
        bucket: 'geographic_location',
        collectionDisplayName: 'Geographic Location',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
      {
        name: 'hl',
        displayName: 'Language',
        description: 'Interface language code.',
        bucket: 'localization',
        collectionDisplayName: 'Localization',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
      {
        name: 'gl',
        displayName: 'Country',
        description: 'Country code for search results.',
        bucket: 'localization',
        collectionDisplayName: 'Localization',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
      {
        name: 'lr',
        displayName: 'Language Restrict',
        description: 'Restricts search to documents written in a particular language.',
        bucket: 'localization',
        collectionDisplayName: 'Localization',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
      {
        name: 'cr',
        displayName: 'Country Restrict',
        description: 'Restricts search results to documents from a particular country.',
        bucket: 'localization',
        collectionDisplayName: 'Localization',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
      {
        name: 'nfpr',
        displayName: 'Auto-Correction Control',
        description: 'Controls whether auto-corrected spelling results are included.',
        bucket: 'filters',
        collectionDisplayName: 'Filters',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: [
          { value: '0', label: 'Include Auto-Corrected Results' },
          { value: '1', label: 'Exclude Auto-Corrected Results' },
        ],
      },
      {
        name: 'filter',
        displayName: 'Duplicate Filter',
        description: 'Controls duplicate content and host crowding filters.',
        bucket: 'filters',
        collectionDisplayName: 'Filters',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: [
          { value: '0', label: 'Disable Filter' },
          { value: '1', label: 'Enable Filter' },
        ],
      },
      {
        name: 'page',
        displayName: 'Page',
        description: 'Page number for paginated results.',
        bucket: 'pagination',
        collectionDisplayName: 'Pagination',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
      {
        name: 'time_period',
        displayName: 'Time Period',
        description: 'Time period filter for results.',
        bucket: 'filters',
        collectionDisplayName: 'Filters',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
      {
        name: 'time_period_min',
        displayName: 'Time Period Min',
        description: 'Start date for custom time range in MM/DD/YYYY format.',
        bucket: 'filters',
        collectionDisplayName: 'Filters',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
      {
        name: 'time_period_max',
        displayName: 'Time Period Max',
        description: 'End date for custom time range in MM/DD/YYYY format.',
        bucket: 'filters',
        collectionDisplayName: 'Filters',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
      {
        name: 'sort_by',
        displayName: 'Sort By',
        description: 'Sort order for results.',
        bucket: 'filters',
        collectionDisplayName: 'Filters',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: [{ value: 'most_recent', label: 'Most Recent' }],
      },
    ],
  },
  google_jobs: {
    summary: 'Add google_jobs engine',
    riskFlags: [],
    resourceDisplayName: 'Google Jobs',
    catalog: {
      groupValue: 'googleSearch',
      groupName: 'Google',
      action: 'Search Google Jobs',
      description: 'Get job listings for a query and location',
    },
    params: [
      {
        name: 'q',
        displayName: 'Search Query',
        description: 'Search query for job listings.',
        bucket: 'top_level',
        collectionDisplayName: null,
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
      {
        name: 'location',
        displayName: 'Location',
        description: 'Location for job search.',
        bucket: 'geographic_location',
        collectionDisplayName: 'Geographic Location',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
      {
        name: 'uule',
        displayName: 'UULE',
        description: 'Google-encoded location parameter.',
        bucket: 'geographic_location',
        collectionDisplayName: 'Geographic Location',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
      {
        name: 'latitude',
        displayName: 'Latitude',
        description: 'Latitude of the search location in decimal degrees.',
        bucket: 'geographic_location',
        collectionDisplayName: 'Geographic Location',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
      {
        name: 'longitude',
        displayName: 'Longitude',
        description: 'Longitude of the search location in decimal degrees.',
        bucket: 'geographic_location',
        collectionDisplayName: 'Geographic Location',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
      {
        name: 'hl',
        displayName: 'Interface Language',
        description: 'Interface language of the search.',
        bucket: 'localization',
        collectionDisplayName: 'Localization',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
      {
        name: 'gl',
        displayName: 'Country',
        description: 'Country code for localizing search results.',
        bucket: 'localization',
        collectionDisplayName: 'Localization',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
      {
        name: 'next_page_token',
        displayName: 'Next Page Token',
        description: 'Token for retrieving the next page of results.',
        bucket: 'pagination',
        collectionDisplayName: 'Pagination',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
    ],
  },
  redfin_search: {
    summary: 'Add redfin_search engine',
    riskFlags: [],
    resourceDisplayName: 'Redfin Search',
    catalog: {
      groupValue: 'realEstate',
      groupName: 'Real Estate',
      action: 'Search Redfin',
      description: 'Get Redfin home listings for a location, with prices and details',
    },
    params: [
      {
        name: 'q',
        displayName: 'Search Query',
        description: 'City, ZIP code, neighborhood, county, state, or Redfin URL to search.',
        bucket: 'top_level',
        collectionDisplayName: null,
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
      {
        name: 'listing_status',
        displayName: 'Listing Status',
        description: 'Listing status to search.',
        bucket: 'top_level',
        collectionDisplayName: null,
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
      {
        name: 'bounding_box',
        displayName: 'Bounding Box',
        description: 'Map area to search as north-east and south-west coordinates.',
        bucket: 'map_area',
        collectionDisplayName: 'Map Area',
        placeholder: '[[47.63,-122.32],[47.60,-122.36]]',
        omitWhenZero: false,
        optionLabels: null,
      },
      {
        name: 'redfin_domain',
        displayName: 'Redfin Domain',
        description: 'Redfin site to search.',
        bucket: 'map_area',
        collectionDisplayName: 'Map Area',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: [
          { value: 'redfin.ca', label: 'Redfin.ca' },
          { value: 'redfin.com', label: 'Redfin.com' },
        ],
      },
      {
        name: 'parking_spots',
        displayName: 'Parking Spots Min',
        description: 'Minimum number of parking spots.',
        bucket: 'filters',
        collectionDisplayName: 'Filters',
        placeholder: null,
        omitWhenZero: true,
        optionLabels: null,
      },
      {
        name: 'stories_min',
        displayName: 'Stories Min',
        description: 'Minimum number of stories.',
        bucket: 'filters',
        collectionDisplayName: 'Filters',
        placeholder: null,
        omitWhenZero: true,
        optionLabels: null,
      },
      {
        name: 'sold_within_days',
        displayName: 'Sold Within Days',
        description: 'Number of days back a sold search reaches.',
        bucket: 'filters',
        collectionDisplayName: 'Filters',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: [
          { value: '7', label: '7 Days' },
          { value: '30', label: '30 Days' },
          { value: '90', label: '90 Days' },
          { value: '180', label: '6 Months' },
          { value: '365', label: '1 Year' },
          { value: '730', label: '2 Years' },
          { value: '1095', label: '3 Years' },
          { value: '1825', label: '5 Years' },
        ],
      },
      {
        name: 'days_on_redfin',
        displayName: 'Days On Redfin',
        description: 'Keeps homes listed on Redfin for at most this many days.',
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
        name: 'has_garage',
        displayName: 'Has Garage',
        description: 'Whether to keep homes with a garage.',
        bucket: 'home_features',
        collectionDisplayName: 'Home Features',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
      {
        name: 'has_pool',
        displayName: 'Has Pool',
        description: 'Whether to keep homes with a pool.',
        bucket: 'home_features',
        collectionDisplayName: 'Home Features',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
      {
        name: 'is_waterfront',
        displayName: 'Is Waterfront',
        description: 'Whether to keep waterfront homes.',
        bucket: 'home_features',
        collectionDisplayName: 'Home Features',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
      {
        name: 'is_open_house',
        displayName: 'Is Open House',
        description: 'Whether to keep homes with an upcoming open house.',
        bucket: 'home_features',
        collectionDisplayName: 'Home Features',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
      {
        name: 'is_new_construction',
        displayName: 'Is New Construction',
        description: 'Whether to keep new construction homes.',
        bucket: 'home_features',
        collectionDisplayName: 'Home Features',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
      {
        name: 'page',
        displayName: 'Page Number',
        description: 'Results page number.',
        bucket: 'pagination',
        collectionDisplayName: 'Pagination',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
      {
        name: 'num',
        displayName: 'Results Per Page',
        description: 'Number of homes per page.',
        bucket: 'pagination',
        collectionDisplayName: 'Pagination',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
    ],
  },
  youtube_comments: {
    summary: 'Add youtube_comments engine',
    riskFlags: [],
    resourceDisplayName: 'YouTube Comments',
    catalog: {
      groupValue: 'youTube',
      groupName: 'YouTube',
      action: 'Get YouTube comments',
      description: 'Get the comments of a video',
    },
    params: [
      {
        name: 'video_id',
        displayName: 'Video ID',
        description: 'Unique identifier for a YouTube video.',
        bucket: 'top_level',
        collectionDisplayName: null,
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
      {
        name: 'gl',
        displayName: 'Country',
        description: 'Country code for localizing results.',
        bucket: 'localization',
        collectionDisplayName: 'Localization',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
      {
        name: 'hl',
        displayName: 'Language',
        description: 'Language code for the user interface.',
        bucket: 'localization',
        collectionDisplayName: 'Localization',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
      {
        name: 'next_page_token',
        displayName: 'Next Page Token',
        description: 'Token for retrieving the next page of comments or replies.',
        bucket: 'pagination',
        collectionDisplayName: 'Pagination',
        placeholder: null,
        omitWhenZero: false,
        optionLabels: null,
      },
    ],
  },
};

test('Zero-LLM deterministic smoke test passes all 5 verification gates on all 5 eval engines', (t) => {
  if (!existsSync(TARGET_REPO_PATH) || !existsSync(OPENAPI_CACHE_DIR)) {
    t.skip('Local n8n-nodes-searchapi or .cache/openapi/ not available.');
    return;
  }

  for (const [engine, plan] of Object.entries(EVAL_PLANS)) {
    const yamlPath = join(OPENAPI_CACHE_DIR, `${engine}.yaml`);
    assert.ok(existsSync(yamlPath), `Missing cached OpenAPI spec for ${engine}`);
    const yamlContent = readFileSync(yamlPath, 'utf8');
    const spec = parseOpenApiSpec(engine, yamlContent);

    const worktreeDir = join(
      tmpdir(),
      `v3-smoke-${engine}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );
    let worktreeCreated = false;

    try {
      const addResult = spawnSync(
        'git',
        ['worktree', 'add', '--detach', worktreeDir, 'HEAD'],
        { cwd: TARGET_REPO_PATH, encoding: 'utf8' },
      );
      assert.equal(addResult.status, 0, `git worktree add failed for ${engine}: ${addResult.stderr}`);
      worktreeCreated = true;

      const sourceNodeModules = join(TARGET_REPO_PATH, 'node_modules');
      if (existsSync(sourceNodeModules)) {
        symlinkSync(sourceNodeModules, join(worktreeDir, 'node_modules'), 'dir');
      }

      const existingEnginePath = join(
        worktreeDir,
        'nodes',
        'SearchApi',
        'engines',
        `${engine}.ts`,
      );
      if (existsSync(existingEnginePath)) {
        rmSync(existingEnginePath);
      }
      stripEngineFromCatalog(worktreeDir, engine);

      const emittedEngine = emitEngineFile(spec, plan, { targetRepoPath: worktreeDir });
      const emittedTest = emitEngineTestFile(spec, emittedEngine.params);

      applyGeneratedFiles(worktreeDir, engine, [
        { path: `nodes/SearchApi/engines/${engine}.ts`, content: emittedEngine.content },
        { path: `test/${engine}.test.mjs`, content: emittedTest },
      ]);
      if (plan.catalog) {
        patchCatalogFiles(worktreeDir, engine, plan.catalog);
      }

      const verification = runVerificationGates({
        targetRepoPath: worktreeDir,
        openApiDir: OPENAPI_CACHE_DIR,
        spec,
      });

      const failedGates = verification.gates
        .filter((gate) => !gate.passed)
        .map((gate) => `${gate.name}:\n${gate.output}`)
        .join('\n\n');

      assert.equal(
        verification.passed,
        true,
        `Smoke verification failed for ${engine}:\n${failedGates}`,
      );
      assert.equal(verification.gates.length, 5);
      assert.deepEqual(verification.missingParams, []);
    } finally {
      if (worktreeCreated) {
        spawnSync('git', ['worktree', 'remove', '--force', worktreeDir], {
          cwd: TARGET_REPO_PATH,
        });
      }
      rmSync(worktreeDir, { recursive: true, force: true });
    }
  }
});
