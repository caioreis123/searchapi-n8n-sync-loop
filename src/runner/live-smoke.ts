import type { EngineSpec, SanitizedParam } from '../openapi/parse.js';
import type { GateResult } from './verify.js';

export const GATE_LIVE_API_SMOKE = 'live-api-smoke';

const SEARCH_API_ENDPOINT = 'https://www.searchapi.io/api/v1/search';
const HTTP_METHOD_GET = 'GET';
const HEADER_AUTHORIZATION = 'Authorization';
const HEADER_ACCEPT = 'Accept';
const BEARER_PREFIX = 'Bearer ';
const APPLICATION_JSON = 'application/json';
const REQUEST_TIMEOUT_MS = 30_000;
const HTTP_STATUS_BAD_REQUEST = 400;
const HTTP_STATUS_UNPROCESSABLE_ENTITY = 422;
const SUCCESS_SEARCH_STATUS = 'Success';
const PARAM_ENGINE = 'engine';
const PARAM_API_KEY = 'api_key';
const PARAM_URL = 'url';
const REDACTED_SECRET = '[REDACTED]';
const SKIPPED_NO_API_KEY_MESSAGE = 'Skipped (SEARCH_API_KEY not set).';
const STALE_YAML_ERROR_PREFIX = 'Stale OpenAPI YAML or rejected parameter:';
const MISSING_STATUS_LABEL = 'missing';
const UNKNOWN_VALUE_LABEL = 'unknown';
const IMAGE_URL_FALLBACK =
  'https://www.google.com/images/branding/googlelogo/2x/googlelogo_color_272x92dp.png';
const OPTIONAL_QUERY_PARAM_NAMES = ['q', 'query', 'term'] as const;

const FALLBACK_REQUIRED_PARAM_VALUES: Record<string, string> = {
  q: 'coffee',
  query: 'coffee',
  term: 'coffee',
  url: 'https://www.searchapi.io',
  location: 'New York,United States',
};

const NON_DETERMINISTIC_PARAM_NAMES = new Set(['data_id', 'place_id', 'asin', 'video_id']);

export interface LiveSmokeEvidence {
  engine: string;
  httpStatus: number;
  searchId?: string;
  searchStatus?: string;
  totalTimeTaken?: number;
  sentParams: Record<string, string>;
  echoedParams?: Record<string, unknown>;
  staleSpecWarnings: string[];
}

export interface LiveSmokeResult {
  gate: GateResult;
  evidence?: LiveSmokeEvidence;
  skipped?: boolean;
}

export class DeterministicSampleUnavailableError extends Error {
  readonly engine: string;
  readonly paramName: string;

  constructor(engine: string, paramName: string) {
    super(`no deterministic sample value for required parameter "${paramName}" on engine "${engine}"`);
    this.name = 'DeterministicSampleUnavailableError';
    this.engine = engine;
    this.paramName = paramName;
  }
}

interface SearchApiPayload {
  error?: unknown;
  search_metadata?: {
    id?: unknown;
    status?: unknown;
    total_time_taken?: unknown;
  };
  search_parameters?: unknown;
}

function resolveRequiredParamSample(engine: string, param: SanitizedParam): string {
  if (param.example !== undefined && String(param.example).trim() !== '') {
    return String(param.example);
  }
  if (param.defaultValue !== undefined && String(param.defaultValue).trim() !== '') {
    return String(param.defaultValue);
  }
  const firstEnum = param.enumValues?.[0];
  if (firstEnum !== undefined && String(firstEnum).trim() !== '') {
    return String(firstEnum);
  }
  if (!NON_DETERMINISTIC_PARAM_NAMES.has(param.name)) {
    if (param.name === PARAM_URL && (engine.includes('lens') || engine.includes('image'))) {
      return IMAGE_URL_FALLBACK;
    }
    const fallbackValue = FALLBACK_REQUIRED_PARAM_VALUES[param.name];
    if (fallbackValue !== undefined) {
      return fallbackValue;
    }
  }
  throw new DeterministicSampleUnavailableError(engine, param.name);
}

