import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { EngineSpec } from '../src/openapi/parse.js';
import {
  buildSampleLiveQuery,
  DeterministicSampleUnavailableError,
  runLiveApiSmokeTest,
} from '../src/runner/live-smoke.js';

function createSpec(params: EngineSpec['params'], engine = 'google'): EngineSpec {
  return {
    engine,
    title: engine,
    docsUrl: `https://www.searchapi.io/docs/${engine}`,
    openApiUrl: `https://www.searchapi.io/openapi/${engine}.yaml`,
    params,
  };
}

test('buildSampleLiveQuery resolves example, defaultValue, enumValues, and safe fallbacks', () => {
  const spec = createSpec([
    { name: 'q', type: 'string', required: true, description: 'Query' },
    { name: 'url', type: 'string', required: true, description: 'Target URL' },
    { name: 'location', type: 'string', required: true, description: 'Location' },
    {
      name: 'mode',
      type: 'string',
      required: true,
      description: 'Mode',
      example: 'explicit_example',
      defaultValue: 'default_mode',
      enumValues: ['enum_mode'],
    },
    {
      name: 'device',
      type: 'string',
      required: true,
      description: 'Device',
      defaultValue: 'mobile',
      enumValues: ['desktop'],
    },
    {
      name: 'country',
      type: 'string',
      required: true,
      description: 'Country',
      defaultValue: '',
      enumValues: ['us', 'uk'],
    },
    {
      name: 'optional_filter',
      type: 'string',
      required: false,
      description: 'Optional',
    },
  ]);

  assert.deepEqual(buildSampleLiveQuery(spec), {
    engine: 'google',
    q: 'coffee',
    url: 'https://www.searchapi.io',
    location: 'New York,United States',
    mode: 'explicit_example',
    device: 'mobile',
    country: 'us',
  });
});

test('buildSampleLiveQuery throws DeterministicSampleUnavailableError for opaque required IDs without example', () => {
  for (const idParam of ['data_id', 'place_id', 'asin', 'video_id']) {
    const spec = createSpec(
      [{ name: idParam, type: 'string', required: true, description: 'Opaque ID' }],
      'google_maps_place',
    );
    assert.throws(() => buildSampleLiveQuery(spec), DeterministicSampleUnavailableError);
  }

  const withExample = createSpec(
    [{ name: 'video_id', type: 'string', required: true, description: 'Video ID', example: 'dQw4w9WgXcQ' }],
    'youtube_transcripts',
  );
  assert.deepEqual(buildSampleLiveQuery(withExample), {
    engine: 'youtube_transcripts',
    video_id: 'dQw4w9WgXcQ',
  });
});

test('buildSampleLiveQuery includes optional query param, resolves term, and uses image URL for lens engines', () => {
  const amazonSearchSpec = createSpec(
    [{ name: 'q', type: 'string', required: false, description: 'Search query' }],
    'amazon_search',
  );
  assert.deepEqual(buildSampleLiveQuery(amazonSearchSpec), {
    engine: 'amazon_search',
    q: 'coffee',
  });

  const appleAppStoreSpec = createSpec(
    [{ name: 'term', type: 'string', required: true, description: 'Search term' }],
    'apple_app_store',
  );
  assert.deepEqual(buildSampleLiveQuery(appleAppStoreSpec), {
    engine: 'apple_app_store',
    term: 'coffee',
  });

  const googleLensSpec = createSpec(
    [{ name: 'url', type: 'string', required: true, description: 'Image URL' }],
    'google_lens',
  );
  assert.deepEqual(buildSampleLiveQuery(googleLensSpec), {
    engine: 'google_lens',
    url: 'https://www.google.com/images/branding/googlelogo/2x/googlelogo_color_272x92dp.png',
  });
});

test('runLiveApiSmokeTest skips cleanly when SEARCH_API_KEY is missing or deterministic sample is unavailable', async () => {
  const spec = createSpec([{ name: 'q', type: 'string', required: true, description: 'Query' }]);
  let fetchCalled = false;
  const mockFetch: typeof fetch = async () => {
    fetchCalled = true;
    return new Response('{}', { status: 200 });
  };

  const noKeyResult = await runLiveApiSmokeTest({
    spec,
    searchApiKey: '   ',
    fetchImpl: mockFetch,
  });
  assert.equal(fetchCalled, false);
  assert.equal(noKeyResult.skipped, true);
  assert.equal(noKeyResult.gate.name, 'live-api-smoke');
  assert.equal(noKeyResult.gate.passed, true);
  assert.match(noKeyResult.gate.output, /SEARCH_API_KEY not set/);

  const opaqueIdSpec = createSpec(
    [{ name: 'data_id', type: 'string', required: true, description: 'Data ID' }],
    'google_maps_reviews',
  );
  const noSampleResult = await runLiveApiSmokeTest({
    spec: opaqueIdSpec,
    searchApiKey: 'secret-search-key',
    fetchImpl: mockFetch,
  });
  assert.equal(fetchCalled, false);
  assert.equal(noSampleResult.skipped, true);
  assert.equal(noSampleResult.gate.passed, true);
  assert.match(noSampleResult.gate.output, /data_id/);
  assert.equal(noSampleResult.gate.output.includes('secret-search-key'), false);
});

