import type { ProviderProfile } from '../schemas/providerProfile';
import type { SessionRuntime } from '../sessions/types';
import type { GatewayErrorCode } from './errors';

/**
 * Provider Gateway contracts (Phase 2).
 *
 * The Provider Gateway is the seam between PromptForge's execution plan and the
 * actual runtime/model. PromptForge keeps owning task classification, model
 * suitability, orchestration policy and verifier policy upstream; a gateway only
 * submits a resolved selection to a runtime/model and reports availability.
 *
 * Boundary: Task Router → Execution Plan → Provider Gateway → Runtime / Model.
 *
 * DirectGateway is the default production path (the existing direct execution).
 * OmniRouteGateway is an opt-in OpenAI-compatible gateway (Phase 2.1): it is used
 * only when explicitly selected via the gateway mode, and `direct` stays default.
 * PromptForge always owns semantic model selection; a gateway only executes the
 * approved model reference.
 */

/** Gateway selection mode. `direct` is always the default. */
export type GatewayMode = 'direct' | 'omniroute' | 'auto';

/** Chat message used by API-style gateways (e.g. OmniRoute). */
export interface GatewayChatMessage {
  role: string;
  content: string;
}

export type ProviderRouteState = 'available' | 'unavailable' | 'quota_exhausted' | 'auth_failure' | 'unknown';

/** Provider/account route selected by OmniRoute for one PromptForge semantic model. */
export interface ProviderRoute {
  semanticModelId: string;
  executionRef: string;
  providerId: string;
  accountId: string | null;
  state: ProviderRouteState;
}

/** One bounded provider attempt. It is distinct from PromptForge model fallback. */
export interface ProviderRouteAttempt {
  route: ProviderRoute;
  failureCode: GatewayErrorCode | null;
  succeeded: boolean;
}

/** Everything a gateway needs to submit a resolved selection for execution. */
export interface GatewayExecutionRequest {
  projectId: string;
  runtime: SessionRuntime;
  projectRoot: string;
  resume: boolean;
  externalSessionId: string | null;
  /** Runtime model reference (e.g. 'qwen/qwen-3.8-max'); null = runtime default. */
  modelRef: string | null;
  continuationPrompt?: string | null;
  /**
   * PromptForge catalog model id the router approved. API-style gateways map it
   * to their own execution ref; it is never reinterpreted by the gateway.
   */
  modelId?: string | null;
  /** Chat messages for API-style gateways; runtime gateways ignore them. */
  messages?: GatewayChatMessage[];
}

/** Result of a gateway submit; mirrors the existing runtime launch result. */
export interface GatewaySubmitResult {
  started: boolean;
  pid: number | null;
  exitCode: number | null;
  stderr: string | null;
  /** Gateway execution reference actually used (API gateways). */
  gatewayModelRef?: string | null;
  /** Response content for API-style execution (API gateways). */
  content?: string | null;
  /** Provider/account route actually used, when the gateway exposes it. */
  providerRoute?: ProviderRoute | null;
  /** Bounded provider/account attempts for this semantic model. */
  providerAttempts?: ProviderRouteAttempt[];
}

/** Query for whether a resolved selection is available through a gateway. */
export interface GatewayAvailabilityQuery {
  runtime: SessionRuntime;
  modelRef: string | null;
  /** Required to check OpenCode model availability against its catalog. */
  projectId?: string | null;
  /** PromptForge catalog model id, for API gateways that map it to their ref. */
  modelId?: string | null;
}

export interface GatewayAvailability {
  available: boolean;
  reason: string | null;
}

/** Which precedence level produced a gateway selection. */
export type GatewaySelectionSource =
  | 'explicit-ref'
  | 'selected'
  | 'router'
  | 'default'
  | 'fallback';

/** A resolved execution selection ready to hand to a gateway. */
export interface GatewaySelection {
  runtime: SessionRuntime;
  /** Runtime model reference for launch; null = runtime default. */
  modelRef: string | null;
  /** Catalog model id when known; null for a pure explicit reference. */
  modelId: string | null;
  source: GatewaySelectionSource;
}

/**
 * Provider Gateway interface. Implementations submit a resolved execution
 * selection to a runtime/model, report availability, and resolve runtime
 * references. Implementations must not alter PromptForge's selection policy.
 */