export function buildSampleLiveQuery(spec: EngineSpec): Record<string, string> {
  const queryParams: Record<string, string> = {
    [PARAM_ENGINE]: spec.engine,
  };

  for (const param of spec.params) {
    if (!param.required || param.name === PARAM_ENGINE || param.name === PARAM_API_KEY) {
      continue;
    }
    queryParams[param.name] = resolveRequiredParamSample(spec.engine, param);
  }

  const hasQueryParam = OPTIONAL_QUERY_PARAM_NAMES.some(
    (paramName) => queryParams[paramName] !== undefined,
  );
  if (!hasQueryParam) {
    const optionalQueryParam = OPTIONAL_QUERY_PARAM_NAMES
      .map((paramName) => spec.params.find((candidate) => candidate.name === paramName))
      .find((candidate): candidate is SanitizedParam => candidate !== undefined);
    if (optionalQueryParam) {
      queryParams[optionalQueryParam.name] = resolveRequiredParamSample(
        spec.engine,
        optionalQueryParam,
      );
    }
  }

  return queryParams;
}

function redactSecret(text: string, secret: string): string {
  if (!secret) {
    return text;
  }
  return text.split(secret).join(REDACTED_SECRET);
}

function parseJsonPayload(rawText: string): SearchApiPayload | null {
  if (!rawText.trim()) {
    return null;
  }
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as SearchApiPayload;
    }
    return null;
  } catch {
    return null;
  }
}

function sanitizeEchoedParams(
  rawSearchParameters: unknown,
  secret: string,
): Record<string, unknown> | undefined {
  if (!rawSearchParameters || typeof rawSearchParameters !== 'object' || Array.isArray(rawSearchParameters)) {
    return undefined;
  }
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawSearchParameters as Record<string, unknown>)) {
    if (key === PARAM_API_KEY) {
      continue;
    }
    cleaned[key] = typeof value === 'string' ? redactSecret(value, secret) : value;
  }
  return cleaned;
}

function collectStaleSpecWarnings(
  sentParams: Record<string, string>,
  echoedParams: Record<string, unknown> | undefined,
): string[] {
  const warnings: string[] = [];
  for (const [paramName, paramValue] of Object.entries(sentParams)) {
    if (paramName === PARAM_API_KEY) {
      continue;
    }
    const hasEchoedValue =
      echoedParams !== undefined &&
      Object.prototype.hasOwnProperty.call(echoedParams, paramName) &&
      echoedParams[paramName] !== undefined &&
      echoedParams[paramName] !== null;
    if (!hasEchoedValue) {
      warnings.push(
        `Sent parameter "${paramName}=${paramValue}" was not echoed in search_parameters.`,
      );
    }
  }
  return warnings;
}

function buildSuccessOutput(evidence: LiveSmokeEvidence): string {
  const summaryParts = [
    `HTTP ${evidence.httpStatus} (${evidence.searchStatus ?? UNKNOWN_VALUE_LABEL})`,
    `search_id=${evidence.searchId ?? UNKNOWN_VALUE_LABEL}`,
    `total_time_taken=${evidence.totalTimeTaken !== undefined ? `${evidence.totalTimeTaken}s` : UNKNOWN_VALUE_LABEL}`,
  ];
  if (evidence.staleSpecWarnings.length > 0) {
    summaryParts.push(`warnings=${evidence.staleSpecWarnings.join('; ')}`);
  }
  return summaryParts.join(' | ');
}