test('runLiveApiSmokeTest succeeds on HTTP 200 + Success using Authorization Bearer header without leaking key', async () => {
  const secretKey = 'super-secret-searchapi-key-123';
  const spec = createSpec([{ name: 'q', type: 'string', required: true, description: 'Query' }], 'google_finance');
  let capturedUrl = '';
  let capturedMethod = '';
  let capturedAuthHeader = '';

  const mockFetch: typeof fetch = async (input, init) => {
    capturedUrl = String(input);
    capturedMethod = init?.method ?? '';
    const headers = new Headers(init?.headers);
    capturedAuthHeader = headers.get('Authorization') ?? '';
    return new Response(
      JSON.stringify({
        search_metadata: {
          id: 'search_abc123',
          status: 'Success',
          total_time_taken: 0.84,
        },
        search_parameters: {
          engine: 'google_finance',
          q: 'coffee',
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const result = await runLiveApiSmokeTest({
    spec,
    searchApiKey: secretKey,
    fetchImpl: mockFetch,
  });

  assert.equal(capturedMethod, 'GET');
  assert.equal(capturedAuthHeader, `Bearer ${secretKey}`);
  assert.equal(capturedUrl.startsWith('https://www.searchapi.io/api/v1/search?'), true);
  assert.equal(capturedUrl.includes('api_key='), false);
  assert.equal(capturedUrl.includes(secretKey), false);

  assert.equal(result.skipped, undefined);
  assert.equal(result.gate.name, 'live-api-smoke');
  assert.equal(result.gate.passed, true);
  assert.equal(result.gate.output.includes(secretKey), false);
  assert.deepEqual(result.evidence, {
    engine: 'google_finance',
    httpStatus: 200,
    searchId: 'search_abc123',
    searchStatus: 'Success',
    totalTimeTaken: 0.84,
    sentParams: { engine: 'google_finance', q: 'coffee' },
    echoedParams: { engine: 'google_finance', q: 'coffee' },
    staleSpecWarnings: [],
  });
});

test('runLiveApiSmokeTest fails with Stale OpenAPI YAML prefix on HTTP 400/422 and never leaks key', async () => {
  const secretKey = 'secret-key-400';
  const spec = createSpec([{ name: 'query', type: 'string', required: true, description: 'Query' }], 'google_jobs');

  const mockFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        error: `Unknown parameter query for engine google_jobs (debug ${secretKey})`,
      }),
      { status: 400 },
    );

  const result = await runLiveApiSmokeTest({
    spec,
    searchApiKey: secretKey,
    fetchImpl: mockFetch,
  });

  assert.equal(result.gate.name, 'live-api-smoke');
  assert.equal(result.gate.passed, false);
  assert.equal(result.gate.output.startsWith('Stale OpenAPI YAML or rejected parameter:'), true);
  assert.match(result.gate.output, /Unknown parameter query/);
  assert.equal(result.gate.output.includes(secretKey), false);
  assert.equal(JSON.stringify(result.evidence).includes(secretKey), false);
});

test('runLiveApiSmokeTest flags staleSpecWarnings when sent param is not echoed in search_parameters', async () => {
  const spec = createSpec(
    [
      { name: 'q', type: 'string', required: true, description: 'Query' },
      { name: 'location', type: 'string', required: true, description: 'Location' },
    ],
    'google_news',
  );

  const mockFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        search_metadata: {
          id: 'search_warn_1',
          status: 'Success',
          total_time_taken: 1.12,
        },
        search_parameters: {
          engine: 'google_news',
          q: 'coffee',
        },
      }),
      { status: 200 },
    );

  const result = await runLiveApiSmokeTest({
    spec,
    searchApiKey: 'valid-key',
    fetchImpl: mockFetch,
  });

  assert.equal(result.gate.passed, true);
  assert.equal(result.evidence?.staleSpecWarnings.length, 1);
  assert.match(result.evidence?.staleSpecWarnings[0] ?? '', /location/);
  assert.match(result.gate.output, /warnings=/);
});

test('runLiveApiSmokeTest fails when HTTP 200 has non-Success search_metadata.status', async () => {
  const spec = createSpec([{ name: 'q', type: 'string', required: true, description: 'Query' }], 'google');

  const mockFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        search_metadata: {
          id: 'search_err_1',
          status: 'Error',
        },
        error: 'Search execution failed upstream.',
      }),
      { status: 200 },
    );

  const result = await runLiveApiSmokeTest({
    spec,
    searchApiKey: 'valid-key',
    fetchImpl: mockFetch,
  });

  assert.equal(result.gate.passed, false);
  assert.match(result.gate.output, /search_metadata\.status="Error"/);
});
