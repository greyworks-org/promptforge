import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultProfile, type ProviderProfile } from '../schemas/providerProfile';
import type { ExecutionSession } from '../sessions/types';
import { GatewayError } from './errors';

const mocks = vi.hoisted(() => ({
  gatewaySubmit: vi.fn(),
  loadGatewaySettings: vi.fn(),
  listProfiles: vi.fn(),
  getExecutionSession: vi.fn(),
  switchSessionModel: vi.fn(),
  appendSessionEvent: vi.fn(),
  finishExecutionSession: vi.fn(),
  reactivateExecutionSession: vi.fn(),
}));

vi.mock('./gatewaySettings', () => ({
  loadGatewaySettings: mocks.loadGatewaySettings,
  effectiveOmniRouteBaseUrl: vi.fn(() => 'http://omniroute.local/v1'),
}));
vi.mock('../services/settingsService', () => ({ listProfiles: mocks.listProfiles }));
vi.mock('../sessions/executionSessionService', () => ({
  getExecutionSession: mocks.getExecutionSession,
  switchSessionModel: mocks.switchSessionModel,
  appendSessionEvent: mocks.appendSessionEvent,
  finishExecutionSession: mocks.finishExecutionSession,
  reactivateExecutionSession: mocks.reactivateExecutionSession,
  launchExecutionSessionThroughOpenCode: vi.fn(),
}));
vi.mock('./omniRouteGateway', () => ({
  OmniRouteGateway: vi.fn().mockImplementation(function () {
    return { submit: mocks.gatewaySubmit, availability: vi.fn() };
  }),
}));

import { executeSessionViaGateway } from './executeSession';

function profile(providerId: string, modelId: string): ProviderProfile {
  return { ...defaultProfile(), id: `profile-${providerId}`, label: providerId, providerId, baseUrl: `https://${providerId}.example/v1`, modelId };
}

const session = {
  id: 'session-provider-retry',
  projectId: 'project-provider-retry',
  runtime: 'opencode',
  binding: {
    providerId: null, modelId: null, modelRef: null, variant: null,
    runtimeSessionId: null, detectedVersion: null, capabilities: [],
  },
  userInstruction: 'Build a landing page',
} as unknown as ExecutionSession;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadGatewaySettings.mockResolvedValue({ mode: 'omniroute', baseUrl: 'http://omniroute.local/v1', modelMap: { 'luna-5.6-high': 'oc/luna', 'qwen-3.8-max': 'oc/qwen' } });
  mocks.listProfiles.mockResolvedValue([
    profile('openai', 'gpt-5.6-sol'), profile('qwen', 'qwen-3.8-max'), profile('google', 'gemini-3.1-pro'), profile('deepseek', 'deepseek-v4-pro'),
  ]);
  mocks.getExecutionSession.mockResolvedValue(session);
  mocks.switchSessionModel.mockResolvedValue(session);
  mocks.finishExecutionSession.mockResolvedValue(session);
  mocks.reactivateExecutionSession.mockResolvedValue(session);
  mocks.gatewaySubmit.mockResolvedValue({
    started: true,
    pid: null,
    exitCode: null,
    stderr: null,
    gatewayModelRef: 'oc/luna-provider-b',
    content: 'ok',
    providerRoute: {
      semanticModelId: 'luna-5.6-high', executionRef: 'oc/luna-provider-b', providerId: 'provider-b', accountId: 'account-b', state: 'available',
    },
    providerAttempts: [
      {
        route: { semanticModelId: 'luna-5.6-high', executionRef: 'oc/luna-provider-a', providerId: 'provider-a', accountId: 'account-a', state: 'available' },
        failureCode: 'QUOTA_EXHAUSTED', succeeded: false,
      },
      {
        route: { semanticModelId: 'luna-5.6-high', executionRef: 'oc/luna-provider-b', providerId: 'provider-b', accountId: 'account-b', state: 'available' },
        failureCode: null, succeeded: true,
      },
    ],
  });
});

describe('provider retry metadata stays separate from semantic routing', () => {
  it('persists the semantic model, provider route and bounded provider attempts', async () => {
    const result = await executeSessionViaGateway({
      projectId: session.projectId,
      sessionId: session.id,
      mode: 'start',
      continuationPrompt: 'go',
      captureResponse: true,
    });

    expect(result.primaryModel).toBe('luna-5.6-high');
    expect(result.finalModel).toBe('luna-5.6-high');
    expect(result.providerRoute?.providerId).toBe('provider-b');
    expect(result.providerAttempts).toHaveLength(2);
    expect(result.fallbackUsed).toBe(false);
    expect(mocks.appendSessionEvent).toHaveBeenCalledWith(
      session.projectId,
      session.id,
      'runtime_launch',
      expect.any(String),
      null,
      expect.objectContaining({
        semanticModel: 'luna-5.6-high',
        omnirouteExecutionRef: 'oc/luna-provider-b',
        providerRetryCount: '1',
        providerRetryAttempts: expect.stringContaining('provider-a'),
        providerRoute: expect.stringContaining('provider-b'),
      }),
    );
  });

  it('hands control to PromptForge semantic fallback only after provider retries fail', async () => {
    mocks.gatewaySubmit
      .mockRejectedValueOnce(new GatewayError(
        'PROVIDER_UNAVAILABLE',
        'All compatible provider routes failed.',
        [
          { route: { semanticModelId: 'luna-5.6-high', executionRef: 'oc/luna-a', providerId: 'provider-a', accountId: 'account-a', state: 'available' }, failureCode: 'QUOTA_EXHAUSTED', succeeded: false },
          { route: { semanticModelId: 'luna-5.6-high', executionRef: 'oc/luna-b', providerId: 'provider-b', accountId: 'account-b', state: 'available' }, failureCode: 'PROVIDER_UNAVAILABLE', succeeded: false },
          { route: { semanticModelId: 'luna-5.6-high', executionRef: 'oc/luna-c', providerId: 'provider-c', accountId: 'account-c', state: 'available' }, failureCode: 'PROVIDER_UNAVAILABLE', succeeded: false },
        ],
      ))
      .mockResolvedValueOnce({
        started: true, pid: null, exitCode: null, stderr: null, gatewayModelRef: 'oc/qwen', content: 'fallback ok',
        providerRoute: { semanticModelId: 'qwen-3.8-max', executionRef: 'oc/qwen', providerId: 'provider-qwen', accountId: 'account-qwen', state: 'available' },
        providerAttempts: [{
          route: { semanticModelId: 'qwen-3.8-max', executionRef: 'oc/qwen', providerId: 'provider-qwen', accountId: 'account-qwen', state: 'available' },
          failureCode: null, succeeded: true,
        }],
      });

    const result = await executeSessionViaGateway({
      projectId: session.projectId,
      sessionId: session.id,
      mode: 'start',
      continuationPrompt: 'go',
      captureResponse: true,
    });

    expect(mocks.gatewaySubmit).toHaveBeenCalledTimes(2);
    expect(result.primaryModel).toBe('luna-5.6-high');
    expect(result.finalModel).toBe('qwen-3.8-max');
    expect(result.fallbackUsed).toBe(true);
    expect(mocks.appendSessionEvent).toHaveBeenCalledWith(
      session.projectId,
      session.id,
      'runtime_fallback',
      'Fallback used: Luna 5.6 High → Qwen 3.8 Max (provider unavailable).',
      null,
      expect.objectContaining({ primary_model: 'luna-5.6-high', fallback_model: 'qwen-3.8-max' }),
    );
  });
});
