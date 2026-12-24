import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as runtimeService from '../services/runtimeService';
import { invokeIpc } from '../ipc';
import { MODEL_CATALOG } from '../models/catalog';
import { defaultProfile, type ProviderProfile } from '../schemas/providerProfile';
import { classifyTask } from '../router/classify';
import { routeTask } from '../router/route';
import { DirectGateway } from './directGateway';
import { OmniRouteGateway, resolveProviderGateway } from './omniRouteGateway';
import type { GatewayExecutionRequest } from './providerGateway';
import { resolveGatewaySelection } from './selectExecution';

vi.mock('../services/opencodeModels', () => ({ getOpenCodeModelDiscovery: vi.fn() }));
vi.mock('../ipc', () => ({ invokeIpc: vi.fn() }));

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
const OMNI_BASE = 'http://localhost:20128/v1';
const OMNI_MAP = {
  'qwen-3.8-max': 'oc/qwen-3.8-max',
  'gemini-3.1-pro-preview': 'aug/gemini-3.1-pro-preview',
} as Record<string, string>;

function makeRequest(overrides: Partial<GatewayExecutionRequest> = {}): GatewayExecutionRequest {
  return {
    projectId: 'project-gateway',
    runtime: 'opencode',
    projectRoot: '/tmp/project',
    resume: false,
    externalSessionId: null,
    modelRef: null,
    continuationPrompt: null,
    ...overrides,
  };
}

function installedRuntime(): runtimeService.RuntimeAvailability {
  return {
    runtime: 'opencode', binary: 'opencode', installed: true, canLaunch: true,
    supportsResume: true, supportsModelRouting: true, version: '1.0.0',
    capabilities: [], error: null,
  };
}

function okChat(body: unknown = { choices: [{ message: { content: 'ok' } }] }) {
  return { status: 200, body: JSON.stringify(body), latencyMs: 5 };
}

function omniGateway(): OmniRouteGateway {
  return new OmniRouteGateway({ baseUrl: OMNI_BASE, modelMap: OMNI_MAP });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.stubGlobal('fetch', vi.fn(async () => {
    throw new Error('provider route endpoint unavailable');
  }));
});

function stubModelCatalog(ids: string[] | null): void {
  if (ids === null) {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('catalog endpoint unavailable');
    }));
    return;
  }
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    json: async () => ({ data: ids.map((id) => ({ id })) }),
  })));
}

function stubProviderRoutes(routes: unknown[]): void {
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ data: routes }),
  })));
}

describe('DirectGateway wraps the existing direct execution path (unchanged)', () => {
  it('submit delegates to launchRuntimeProcess with identical arguments', async () => {
    const launch = vi.spyOn(runtimeService, 'launchRuntimeProcess').mockResolvedValue({
      started: true, pid: 42, exitCode: null, stderr: null,
    });
    const gateway = new DirectGateway();
    const result = await gateway.submit(makeRequest({ modelRef: 'qwen/qwen-configured' }));
    expect(launch).toHaveBeenCalledWith({
      runtime: 'opencode',
      projectId: 'project-gateway',
      projectRoot: '/tmp/project',
      resume: false,
      externalSessionId: null,
      modelRef: 'qwen/qwen-configured',
      continuationPrompt: null,
    });
    expect(result.started).toBe(true);
  });

  it('Qwen and Gemini direct runtime refs resolve unchanged', () => {
    const gateway = new DirectGateway();
    expect(gateway.runtimeRef('qwen-3.8-max', ALL_PROVIDERS)).toBe('qwen/qwen-configured');
    expect(gateway.runtimeRef('gemini-3.1-pro-preview', ALL_PROVIDERS)).toBe('google/gemini-configured');
    expect(gateway.runtimeRef('unknown-model', ALL_PROVIDERS)).toBeNull();
  });

  it('availability is false when the runtime is not installed', async () => {
    vi.spyOn(runtimeService, 'detectRuntime').mockResolvedValue({
      ...installedRuntime(), installed: false, canLaunch: false, error: 'OpenCode is not installed.',
    });
    const availability = await new DirectGateway().availability({ runtime: 'opencode', modelRef: null });
    expect(availability.available).toBe(false);
  });
});

