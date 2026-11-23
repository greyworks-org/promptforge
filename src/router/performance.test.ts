import { describe, expect, it } from 'vitest';
import { deriveHistoricalOutcome, parsePerformanceOutcome } from './performance';
import { createTaskState } from '../sessions/taskState';

describe('historical performance outcome records', () => {
  it('records compact session outcome metadata without task content', () => {
    const result = deriveHistoricalOutcome({
      status: 'completed',
      binding: { modelId: 'qwen-3.8-max' },
      userInstruction: 'Fix the payment bug using the checkout code.',
      startedAt: '2026-08-20T00:00:00.000Z',
      endedAt: '2026-08-20T00:00:02.500Z',
      state: { taskState: createTaskState({
        verifiedFacts: ['Tests pass.'],
        verificationEvidence: [{ fact: 'Tests pass.', evidence: 'CI passed.' }],
      }) },
    }, [{ kind: 'runtime_fallback', metadata: {} }], '2026-08-20T00:00:02.500Z');

    expect(result).toMatchObject({
      modelId: 'qwen-3.8-max', taskType: 'bug_fix', success: true,
      verificationSuccess: true, fallbackUsed: true, latencyMs: 2500,
    });
    expect(JSON.stringify(result)).not.toContain('payment');
  });

  it('round-trips a bounded performance event', () => {
    const parsed = parsePerformanceOutcome({
      model_id: 'qwen-3.8-max', task_type: 'frontend', complexity: 'medium',
      success: 'true', verification_success: 'true', fallback_used: 'false',
      latency_ms: '1200', failure_code: '', recorded_at: '2026-08-20T00:00:00.000Z',
    });
    expect(parsed).toMatchObject({ modelId: 'qwen-3.8-max', taskType: 'frontend', success: true, latencyMs: 1200 });
  });
});
