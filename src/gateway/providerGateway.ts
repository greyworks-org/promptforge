import type { ProviderProfile } from '../schemas/providerProfile';
import type { SessionRuntime } from '../sessions/types';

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
