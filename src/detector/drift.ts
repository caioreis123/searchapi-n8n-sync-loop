import type { EngineSpec } from '../openapi/parse.js';
import type { RepoEngineInfo } from './inspect-repo.js';

export interface ParameterDrift {
  engine: string;
  missingParams: string[];
  extraParams: string[];
}

export interface DriftReport {
  generatedAt: string;
  totalOpenApiEngines: number;
  totalRepoEngines: number;
  missingEngines: string[];
  parameterDrift: ParameterDrift[];
}

export const IGNORED_EXTRA_PARAMS = new Set(['zero_retention']);

export function detectDrift(
  specs: EngineSpec[],
  repoEngines: Map<string, RepoEngineInfo>,
): DriftReport {
  const missingEngines: string[] = [];
  const parameterDrift: ParameterDrift[] = [];

  for (const spec of specs) {
    const existingEngine = repoEngines.get(spec.engine);
    if (!existingEngine) {
      missingEngines.push(spec.engine);
      continue;
    }

    const specParamSet = new Set(spec.params.map((param) => param.name));
    const repoParamSet = new Set(
      existingEngine.queryParams.filter((paramName) => !IGNORED_EXTRA_PARAMS.has(paramName)),
    );

    const missingParams = [...specParamSet].filter((paramName) => !repoParamSet.has(paramName)).sort();
    const extraParams = [...repoParamSet].filter((paramName) => !specParamSet.has(paramName)).sort();

    if (missingParams.length > 0) {
      parameterDrift.push({ engine: spec.engine, missingParams, extraParams });
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    totalOpenApiEngines: specs.length,
    totalRepoEngines: repoEngines.size,
    missingEngines: missingEngines.sort(),
    parameterDrift: parameterDrift.sort((left, right) => left.engine.localeCompare(right.engine)),
  };
}
