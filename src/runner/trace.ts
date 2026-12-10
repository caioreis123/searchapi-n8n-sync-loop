export type FailureCategory =
  | 'schema_parse'
  | 'catalog_group'
  | 'omit_when_zero'
  | 'ux_quality'
  | 'enum_strict'
  | 'eslint'
  | 'tsc_build'
  | 'unit_test'
  | 'openapi_parity'
  | 'ast_safety'
  | 'live_api_smoke'
  | 'budget_cap'
  | 'unknown';

export type TraceSpanLevel = 'run' | 'stage' | 'attempt';
export type TraceSpanStatus = 'ok' | 'error';
export type TraceAttributeValue = string | number | boolean | null;

export interface TraceSpan {
  spanId: string;
  parentSpanId: string | null;
  level: TraceSpanLevel;
  name: string;
  startedAt: string;
  durationMs: number;
  status: TraceSpanStatus;
  attributes?: Record<string, TraceAttributeValue>;
}

const EMPTY_TRACE_MESSAGE = '(no trace spans)';
const BRANCH_MIDDLE = '├─ ';
const BRANCH_LAST = '└─ ';
const INDENT_PIPE = '│  ';
const INDENT_SPACE = '   ';
const ROOT_PREFIX = '';
const BUDGET_CAP_OUTPUT_MARKER = 'budget cap';
const SCHEMA_MARKER = 'schema';
const JSON_MARKER = 'json';

const FAILURE_CATEGORY_SET = new Set<FailureCategory>([
  'schema_parse',
  'catalog_group',
  'omit_when_zero',
  'ux_quality',
  'enum_strict',
  'eslint',
  'tsc_build',
  'unit_test',
  'openapi_parity',
  'ast_safety',
  'live_api_smoke',
  'budget_cap',
  'unknown',
]);

export function isFailureCategory(value: unknown): value is FailureCategory {
  return typeof value === 'string' && FAILURE_CATEGORY_SET.has(value as FailureCategory);
}

export function classifyGateFailure(gateName: string, output = ''): FailureCategory {
  const normalizedName = gateName.trim().toLowerCase();
  const normalizedOutput = output.trim().toLowerCase();

  if (normalizedName.includes('catalog-group') || normalizedName === 'catalog_group') {
    return 'catalog_group';
  }
  if (normalizedName.includes('omit-when-zero') || normalizedName === 'omit_when_zero') {
    return 'omit_when_zero';
  }
  if (normalizedName.includes('ux-quality') || normalizedName === 'ux_quality') {
    return 'ux_quality';
  }
  if (normalizedName.includes('check:enums') || normalizedName.includes('enum')) {
    return 'enum_strict';
  }
  if (normalizedName === 'lint' || normalizedName.includes('eslint')) {
    return 'eslint';
  }
  if (normalizedName === 'build' || normalizedName.includes('tsc')) {
    return 'tsc_build';
  }
  if (
    normalizedName === 'test' ||
    normalizedName.includes('unit_test') ||
    normalizedName.includes('unit-test')
  ) {
    return 'unit_test';
  }
  if (normalizedName.includes('openapi-parity') || normalizedName === 'openapi_parity') {
    return 'openapi_parity';
  }
  if (normalizedName.includes('ast-safety') || normalizedName === 'ast_safety') {
    return 'ast_safety';
  }
  if (normalizedName.includes('live-api-smoke') || normalizedName === 'live_api_smoke') {
    return 'live_api_smoke';
  }
  if (normalizedName.includes('budget')) {
    return 'budget_cap';
  }
  if (normalizedName.includes(SCHEMA_MARKER) || normalizedName.includes(JSON_MARKER)) {
    return 'schema_parse';
  }
  if (normalizedOutput.includes(BUDGET_CAP_OUTPUT_MARKER)) {
    return 'budget_cap';
  }
  if (normalizedOutput.includes(SCHEMA_MARKER) || normalizedOutput.includes(JSON_MARKER)) {
    return 'schema_parse';
  }
  return 'unknown';
}

function formatSpanAttributes(attributes: Record<string, TraceAttributeValue> | undefined): string {
  if (!attributes) {
    return '';
  }
  const entries = Object.entries(attributes).filter(([, value]) => value !== undefined);
  if (entries.length === 0) {
    return '';
  }
  const formattedPairs = entries.map(([key, value]) => `${key}=${String(value)}`);
  return ` {${formattedPairs.join(', ')}}`;
}

function formatSpanLine(span: TraceSpan, prefix: string, connector: string): string {
  const attrsSuffix = formatSpanAttributes(span.attributes);
  return `${prefix}${connector}[${span.level}] ${span.name} (${span.status}, ${span.durationMs}ms)${attrsSuffix}`;
}

export function renderAsciiTraceTree(spans: TraceSpan[]): string {
  if (spans.length === 0) {
    return EMPTY_TRACE_MESSAGE;
  }

  const knownIds = new Set(spans.map((span) => span.spanId));
  const childrenByParent = new Map<string, TraceSpan[]>();
  const rootSpans: TraceSpan[] = [];

  for (const span of spans) {
    if (span.parentSpanId === null || !knownIds.has(span.parentSpanId)) {
      rootSpans.push(span);
      continue;
    }
    const siblings = childrenByParent.get(span.parentSpanId) ?? [];
    siblings.push(span);
    childrenByParent.set(span.parentSpanId, siblings);
  }

  const lines: string[] = [];
  const visitedIds = new Set<string>();

  function appendSubtree(span: TraceSpan, prefix: string, connector: string, childPrefix: string): void {
    if (visitedIds.has(span.spanId)) {
      return;
    }
    visitedIds.add(span.spanId);
    lines.push(formatSpanLine(span, prefix, connector));

    const children = childrenByParent.get(span.spanId) ?? [];
    children.forEach((childSpan, childIndex) => {
      const isLastChild = childIndex === children.length - 1;
      const nextConnector = isLastChild ? BRANCH_LAST : BRANCH_MIDDLE;
      const nextChildPrefix = `${childPrefix}${isLastChild ? INDENT_SPACE : INDENT_PIPE}`;
      appendSubtree(childSpan, childPrefix, nextConnector, nextChildPrefix);
    });
  }

  for (const rootSpan of rootSpans) {
    appendSubtree(rootSpan, ROOT_PREFIX, ROOT_PREFIX, ROOT_PREFIX);
  }

  return lines.join('\n');
}
