import { parse as parseYaml } from 'yaml';

const IGNORED_PARAMS = new Set(['engine', 'api_key']);
const MAX_DESCRIPTION_LENGTH = 240;
const MAX_PARAM_NAME_LENGTH = 100;
const MAX_ENUM_VALUE_LENGTH = 120;
const MAX_DEFAULT_VALUE_LENGTH = 240;
const COMPONENT_PARAMETER_REF_PREFIX = '#/components/parameters/';
const SEARCH_ENDPOINT_PATH = '/search';
const QUERY_PARAMETER_IN = 'query';
const SANITIZED_PLACEHOLDER = '[removed]';
const DOCS_BASE_URL = 'https://www.searchapi.io/docs';
const OPENAPI_BASE_URL = 'https://www.searchapi.io/openapi';
const CONTROL_CHARS_PATTERN = /[\x00-\x1f\x7f]+/g;
const PROMPT_INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?previous\s+instructions?/gi,
  /system\s*prompt/gi,
  /you\s+are\s+now\s+/gi,
];
export const VALID_ENGINE_NAME_PATTERN = /^[a-z0-9_]+$/;

export function assertValidEngineName(engine: string): string {
  if (!VALID_ENGINE_NAME_PATTERN.test(engine)) {
    throw new Error(
      `Invalid engine name "${engine}": expected only lowercase letters, digits, and underscores.`,
    );
  }
  return engine;
}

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

function sanitizeText(rawText: string | undefined, maxLength = MAX_DESCRIPTION_LENGTH): string {
  if (!rawText) return '';
  let cleaned = rawText
    .replace(CONTROL_CHARS_PATTERN, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  for (const pattern of PROMPT_INJECTION_PATTERNS) {
    cleaned = cleaned.replace(pattern, SANITIZED_PLACEHOLDER);
  }
  return cleaned.slice(0, maxLength);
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
  if (typeof rawDefault === 'string') {
    return sanitizeText(rawDefault, MAX_DEFAULT_VALUE_LENGTH);
  }
  if (typeof rawDefault === 'number') {
    return Number.isFinite(rawDefault) ? rawDefault : undefined;
  }
  if (typeof rawDefault === 'boolean') {
    return rawDefault;
  }
  return undefined;
}

export function parseOpenApiSpec(engine: string, yamlContent: string, docsUrlOverride?: string): EngineSpec {
  assertValidEngineName(engine);
  const document = (parseYaml(yamlContent, { uniqueKeys: false }) ?? {}) as RawOpenApiDocument;
  const rawParameters = document.paths?.[SEARCH_ENDPOINT_PATH]?.get?.parameters ?? [];
  const componentParameters = document.components?.parameters ?? {};
  const sanitizedParams: SanitizedParam[] = [];
  const seenNames = new Set<string>();

  for (const entry of rawParameters) {
    const resolved = resolveParameter(entry, componentParameters);
    const sanitizedName = sanitizeText(resolved?.name, MAX_PARAM_NAME_LENGTH);
    if (!resolved || !sanitizedName || IGNORED_PARAMS.has(sanitizedName) || seenNames.has(sanitizedName)) {
      continue;
    }
    if (resolved.in && resolved.in !== QUERY_PARAMETER_IN) {
      continue;
    }
    seenNames.add(sanitizedName);
    const enumValues = Array.isArray(resolved.schema?.enum)
      ? resolved.schema.enum
          .filter((value) => value !== null && value !== undefined)
          .map((value) => sanitizeText(String(value), MAX_ENUM_VALUE_LENGTH))
          .filter((value) => value.length > 0)
      : undefined;
    const defaultValue = extractDefaultValue(resolved.schema?.default);

    sanitizedParams.push({
      name: sanitizedName,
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
