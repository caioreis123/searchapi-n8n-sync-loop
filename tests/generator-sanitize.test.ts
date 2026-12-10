import { test } from 'node:test';
import assert from 'node:assert/strict';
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
  titleCase,
} from '../src/generator/sanitize.js';

test('titleCase ports title-case@3.0.3 small words and manual case preservation', () => {
  assert.equal(titleCase('number of results'), 'Number of Results');
  assert.equal(titleCase('search in the dark'), 'Search in the Dark');
  assert.equal(titleCase('YouTube video URL'), 'YouTube Video URL');
  assert.equal(titleCase('iOS app store'), 'iOS App Store');
  assert.equal(titleCase('the end of'), 'The End Of');
});

test('sanitizeDisplayName trims, collapses spaces, fixes ID/IDs, and respects allowed lowercase', () => {
  assert.equal(sanitizeDisplayName('  user   id  '), 'User ID');
  assert.equal(sanitizeDisplayName('category ids'), 'Category IDs');
  assert.equal(sanitizeDisplayName('google.com'), 'google.com');
  assert.equal(sanitizeDisplayName('kebab-case'), 'kebab-case');
  assert.equal(sanitizeDisplayName('v1.2'), 'v1.2');
  assert.equal(sanitizeDisplayName('png'), 'png');
});

test('sanitizeOptionName strips stars and emojis', () => {
  assert.equal(sanitizeOptionName('*'), '[All]');
  assert.equal(sanitizeOptionName('f*'), 'F');
  assert.equal(sanitizeOptionName('🔥 Hot Deals 🇺🇸'), 'Hot Deals');
  assert.equal(sanitizeOptionName('  best * match  '), 'Best Match');
});

test('sanitizeDescription handles booleans, period rules, casing, tags, and weak/identical omission', () => {
  assert.equal(
    sanitizeDescription('include expired listings.', {
      type: 'boolean',
      name: 'include_expired',
      displayName: 'Include Expired',
    }),
    'Whether to include expired listings',
  );
  assert.equal(
    sanitizeDescription('the search includes local packs.', {
      type: 'boolean',
      name: 'local_pack',
      displayName: 'Local Pack',
    }),
    'Whether the search includes local packs',
  );
  assert.equal(
    sanitizeDescription('Whether to enable cache.', {
      type: 'boolean',
      name: 'use_cache',
      displayName: 'Use Cache',
    }),
    'Whether to enable cache',
  );

  assert.equal(
    sanitizeDescription('Filter by e.g. city.', {
      type: 'string',
      name: 'city',
      displayName: 'City',
    }),
    'Filter by e.g. city',
  );
  assert.equal(
    sanitizeDescription('First sentence. Second sentence', {
      type: 'string',
      name: 'q',
      displayName: 'Query',
    }),
    'First sentence. Second sentence.',
  );
  assert.equal(
    sanitizeDescription('First sentence. See <code>foo</code>', {
      type: 'string',
      name: 'q',
      displayName: 'Query',
    }),
    'First sentence. See <code>foo</code>',
  );

  assert.equal(
    sanitizeDescription('  comma separated `id`, `ids`, `json`, `url`, `urls`<br/>use <token> and <a href="docs.example.com">docs</a>  ', {
      type: 'string',
      name: 'fields',
      displayName: 'Fields',
    }),
    'Comma-separated ID, IDs, JSON, URL, URLs use &lt;token&gt; and <a href="https://docs.example.com">docs</a>',
  );

  assert.equal(
    sanitizeDescription('Action to perform', {
      type: 'string',
      name: 'action',
      displayName: 'Action',
    }),
    undefined,
  );
  assert.equal(
    sanitizeDescription('The Search Query.', {
      type: 'string',
      name: 'q',
      displayName: 'Search Query',
    }),
    undefined,
  );
  assert.equal(
    sanitizeDescription('   ', {
      type: 'string',
      name: 'q',
      displayName: 'Query',
    }),
    undefined,
  );
});

