import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { deriveTaskProgressSummary, TaskProgressSummary } from './TaskProgressSummary';
import { createTaskState } from '../sessions/taskState';
import type { ExecutionSession, SessionEvent } from '../sessions/types';

function session(overrides: Partial<ExecutionSession> = {}): ExecutionSession {
  return {
    id: 'session-progress', projectId: 'project-progress', compilationId: null, taskId: 'task-progress',
    runtime: 'codex', binding: {
      providerId: 'openai', modelId: 'luna-5.6-high', modelRef: 'openai/luna', variant: null,
      runtimeSessionId: null, detectedVersion: null, capabilities: [],
    }, userInstruction: '', status: 'active', runtimeCwd: '/tmp/project',
    state: {
      objective: 'Fix responsive checkout', taskId: 'task-progress', completed: ['One', 'Two'], pending: ['Three', 'Four', 'Five'],
      decisions: [], blockers: [], relevantFiles: [], lastAction: null, lastValidation: null,
      taskState: createTaskState({ currentGoal: 'Fix responsive checkout', nextStep: 'Browser verification' }),
    }, baseCommit: null, lastKnownHead: null, recoveryReason: null,
    startedAt: '2026-08-25T00:00:00Z', lastActiveAt: '2026-08-25T00:00:00Z', endedAt: null,
    ...overrides,
  };
}

function started(metadata: Record<string, string> = {}): SessionEvent {
  return {
    id: 'started', sessionId: 'session-progress', projectId: 'project-progress', kind: 'started', runtime: 'codex',
    content: 'Started.', metadata, createdAt: '2026-08-25T00:00:00Z',
  };
}

function activity(content = 'Testing mobile layout'): SessionEvent {
  return {
    id: 'activity', sessionId: 'session-progress', projectId: 'project-progress', kind: 'assistant_note', runtime: 'codex',
    content, metadata: {}, createdAt: '2026-08-25T00:00:01Z',
  };
}

describe('TaskProgressSummary', () => {
  afterEach(() => cleanup());

  it('renders goal, current step and known progress', () => {
    const summary = deriveTaskProgressSummary({ session: session(), events: [started(), activity()], modelLabel: 'Codex' });
    expect(summary.goal).toBe('Fix responsive checkout');
    expect(summary.progress).toBe('2/5');
    expect(summary.now).toBe('Testing mobile layout');
    expect(summary.next).toBe('Browser verification');
  });

  it('shows unknown progress when no total is known', () => {
    const summary = deriveTaskProgressSummary({
      session: session({ state: { ...session().state, completed: [], pending: [], taskState: createTaskState({ currentGoal: 'Investigate the issue' }) } }),
      events: [started()],
    });
    expect(summary.progress).toBe('Unknown');
  });

  it('shows a user-facing blocker without exposing raw provider details', () => {
    const summary = deriveTaskProgressSummary({
      session: session({ state: { ...session().state, taskState: createTaskState({ currentGoal: 'Fix it', currentBlocker: '429 provider quota exhausted: token=secret-value' }) } }),
      events: [started()],
    });
    expect(summary.blocker).toBe('Provider quota exhausted');
    expect(summary.blocker).not.toContain('secret-value');
  });

  it('shows verified facts only when task state contains evidence', () => {
    const withEvidence = createTaskState({
      currentGoal: 'Verify the build',
      verifiedFacts: ['Build passed.'],
      verificationEvidence: [{ fact: 'Build passed.', evidence: 'pnpm build succeeded.' }],
    });
    expect(deriveTaskProgressSummary({ session: session({ state: { ...session().state, taskState: withEvidence } }), events: [started()] }).verified)
      .toEqual(['Build passed.']);
    expect(deriveTaskProgressSummary({ session: session({ state: { ...session().state, taskState: createTaskState({ currentGoal: 'Verify the build' }) } }), events: [started()] }).verified)
      .toEqual([]);
  });

  it('shows model and gateway metadata', () => {
    const summary = deriveTaskProgressSummary({
      session: session(),
      events: [started({ gateway: 'omniroute' })],
      modelLabel: 'Codex',
    });
    expect(summary.model).toBe('Codex');
    expect(summary.gateway).toBe('OmniRoute');
  });

  it('shows pre-execution fallback and normalized reason', () => {
    const summary = deriveTaskProgressSummary({
      session: session(),
      events: [started({
        router_primary: 'luna-5.6-high', final_model: 'qwen-3.8-max', primary_skipped: 'true',
        availability: JSON.stringify({ 'luna-5.6-high': 'quota_exhausted' }),
        reason: 'Luna skipped: quota unavailable. Qwen selected.',
      })],
    });
    expect(summary.fallback).toBe('Fallback used: Luna 5.6 High → Qwen 3.8 Max (quota exhausted)');
  });

  it('shows persisted runtime fallback and final model in the progress view', () => {
    const fallback: SessionEvent = {
      id: 'fallback', sessionId: 'session-progress', projectId: 'project-progress', kind: 'runtime_fallback', runtime: 'qwen-code',
      content: 'Fallback used: luna-5.6-high → qwen-3.8-max (quota exhausted).',
      metadata: {
        primary_model: 'luna-5.6-high', fallback_model: 'qwen-3.8-max', failure_code: 'QUOTA_EXHAUSTED',
        failure_reason: 'quota exhausted', gateway: 'direct', execution_ref: 'exec-1', final_model: 'qwen-3.8-max',
      },
      createdAt: '2026-08-25T00:00:02Z',
    };
    const summary = deriveTaskProgressSummary({
      session: session({ binding: { ...session().binding, modelId: 'qwen-3.8-max' } }),
      events: [started(), fallback],
    });
    expect(summary.model).toBe('Qwen 3.8 Max');
    expect(summary.now).toBe('Continuing with the approved fallback');
    expect(summary.fallback).toBe('Fallback used: Luna 5.6 High → Qwen 3.8 Max (quota exhausted)');
  });

  it('shows provider retry only when OmniRoute changes provider route', () => {
    const launch: SessionEvent = {
      id: 'launch-provider-retry', sessionId: 'session-progress', projectId: 'project-progress', kind: 'runtime_launch', runtime: 'opencode',
      content: 'Gateway execution submitted.',
      metadata: {
        semanticModel: 'gemini-3.1-pro-preview',
        providerRetryAttempts: JSON.stringify([
          { route: { providerId: 'provider-a' }, failureCode: 'QUOTA_EXHAUSTED', succeeded: false },
          { route: { providerId: 'provider-b' }, failureCode: null, succeeded: true },
        ]),
      },
      createdAt: '2026-08-25T00:00:02Z',
    };
    const summary = deriveTaskProgressSummary({ session: session(), events: [started({ gateway: 'omniroute' }), launch] });
    expect(summary.providerRetry).toBe('Gemini 3.1 Pro Preview executed via provider-b after provider-a quota exhausted.');
  });

  it('reflects updated task state in the rendered summary', () => {
    const first = session();
    const view = render(<TaskProgressSummary session={first} events={[started(), activity()]} modelLabel="Codex" />);
    expect(screen.getByText('Testing mobile layout')).toBeTruthy();
    view.rerender(<TaskProgressSummary session={{
      ...first,
      state: {
        ...first.state,
        taskState: createTaskState({ currentGoal: 'Fix responsive checkout', nextStep: 'Browser verification', currentBlocker: 'Waiting for user OAuth' }),
      },
    }} events={[started(), activity()]} modelLabel="Codex" />);
    expect(screen.getByText('Browser verification')).toBeTruthy();
    expect(screen.getByText('Waiting for user OAuth')).toBeTruthy();
  });
});
