import { MODEL_CATALOG, catalogModel, resolveCatalogModel } from '../models/catalog';
import { PROFILES, validateProfileCompatibility } from '../profiles/registry';
import type { ProviderProfile } from '../schemas/providerProfile';
import type { SessionRuntime } from '../sessions/types';
import type {
  ExecutionPlanRecommendation,
  ExplicitSelection,
  ResolvedExecutionSelection,
  RoutingRecommendation,
  ModelAvailability,
  ModelAvailabilityState,
  PreExecutionSelection,
  PreExecutionSelectionMetadata,
  RouterReasoningEffort,
  TaskClassification,
} from './types';
import { classifyTask } from './classify';
import type { HistoricalExecutionOutcome } from './performance';
import { historicalPerformanceSignal, historicalReason } from './performance';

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

const UNAVAILABLE_STATES: readonly ModelAvailabilityState[] = [
  'unavailable', 'quota_exhausted', 'provider_unavailable',
];

function modelAvailability(
  modelId: string,
  items: ModelAvailability[],
): ModelAvailabilityState {
  return items.find((item) => item.modelId === modelId)?.state ?? 'unknown';
}

function availabilityMap(items: ModelAvailability[], candidateModels: string[]): Record<string, ModelAvailabilityState> {
  return Object.fromEntries(candidateModels.map((modelId) => [modelId, modelAvailability(modelId, items)]));
}

function availabilityReason(state: ModelAvailabilityState): string {
  if (state === 'quota_exhausted') return 'quota unavailable';
  if (state === 'provider_unavailable') return 'provider unavailable';
  if (state === 'unavailable') return 'unavailable';
  if (state === 'available') return 'available';
  return 'availability unknown';
}

function candidateScore(
  modelId: string,
  index: number,
  candidateCount: number,
  classification: TaskClassification | null,
): number {
  const model = catalogModel(modelId);
  if (model === null) return candidateCount - index;

  // Router order remains the tie breaker. Suitability and quality only move a
  // candidate when the classification gives a concrete reason to do so.
  let score = (candidateCount - index) * 10;
  if (classification?.flags.needsCoding) {
    score += model.providerId === 'google' ? 0 : 4;
  }
  if (classification?.flags.needsResearch || classification?.flags.needsMultimodal || classification?.flags.needsLargeContext) {
    score += model.providerId === 'google' ? 8 : model.providerId === 'openai' ? 4 : 1;
  }
  if (classification?.complexity === 'high') {
    score += model.qualityRank * 8;
  } else if (classification?.preferences.costSensitivity === 'high') {
    const costScore = model.costTier === 'low' ? 14 : model.costTier === 'medium' ? 18 : 0;
    score += costScore;
  }
  return score;
}

function selectionReason(
  selectedModel: string,
  primaryModel: string,
  primaryState: ModelAvailabilityState,
  classification: TaskClassification | null,
  historyReason: string | null = null,
): string {
  const selectedLabel = catalogModel(selectedModel)?.displayName ?? selectedModel;
  const primaryLabel = catalogModel(primaryModel)?.displayName ?? primaryModel;
  const costSensitive = classification?.preferences.costSensitivity === 'high' && classification.complexity !== 'high';
  const cost = classification?.preferences.costSensitivity === 'high' && classification.complexity !== 'high'
    ? ', lower cost'
    : '';
  const suitability = classification?.flags.needsCoding ? 'suitable for this coding task' : 'suitable for this task';
  if (selectedModel !== primaryModel) {
    if (historyReason !== null) return `${primaryLabel} reordered: ${historyReason} ${selectedLabel} selected.`;
    const skipReason = UNAVAILABLE_STATES.includes(primaryState) || !costSensitive
      ? availabilityReason(primaryState)
      : 'lower cost';
    return `${primaryLabel} skipped: ${skipReason}. ${selectedLabel} selected.`;
  }
  return `${selectedLabel} selected: ${suitability}${cost}, ${availabilityReason(primaryState)}.`;
}

/**
 * Selects a concrete model before execution. Router candidates are the only
 * automatic candidate set. Unknown state never removes a candidate.
 */
