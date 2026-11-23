import { describe, expect, it } from 'vitest';
import { MODEL_CATALOG } from '../models/catalog';
import { executeWithApprovedFallback, prepareGatewayExecution } from '../gateway/providerGateway';
import {
  selectPreExecutionModel,
} from './route';
import type { ModelAvailability } from './types';
import { classifyTask } from './classify';
import type { ExplicitSelection, RoutingRecommendation, TaskClassification } from './types';
import type { HistoricalExecutionOutcome } from './performance';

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
  history?: HistoricalExecutionOutcome[];
}) {
  return selectPreExecutionModel({
    classification: input.classification ?? coding,
    explicit: input.explicit ?? null,
    recommendation: input.recommendation ?? recommendation(),
    availability: availability(input.states ?? {}),
    configuredModelIds: MODEL_CATALOG.map((model) => model.id),
    historicalOutcomes: input.history,
  });
}

function history(modelId: string, taskType: TaskClassification['taskType'], verified: boolean, index: number): HistoricalExecutionOutcome {
  return {
    modelId,
    taskType,
    complexity: 'medium',
    success: verified,
    verificationSuccess: verified,
    fallbackUsed: false,
    latencyMs: 1000,
    failureCode: verified ? null : 'PROVIDER_UNAVAILABLE',
    recordedAt: `2026-08-${String(20 - index).padStart(2, '0')}T00:00:00.000Z`,
  };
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

  it('preserves router order when history is insufficient', () => {
    const result = select({
      history: [history('qwen-3.8-max', 'bug_fix', true, 0)],
    })!;
    expect(result.modelId).toBe('luna-5.6-high');
    expect(result.metadata.historyAdjusted).toBe(false);
  });

  it('promotes an approved model with strong verified history', () => {
    const historyRows = [
      ...Array.from({ length: 5 }, (_, index) => history('luna-5.6-high', 'bug_fix', index === 0, index)),
      ...Array.from({ length: 5 }, (_, index) => history('qwen-3.8-max', 'bug_fix', true, index)),
    ];
    const result = select({ history: historyRows })!;
    expect(result.modelId).toBe('qwen-3.8-max');
    expect(result.metadata.historyAdjusted).toBe(true);
    expect(result.metadata.reason).toContain('historical verified success');
  });

  it('demotes a candidate with failed history', () => {
    const historyRows = [
      ...Array.from({ length: 5 }, (_, index) => history('luna-5.6-high', 'bug_fix', false, index)),
      ...Array.from({ length: 5 }, (_, index) => history('qwen-3.8-max', 'bug_fix', true, index)),
    ];
    expect(select({ history: historyRows })!.modelId).toBe('qwen-3.8-max');
  });

  it('does not use unrelated task types', () => {
    const historyRows = Array.from({ length: 8 }, (_, index) => history('qwen-3.8-max', 'frontend', true, index));
    expect(select({ history: historyRows })!.modelId).toBe('luna-5.6-high');
  });

  it('ignores history outside the recent window', () => {
    const old = Array.from({ length: 8 }, (_, index) => ({
      ...history('qwen-3.8-max', 'bug_fix', true, index),
      recordedAt: '2024-01-01T00:00:00.000Z',
    }));
    expect(select({ history: old })!.modelId).toBe('luna-5.6-high');
  });

  it('keeps manual selection authoritative despite history', () => {
    const historyRows = Array.from({ length: 8 }, (_, index) => history('qwen-3.8-max', 'bug_fix', true, index));
    const result = select({ explicit: { modelId: 'luna-5.6-high' }, history: historyRows })!;
    expect(result.modelId).toBe('luna-5.6-high');
    expect(result.metadata.historyAdjusted).toBe(false);
  });

  it('keeps unavailable models excluded from historical promotion', () => {
    const historyRows = Array.from({ length: 8 }, (_, index) => history('qwen-3.8-max', 'bug_fix', true, index));
    expect(select({ history: historyRows, states: { 'qwen-3.8-max': 'quota_exhausted' } })!.modelId).toBe('luna-5.6-high');
  });

  it('keeps cost-sensitive and high-complexity policies intact', () => {
    const historyRows = Array.from({ length: 8 }, (_, index) => history('luna-5.6-high', 'bug_fix', true, index));
    expect(select({ classification: costSensitiveCoding, history: historyRows })!.modelId).toBe('qwen-3.8-max');
    expect(select({ classification: complexCoding, history: historyRows })!.modelId).toBe('luna-5.6-high');
  });

  it('cannot promote a model outside approved candidates', () => {
    const historyRows = Array.from({ length: 8 }, (_, index) => history('gemini-3.1-pro-preview', 'bug_fix', true, index));
    expect(select({ history: historyRows })!.modelId).toBe('luna-5.6-high');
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
