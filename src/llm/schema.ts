import type { EnginePlan } from '../generator/plan-schema.js';

export interface CatalogRegistration {
  groupValue: string;
  groupName: string;
  action: string;
  description: string;
}

export interface GeneratedFileEntry {
  path: string;
  content: string;
}

export interface GeneratedFileSet {
  files: GeneratedFileEntry[];
  summary: string;
  riskFlags: string[];
  catalog?: CatalogRegistration | null;
  engineFile?: string;
  testFile?: string;
  plan?: EnginePlan;
}

const ENGINES_DIR_PREFIX = 'nodes/SearchApi/engines';
const TEST_DIR_PREFIX = 'test';
const TEST_EXTENSION = '.test.mjs';
const TYPESCRIPT_EXTENSION = '.ts';
const INVALID_PAYLOAD_MESSAGE =
  'Response JSON must contain either "engineFile" + "testFile" or a "files" array of { path: string, content: string }.';

export const ENGINE_SYNC_PATCH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'riskFlags', 'catalog', 'engineFile', 'testFile'],
  properties: {
    summary: { type: 'string' },
    riskFlags: {
      type: 'array',
      items: { type: 'string' },
    },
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
    engineFile: { type: 'string' },
    testFile: { type: 'string' },
  },
} as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseCatalogRegistration(rawCatalog: unknown): CatalogRegistration | null {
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
      'Compact payload "catalog" must be null or { groupValue, groupName, action, description } with string fields.',
    );
  }
  return {
    groupValue: rawCatalog.groupValue,
    groupName: rawCatalog.groupName,
    action: rawCatalog.action,
    description: rawCatalog.description,
  };
}

export function buildCompactFiles(
  engine: string,
  engineFile: string,
  testFile: string,
): GeneratedFileEntry[] {
  const files: GeneratedFileEntry[] = [];
  if (engineFile.length > 0) {
    files.push({
      path: `${ENGINES_DIR_PREFIX}/${engine}${TYPESCRIPT_EXTENSION}`,
      content: engineFile,
    });
  }
  if (testFile.length > 0) {
    files.push({
      path: `${TEST_DIR_PREFIX}/${engine}${TEST_EXTENSION}`,
      content: testFile,
    });
  }
  return files;
}

export function resolveGeneratedFiles(
  parsed: GeneratedFileSet,
  engine: string,
): GeneratedFileEntry[] {
  if (typeof parsed.engineFile === 'string' || typeof parsed.testFile === 'string') {
    return buildCompactFiles(engine, parsed.engineFile ?? '', parsed.testFile ?? '');
  }
  return parsed.files;
}

export function normalizeGeneratedPayload(raw: unknown, engine?: string): GeneratedFileSet {
  if (!isPlainObject(raw)) {
    throw new Error(INVALID_PAYLOAD_MESSAGE);
  }

  const summary = typeof raw.summary === 'string' ? raw.summary : '';
  const riskFlags = Array.isArray(raw.riskFlags) ? raw.riskFlags.map(String) : [];

  if ('engineFile' in raw || 'testFile' in raw) {
    if (typeof raw.engineFile !== 'string' || typeof raw.testFile !== 'string') {
      throw new Error(
        'Compact response JSON must include string "engineFile" and "testFile" fields.',
      );
    }
    const catalog = parseCatalogRegistration(raw.catalog);
    const files = engine ? buildCompactFiles(engine, raw.engineFile, raw.testFile) : [];
    return {
      files,
      summary,
      riskFlags,
      catalog,
      engineFile: raw.engineFile,
      testFile: raw.testFile,
    };
  }

  if (
    !Array.isArray(raw.files) ||
    !raw.files.every(
      (file) =>
        isPlainObject(file) &&
        typeof file.path === 'string' &&
        typeof file.content === 'string',
    )
  ) {
    throw new Error(INVALID_PAYLOAD_MESSAGE);
  }

  return {
    files: raw.files.map((file) => ({
      path: file.path as string,
      content: file.content as string,
    })),
    summary,
    riskFlags,
  };
}