describe('resolveGatewaySelection precedence (unchanged)', () => {
  it('respects an explicit runtimeModelRef and never overwrites it', () => {
    const recommendation = routeTask(classifyTask('Fix responsive layout'), ALL_MODEL_IDS);
    const selection = resolveGatewaySelection({
      explicitRuntimeModelRef: 'qwen/explicit-model',
      selectedModelId: 'deepseek-v4-flash',
      recommendation,
      defaultModelId: 'gemini-3.1-pro-preview',
      availableModelIds: ALL_MODEL_IDS,
      profiles: ALL_PROVIDERS,
    })!;
    expect(selection.source).toBe('explicit-ref');
    expect(selection.modelRef).toBe('qwen/explicit-model');
  });

  it('uses the router recommendation only when there is no explicit/selected override', () => {
    const recommendation = routeTask(classifyTask('Fix responsive layout'), ALL_MODEL_IDS)!;
    const selection = resolveGatewaySelection({
      recommendation,
      defaultModelId: 'gemini-3.1-pro-preview',
      availableModelIds: ALL_MODEL_IDS,
      profiles: ALL_PROVIDERS,
    })!;
    expect(selection.source).toBe('router');
    expect(selection.modelId).toBe(recommendation.primaryModel);
  });

  it('uses the safe fallback and returns null with no configured models', () => {
    const fallback = resolveGatewaySelection({
      recommendation: null,
      defaultModelId: 'gemini-3.1-pro-preview',
      availableModelIds: ['qwen-3.8-max'],
      profiles: ALL_PROVIDERS,
    })!;
    expect(fallback.source).toBe('fallback');
    expect(resolveGatewaySelection({
      recommendation: null,
      defaultModelId: 'gemini-3.1-pro-preview',
      availableModelIds: [],
      profiles: [],
    })).toBeNull();
  });
});

describe('gateway selection by mode', () => {
  it('direct mode uses DirectGateway (default)', () => {
    expect(resolveProviderGateway()).toBeInstanceOf(DirectGateway);
    expect(resolveProviderGateway({ mode: 'direct' })).toBeInstanceOf(DirectGateway);
  });

  it('omniroute mode uses OmniRouteGateway when configured', () => {
    const gateway = resolveProviderGateway({ mode: 'omniroute', omniRouteBaseUrl: OMNI_BASE });
    expect(gateway).toBeInstanceOf(OmniRouteGateway);
  });

  it('auto mode uses OmniRoute only when healthy', () => {
    const healthy = resolveProviderGateway({ mode: 'auto', omniRouteBaseUrl: OMNI_BASE, omniRouteAvailable: true });
    expect(healthy).toBeInstanceOf(OmniRouteGateway);
  });

  it('auto mode falls back to Direct when OmniRoute is unavailable', () => {
    const down = resolveProviderGateway({ mode: 'auto', omniRouteBaseUrl: OMNI_BASE, omniRouteAvailable: false });
    expect(down).toBeInstanceOf(DirectGateway);
    const unconfigured = resolveProviderGateway({ mode: 'auto', omniRouteAvailable: true });
    expect(unconfigured).toBeInstanceOf(DirectGateway);
  });

  it('omniroute mode without configuration fails clearly', () => {
    expect(() => resolveProviderGateway({ mode: 'omniroute' }))
      .toThrowError(/no base URL is configured/i);
  });
});

