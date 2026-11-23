import { describe, expect, it } from 'vitest';
import { executeWithApprovedFallback, prepareGatewayExecution } from '../services/providerGateway';
import {
  MAX_TASK_STATE_CHARS,
  createTaskState,
  renderTaskState,
  taskStateSize,
  taskStateUpdateFromEvent,
  updateTaskState,
} from './taskState';

describe('compact task state', () => {
  it('creates the structured state with safe empty defaults', () => {
    expect(createTaskState()).toEqual({
      currentGoal: '',
      verifiedFacts: [],
      decisionsMade: [],
      filesChanged: [],
      failedApproaches: [],
      currentBlocker: null,
      nextStep: '',
      verificationEvidence: [],
    });
  });

  it('updates progress fields without a model call', () => {
    const state = updateTaskState(createTaskState({ currentGoal: 'Ship the feature.' }), {
      decisionsMade: ['Keep the provider boundary unchanged.'],
      filesChanged: ['src/sessions/taskState.ts'],
      nextStep: 'Run focused tests.',
    });
    expect(state.decisionsMade).toEqual(['Keep the provider boundary unchanged.']);
    expect(state.filesChanged).toEqual(['src/sessions/taskState.ts']);
    expect(state.nextStep).toBe('Run focused tests.');
  });

  it('deduplicates repeated facts, decisions, files, and evidence', () => {
    const state = updateTaskState(createTaskState(), {
      decisionsMade: ['Use SQLite state_json', 'Use SQLite state_json'],
      filesChanged: ['src/a.ts', 'src/a.ts'],
      verifiedFacts: [{ fact: 'Focused tests pass.', evidence: 'pnpm test -- taskState: 4/4 passed.' }],
    });
    const repeated = updateTaskState(state, {
      decisionsMade: ['Use SQLite state_json'],
      filesChanged: ['src/a.ts'],
      verifiedFacts: [{ fact: 'Focused tests pass.', evidence: 'pnpm test -- taskState: 4/4 passed.' }],
    });
    expect(repeated.decisionsMade).toEqual(['Use SQLite state_json']);
    expect(repeated.filesChanged).toEqual(['src/a.ts']);
    expect(repeated.verifiedFacts).toEqual(['Focused tests pass.']);
    expect(repeated.verificationEvidence).toHaveLength(1);
  });

  it('rejects verified facts without actual evidence', () => {
    expect(() => updateTaskState(createTaskState(), {
      verifiedFacts: [{ fact: 'The task is complete.', evidence: '' }],
    })).toThrow('Verified facts require actual verification evidence');
  });

  it('keeps failed approaches separate and does not overwrite verified facts', () => {
    const state = updateTaskState(createTaskState(), {
      verifiedFacts: [{ fact: 'The parser test passes.', evidence: 'pnpm test -- parser: 1/1 passed.' }],
    });
    const failed = updateTaskState(state, {
      failedApproaches: ['A broad rewrite caused unrelated failures.'],
      currentBlocker: 'The broad rewrite was abandoned.',
    });
    expect(failed.verifiedFacts).toEqual(['The parser test passes.']);
    expect(failed.failedApproaches).toEqual(['A broad rewrite caused unrelated failures.']);
    expect(failed.currentBlocker).toBe('The broad rewrite was abandoned.');
  });

  it('turns a runtime failure into a blocker and failed approach', () => {
    const update = taskStateUpdateFromEvent({
      kind: 'runtime_failure',
      content: 'Codex quota exhausted before execution.',
      metadata: {},
    });
    expect(update).toEqual({
      failedApproaches: ['Codex quota exhausted before execution.'],
      currentBlocker: 'Codex quota exhausted before execution.',
      nextStep: 'Resolve the blocker, then resume from compact task state.',
    });
  });

  it('records a successful fallback as a decision and clears the transient blocker', () => {
    expect(taskStateUpdateFromEvent({
      kind: 'runtime_fallback',
      content: 'Fallback used.',
      metadata: {
        primary_model: 'luna-5.6-high', fallback_model: 'qwen-3.8-max',
        failure_reason: 'quota exhausted', final_model: 'qwen-3.8-max',
      },
    })).toEqual({
      decisionsMade: ['Fallback used: luna-5.6-high → qwen-3.8-max (quota exhausted).'],
      currentBlocker: null,
      nextStep: 'Continue and verify with qwen-3.8-max.',
    });
  });

  it('accepts verification facts only from structured observed evidence', () => {
    const update = taskStateUpdateFromEvent({
      kind: 'tool_observation',
      content: 'Completion verification: READY. Tests passed.',
      metadata: { verified_items: JSON.stringify(['The tests pass.']) },
    });
    expect(update.verifiedFacts).toEqual([{ fact: 'The tests pass.', evidence: 'Completion verification: READY. Tests passed.' }]);
  });

  it('updates and clears blocker and next-step state deterministically', () => {
    const blocked = updateTaskState(createTaskState(), {
      currentBlocker: 'Provider quota is exhausted.',
      nextStep: 'Continue with the approved Qwen fallback.',
    });
    expect(blocked.currentBlocker).toBe('Provider quota is exhausted.');
    expect(blocked.nextStep).toBe('Continue with the approved Qwen fallback.');
    expect(updateTaskState(blocked, { currentBlocker: null, nextStep: 'Verify the fallback.' })).toMatchObject({
      currentBlocker: null,
      nextStep: 'Verify the fallback.',
    });
  });

  it('bounds state size and prunes older low-priority details first', () => {
    const state = updateTaskState(createTaskState({
      currentGoal: 'Preserve this goal.',
      currentBlocker: 'Preserve this blocker.',
      nextStep: 'Preserve this next step.',
      decisionsMade: Array.from({ length: 16 }, (_, index) => `decision-${index}-${'x'.repeat(300)}`),
      filesChanged: Array.from({ length: 16 }, (_, index) => `src/file-${index}.ts-${'x'.repeat(300)}`),
      failedApproaches: Array.from({ length: 16 }, (_, index) => `failed-${index}-${'x'.repeat(300)}`),
    }), { verifiedFacts: [{ fact: 'Verified fact.', evidence: 'A real test result.' }] });
    expect(taskStateSize(state)).toBeLessThanOrEqual(MAX_TASK_STATE_CHARS);
    expect(state.currentGoal).toBe('Preserve this goal.');
    expect(state.currentBlocker).toBe('Preserve this blocker.');
    expect(state.nextStep).toBe('Preserve this next step.');
    expect(state.verifiedFacts).toContain('Verified fact.');
    expect(state.failedApproaches).not.toContain(`failed-0-${'x'.repeat(300)}`);
  });

  it('prunes older entries before newer entries within a low-priority list', () => {
    const state = updateTaskState(createTaskState(), {
      failedApproaches: Array.from({ length: 40 }, (_, index) => `failed-${index}`),
    });
    expect(state.failedApproaches).toContain('failed-39');
    expect(state.failedApproaches).not.toContain('failed-0');
  });

  it('renders only compact state fields for a handoff payload', () => {
    const rendered = renderTaskState(updateTaskState(createTaskState({ currentGoal: 'Continue the migration.' }), {
      verifiedFacts: [{ fact: 'Migration tests pass.', evidence: 'pnpm test: 9/9 passed.' }],
      filesChanged: ['src/db/migrate.ts'],
      nextStep: 'Run typecheck.',
    })).join('\n');
    expect(rendered).toContain('## Compact task state');
    expect(rendered).toContain('Current goal: Continue the migration.');
    expect(rendered).toContain('Migration tests pass.: pnpm test: 9/9 passed.');
    expect(rendered).not.toContain('conversation transcript');
  });

  it('does not alter concrete gateway or approved fallback boundaries', async () => {
    expect(prepareGatewayExecution({
      modelId: 'qwen-3.8-max', runtime: 'qwen-code', approvedModelIds: ['luna-5.6-high', 'qwen-3.8-max'],
    }).modelId).toBe('qwen-3.8-max');
    await expect(executeWithApprovedFallback({
      primary: { modelId: 'luna-5.6-high', runtime: 'codex', approvedModelIds: ['luna-5.6-high', 'qwen-3.8-max'] },
      approvedFallbacks: [{ modelId: 'qwen-3.8-max', runtime: 'qwen-code', approvedModelIds: ['luna-5.6-high', 'qwen-3.8-max'] }],
      execute: async (request) => request.modelId === 'luna-5.6-high' ? Promise.reject(new Error('runtime failed')) : request.modelId,
    })).resolves.toBe('qwen-3.8-max');
  });
});