export async function runLiveApiSmokeTest(options: {
  spec: EngineSpec;
  searchApiKey: string;
  fetchImpl?: typeof fetch;
}): Promise<LiveSmokeResult> {
  const trimmedApiKey = options.searchApiKey.trim();
  if (!trimmedApiKey) {
    return {
      skipped: true,
      gate: {
        name: GATE_LIVE_API_SMOKE,
        passed: true,
        output: SKIPPED_NO_API_KEY_MESSAGE,
      },
    };
  }

  let sentParams: Record<string, string>;
  try {
    sentParams = buildSampleLiveQuery(options.spec);
  } catch (error) {
    if (error instanceof DeterministicSampleUnavailableError) {
      return {
        skipped: true,
        gate: {
          name: GATE_LIVE_API_SMOKE,
          passed: true,
          output: `Skipped (${error.message}).`,
        },
      };
    }
    throw error;
  }

  const requestUrl = new URL(SEARCH_API_ENDPOINT);
  for (const [paramName, paramValue] of Object.entries(sentParams)) {
    requestUrl.searchParams.set(paramName, paramValue);
  }

  const fetchFn = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchFn(requestUrl.toString(), {
      method: HTTP_METHOD_GET,
      headers: {
        [HEADER_AUTHORIZATION]: `${BEARER_PREFIX}${trimmedApiKey}`,
        [HEADER_ACCEPT]: APPLICATION_JSON,
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    return {
      gate: {
        name: GATE_LIVE_API_SMOKE,
        passed: false,
        output: `Live API smoke request failed: ${redactSecret(rawMessage, trimmedApiKey)}`,
      },
    };
  }

  const rawBody = await response.text();
  const payload = parseJsonPayload(rawBody);
  const searchId =
    typeof payload?.search_metadata?.id === 'string'
      ? redactSecret(payload.search_metadata.id, trimmedApiKey)
      : undefined;
  const searchStatus =
    typeof payload?.search_metadata?.status === 'string'
      ? redactSecret(payload.search_metadata.status, trimmedApiKey)
      : undefined;
  const totalTimeTaken =
    typeof payload?.search_metadata?.total_time_taken === 'number' &&
    Number.isFinite(payload.search_metadata.total_time_taken)
      ? payload.search_metadata.total_time_taken
      : undefined;
  const echoedParams = sanitizeEchoedParams(payload?.search_parameters, trimmedApiKey);
  const staleSpecWarnings = response.ok ? collectStaleSpecWarnings(sentParams, echoedParams) : [];

  const evidence: LiveSmokeEvidence = {
    engine: options.spec.engine,
    httpStatus: response.status,
    ...(searchId !== undefined ? { searchId } : {}),
    ...(searchStatus !== undefined ? { searchStatus } : {}),
    ...(totalTimeTaken !== undefined ? { totalTimeTaken } : {}),
    sentParams,
    ...(echoedParams !== undefined ? { echoedParams } : {}),
    staleSpecWarnings,
  };

  const rawPayloadError = typeof payload?.error === 'string' ? payload.error.trim() : '';
  const safeErrorDetail = redactSecret(
    rawPayloadError || rawBody.trim() || response.statusText || `HTTP ${response.status}`,
    trimmedApiKey,
  );

  if (
    response.status === HTTP_STATUS_BAD_REQUEST ||
    response.status === HTTP_STATUS_UNPROCESSABLE_ENTITY
  ) {
    return {
      gate: {
        name: GATE_LIVE_API_SMOKE,
        passed: false,
        output: `${STALE_YAML_ERROR_PREFIX} ${safeErrorDetail}`,
      },
      evidence,
    };
  }

  if (!response.ok) {
    return {
      gate: {
        name: GATE_LIVE_API_SMOKE,
        passed: false,
        output: `Live API request failed (HTTP ${response.status}): ${safeErrorDetail}`,
      },
      evidence,
    };
  }

  if (searchStatus !== SUCCESS_SEARCH_STATUS) {
    const statusLabel = searchStatus ?? MISSING_STATUS_LABEL;
    const extraError = rawPayloadError ? `: ${redactSecret(rawPayloadError, trimmedApiKey)}` : '';
    return {
      gate: {
        name: GATE_LIVE_API_SMOKE,
        passed: false,
        output: `Live API returned HTTP ${response.status} with search_metadata.status="${statusLabel}"${extraError}.`,
      },
      evidence,
    };
  }

  return {
    gate: {
      name: GATE_LIVE_API_SMOKE,
      passed: true,
      output: buildSuccessOutput(evidence),
    },
    evidence,
  };
}
