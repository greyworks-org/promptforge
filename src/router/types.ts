import type { SessionRuntime } from '../sessions/types';

/**
 * Task Router contracts (Phase 1 intent routing).
 *
 * The router inspects a user task and recommends an execution plan. It is
 * deterministic and local — it never calls an LLM to decide routing. PromptForge
 * owns task classification, model suitability, orchestration policy and verifier
 * policy here; a future Provider Gateway consumes the recommendation downstream.
 *
 * Boundary: Task Router → Execution Plan → Provider Gateway → Runtime / Model.
 */

export const ROUTER_TASK_TYPES = [
  'frontend',
  'backend',
  'app_build',
  'bug_fix',
  'refactor',
  'research',
  'analysis',
  'multimodal_analysis',
  'content',
  'other',
] as const;
export type RouterTaskType = (typeof ROUTER_TASK_TYPES)[number];

export const ROUTER_COMPLEXITIES = ['low', 'medium', 'high'] as const;
export type RouterComplexity = (typeof ROUTER_COMPLEXITIES)[number];

export const COST_SENSITIVITIES = ['low', 'medium', 'high'] as const;
export type CostSensitivity = (typeof COST_SENSITIVITIES)[number];

export const MODEL_AVAILABILITY_STATES = [
  'available',
  'unavailable',
  'quota_exhausted',
  'provider_unavailable',
  'unknown',
] as const;
export type ModelAvailabilityState = (typeof MODEL_AVAILABILITY_STATES)[number];

export interface ModelAvailability {
  modelId: string;
  state: ModelAvailabilityState;
  reason?: string;
}

/** Boolean capabilities the router reads off the task description. */
export interface RouterFlags {
  needsCoding: boolean;
  needsResearch: boolean;
  needsMultimodal: boolean;
  needsLargeContext: boolean;
  needsBrowserVerification: boolean;
  needsTests: boolean;
}

export interface RouterPreferences {
  costSensitivity: CostSensitivity;
}

/** Deterministic classification of a raw task description. */
export interface TaskClassification {
  taskType: RouterTaskType;
  complexity: RouterComplexity;
  flags: RouterFlags;
  preferences: RouterPreferences;
}

/** Reasoning/effort level for the recommended plan. Mirrors ExecutionProfile. */
export type RouterReasoningEffort = 'low' | 'medium' | 'high' | 'maximum';

/**
 * A routing recommendation. Model identifiers are catalog model ids
 * (see src/models/catalog). `verifierModel` is null when no distinct verifier
 * is available. Produced only from explicit rules + existing model metadata.
 */
export interface RoutingRecommendation {
  primaryModel: string;
  primaryRuntime: SessionRuntime;
  fallbackModels: string[];
  verifierModel: string | null;
  reasoningEffort: RouterReasoningEffort;
  /** Registry-validated profile id, or null when none resolves safely. */
  profile: string | null;
  /** Verification needs, e.g. ['build', 'typecheck', 'browser']. */
  verification: string[];
  rationale: string;
  /** Deterministic 0..1 confidence in the classification + routing. */
  confidence: number;
}

/** The combined result of classifying then routing a raw task description. */
export interface ExecutionPlanRecommendation {
  classification: TaskClassification;
  /** Null when no configured model is available to route to. */
  recommendation: RoutingRecommendation | null;
}

/** Which precedence level produced the final execution selection. */
export type SelectionSource = 'explicit' | 'router' | 'default' | 'fallback';

/** A user-driven explicit model/runtime selection (manual override). */
export interface ExplicitSelection {
  modelId?: string | null;
  runtime?: SessionRuntime | null;
  runtimeModelRef?: string | null;
}

/** Resolved execution selection after applying the precedence rules. */
export interface ResolvedExecutionSelection {
  modelId: string;
  runtime: SessionRuntime;
  source: SelectionSource;
  /** Preserved when the explicit level supplied one. */
  runtimeModelRef: string | null;
  metadata: PreExecutionSelectionMetadata;
}

export interface PreExecutionSelectionMetadata {
  routerPrimary: string;
  candidateModels: string[];
  availability: Record<string, ModelAvailabilityState>;
  finalModel: string;
  primarySkipped: boolean;
  reason: string;
  historyAdjusted?: boolean;
  historyReason?: string | null;
}

export interface PreExecutionSelection extends ResolvedExecutionSelection {
  metadata: PreExecutionSelectionMetadata;
}
