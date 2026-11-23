import type { OpenCodeModel } from './opencodeModels';
import type { RuntimeAvailability } from './runtimeService';
import type { ModelAvailability, ModelAvailabilityState } from '../router/types';

const STATES: readonly ModelAvailabilityState[] = [
  'available', 'unavailable', 'quota_exhausted', 'provider_unavailable', 'unknown',
];

/** Normalize gateway/runtime vocabulary without treating unknown as failure. */
export function normalizeAvailabilityState(value: unknown): ModelAvailabilityState {
  if (typeof value !== 'string') return 'unknown';
  if (STATES.includes(value as ModelAvailabilityState)) return value as ModelAvailabilityState;
  if (value === 'quota' || value === 'rate_limited' || value === 'rate-limit') return 'quota_exhausted';
  if (value === 'provider_down' || value === 'network_unavailable') return 'provider_unavailable';
  if (value === 'configured') return 'unknown';
  return 'unknown';
}

export function availabilityFromRuntime(
  modelId: string,
  runtime: RuntimeAvailability,
): ModelAvailability {
  return {
    modelId,
    state: runtime.installed && runtime.canLaunch ? 'available' : 'provider_unavailable',
    reason: runtime.error ?? undefined,
  };
}

export function availabilityFromOpenCodeModel(
  modelId: string,
  model: OpenCodeModel | undefined,
): ModelAvailability {
  if (model === undefined) return { modelId, state: 'unknown' };
  if (model.available || model.availability === 'available') return { modelId, state: 'available' };
  // OpenCode's configured-only read model is useful evidence, but not a
  // generation probe. Keep it unknown so router priority remains intact.
  return { modelId, state: normalizeAvailabilityState(model.availability) };
}

export function availabilityFromProviderState(
  modelId: string,
  state: unknown,
  reason?: string,
): ModelAvailability {
  return { modelId, state: normalizeAvailabilityState(state), reason };
}