describe('OmniRouteGateway.submit sends the approved model reference', () => {
  it('sends the mapped OmniRoute ref for the PromptForge-selected model', async () => {
    vi.mocked(invokeIpc).mockResolvedValue(okChat());
    const result = await omniGateway().submit(makeRequest({
      modelId: 'qwen-3.8-max',
      messages: [{ role: 'user', content: 'Fix the layout bug.' }],
    }));
    expect(invokeIpc).toHaveBeenCalledWith('provider_chat', expect.objectContaining({
      baseUrl: OMNI_BASE,
      modelId: 'oc/qwen-3.8-max',
    }));
    expect(result.started).toBe(true);
    expect(result.gatewayModelRef).toBe('oc/qwen-3.8-max');
    expect(result.content).toBe('ok');
  });

  it('extracts output text from an OpenAI-compatible response variant', async () => {
    vi.mocked(invokeIpc).mockResolvedValue(okChat({ output_text: 'ok' }));
    const result = await omniGateway().submit(makeRequest({
      modelId: 'qwen-3.8-max',
      messages: [{ role: 'user', content: 'go' }],
    }));
    expect(result.content).toBe('ok');
  });

  it('preserves the PromptForge-selected model (no arbitrary substitution)', async () => {
    vi.mocked(invokeIpc).mockResolvedValue(okChat());
    await omniGateway().submit(makeRequest({ modelId: 'gemini-3.1-pro-preview', messages: [{ role: 'user', content: 'go' }] }));
    expect(invokeIpc).toHaveBeenCalledWith('provider_chat', expect.objectContaining({
      modelId: 'aug/gemini-3.1-pro-preview',
    }));
  });

  it('cannot select an arbitrary model when no mapping exists', async () => {
    vi.mocked(invokeIpc).mockResolvedValue(okChat());
    await expect(omniGateway().submit(makeRequest({
      modelId: 'unmapped-model', messages: [{ role: 'user', content: 'go' }],
    }))).rejects.toMatchObject({ code: 'INVALID_MODEL_REF' });
    expect(invokeIpc).not.toHaveBeenCalled();
  });

  it('an explicit runtimeModelRef still wins over the mapping', async () => {
    vi.mocked(invokeIpc).mockResolvedValue(okChat());
    await omniGateway().submit(makeRequest({
      modelId: 'qwen-3.8-max',
      modelRef: 'explicit/custom-ref',
      messages: [{ role: 'user', content: 'go' }],
    }));
    expect(invokeIpc).toHaveBeenCalledWith('provider_chat', expect.objectContaining({ modelId: 'explicit/custom-ref' }));
  });

  it('retries another provider route for the same semantic model after quota exhaustion', async () => {
    stubProviderRoutes([
      { providerId: 'provider-a', accountId: 'account-a', modelRef: 'route/provider-a', modelId: 'qwen-3.8-max', available: true },
      { providerId: 'provider-b', accountId: 'account-b', modelRef: 'route/provider-b', modelId: 'qwen-3.8-max', available: true },
    ]);
    vi.mocked(invokeIpc)
      .mockRejectedValueOnce(new Error('HTTP 429 — provider quota exhausted'))
      .mockResolvedValueOnce(okChat('ok'));

    const result = await omniGateway().submit(makeRequest({
      modelId: 'qwen-3.8-max', messages: [{ role: 'user', content: 'go' }],
    }));

    expect(vi.mocked(invokeIpc)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(invokeIpc).mock.calls.map((call) => (call[1] as { modelId: string }).modelId))
      .toEqual(['route/provider-a', 'route/provider-b']);
    expect(result.providerRoute).toMatchObject({ semanticModelId: 'qwen-3.8-max', providerId: 'provider-b', accountId: 'account-b' });
    expect(result.providerAttempts?.map((attempt) => attempt.failureCode)).toEqual(['QUOTA_EXHAUSTED', null]);
  });

  it('skips a provider route known unavailable and uses the next active route', async () => {
    stubProviderRoutes([
      { providerId: 'provider-a', accountId: 'account-a', modelRef: 'route/provider-a', modelId: 'qwen-3.8-max', status: 'unavailable' },
      { providerId: 'provider-b', accountId: 'account-b', modelRef: 'route/provider-b', modelId: 'qwen-3.8-max', status: 'active' },
    ]);
    vi.mocked(invokeIpc).mockResolvedValue(okChat('ok'));

    const result = await omniGateway().submit(makeRequest({ modelId: 'qwen-3.8-max', messages: [{ role: 'user', content: 'go' }] }));

    expect(vi.mocked(invokeIpc)).toHaveBeenCalledTimes(1);
    expect(result.providerAttempts?.map((attempt) => attempt.failureCode)).toEqual(['PROVIDER_UNAVAILABLE', null]);
    expect(result.providerRoute?.providerId).toBe('provider-b');
  });

  it('normalizes auth failure and does not retry a second provider account', async () => {
    stubProviderRoutes([
      { providerId: 'provider-a', accountId: 'account-a', modelRef: 'route/provider-a', modelId: 'qwen-3.8-max', available: true },
      { providerId: 'provider-b', accountId: 'account-b', modelRef: 'route/provider-b', modelId: 'qwen-3.8-max', available: true },
    ]);
    vi.mocked(invokeIpc).mockRejectedValue(Object.assign(new Error('HTTP 401 — auth failed'), { class: 'auth' }));

    await expect(omniGateway().submit(makeRequest({ modelId: 'qwen-3.8-max', messages: [{ role: 'user', content: 'go' }] })))
      .rejects.toMatchObject({ code: 'AUTH_FAILURE' });
    expect(vi.mocked(invokeIpc)).toHaveBeenCalledTimes(1);
  });

  it('retries temporary upstream failure, but never exceeds the provider attempt bound', async () => {
    stubProviderRoutes([
      { providerId: 'provider-a', modelRef: 'route/a', modelId: 'qwen-3.8-max', available: true },
      { providerId: 'provider-b', modelRef: 'route/b', modelId: 'qwen-3.8-max', available: true },
      { providerId: 'provider-c', modelRef: 'route/c', modelId: 'qwen-3.8-max', available: true },
      { providerId: 'provider-d', modelRef: 'route/d', modelId: 'qwen-3.8-max', available: true },
    ]);
    vi.mocked(invokeIpc).mockRejectedValue(new Error('HTTP 503 — upstream temporarily unavailable'));

    await expect(omniGateway().submit(makeRequest({ modelId: 'qwen-3.8-max', messages: [{ role: 'user', content: 'go' }] })))
      .rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(vi.mocked(invokeIpc)).toHaveBeenCalledTimes(3);
  });

  it('rejects provider data that names a different semantic model', async () => {
    stubProviderRoutes([
      { providerId: 'provider-qwen', accountId: 'account-qwen', modelRef: 'route/qwen', modelId: 'qwen-3.8-max', available: true },
    ]);

    await expect(omniGateway().submit(makeRequest({
      modelId: 'gemini-3.1-pro-preview', messages: [{ role: 'user', content: 'go' }],
    }))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(vi.mocked(invokeIpc)).not.toHaveBeenCalled();
  });
});

describe('OmniRouteGateway availability (non-generative) + error normalization', () => {
  it('uses the model catalog without a generation request when supported', async () => {
    stubModelCatalog(['oc/qwen-3.8-max', 'aug/gemini-3.1-pro-preview']);
    const availability = await omniGateway().availability({
      runtime: 'opencode', modelRef: null, modelId: 'qwen-3.8-max',
    });
    expect(availability.available).toBe(true);
    expect(availability.reason).toBeNull();
    expect(invokeIpc).not.toHaveBeenCalled();
  });

  it('reports unavailable when the model is not in the catalog (no generation)', async () => {
    stubModelCatalog(['aug/gemini-3.1-pro-preview']);
    const availability = await omniGateway().availability({
      runtime: 'opencode', modelRef: null, modelId: 'qwen-3.8-max',
    });
    expect(availability.available).toBe(false);
    expect(availability.reason).toContain('MODEL_UNAVAILABLE');
    expect(invokeIpc).not.toHaveBeenCalled();
  });

  it('falls back to a minimal probe when no catalog endpoint is available', async () => {
    stubModelCatalog(null);
    vi.mocked(invokeIpc).mockResolvedValue(okChat());
    const availability = await omniGateway().availability({
      runtime: 'opencode', modelRef: null, modelId: 'qwen-3.8-max',
    });
    expect(availability.available).toBe(true);
    expect(invokeIpc).toHaveBeenCalledTimes(1);
  });

  it('availability normalizes a failing probe', async () => {
    stubModelCatalog(null);
    vi.mocked(invokeIpc).mockRejectedValue(new Error('HTTP 404 — http_api: model not found'));
    const availability = await omniGateway().availability({
      runtime: 'opencode', modelRef: null, modelId: 'qwen-3.8-max',
    });
    expect(availability.available).toBe(false);
    expect(availability.reason).toContain('MODEL_UNAVAILABLE');
  });

  it('availability is false when not configured', async () => {
    const availability = await new OmniRouteGateway({ baseUrl: '', modelMap: {} })
      .availability({ runtime: 'opencode', modelRef: null });
    expect(availability.available).toBe(false);
  });

  it('normalizes auth failures', async () => {
    vi.mocked(invokeIpc).mockRejectedValue(
      Object.assign(new Error('HTTP 401 — auth: invalid api key'), { class: 'auth' }),
    );
    await expect(omniGateway().submit(makeRequest({ modelId: 'qwen-3.8-max', messages: [{ role: 'user', content: 'go' }] })))
      .rejects.toMatchObject({ code: 'AUTH_FAILURE' });
  });

  it('normalizes quota exhaustion', async () => {
    vi.mocked(invokeIpc).mockRejectedValue(new Error('HTTP 429 — http_api: rate limit exceeded'));
    await expect(omniGateway().submit(makeRequest({ modelId: 'qwen-3.8-max', messages: [{ role: 'user', content: 'go' }] })))
      .rejects.toMatchObject({ code: 'QUOTA_EXHAUSTED' });
  });

  it('normalizes model-unavailable submissions', async () => {
    vi.mocked(invokeIpc).mockRejectedValue(new Error('HTTP 404 — http_api: unknown model'));
    await expect(omniGateway().submit(makeRequest({ modelId: 'qwen-3.8-max', messages: [{ role: 'user', content: 'go' }] })))
      .rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
  });

  it('normalizes gateway-unreachable errors', async () => {
    vi.mocked(invokeIpc).mockRejectedValue(
      Object.assign(new Error('Connection failed — check the base URL and your network.'), { class: 'network' }),
    );
    await expect(omniGateway().submit(makeRequest({ modelId: 'qwen-3.8-max', messages: [{ role: 'user', content: 'go' }] })))
      .rejects.toMatchObject({ code: 'GATEWAY_UNAVAILABLE' });
  });
});