test('sanitizeDescription and sanitizePlaceholder enforce special n8n parameter rules', () => {
  assert.equal(
    sanitizeDescription('Custom limit description', {
      type: 'number',
      name: 'limit',
      displayName: 'Limit',
    }),
    'Max number of results to return',
  );
  assert.equal(
    sanitizeDescription('Custom simplify description', {
      type: 'boolean',
      name: 'simple',
      displayName: 'Simplify',
    }),
    'Whether to return a simplified version of the response instead of the raw data',
  );
  assert.equal(
    sanitizeDescription('Custom return all', {
      type: 'boolean',
      name: 'returnAll',
      displayName: 'Return All',
    }),
    'Whether to return all results or only up to a given limit',
  );
  assert.equal(
    sanitizeDescription('Custom ssl', {
      type: 'boolean',
      name: 'allowUnauthorizedCerts',
      displayName: 'Ignore SSL Issues',
    }),
    'Whether to connect even if SSL certificate validation is not possible',
  );

  assert.equal(sanitizePlaceholder(null, { type: 'string', name: 'email' }), 'name@email.com');
  assert.equal(sanitizePlaceholder('user id', { type: 'string', name: 'user_id' }), 'user ID');
  assert.equal(sanitizePlaceholder('<placeholder>', { type: 'string', name: 'q' }), undefined);
  assert.equal(sanitizePlaceholder('{{value}}', { type: 'string', name: 'q' }), undefined);
  assert.equal(sanitizePlaceholder('TODO fill me', { type: 'string', name: 'q' }), undefined);
});

test('isSensitiveParamName detects sensitive parameters and ignores false positives', () => {
  assert.equal(isSensitiveParamName('next_page_token'), true);
  assert.equal(isSensitiveParamName('clientSecret'), true);
  assert.equal(isSensitiveParamName('apiKey'), true);
  assert.equal(isSensitiveParamName('userPassword'), true);
  assert.equal(isSensitiveParamName('maxTokens'), false);
  assert.equal(isSensitiveParamName('password_needs_reset'), false);
  assert.equal(isSensitiveParamName('q'), false);
});

test('optionComparator and optionComparatorForCollection sort alphabetically and versions descending', () => {
  const options = [{ name: 'Beta' }, { name: 'Alpha' }];
  options.sort(optionComparator);
  assert.deepEqual(options.map((item) => item.name), ['Alpha', 'Beta']);

  const versions = [{ name: 'v1.2' }, { name: 'v1.5' }, { name: 'v2.0' }];
  versions.sort(optionComparator);
  assert.deepEqual(versions.map((item) => item.name), ['v2.0', 'v1.5', 'v1.2']);

  const collectionItems = [{ displayName: 'Sort By' }, { displayName: 'Country' }];
  collectionItems.sort(optionComparatorForCollection);
  assert.deepEqual(
    collectionItems.map((item) => item.displayName),
    ['Country', 'Sort By'],
  );
});

test('formatSingleQuoted, autoLabelEnumValue, and normalizeBucketName handle escaping and normalization', () => {
  assert.equal(formatSingleQuoted("it's \\ line\nbreak"), "'it\\'s \\\\ line\\nbreak'");

  assert.equal(autoLabelEnumValue(''), 'Any');
  assert.equal(autoLabelEnumValue('*'), '[All]');
  assert.equal(autoLabelEnumValue('yandex.com.tr'), 'yandex.com.tr');
  assert.equal(autoLabelEnumValue('tripadvisor.co.id'), 'tripadvisor.co.ID');
  assert.equal(autoLabelEnumValue('id.search.yahoo.com'), 'ID.search.yahoo.com');
  assert.equal(autoLabelEnumValue('last_3_days'), 'Last 3 Days');
  assert.equal(autoLabelEnumValue('user_id'), 'User ID');
  assert.equal(autoLabelEnumValue('f*'), 'F');

  assert.equal(normalizeBucketName('top_level'), 'top_level');
  assert.equal(normalizeBucketName('Top Level'), 'top_level');
  assert.equal(normalizeBucketName('Geographic Location'), 'geographic_location');
  assert.equal(normalizeBucketName('update_options'), 'additional_filters');
});
