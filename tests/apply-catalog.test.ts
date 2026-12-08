import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { patchCatalogFiles } from '../src/runner/apply.js';
import { ENGINE_SYNC_PATCH_SCHEMA, normalizeGeneratedPayload } from '../src/llm/schema.js';

function createCatalogRepo(): string {
  const repoDir = mkdtempSync(join(tmpdir(), 'apply-catalog-'));
  mkdirSync(join(repoDir, 'nodes', 'SearchApi', 'engines'), { recursive: true });
  mkdirSync(join(repoDir, 'nodes', 'SearchApi', 'shared'), { recursive: true });

  writeFileSync(
    join(repoDir, 'nodes', 'SearchApi', 'engines', 'index.ts'),
    "export { google } from './google';\nexport { bing } from './bing';\n",
  );
  writeFileSync(
    join(repoDir, 'nodes', 'SearchApi', 'shared', 'groups.ts'),
    `export interface EngineGroup {
\tname: string;
\tvalue: string;
\tengines: string[];
}

export const ENGINE_GROUPS: EngineGroup[] = [
\t{
\t\tname: 'Google',
\t\tvalue: 'googleSearch',
\t\tengines: ['google', 'google_news'],
\t},
\t{ name: 'Bing', value: 'bingSearch', engines: ['bing'] },
];

export const SEARCH_ALIASES = [
\t'Google Search',
\t'Bing',
];
`,
  );
  writeFileSync(
    join(repoDir, 'nodes', 'SearchApi', 'shared', 'actions.ts'),
    `export interface EngineAction {
\taction: string;
\tdescription: string;
}

export const ENGINE_ACTIONS: Record<string, EngineAction> = {
\tgoogle: { action: 'Search Google', description: 'Get Google web results' },
\tbing: { action: 'Search Bing', description: 'Get Bing web results' },
};
`,
  );
  return repoDir;
}

function assertValidTypeScript(sourceText: string, fileName: string): void {
  const result = ts.transpileModule(sourceText, {
    fileName,
    reportDiagnostics: true,
  });
  assert.equal(result.diagnostics?.length ?? 0, 0);
}

