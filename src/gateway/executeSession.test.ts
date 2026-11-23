import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./gatewaySettings', () => ({
  loadGatewaySettings: vi.fn(),
  effectiveOmniRouteBaseUrl: vi.fn(() => 'http://localhost:20128/v1'),
  omniRouteTokenAccount: vi.fn(() => 'gateway/omniroute'),
}));

vi.mock('../services/settingsService', () => ({
  listProfiles: vi.fn(),
}));

vi.mock('../sessions/executionSessionService', () => ({
  getExecutionSession: vi.fn(),
  switchSessionModel: vi.fn(),
  reactivateExecutionSession: vi.fn(),
  finishExecutionSession: vi.fn(),
  appendSessionEvent: vi.fn(),
  launchExecutionSessionThroughOpenCode: vi.fn(),
}));

import { MODEL_CATALOG } from '../models/catalog';
import { recommendExecutionPlan } from '../router/route';
import type { ProviderProfile } from '../schemas/providerProfile';
import { defaultProfile } from '../schemas/providerProfile';
import type { RuntimeAvailability } from '../services/runtimeService';
import { listProfiles } from '../services/settingsService';
import {
  appendSessionEvent,
  finishExecutionSession,
  getExecutionSession,
  launchExecutionSessionThroughOpenCode,
  reactivateExecutionSession,
  switchSessionModel,
} from '../sessions/executionSessionService';
import type { ExecutionSession } from '../sessions/types';
import { executeSessionViaGateway } from './executeSession';
import { loadGatewaySettings } from './gatewaySettings';

function configuredProfile(providerId: string, modelId: string): ProviderProfile {
  return {
    ...defaultProfile(),
    id: `profile-${providerId}`,
    label: `${providerId} profile`,
    providerId,
    baseUrl: `https://${providerId}.example/v1`,
    modelId,
  };
}

const ALL_PROVIDERS: ProviderProfile[] = [
  configuredProfile('google', 'gemini-configured'),
  configuredProfile('openai', 'luna-configured'),
  configuredProfile('qwen', 'qwen-configured'),
  configuredProfile('deepseek', 'deepseek-configured'),
];

const ALL_MODEL_IDS = MODEL_CATALOG.map((model) => model.id);

function makeSession(userInstruction: string, bindingModelRef: string | null): ExecutionSession {
  return {
    id: 'session-1',
    projectId: 'project-1',
    runtime: 'opencode',
    binding: {
      providerId: null, modelId: null, modelRef: bindingModelRef, variant: null,
      runtimeSessionId: null, detectedVersion: null, capabilities: [],
    },
    userInstruction,
  } as unknown as ExecutionSession;
}

const availability: RuntimeAvailability = {
  runtime: 'opencode', binary: 'opencode', installed: true, canLaunch: true,
  supportsResume: true, supportsModelRouting: true, version: '1.0.0',
  capabilities: [], error: null,
};

