import { MODEL_CATALOG, catalogModel, resolveCatalogModel } from '../models/catalog';
import { PROFILES, validateProfileCompatibility } from '../profiles/registry';
import type { ProviderProfile } from '../schemas/providerProfile';
import type { SessionRuntime } from '../sessions/types';
import type {
  ExecutionPlanRecommendation,
  ExplicitSelection,
  ResolvedExecutionSelection,
  RoutingRecommendation,
  RouterReasoningEffort,
  TaskClassification,
} from './types';
import { classifyTask } from './classify';

/**
 * Deterministic routing recommendation (Phase 1 intent routing).
 *
 * Routes among the models already present in the PromptForge catalog using
 * explicit preference orders plus catalog metadata. Providers that are not
 * configured (or not in the catalog, e.g. 'claude') are simply skipped, which
 * implements the "if available" rules without any extra infrastructure. No LLM
 * is called to decide routing.
 */

/** Preferred agent runtime per provider (existing PromptForge pairings). */
export const PROVIDER_RUNTIME: Record<string, SessionRuntime> = {
  openai: 'codex',
  qwen: 'qwen-code',
  deepseek: 'claude-code',
  google: 'opencode',
};

/**
 * Normalizes catalog model ids to the `target_model` names used by the profile
 * registry. The catalog and the registry do not name models 1:1, so a profile is
 * recommended only when this mapping plus the runtime resolves to a registry
 * profile that passes `validateProfileCompatibility`; otherwise no profile is
 * recommended rather than an invalid one.
 */
const CATALOG_TO_PROFILE_MODEL: Record<string, string> = {
  'luna-5.6-high': 'gpt-5.6-sol',
  'qwen-3.8-max': 'qwen-3.8-max',
  'deepseek-v4-flash': 'deepseek-v4-pro',
  'gemini-3.1-pro-preview': 'gemini-3.1-pro',
};

export function resolveRecommendedProfile(modelId: string, runtime: SessionRuntime): string | null {
  const targetModel = CATALOG_TO_PROFILE_MODEL[modelId];
  if (targetModel === undefined) return null;
  const match = Object.values(PROFILES).find(
    (profile) => profile.target_model === targetModel && profile.agent_runtime === runtime,
  );
  if (match === undefined) return null;
  return validateProfileCompatibility(targetModel, runtime, match.profile_id).ok
    ? match.profile_id
    : null;
}

/**
 * Provider preference orders per routing category. 'claude' is intentionally
 * present to honour the "Claude if available" rules; it is skipped today
 * because no Claude model exists in the catalog.
 */
const CODING_ORDER = ['openai', 'claude', 'qwen', 'deepseek', 'google'] as const;
const CONTEXT_MULTIMODAL_ORDER = ['google', 'claude', 'openai', 'qwen', 'deepseek'] as const;
const RESEARCH_ORDER = ['google', 'openai', 'claude', 'qwen', 'deepseek'] as const;
const COST_CODING_ORDER = ['qwen', 'deepseek', 'openai', 'google'] as const;
const CONTENT_ORDER = ['google', 'openai', 'qwen', 'deepseek'] as const;
const DEFAULT_ORDER = ['openai', 'google', 'qwen', 'deepseek'] as const;

/** Capability preference for choosing a verifier distinct from the primary. */
const VERIFIER_ORDER = ['google', 'openai', 'qwen', 'deepseek'] as const;

export function providerForModel(modelId: string): string | null {
  return MODEL_CATALOG.find((model) => model.id === modelId)?.providerId ?? null;
}

function modelIdForProvider(providerId: string, availableModelIds: string[]): string | null {
  const model = MODEL_CATALOG.find((candidate) => candidate.providerId === providerId);
  if (model === undefined) return null;
  return availableModelIds.includes(model.id) ? model.id : null;
}

/** Filter a provider preference order down to available providers, in order. */
function availableProvidersInOrder(
  order: readonly string[],
  availableModelIds: string[],
): string[] {
  return order.filter((provider) => modelIdForProvider(provider, availableModelIds) !== null);
}

function orderForClassification(classification: TaskClassification): readonly string[] {
  const { flags, preferences, taskType } = classification;
  if (flags.needsCoding && preferences.costSensitivity === 'high') {
    // Cost-sensitive coding escalates to the general coding order only when
    // the complexity requires a stronger model.
    return classification.complexity === 'high' ? CODING_ORDER : COST_CODING_ORDER;
  }
  // Research is the more specific intent, so it precedes the large-context branch.
  if (flags.needsResearch) return RESEARCH_ORDER;
  if (flags.needsMultimodal || flags.needsLargeContext) return CONTEXT_MULTIMODAL_ORDER;
  if (flags.needsCoding) return CODING_ORDER;
  if (taskType === 'content') return CONTENT_ORDER;
  return DEFAULT_ORDER;
}

function reasoningEffortFor(complexity: TaskClassification['complexity']): RouterReasoningEffort {
  if (complexity === 'low') return 'medium';
  if (complexity === 'high') return 'maximum';
  return 'high';
}

function verificationFor(classification: TaskClassification): string[] {
  const { flags } = classification;
  if (!flags.needsCoding) {
    return flags.needsBrowserVerification ? ['manual-review', 'browser'] : ['manual-review'];
  }
  const verification = ['build', 'typecheck'];
  if (flags.needsTests) verification.push('test');
  if (flags.needsBrowserVerification) verification.push('browser');
  return verification;
}

