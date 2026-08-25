import { PROVIDER_RUNTIME, providerForModel } from '../router/route';
import type { RoutingRecommendation } from '../router/types';
import type { ProviderProfile } from '../schemas/providerProfile';
import type { SessionRuntime } from '../sessions/types';
import { runtimeModelRefForModel } from './directGateway';
import type { GatewaySelection } from './providerGateway';

/**
 * Execution selection resolution (Phase 2).
 *
 * Resolves the final gateway selection by precedence:
 *   1. explicit runtime model reference — authoritative, never overwritten
 *   2. user-selected catalog model
 *   3. router recommendation (only when there is no explicit/selected override)
 *   4. profile/catalog default
 *   5. safe fallback (first available model)
 *
 * Deterministic: identical input produces identical output.
 */
export interface GatewaySelectionInput {
  /** Explicit runtime model reference; highest authority, never overwritten. */
  explicitRuntimeModelRef?: string | null;
  explicitRuntime?: SessionRuntime | null;
  /** User-selected catalog model id (manual picker). */
  selectedModelId?: string | null;
  selectedRuntime?: SessionRuntime | null;
  /** Router recommendation, when present. */
  recommendation?: RoutingRecommendation | null;
  /** Profile/catalog default model id. */
  defaultModelId: string;
  /** Currently available catalog model ids. */
  availableModelIds: string[];
  /** Configured profiles, used to derive runtime model references. */
  profiles?: ProviderProfile[];
}

export function resolveGatewaySelection(input: GatewaySelectionInput): GatewaySelection | null {
  const profiles = input.profiles ?? [];
  const runtimeFor = (modelId: string): SessionRuntime =>
    PROVIDER_RUNTIME[providerForModel(modelId) ?? ''] ?? 'codex';

  // 1. Explicit runtime model reference — authoritative, never overwritten.
  const explicitRef = input.explicitRuntimeModelRef?.trim() ?? '';
  if (explicitRef !== '') {
    return {
      runtime: input.explicitRuntime ?? 'opencode',
      modelRef: explicitRef,
      modelId: null,
      source: 'explicit-ref',
    };
  }

  // 2. User-selected catalog model.
  if (input.selectedModelId != null && input.selectedModelId !== ''
    && input.availableModelIds.includes(input.selectedModelId)) {
    return {
      runtime: input.selectedRuntime ?? runtimeFor(input.selectedModelId),
      modelRef: runtimeModelRefForModel(input.selectedModelId, profiles),
      modelId: input.selectedModelId,
      source: 'selected',
    };
  }

  // 3. Router recommendation, only when no explicit/selected override applies.
  if (input.recommendation != null
    && input.availableModelIds.includes(input.recommendation.primaryModel)) {
    return {
      runtime: input.recommendation.primaryRuntime,
      modelRef: runtimeModelRefForModel(input.recommendation.primaryModel, profiles),
      modelId: input.recommendation.primaryModel,
      source: 'router',
    };
  }

  // 4. Profile/catalog default.
  if (input.availableModelIds.includes(input.defaultModelId)) {
    return {
      runtime: runtimeFor(input.defaultModelId),
      modelRef: runtimeModelRefForModel(input.defaultModelId, profiles),
      modelId: input.defaultModelId,
      source: 'default',
    };
  }

  // 5. Safe fallback: first available model.
  const fallbackModelId = input.availableModelIds[0];
  if (fallbackModelId === undefined) return null;
  return {
    runtime: runtimeFor(fallbackModelId),
    modelRef: runtimeModelRefForModel(fallbackModelId, profiles),
    modelId: fallbackModelId,
    source: 'fallback',
  };
}