function run(input: { instruction: string; bindingRef?: string | null; fallbackModelIds?: string[]; captureResponse?: boolean }) {
  const session = makeSession(input.instruction, input.bindingRef ?? null);
  vi.mocked(getExecutionSession).mockResolvedValue(session);
  vi.mocked(switchSessionModel).mockResolvedValue(session);
  if (vi.mocked(launchExecutionSessionThroughOpenCode).getMockImplementation() === undefined) {
    vi.mocked(launchExecutionSessionThroughOpenCode).mockResolvedValue({ session, availability, response: null });
  }
  return executeSessionViaGateway({
    projectId: 'project-1', sessionId: 'session-1', mode: 'start', continuationPrompt: 'go',
    fallbackModelIds: input.fallbackModelIds,
    captureResponse: input.captureResponse,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(launchExecutionSessionThroughOpenCode).mockReset();
  vi.mocked(loadGatewaySettings).mockResolvedValue({ mode: 'direct', baseUrl: '', modelMap: {} });
  vi.mocked(listProfiles).mockResolvedValue(ALL_PROVIDERS);
  vi.mocked(reactivateExecutionSession).mockResolvedValue(makeSession('Build a landing page', null));
  vi.mocked(finishExecutionSession).mockResolvedValue(makeSession('Build a landing page', null));
});

describe('router recommendation reaches real execution', () => {
  it('normal website coding selects the coding route and applies it to the session', async () => {
    const result = await run({ instruction: 'Build a landing page' });
    expect(result.gateway).toBe('direct');
    expect(result.selectionSource).toBe('router');
    expect(result.manualOverride).toBe(false);
    expect(result.recommendationModel).toBe('luna-5.6-high');
    expect(result.requestedModel).toBe('luna-5.6-high');
    expect(switchSessionModel).toHaveBeenCalledWith(
      'project-1', 'session-1', expect.objectContaining({ modelId: 'luna-5.6-high' }),
    );
    expect(launchExecutionSessionThroughOpenCode).toHaveBeenCalledTimes(1);
  });

  it('multimodal tasks select Gemini', async () => {
    const result = await run({ instruction: 'Analyze this screenshot and summarize the UI' });
    expect(result.recommendationModel).toBe('gemini-3.1-pro-preview');
    expect(result.requestedModel).toBe('gemini-3.1-pro-preview');
    expect(result.classification.taskType).toBe('multimodal_analysis');
  });

  it('cost-sensitive coding selects Qwen', async () => {
    const result = await run({ instruction: 'Fix the login bug, keep it cheap' });
    expect(result.recommendationModel).toBe('qwen-3.8-max');
    expect(result.requestedModel).toBe('qwen-3.8-max');
  });

  it('records classification, recommendation, selection, gateway and model ref', async () => {
    await run({ instruction: 'Build a landing page' });
    expect(appendSessionEvent).toHaveBeenCalledWith(
      'project-1', 'session-1', 'runtime_launch', expect.any(String), null,
      expect.objectContaining({
        selectedGateway: 'direct',
        taskType: 'frontend',
        routerModel: 'luna-5.6-high',
        selectionSource: 'router',
        manualOverride: 'false',
        selectedModel: 'luna-5.6-high',
      }),
    );
  });
});

describe('manual override wins over the router', () => {
  it('an explicit session model ref is never overwritten', async () => {
    const result = await run({ instruction: 'Build a landing page', bindingRef: 'deepseek/explicit-ref' });
    expect(result.manualOverride).toBe(true);
    expect(result.selectionSource).toBe('explicit-ref');
    expect(result.requestedModel).toBeNull();
    expect(switchSessionModel).not.toHaveBeenCalled();
    expect(launchExecutionSessionThroughOpenCode).toHaveBeenCalledTimes(1);
  });
});

describe('preview and execution agree', () => {
  it('the execution recommendation matches the preview routing for the same task text', async () => {
    const instruction = 'Build a landing page';
    const preview = recommendExecutionPlan(instruction, ALL_MODEL_IDS);
    const result = await run({ instruction });
    expect(result.recommendationModel).toBe(preview.recommendation?.primaryModel ?? null);
    expect(result.classification.taskType).toBe(preview.classification.taskType);
    expect(result.classification.complexity).toBe(preview.classification.complexity);
  });
});

describe('direct execution still works', () => {
  it('defaults to the direct gateway and launches the existing path', async () => {
    const result = await run({ instruction: 'do something' });
    expect(result.gateway).toBe('direct');
    expect(launchExecutionSessionThroughOpenCode).toHaveBeenCalledTimes(1);
    expect(result.failureCode).toBeNull();
  });

  it('falls back safely to direct when no models are configured', async () => {
    vi.mocked(listProfiles).mockResolvedValue([]);
    const result = await run({ instruction: 'Build a landing page' });
    expect(result.gateway).toBe('direct');
    expect(result.recommendationModel).toBeNull();
    expect(switchSessionModel).not.toHaveBeenCalled();
    expect(launchExecutionSessionThroughOpenCode).toHaveBeenCalledTimes(1);
  });
});

describe('development response capture', () => {
  it('persists and returns the runtime response without changing autonomous routing', async () => {
    vi.mocked(launchExecutionSessionThroughOpenCode).mockResolvedValue({
      session: makeSession('Inspect the active project and return its package name.', null),
      availability,
      response: 'promptforge-local',
    });

    const result = await run({
      instruction: 'Inspect the active project and return its package name.',
      captureResponse: true,
    });

    expect(result.response).toBe('promptforge-local');
    expect(launchExecutionSessionThroughOpenCode).toHaveBeenCalledWith(
      'project-1', 'session-1', 'start', 'go', true, false,
    );
    expect(appendSessionEvent).toHaveBeenCalledWith(
      'project-1', 'session-1', 'assistant_note', 'promptforge-local', null,
      expect.objectContaining({ response: 'true' }),
    );
  });
});

describe('approved model fallback execution', () => {
  it('primary succeeds without attempting a fallback', async () => {
    const result = await run({ instruction: 'Build a landing page' });

    expect(result.primaryModel).toBe('luna-5.6-high');
    expect(result.finalModel).toBe('luna-5.6-high');
    expect(result.fallbackUsed).toBe(false);
    expect(result.attempts).toHaveLength(1);
    expect(result.attempts[0]).toMatchObject({ modelId: 'luna-5.6-high', succeeded: true });
    expect(launchExecutionSessionThroughOpenCode).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['quota exhausted', 'QUOTA_EXHAUSTED'],
    ['model unavailable', 'MODEL_UNAVAILABLE'],
    ['provider unavailable', 'PROVIDER_UNAVAILABLE'],
  ] as const)('%s retries the first router-approved fallback', async (_label, code) => {
    vi.mocked(launchExecutionSessionThroughOpenCode)
      .mockRejectedValueOnce(new Error(code))
      .mockResolvedValueOnce({ session: makeSession('Build a landing page', null), availability, response: null });

    const result = await run({ instruction: 'Build a landing page' });

    expect(result.fallbackUsed).toBe(true);
    expect(result.finalModel).toBe('qwen-3.8-max');
    expect(result.attempts.map((attempt) => attempt.modelId)).toEqual(['luna-5.6-high', 'qwen-3.8-max']);
    expect(result.attempts[0]).toMatchObject({ failureCode: code, succeeded: false });
    expect(result.attempts[1]).toMatchObject({ modelId: 'qwen-3.8-max', succeeded: true });
  });

  it('stops on a non-fallback error', async () => {
    vi.mocked(launchExecutionSessionThroughOpenCode).mockRejectedValue(new Error('REQUEST_FAILED'));

    await expect(run({ instruction: 'Build a landing page' })).rejects.toMatchObject({ code: 'REQUEST_FAILED' });
    expect(launchExecutionSessionThroughOpenCode).toHaveBeenCalledTimes(1);
    expect(switchSessionModel).toHaveBeenCalledTimes(1);
  });

  it('preserves fallback order and never uses a model outside the router-approved list', async () => {
    vi.mocked(launchExecutionSessionThroughOpenCode)
      .mockRejectedValueOnce(new Error('QUOTA_EXHAUSTED'))
      .mockRejectedValueOnce(new Error('MODEL_UNAVAILABLE'))
      .mockRejectedValueOnce(new Error('PROVIDER_UNAVAILABLE'))
      .mockResolvedValueOnce({ session: makeSession('Build a landing page', null), availability, response: null });

    const result = await run({
      instruction: 'Build a landing page',
      fallbackModelIds: ['qwen-3.8-max', 'deepseek-v4-flash', 'gemini-3.1-pro-preview', 'not-router-approved'],
    });

    expect(result.fallbackModelIds).toEqual(['qwen-3.8-max', 'deepseek-v4-flash', 'gemini-3.1-pro-preview']);
    expect(result.attempts.map((attempt) => attempt.modelId)).toEqual([
      'luna-5.6-high', 'qwen-3.8-max', 'deepseek-v4-flash', 'gemini-3.1-pro-preview',
    ]);
    expect(result.attempts.some((attempt) => attempt.modelId === 'not-router-approved')).toBe(false);
  });

  it('records fallback success and all attempt metadata', async () => {
    vi.mocked(launchExecutionSessionThroughOpenCode)
      .mockRejectedValueOnce(new Error('QUOTA_EXHAUSTED'))
      .mockResolvedValueOnce({ session: makeSession('Build a landing page', null), availability, response: null });

    const result = await run({ instruction: 'Build a landing page' });

    expect(result.fallbackSummary).toContain('Fallback used:');
    expect(result.fallbackSummary).toContain('quota exhausted');
    expect(appendSessionEvent).toHaveBeenCalledWith(
      'project-1', 'session-1', 'runtime_launch', expect.stringContaining('Fallback used:'), null,
      expect.objectContaining({
        primaryModel: 'luna-5.6-high',
        fallbackCandidates: 'qwen-3.8-max,deepseek-v4-flash,gemini-3.1-pro-preview',
        finalSuccessfulModel: 'qwen-3.8-max',
        fallbackUsed: 'true',
        attempts: expect.stringContaining('QUOTA_EXHAUSTED'),
      }),
    );
  });

  it('returns a clear final error when all approved fallbacks fail', async () => {
    vi.mocked(launchExecutionSessionThroughOpenCode)
      .mockRejectedValueOnce(new Error('QUOTA_EXHAUSTED'))
      .mockRejectedValueOnce(new Error('MODEL_UNAVAILABLE'))
      .mockRejectedValueOnce(new Error('PROVIDER_UNAVAILABLE'))
      .mockRejectedValueOnce(new Error('GATEWAY_UNAVAILABLE'));

    await expect(run({ instruction: 'Build a landing page' }))
      .rejects.toMatchObject({ code: 'GATEWAY_UNAVAILABLE' });
    expect(launchExecutionSessionThroughOpenCode).toHaveBeenCalledTimes(4);
    expect(finishExecutionSession).toHaveBeenCalled();
    expect(appendSessionEvent).toHaveBeenCalledWith(
      'project-1', 'session-1', 'runtime_failure', expect.stringContaining('All approved fallbacks failed'), null,
      expect.objectContaining({ fallbackUsed: 'true', finalSuccessfulModel: '', attempts: expect.any(String) }),
    );
  });

  it('does not silently fallback from an explicit manual model', async () => {
    vi.mocked(launchExecutionSessionThroughOpenCode).mockRejectedValue(new Error('QUOTA_EXHAUSTED'));

    await expect(run({ instruction: 'Build a landing page', bindingRef: 'codex/manual-model' }))
      .rejects.toMatchObject({ code: 'QUOTA_EXHAUSTED' });
    expect(launchExecutionSessionThroughOpenCode).toHaveBeenCalledTimes(1);
    expect(switchSessionModel).not.toHaveBeenCalled();
  });
});