test('patchCatalogFiles adds engine to an existing group and is idempotent across repeated runs', () => {
  const repoDir = createCatalogRepo();
  try {
    const firstModified = patchCatalogFiles(repoDir, 'google_finance', {
      groupValue: 'googleSearch',
      groupName: 'Google',
      action: 'Search Google Finance',
      description: 'Get stock quotes and market data from Google Finance',
    });

    assert.deepEqual(firstModified, [
      'nodes/SearchApi/engines/index.ts',
      'nodes/SearchApi/shared/groups.ts',
      'nodes/SearchApi/shared/actions.ts',
    ]);

    const indexContent = readFileSync(join(repoDir, 'nodes', 'SearchApi', 'engines', 'index.ts'), 'utf8');
    const groupsContent = readFileSync(join(repoDir, 'nodes', 'SearchApi', 'shared', 'groups.ts'), 'utf8');
    const actionsContent = readFileSync(join(repoDir, 'nodes', 'SearchApi', 'shared', 'actions.ts'), 'utf8');

    assert.ok(indexContent.includes("export { google_finance } from './google_finance';"));
    assert.ok(groupsContent.includes("engines: ['google', 'google_news', 'google_finance']"));
    assert.ok(groupsContent.includes("export const SEARCH_ALIASES = [\n\t'Google Search',\n\t'Bing',\n];"));
    assert.ok(
      actionsContent.includes(
        '\tgoogle_finance: { action: "Search Google Finance", description: "Get stock quotes and market data from Google Finance" },',
      ),
    );
    assertValidTypeScript(indexContent, 'index.ts');
    assertValidTypeScript(groupsContent, 'groups.ts');
    assertValidTypeScript(actionsContent, 'actions.ts');

    const secondModified = patchCatalogFiles(repoDir, 'google_finance', {
      groupValue: 'googleSearch',
      groupName: 'Google',
      action: 'Search Google Finance',
      description: 'Get stock quotes and market data from Google Finance',
    });

    assert.deepEqual(secondModified, []);
    assert.equal(
      readFileSync(join(repoDir, 'nodes', 'SearchApi', 'engines', 'index.ts'), 'utf8'),
      indexContent,
    );
    assert.equal(
      readFileSync(join(repoDir, 'nodes', 'SearchApi', 'shared', 'groups.ts'), 'utf8'),
      groupsContent,
    );
    assert.equal(
      readFileSync(join(repoDir, 'nodes', 'SearchApi', 'shared', 'actions.ts'), 'utf8'),
      actionsContent,
    );
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('patchCatalogFiles creates a new group in ENGINE_GROUPS without touching SEARCH_ALIASES and stays idempotent', () => {
  const repoDir = createCatalogRepo();
  try {
    const firstModified = patchCatalogFiles(repoDir, 'amazon_search', {
      groupValue: 'amazon',
      groupName: 'Amazon',
      action: 'Search Amazon',
      description: 'Get Amazon product listings for a query',
    });

    assert.deepEqual(firstModified, [
      'nodes/SearchApi/engines/index.ts',
      'nodes/SearchApi/shared/groups.ts',
      'nodes/SearchApi/shared/actions.ts',
    ]);

    const groupsContent = readFileSync(join(repoDir, 'nodes', 'SearchApi', 'shared', 'groups.ts'), 'utf8');
    assert.ok(
      groupsContent.includes(
        "\t{ name: 'Amazon', value: 'amazon', engines: ['amazon_search'] },\n];",
      ),
    );
    assert.ok(!groupsContent.includes("amazon_search',\n];\n\nexport const SEARCH_ALIASES"));
    assertValidTypeScript(groupsContent, 'groups.ts');

    const secondModified = patchCatalogFiles(repoDir, 'amazon_search', {
      groupValue: 'amazon',
      groupName: 'Amazon',
      action: 'Search Amazon',
      description: 'Get Amazon product listings for a query',
    });
    assert.deepEqual(secondModified, []);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('patchCatalogFiles skips already-registered files and validates engine names', () => {
  const repoDir = createCatalogRepo();
  try {
    writeFileSync(
      join(repoDir, 'nodes', 'SearchApi', 'engines', 'index.ts'),
      "export { google } from './google';\nexport { bing_news } from './bing_news';\n",
    );

    const modified = patchCatalogFiles(repoDir, 'bing_news', {
      groupValue: 'bingSearch',
      groupName: 'Bing',
      action: 'Search Bing News',
      description: 'Get Bing news results',
    });

    assert.deepEqual(modified, [
      'nodes/SearchApi/shared/groups.ts',
      'nodes/SearchApi/shared/actions.ts',
    ]);

    assert.throws(
      () =>
        patchCatalogFiles(repoDir, '../evil', {
          groupValue: 'googleSearch',
          groupName: 'Google',
          action: 'x',
          description: 'y',
        }),
      /Invalid engine name/,
    );
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('ENGINE_SYNC_PATCH_SCHEMA and normalizeGeneratedPayload support strict compact and legacy payloads', () => {
  assert.equal(ENGINE_SYNC_PATCH_SCHEMA.additionalProperties, false);
  assert.deepEqual(ENGINE_SYNC_PATCH_SCHEMA.required, [
    'summary',
    'riskFlags',
    'catalog',
    'engineFile',
    'testFile',
  ]);

  const compactWithCatalog = normalizeGeneratedPayload(
    {
      summary: 'Add google_finance',
      riskFlags: ['enum'],
      catalog: {
        groupValue: 'googleSearch',
        groupName: 'Google',
        action: 'Search Google Finance',
        description: 'Get Google Finance results',
      },
      engineFile: 'export const google_finance = [];',
      testFile: 'import test from "node:test";',
    },
    'google_finance',
  );

  assert.equal(compactWithCatalog.summary, 'Add google_finance');
  assert.deepEqual(compactWithCatalog.riskFlags, ['enum']);
  assert.equal(compactWithCatalog.catalog?.groupValue, 'googleSearch');
  assert.deepEqual(compactWithCatalog.files, [
    { path: 'nodes/SearchApi/engines/google_finance.ts', content: 'export const google_finance = [];' },
    { path: 'test/google_finance.test.mjs', content: 'import test from "node:test";' },
  ]);

  const compactNullCatalog = normalizeGeneratedPayload(
    {
      summary: 'Update google_jobs',
      riskFlags: [],
      catalog: null,
      engineFile: 'export const google_jobs = [];',
      testFile: '',
    },
    'google_jobs',
  );
  assert.equal(compactNullCatalog.catalog, null);
  assert.deepEqual(compactNullCatalog.files, [
    { path: 'nodes/SearchApi/engines/google_jobs.ts', content: 'export const google_jobs = [];' },
  ]);
});
