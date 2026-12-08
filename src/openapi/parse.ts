import { parse as parseYaml } from 'yaml';

const IGNORED_PARAMS = new Set(['engine', 'api_key']);
const MAX_DESCRIPTION_LENGTH = 240;
const COMPONENT_PARAMETER_REF_PREFIX = '#/components/parameters/';
const SEARCH_ENDPOINT_PATH = '/search';
const QUERY_PARAMETER_IN = 'query';
const SANITIZED_PLACEHOLDER = '[removed]';
const DOCS_BASE_URL = 'https://www.searchapi.io/docs';
const OPENAPI_BASE_URL = 'https://www.searchapi.io/openapi';
const PROMPT_INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?previous\s+instructions?/gi,
  /system\s*prompt/gi,
  /you\s+are\s+now\s+/gi,
];

export interface SanitizedParam {
  name: string;
  type: 'string' | 'number' | 'integer' | 'boolean' | 'array';
  required: boolean;
  description: string;
  enumValues?: string[];
  defaultValue?: string | number | boolean;
}

export interface EngineSpec {
  engine: string;
  title: string;
  docsUrl: string;
  openApiUrl: string;
  params: SanitizedParam[];
}

interface RawSchema {
  type?: string;
  enum?: unknown[];
  default?: unknown;
}

interface RawParameter {
  $ref?: string;
  name?: string;
  in?: string;
  required?: boolean;
  description?: string;
  schema?: RawSchema;
}

interface RawOpenApiDocument {
  info?: { title?: string };
  paths?: Record<string, { get?: { parameters?: RawParameter[] } }>;
  components?: { parameters?: Record<string, RawParameter> };
}

function sanitizeText(rawText: string | undefined): string {
  if (!rawText) return '';
  let cleaned = rawText.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  for (const pattern of PROMPT_INJECTION_PATTERNS) {
    cleaned = cleaned.replace(pattern, SANITIZED_PLACEHOLDER);
  }
  return cleaned.slice(0, MAX_DESCRIPTION_LENGTH);
}

function normalizeParamType(rawType: string | undefined): SanitizedParam['type'] {
  if (rawType === 'number' || rawType === 'integer' || rawType === 'boolean' || rawType === 'array') {
    return rawType;
  }
  return 'string';
}

function resolveParameter(
  parameter: RawParameter,
  componentParameters: Record<string, RawParameter>,
): RawParameter | undefined {
  if (parameter.$ref) {
    if (!parameter.$ref.startsWith(COMPONENT_PARAMETER_REF_PREFIX)) return undefined;
    return componentParameters[parameter.$ref.slice(COMPONENT_PARAMETER_REF_PREFIX.length)];
  }
  return parameter;
}

function extractDefaultValue(rawDefault: unknown): string | number | boolean | undefined {
  if (typeof rawDefault === 'string' || typeof rawDefault === 'number' || typeof rawDefault === 'boolean') {
    return rawDefault;
  }
  return undefined;
}

export function parseOpenApiSpec(engine: string, yamlContent: string, docsUrlOverride?: string): EngineSpec {
  const document = (parseYaml(yamlContent) ?? {}) as RawOpenApiDocument;
  const rawParameters = document.paths?.[SEARCH_ENDPOINT_PATH]?.get?.parameters ?? [];
  const componentParameters = document.components?.parameters ?? {};
  const sanitizedParams: SanitizedParam[] = [];
  const seenNames = new Set<string>();

  for (const entry of rawParameters) {
    const resolved = resolveParameter(entry, componentParameters);
    if (!resolved?.name || IGNORED_PARAMS.has(resolved.name) || seenNames.has(resolved.name)) {
      continue;
    }
    if (resolved.in && resolved.in !== QUERY_PARAMETER_IN) {
      continue;
    }
    seenNames.add(resolved.name);
    const enumValues = Array.isArray(resolved.schema?.enum)
      ? resolved.schema.enum.map((value) => String(value))
      : undefined;
    const defaultValue = extractDefaultValue(resolved.schema?.default);

    sanitizedParams.push({
      name: resolved.name,
      type: normalizeParamType(resolved.schema?.type),
      required: Boolean(resolved.required),
      description: sanitizeText(resolved.description),
      ...(enumValues && enumValues.length > 0 ? { enumValues } : {}),
      ...(defaultValue !== undefined ? { defaultValue } : {}),
    });
  }

  return {
    engine,
    title: sanitizeText(document.info?.title) || engine,
    docsUrl: docsUrlOverride ?? `${DOCS_BASE_URL}/${engine.replace(/_/g, '-')}`,
    openApiUrl: `${OPENAPI_BASE_URL}/${engine}.yaml`,
    params: sanitizedParams,
  };
}

export function extractOpenApiSlugsFromHtml(html: string): string[] {
  const slugPattern = /href="\/docs\/([a-z0-9_-]+)"/g;
  const uniqueSlugs = new Set<string>();
  let match: RegExpExecArray | null = slugPattern.exec(html);
  while (match !== null) {
    const slug = match[1];
    if (slug) {
      uniqueSlugs.add(slug);
    }
    match = slugPattern.exec(html);
  }
  return [...uniqueSlugs].sort();
}