export function selectPreExecutionModel(input: {
  explicit: ExplicitSelection | null;
  recommendation: RoutingRecommendation | null;
  classification?: TaskClassification | null;
  availability: ModelAvailability[];
  configuredModelIds: string[];
  historicalOutcomes?: HistoricalExecutionOutcome[];
}): PreExecutionSelection | null {
  const {
    explicit, recommendation, classification = null, availability, configuredModelIds,
    historicalOutcomes = [],
  } = input;
  const configured = new Set(configuredModelIds);

  if (explicit?.modelId) {
    const state = modelAvailability(explicit.modelId, availability);
    if (!configured.has(explicit.modelId) || UNAVAILABLE_STATES.includes(state)) {
      const label = catalogModel(explicit.modelId)?.displayName ?? explicit.modelId;
      throw new Error(`Manual model selection unavailable: ${label}.`);
    }
    const runtime = explicit.runtime
      ?? PROVIDER_RUNTIME[providerForModel(explicit.modelId) ?? '']
      ?? 'codex';
    const candidateModels = recommendation === null
      ? [explicit.modelId]
      : [...new Set([recommendation.primaryModel, ...recommendation.fallbackModels])];
    const metadata: PreExecutionSelectionMetadata = {
      routerPrimary: recommendation?.primaryModel ?? explicit.modelId,
      candidateModels,
      availability: availabilityMap(availability, candidateModels),
      finalModel: explicit.modelId,
      primarySkipped: false,
      reason: `${catalogModel(explicit.modelId)?.displayName ?? explicit.modelId} selected by manual override.`,
      historyAdjusted: false,
      historyReason: null,
    };
    return { modelId: explicit.modelId, runtime, source: 'explicit', runtimeModelRef: explicit.runtimeModelRef ?? null, metadata };
  }

  if (recommendation !== null) {
    const candidateModels = [...new Set([recommendation.primaryModel, ...recommendation.fallbackModels])];
    const eligible = candidateModels.filter((modelId) => !UNAVAILABLE_STATES.includes(modelAvailability(modelId, availability)));
    if (eligible.length === 0) return null;
    const ranked = eligible.map((modelId) => {
      const signal = classification === null ? null : historicalPerformanceSignal(modelId, classification, historicalOutcomes);
      return {
        modelId,
        baseScore: candidateScore(modelId, candidateModels.indexOf(modelId), candidateModels.length, classification),
        historicalScore: signal?.score ?? 0,
        signal,
      };
    });
    const baseWinner = [...ranked].sort(
      (left, right) => right.baseScore - left.baseScore || candidateModels.indexOf(left.modelId) - candidateModels.indexOf(right.modelId),
    )[0];
    const winner = [...ranked].sort(
      (left, right) => right.baseScore + right.historicalScore - (left.baseScore + left.historicalScore)
        || candidateModels.indexOf(left.modelId) - candidateModels.indexOf(right.modelId),
    )[0];
    const historyAdjusted = winner.modelId !== baseWinner.modelId && winner.signal !== null;
    const selectedModel = winner.modelId;
    const winnerHistoryReason = historyAdjusted && winner.signal !== null
      ? historicalReason(winner.signal, classification?.taskType ?? 'other')
      : null;
    const primaryState = modelAvailability(recommendation.primaryModel, availability);
    const runtime = PROVIDER_RUNTIME[providerForModel(selectedModel) ?? ''] ?? 'codex';
    const metadata: PreExecutionSelectionMetadata = {
      routerPrimary: recommendation.primaryModel,
      candidateModels,
      availability: availabilityMap(availability, candidateModels),
      finalModel: selectedModel,
      primarySkipped: selectedModel !== recommendation.primaryModel,
      reason: selectionReason(selectedModel, recommendation.primaryModel, primaryState, classification, winnerHistoryReason),
      historyAdjusted,
      historyReason: winnerHistoryReason,
    };
    return { modelId: selectedModel, runtime, source: 'router', runtimeModelRef: null, metadata };
  }

  const fallback = configuredModelIds.find((modelId) => !UNAVAILABLE_STATES.includes(modelAvailability(modelId, availability)));
  if (fallback === undefined) return null;
  const metadata: PreExecutionSelectionMetadata = {
    routerPrimary: fallback,
    candidateModels: [fallback],
    availability: availabilityMap(availability, [fallback]),
    finalModel: fallback,
    primarySkipped: false,
    reason: `${catalogModel(fallback)?.displayName ?? fallback} selected as the configured fallback, ${availabilityReason(modelAvailability(fallback, availability))}.`,
    historyAdjusted: false,
    historyReason: null,
  };
  return {
    modelId: fallback,
    runtime: PROVIDER_RUNTIME[providerForModel(fallback) ?? ''] ?? 'codex',
    source: 'fallback',
    runtimeModelRef: null,
    metadata,
  };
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

export interface ResolvedExecutionPlan extends ExecutionPlanRecommendation {
  selection: PreExecutionSelection | null;
}

/**
 * Resolve the same recommendation and pre-execution selection used by the
 * preview. Availability is intentionally unknown here because configured
 * model identity is the only non-generative evidence available at compile
 * time. Runtime availability is applied again immediately before execution.
 */
export function recommendAndSelectExecutionPlan(
  rawText: string,
  configuredModelIds: string[],
  explicit: ExplicitSelection | null = null,
  historicalOutcomes: HistoricalExecutionOutcome[] = [],
): ResolvedExecutionPlan {
  const availableModelIds = [...new Set(configuredModelIds)];
  const routed = recommendExecutionPlan(rawText, availableModelIds);
  const hasExplicitModel = Boolean(explicit?.modelId?.trim());
  const hasExplicitRuntime = Boolean(explicit?.runtime);
  const effectiveExplicit = hasExplicitModel || hasExplicitRuntime ? explicit : null;
  const manualRuntime = explicit?.runtime;
  const selection = selectPreExecutionModel({
    classification: routed.classification,
    explicit: effectiveExplicit?.modelId ? effectiveExplicit : null,
    recommendation: routed.recommendation,
    availability: routed.recommendation === null
      ? availableModelIds.map((modelId) => ({ modelId, state: 'unknown' as const }))
      : [...new Set([routed.recommendation.primaryModel, ...routed.recommendation.fallbackModels])]
        .map((modelId) => ({ modelId, state: 'unknown' as const })),
    configuredModelIds: availableModelIds,
    historicalOutcomes,
  });

  if (selection === null || !hasExplicitRuntime || manualRuntime === null || manualRuntime === undefined) {
    return { ...routed, selection };
  }

  return {
    ...routed,
    selection: {
      ...selection,
      runtime: manualRuntime,
      source: 'explicit',
      metadata: {
        ...selection.metadata,
        reason: `${selection.metadata.finalModel} selected with manual runtime override: ${manualRuntime}.`,
      },
    },
  };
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
  classification?: TaskClassification | null;
  historicalOutcomes?: HistoricalExecutionOutcome[];
}): ResolvedExecutionSelection | null {
  const {
    explicit, recommendation, defaultModelId, availableModelIds, classification = null,
    historicalOutcomes = [],
  } = input;
  const availability = recommendation === null
    ? availableModelIds.map((modelId): ModelAvailability => ({ modelId, state: 'available' }))
    : [...new Set([recommendation.primaryModel, ...recommendation.fallbackModels])]
      .map((modelId): ModelAvailability => ({
        modelId,
        state: availableModelIds.includes(modelId) ? 'available' : 'unavailable',
      }));
  if (explicit?.modelId && !availableModelIds.includes(explicit.modelId)) {
    const label = catalogModel(explicit.modelId)?.displayName ?? explicit.modelId;
    throw new Error(`Manual model selection unavailable: ${label}.`);
  }
  if (recommendation !== null || explicit?.modelId) {
    const selection = selectPreExecutionModel({
      explicit,
      recommendation,
      classification,
      availability,
      configuredModelIds: availableModelIds,
      historicalOutcomes,
    });
    if (selection === null || explicit?.modelId) return selection;
    return selection.modelId === recommendation?.primaryModel
      ? selection
      : { ...selection, source: 'fallback' };
  }
  if (availableModelIds.includes(defaultModelId)) {
    const selection = selectPreExecutionModel({
      explicit: null,
      recommendation: null,
      availability,
      configuredModelIds: [defaultModelId],
      historicalOutcomes,
    });
    if (selection === null) return null;
    return {
      ...selection,
      source: 'default',
      metadata: { ...selection.metadata, routerPrimary: defaultModelId, candidateModels: [defaultModelId] },
    };
  }
  return selectPreExecutionModel({
    explicit: null,
    recommendation: null,
    availability,
    configuredModelIds: availableModelIds,
    historicalOutcomes,
  });
}
