import type { CatalogRegistration } from '../llm/schema.js';

export interface EngineOptionLabel {
  value: string;
  label: string;
}

export interface EngineParamPlan {
  name: string;
  displayName: string;
  description: string;
  bucket: string;
  collectionDisplayName: string | null;
  placeholder: string | null;
  omitWhenZero: boolean;
  optionLabels: EngineOptionLabel[] | null;
}

export interface EnginePlan {
  summary: string;
  riskFlags: string[];
  resourceDisplayName: string;
  catalog: CatalogRegistration | null;
  params: EngineParamPlan[];
}

const DEFAULT_BUCKET = 'filters';
const INVALID_PLAN_MESSAGE =
  'EnginePlan JSON must be an object with "resourceDisplayName" and a "params" array.';

export const ENGINE_PLAN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'riskFlags', 'resourceDisplayName', 'catalog', 'params'],
  properties: {
    summary: { type: 'string' },
    riskFlags: {
      type: 'array',
      items: { type: 'string' },
    },
    resourceDisplayName: { type: 'string' },
    catalog: {
      anyOf: [
        {
          type: 'object',
          additionalProperties: false,
          required: ['groupValue', 'groupName', 'action', 'description'],
          properties: {
            groupValue: { type: 'string' },
            groupName: { type: 'string' },
            action: { type: 'string' },
            description: { type: 'string' },
          },
        },
        { type: 'null' },
      ],
    },
    params: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'name',
          'displayName',
          'description',
          'bucket',
          'collectionDisplayName',
          'placeholder',
          'omitWhenZero',
          'optionLabels',
        ],
        properties: {
          name: { type: 'string' },
          displayName: { type: 'string' },
          description: { type: 'string' },
          bucket: { type: 'string' },
          collectionDisplayName: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          placeholder: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          omitWhenZero: { type: 'boolean' },
          optionLabels: {
            anyOf: [
              {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['value', 'label'],
                  properties: {
                    value: { type: 'string' },
                    label: { type: 'string' },
                  },
                },
              },
              { type: 'null' },
            ],
          },
        },
      },
    },
  },
} as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseCatalog(rawCatalog: unknown): CatalogRegistration | null {
  if (rawCatalog === null || rawCatalog === undefined) {
    return null;
  }
  if (
    !isPlainObject(rawCatalog) ||
    typeof rawCatalog.groupValue !== 'string' ||
    typeof rawCatalog.groupName !== 'string' ||
    typeof rawCatalog.action !== 'string' ||
    typeof rawCatalog.description !== 'string'
  ) {
    throw new Error(
      'EnginePlan "catalog" must be null or { groupValue, groupName, action, description } with string fields.',
    );
  }
  return {
    groupValue: rawCatalog.groupValue,
    groupName: rawCatalog.groupName,
    action: rawCatalog.action,
    description: rawCatalog.description,
  };
}

function normalizeOptionLabels(rawOptionLabels: unknown): EngineOptionLabel[] | null {
  if (rawOptionLabels === null || rawOptionLabels === undefined) {
    return null;
  }
  if (!Array.isArray(rawOptionLabels)) {
    throw new Error('EnginePlan param "optionLabels" must be null or an array.');
  }
  return rawOptionLabels.map((entry, index) => {
    if (!isPlainObject(entry) || typeof entry.value !== 'string' || typeof entry.label !== 'string') {
      throw new Error(`EnginePlan optionLabels[${index}] must be { value: string, label: string }.`);
    }
    return {
      value: entry.value,
      label: entry.label,
    };
  });
}

function normalizeParamPlan(rawParam: unknown, index: number): EngineParamPlan {
  if (!isPlainObject(rawParam) || typeof rawParam.name !== 'string' || !rawParam.name.trim()) {
    throw new Error(`EnginePlan params[${index}] must be an object with a non-empty string "name".`);
  }
  return {
    name: rawParam.name.trim(),
    displayName: typeof rawParam.displayName === 'string' ? rawParam.displayName : '',
    description: typeof rawParam.description === 'string' ? rawParam.description : '',
    bucket:
      typeof rawParam.bucket === 'string' && rawParam.bucket.trim().length > 0
        ? rawParam.bucket.trim()
        : DEFAULT_BUCKET,
    collectionDisplayName:
      typeof rawParam.collectionDisplayName === 'string' ? rawParam.collectionDisplayName : null,
    placeholder: typeof rawParam.placeholder === 'string' ? rawParam.placeholder : null,
    omitWhenZero: Boolean(rawParam.omitWhenZero),
    optionLabels: normalizeOptionLabels(rawParam.optionLabels),
  };
}

export function normalizeEnginePlan(raw: unknown): EnginePlan {
  if (!isPlainObject(raw) || typeof raw.resourceDisplayName !== 'string' || !Array.isArray(raw.params)) {
    throw new Error(INVALID_PLAN_MESSAGE);
  }
  return {
    summary: typeof raw.summary === 'string' ? raw.summary : '',
    riskFlags: Array.isArray(raw.riskFlags) ? raw.riskFlags.map(String) : [],
    resourceDisplayName: raw.resourceDisplayName,
    catalog: parseCatalog(raw.catalog),
    params: raw.params.map((entry, index) => normalizeParamPlan(entry, index)),
  };
}
