import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertValidEngineName, EngineSpec, extractOpenApiSlugsFromHtml, parseOpenApiSpec } from './parse.js';

const DOCS_BASE_URL = 'https://www.searchapi.io/docs';
const DOCS_INDEX_URL = `${DOCS_BASE_URL}/google`;
const OPENAPI_BASE_URL = 'https://www.searchapi.io/openapi';
const OPENAPI_SUBDIR = 'openapi';
const OPENAPI_HEADER_MARKER = 'openapi:';
const YAML_EXTENSION = '.yaml';
const HTTP_STATUS_NOT_MODIFIED = 304;
const HEADER_IF_NONE_MATCH = 'If-None-Match';
const HEADER_ETAG = 'etag';
const HTTP_METHOD_HEAD = 'HEAD';
const UTF8_ENCODING = 'utf8';
const DEFAULT_DELAY_MS = 120;
const NON_ENGINE_SLUGS = new Set(['account-api', 'locations-api', 'parameters', 'errors', 'authentication']);

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

function slugToCandidateEngine(slug: string): string {
  return slug.replace(/-api$/, '').replace(/-/g, '_');
}

async function discoverCandidateEngines(
  fetchFn: typeof fetch,
): Promise<{ candidateEngines: string[]; slugByEngine: Map<string, string> }> {
  const docsResponse = await fetchFn(DOCS_INDEX_URL);
  if (!docsResponse.ok) {
    throw new Error(`Failed to fetch SearchApi docs index: HTTP ${docsResponse.status}`);
  }
  const docsHtml = await docsResponse.text();
  const slugs = extractOpenApiSlugsFromHtml(docsHtml).filter((slug) => !NON_ENGINE_SLUGS.has(slug));
  const slugByEngine = new Map<string, string>();
  for (const slug of slugs) {
    const engine = slugToCandidateEngine(slug);
    if (!slugByEngine.has(engine)) {
      slugByEngine.set(engine, slug);
    }
  }
  return {
    candidateEngines: [...slugByEngine.keys()].sort(),
    slugByEngine,
  };
}

async function resolveDocsUrl(
  engine: string,
  slugByEngine: Map<string, string>,
  fetchFn: typeof fetch,
): Promise<string> {
  const discoveredSlug = slugByEngine.get(engine);
  if (discoveredSlug) {
    return `${DOCS_BASE_URL}/${discoveredSlug}`;
  }
  const hyphenatedSlug = engine.replace(/_/g, '-');
  const primaryDocsUrl = `${DOCS_BASE_URL}/${hyphenatedSlug}`;
  const probe = await fetchFn(primaryDocsUrl, { method: HTTP_METHOD_HEAD });
  if (probe.ok) {
    return primaryDocsUrl;
  }
  return `${DOCS_BASE_URL}/${hyphenatedSlug}-api`;
}

function readOfflineOpenApiSpecs(options: {
  openApiDir: string;
  engines?: string[];
}): EngineSpec[] {
  const { openApiDir, engines } = options;
  if (engines && engines.length > 0) {
    const specs: EngineSpec[] = [];
    for (const engine of engines) {
      assertValidEngineName(engine);
      const yamlPath = join(openApiDir, `${engine}${YAML_EXTENSION}`);
      if (!existsSync(yamlPath)) {
        throw new Error(
          `Offline cache miss for engine "${engine}": expected OpenAPI spec at ${yamlPath}.`,
        );
      }
      const yamlContent = readFileSync(yamlPath, UTF8_ENCODING);
      if (!yamlContent.includes(OPENAPI_HEADER_MARKER)) {
        throw new Error(
          `Offline cache invalid for engine "${engine}": ${yamlPath} is missing "${OPENAPI_HEADER_MARKER}".`,
        );
      }
      specs.push(parseOpenApiSpec(engine, yamlContent));
    }
    return specs;
  }

  if (!existsSync(openApiDir)) {
    return [];
  }

  const yamlFiles = readdirSync(openApiDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(YAML_EXTENSION))
    .map((entry) => entry.name)
    .sort();

  const specs: EngineSpec[] = [];
  for (const fileName of yamlFiles) {
    const engine = fileName.slice(0, -YAML_EXTENSION.length);
    assertValidEngineName(engine);
    const yamlContent = readFileSync(join(openApiDir, fileName), UTF8_ENCODING);
    if (yamlContent.includes(OPENAPI_HEADER_MARKER)) {
      specs.push(parseOpenApiSpec(engine, yamlContent));
    }
  }
  return specs;
}

export async function fetchOpenApiSpecs(options: {
  cacheDir: string;
  engines?: string[];
  fetchImpl?: typeof fetch;
  delayMs?: number;
  offline?: boolean;
}): Promise<{ specs: EngineSpec[]; openApiDir: string }> {
  const openApiDir = join(options.cacheDir, OPENAPI_SUBDIR);
  if (options.offline === true) {
    return {
      specs: readOfflineOpenApiSpecs({ openApiDir, engines: options.engines }),
      openApiDir,
    };
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const delayMs = options.delayMs ?? DEFAULT_DELAY_MS;
  mkdirSync(openApiDir, { recursive: true });

  let candidateEngines = options.engines;
  let slugByEngine = new Map<string, string>();
  if (!candidateEngines || candidateEngines.length === 0) {
    const discovered = await discoverCandidateEngines(fetchFn);
    candidateEngines = discovered.candidateEngines;
    slugByEngine = discovered.slugByEngine;
  }

  const specs: EngineSpec[] = [];
  for (const engine of candidateEngines) {
    assertValidEngineName(engine);
    const yamlPath = join(openApiDir, `${engine}.yaml`);
    const etagPath = join(openApiDir, `${engine}.etag`);
    const headers: Record<string, string> = {};
    if (existsSync(etagPath) && existsSync(yamlPath)) {
      headers[HEADER_IF_NONE_MATCH] = readFileSync(etagPath, UTF8_ENCODING).trim();
    }

    const response = await fetchFn(`${OPENAPI_BASE_URL}/${engine}.yaml`, { headers });
    let yamlContent: string | undefined;

    if (response.status === HTTP_STATUS_NOT_MODIFIED && existsSync(yamlPath)) {
      yamlContent = readFileSync(yamlPath, UTF8_ENCODING);
    } else if (response.ok) {
      yamlContent = await response.text();
      writeFileSync(yamlPath, yamlContent, UTF8_ENCODING);
      const etag = response.headers.get(HEADER_ETAG);
      if (etag) {
        writeFileSync(etagPath, etag, UTF8_ENCODING);
      }
    }

    if (yamlContent && yamlContent.includes(OPENAPI_HEADER_MARKER)) {
      const docsUrl = await resolveDocsUrl(engine, slugByEngine, fetchFn);
      specs.push(parseOpenApiSpec(engine, yamlContent, docsUrl));
    }

    if (delayMs > 0) {
      await sleep(delayMs);
    }
  }

  return { specs, openApiDir };
}
