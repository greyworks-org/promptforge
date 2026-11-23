import { describe, expect, it } from 'vitest';
import { MODEL_CATALOG } from '../models/catalog';
import { executeWithApprovedFallback, prepareGatewayExecution } from '../services/providerGateway';
import {
  selectPreExecutionModel,
} from './route';
import type { ModelAvailability } from './types';
import { classifyTask } from './classify';
import type { ExplicitSelection, RoutingRecommendation, TaskClassification } from './types';

const coding = classifyTask('Fix the login bug and add tests');
const costSensitiveCoding = classifyTask('Fix the login bug and add tests, keep costs down');
const complexCoding = classifyTask('Fix the login bug across the entire codebase, keep costs down');

function recommendation(overrides: Partial<RoutingRecommendation> = {}): RoutingRecommendation {
  return {
    primaryModel: 'luna-5.6-high',
    primaryRuntime: 'codex',
    fallbackModels: ['qwen-3.8-max', 'deepseek-v4-flash'],
    verifierModel: null,
    reasoningEffort: 'high',
    profile: null,
    verification: ['build', 'typecheck'],
    rationale: 'Router recommendation.',
    confidence: 0.8,
    ...overrides,
  };
}

function availability(states: Record<string, ModelAvailability['state']>): ModelAvailability[] {
  return Object.entries(states).map(([modelId, state]) => ({ modelId, state }));
}

function select(input: {
  classification?: TaskClassification;
  explicit?: ExplicitSelection | null;
  recommendation?: RoutingRecommendation | null;
  states?: Record<string, ModelAvailability['state']>;
}) {
  return selectPreExecutionModel({
    classification: input.classification ?? coding,
    explicit: input.explicit ?? null,
    recommendation: input.recommendation ?? recommendation(),
    availability: availability(input.states ?? {}),
    configuredModelIds: MODEL_CATALOG.map((model) => model.id),
  });
}

describe('pre-execution model selection', () => {
  it('keeps an available primary unchanged', () => {
    const result = select({ states: { 'luna-5.6-high': 'available' } })!;
    expect(result.modelId).toBe('luna-5.6-high');
    expect(result.metadata.primarySkipped).toBe(false);
  });

  it('skips a quota-exhausted primary before execution', () => {
    const result = select({ states: { 'luna-5.6-high': 'quota_exhausted' } })!;
    expect(result.modelId).toBe('qwen-3.8-max');
    expect(result.metadata.primarySkipped).toBe(true);
    expect(result.metadata.reason).toContain('quota unavailable');
  });

  it('skips an unavailable primary before execution', () => {
    const result = select({ states: { 'luna-5.6-high': 'unavailable' } })!;
    expect(result.modelId).toBe('qwen-3.8-max');
    expect(result.metadata.reason).toContain('unavailable');
  });

  it('preserves router order when availability is unknown', () => {
    const result = select({
      states: {
        'luna-5.6-high': 'unknown',
        'qwen-3.8-max': 'unknown',
      },
    })!;
    expect(result.modelId).toBe('luna-5.6-high');
  });

  it('prefers a lower-cost capable model for cost-sensitive coding', () => {
    const result = select({ classification: costSensitiveCoding })!;
    expect(result.modelId).toBe('qwen-3.8-max');
    expect(result.metadata.reason).toContain('lower cost');
  });

  it('keeps quality first for high-complexity coding', () => {
    const result = select({ classification: complexCoding })!;
    expect(result.modelId).toBe('luna-5.6-high');
  });

  it('keeps an explicit manual selection authoritative', () => {
    const result = select({
      explicit: { modelId: 'deepseek-v4-flash', runtime: 'claude-code' },
      states: { 'deepseek-v4-flash': 'available', 'luna-5.6-high': 'unavailable' },
    })!;
    expect(result.modelId).toBe('deepseek-v4-flash');
    expect(result.source).toBe('explicit');
  });

  it('fails clearly when an explicit manual selection is unavailable', () => {
    expect(() => select({
      explicit: { modelId: 'luna-5.6-high' },
      states: { 'luna-5.6-high': 'quota_exhausted' },
    })).toThrow('Manual model selection unavailable: Luna 5.6 High');
  });

  it('never selects a model outside the router-approved candidates', () => {
    const result = select({
      recommendation: recommendation({
        primaryModel: 'luna-5.6-high',
        fallbackModels: ['qwen-3.8-max'],
      }),
      states: {
        'luna-5.6-high': 'unavailable',
        'qwen-3.8-max': 'unavailable',
        'gemini-3.1-pro-preview': 'available',
      },
    });
    expect(result).toBeNull();
  });
});

describe('Provider Gateway compatibility', () => {
  it('passes a concrete model through the direct gateway seam', () => {
    expect(prepareGatewayExecution({
      modelId: 'qwen-3.8-max',
      runtime: 'qwen-code',
      approvedModelIds: ['luna-5.6-high', 'qwen-3.8-max'],
    })).toEqual({ modelId: 'qwen-3.8-max', runtime: 'qwen-code', modelRef: null });
  });

  it('keeps OmniRoute-compatible requests concrete and rejects model:auto', () => {
    expect(() => prepareGatewayExecution({
      modelId: 'auto',
      runtime: 'codex',
      approvedModelIds: ['luna-5.6-high'],
    })).toThrow('Concrete approved model required');
  });

  it('keeps approved fallback execution after a runtime failure', async () => {
    const attempted: string[] = [];
    const result = await executeWithApprovedFallback({
      primary: {
        modelId: 'luna-5.6-high', runtime: 'codex', approvedModelIds: ['luna-5.6-high', 'qwen-3.8-max'],
      },
      approvedFallbacks: [{
        modelId: 'qwen-3.8-max', runtime: 'qwen-code', approvedModelIds: ['luna-5.6-high', 'qwen-3.8-max'],
      }],
      execute: async (request) => {
        attempted.push(request.modelId);
        if (request.modelId === 'luna-5.6-high') throw new Error('runtime failed');
        return request.modelId;
      },
    });
    expect(result).toBe('qwen-3.8-max');
    expect(attempted).toEqual(['luna-5.6-high', 'qwen-3.8-max']);
  });
});
