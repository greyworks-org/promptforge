import { describe, expect, it } from 'vitest';
import {
  availabilityFromOpenCodeModel,
  availabilityFromProviderState,
  availabilityFromRuntime,
  normalizeAvailabilityState,
} from './modelAvailability';

describe('model availability normalization', () => {
  it('normalizes known states and leaves unknown state safe', () => {
    expect(normalizeAvailabilityState('quota')).toBe('quota_exhausted');
    expect(normalizeAvailabilityState('provider_down')).toBe('provider_unavailable');
    expect(normalizeAvailabilityState('configured')).toBe('unknown');
    expect(normalizeAvailabilityState('new-provider-state')).toBe('unknown');
  });

  it('reuses runtime status without a model-generation probe', () => {
    expect(availabilityFromRuntime('luna-5.6-high', {
      runtime: 'codex', binary: 'codex', installed: false, canLaunch: false,
      supportsResume: false, supportsModelRouting: false, version: null,
      capabilities: [], error: 'codex unavailable',
    })).toMatchObject({ modelId: 'luna-5.6-high', state: 'provider_unavailable' });
  });

  it('keeps configured-only OpenCode state unknown', () => {
    expect(availabilityFromOpenCodeModel('qwen-3.8-max', {
      runtime: 'opencode', providerId: 'qwen', modelId: 'qwen', modelRef: 'qwen/qwen',
      displayName: 'Qwen', available: false, configured: true, availability: 'configured',
    })).toMatchObject({ modelId: 'qwen-3.8-max', state: 'unknown' });
  });

  it('accepts quota state from a provider gateway response', () => {
    expect(availabilityFromProviderState('luna-5.6-high', 'quota_exhausted')).toEqual({
      modelId: 'luna-5.6-high', state: 'quota_exhausted', reason: undefined,
    });
  });
});