function rationaleFor(
  classification: TaskClassification,
  modelLabel: string,
  topPreferenceSatisfied: boolean,
): string {
  const { flags, preferences, complexity } = classification;
  if (flags.needsCoding && preferences.costSensitivity === 'high' && complexity !== 'high') {
    return `${modelLabel} selected because the task is cost-sensitive coding with ${complexity} complexity.`;
  }
  if (flags.needsResearch) {
    return `${modelLabel} selected because the task is research/analysis needing strong reasoning.`;
  }
  if (flags.needsMultimodal || flags.needsLargeContext) {
    return `${modelLabel} selected because the task requires multimodal analysis and large context.`;
  }
  if (flags.needsCoding) {
    return `${modelLabel} selected because this is a repository coding task requiring verification.`;
  }
  if (!topPreferenceSatisfied) {
    return `${modelLabel} selected as the best available model for this task.`;
  }
  return `${modelLabel} selected as the strongest available fit for this task.`;
}

function confidenceFor(
  classification: TaskClassification,
  order: readonly string[],
  primaryProvider: string,
): number {
  let confidence = 0.55;
  if (classification.taskType !== 'other') confidence += 0.15;
  const dominant = [
    classification.flags.needsCoding,
    classification.flags.needsResearch,
    classification.flags.needsMultimodal,
  ].filter(Boolean).length;
  confidence += dominant === 1 ? 0.1 : 0.05;
  if (order[0] === primaryProvider) confidence += 0.1;
  return Math.round(Math.min(confidence, 0.95) * 100) / 100;
}

/**
 * Recommend an execution plan for a classification, restricted to the models
 * that are actually available. Returns null when nothing can be routed.
 */
export function routeTask(
  classification: TaskClassification,
  availableModelIds: string[],
): RoutingRecommendation | null {
  const order = orderForClassification(classification);
  const providers = availableProvidersInOrder(order, availableModelIds);
  const primaryProvider = providers[0];
  if (primaryProvider === undefined) return null;

  const primaryModel = modelIdForProvider(primaryProvider, availableModelIds)!;
  const primaryRuntime = PROVIDER_RUNTIME[primaryProvider] ?? 'codex';
  const profile = resolveRecommendedProfile(primaryModel, primaryRuntime);

  const fallbackModels = providers
    .slice(1)
    .map((provider) => modelIdForProvider(provider, availableModelIds))
    .filter((modelId): modelId is string => modelId !== null);

  const verifierProvider = VERIFIER_ORDER.find(
    (provider) => provider !== primaryProvider
      && modelIdForProvider(provider, availableModelIds) !== null,
  );
  const verifierModel = verifierProvider === undefined
    ? null
    : modelIdForProvider(verifierProvider, availableModelIds);

  const modelLabel = catalogModel(primaryModel)?.displayName ?? primaryModel;
  const topPreferenceSatisfied = order[0] === primaryProvider;

  return {
    primaryModel,
    primaryRuntime,
    fallbackModels,
    verifierModel,
    reasoningEffort: reasoningEffortFor(classification.complexity),
    profile,
    verification: verificationFor(classification),
    rationale: rationaleFor(classification, modelLabel, topPreferenceSatisfied),
    confidence: confidenceFor(classification, order, primaryProvider),
  };
}

/** Classify a raw task description and route it in one deterministic step. */
export function recommendExecutionPlan(
  rawText: string,
  availableModelIds: string[],
): ExecutionPlanRecommendation {
  const classification = classifyTask(rawText);
  return { classification, recommendation: routeTask(classification, availableModelIds) };
}

/** Catalog model ids whose provider profile is fully configured. */
export function availableCatalogModelIds(profiles: ProviderProfile[]): string[] {
  return MODEL_CATALOG
    .filter((model) => resolveCatalogModel(model.id, profiles).ok)
    .map((model) => model.id);
}

/**
 * Resolve the final execution selection by precedence:
 *   1. explicit user-selected model/runtime (runtimeModelRef)
 *   2. router recommendation
 *   3. current catalog default
 *   4. safe fallback (first available model)
 * Manual selection is authoritative and is never replaced by the router.
 */
export function resolveExecutionSelection(input: {
  explicit: ExplicitSelection | null;
  recommendation: RoutingRecommendation | null;
  defaultModelId: string;
  availableModelIds: string[];
}): ResolvedExecutionSelection | null {
  const { explicit, recommendation, defaultModelId, availableModelIds } = input;

  // 1. Explicit manual selection wins, unchanged.
  if (explicit !== null && explicit.modelId != null && explicit.modelId !== '') {
    if (availableModelIds.includes(explicit.modelId)) {
      const runtime = explicit.runtime
        ?? PROVIDER_RUNTIME[providerForModel(explicit.modelId) ?? '']
        ?? 'codex';
      return {
        modelId: explicit.modelId,
        runtime,
        source: 'explicit',
        runtimeModelRef: explicit.runtimeModelRef ?? null,
      };
    }
  }

  // 2. Router recommendation, when routable and available.
  if (recommendation !== null && availableModelIds.includes(recommendation.primaryModel)) {
    return {
      modelId: recommendation.primaryModel,
      runtime: recommendation.primaryRuntime,
      source: 'router',
      runtimeModelRef: null,
    };
  }

  // 3. Catalog default, when available.
  if (availableModelIds.includes(defaultModelId)) {
    return {
      modelId: defaultModelId,
      runtime: PROVIDER_RUNTIME[providerForModel(defaultModelId) ?? ''] ?? 'codex',
      source: 'default',
      runtimeModelRef: null,
    };
  }

  // 4. Safe fallback: first available model.
  const fallbackModelId = availableModelIds[0];
  if (fallbackModelId === undefined) return null;
  return {
    modelId: fallbackModelId,
    runtime: PROVIDER_RUNTIME[providerForModel(fallbackModelId) ?? ''] ?? 'codex',
    source: 'fallback',
    runtimeModelRef: null,
  };
}