export interface ProviderGateway {
  /** Stable gateway identifier. */
  readonly id: string;
  /** Submit a resolved execution selection to the runtime. */
  submit(request: GatewayExecutionRequest): Promise<GatewaySubmitResult>;
  /** Whether the resolved selection is currently available through this gateway. */
  availability(query: GatewayAvailabilityQuery): Promise<GatewayAvailability>;
  /** Resolve the runtime model reference for a catalog model, if any. */
  runtimeRef(modelId: string, profiles: ProviderProfile[]): string | null;
}

/** Concrete request used by bounded runtime fallback helpers. */
export interface ApprovedGatewayExecutionRequest {
  modelId: string;
  runtime: SessionRuntime;
  modelRef?: string | null;
  providerId?: string | null;
  approvedModelIds: string[];
  gateway?: 'direct' | 'omniroute';
  executionRef?: string | null;
}

export interface GatewayFallbackEvent {
  primaryModel: string;
  fallbackModel: string;
  failureCode: string;
  failureReason: string;
  gateway: 'direct' | 'omniroute';
  executionRef: string | null;
  finalModel: string;
  finalModelRef: string | null;
  finalProviderId: string | null;
  finalRuntime: SessionRuntime;
}

export interface GatewayFallbackInput<T> {
  primary: ApprovedGatewayExecutionRequest;
  approvedFallbacks: ApprovedGatewayExecutionRequest[];
  execute: (request: {
    modelId: string;
    runtime: SessionRuntime;
    modelRef: string | null;
  }) => Promise<T>;
  onFallback?: (event: GatewayFallbackEvent) => Promise<void> | void;
}

export function prepareGatewayExecution(input: ApprovedGatewayExecutionRequest): {
  modelId: string;
  runtime: SessionRuntime;
  modelRef: string | null;
} {
  if (input.modelId === 'auto' || input.modelId.trim() === '') {
    throw new Error('Concrete approved model required; model:auto is not supported.');
  }
  if (!input.approvedModelIds.includes(input.modelId)) {
    throw new Error(`Model is outside the router-approved candidate set: ${input.modelId}.`);
  }
  return { modelId: input.modelId, runtime: input.runtime, modelRef: input.modelRef ?? null };
}

function normalizeFallbackFailure(error: unknown): { code: string; reason: string } {
  const message = error instanceof Error ? error.message : String(error);
  if (/(quota|rate[- ]?limit|429)/i.test(message)) return { code: 'QUOTA_EXHAUSTED', reason: 'quota exhausted' };
  if (/provider/i.test(message)) return { code: 'PROVIDER_UNAVAILABLE', reason: 'provider unavailable' };
  if (/(unavailable|not found|missing)/i.test(message)) return { code: 'MODEL_UNAVAILABLE', reason: 'model unavailable' };
  return { code: 'RUNTIME_FAILURE', reason: 'runtime failure' };
}

/** Execute only the router-approved candidates, recording a successful fallback. */
export async function executeWithApprovedFallback<T>(input: GatewayFallbackInput<T>): Promise<T> {
  const candidates = [input.primary, ...input.approvedFallbacks];
  let lastError: unknown = new Error('No approved gateway candidate available.');
  let firstFailure: { code: string; reason: string } | null = null;
  for (const [index, candidate] of candidates.entries()) {
    try {
      const result = await input.execute(prepareGatewayExecution(candidate));
      if (index > 0 && input.onFallback !== undefined && firstFailure !== null) {
        await input.onFallback({
          primaryModel: input.primary.modelId,
          fallbackModel: candidate.modelId,
          failureCode: firstFailure.code,
          failureReason: firstFailure.reason,
          gateway: candidate.gateway ?? input.primary.gateway ?? 'direct',
          executionRef: candidate.executionRef ?? input.primary.executionRef ?? null,
          finalModel: candidate.modelId,
          finalModelRef: candidate.modelRef ?? null,
          finalProviderId: candidate.providerId ?? null,
          finalRuntime: candidate.runtime,
        });
      }
      return result;
    } catch (error) {
      lastError = error;
      if (firstFailure === null) firstFailure = normalizeFallbackFailure(error);
    }
  }
  throw lastError;
}
